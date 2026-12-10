import Foundation
import FirebaseAuth
import FirebaseFirestore

/// Backs up trips of a signed-in user to Firestore and restores them on other devices.
///
/// Firestore layout (see firestore.rules — each user can only reach their own data):
///   users/{uid}                          { lastSync }
///   users/{uid}/trips/{tripID}           { json, updatedAt, pointCount, chunks, kind, date, deleted }
///   users/{uid}/trips/{tripID}/chunks/N  { i, csv }   ≤ 4,000 fixes per chunk (Firestore documents max 1 MB)
///
/// Rules: the newer copy wins (by `updatedAt`); trips being recorded are uploaded once stopped;
/// a trip deleted on one device is kept as a small "deleted" marker so other devices delete it too.
/// Signed in, all trips on this phone are backed up to that account.
@MainActor
final class CloudSync: ObservableObject {
    @Published private(set) var syncing = false
    @Published private(set) var lastSync: Date?
    @Published private(set) var cloudTripCount: Int?
    @Published var lastError: String?
    /// Trip id → `updatedAt` (whole seconds) of the copy in the cloud, as of the last sync. Saved per account,
    /// so each trip's storage status is known right after launch, even offline.
    @Published private(set) var cloudVersions: [String: Double] = [:]

    private weak var store: TripStore?
    private(set) var uid: String?
    private var scheduled: Task<Void, Never>?
    private var runAgain = false

    private static let chunkSize = 4000
    private var db: Firestore { Firestore.firestore() }

    /// Trip ids deleted on this phone that still need a "deleted" marker in the cloud.
    private var pendingDeletes: Set<String> {
        get { Set(UserDefaults.standard.stringArray(forKey: "sync.pendingDeletes") ?? []) }
        set { UserDefaults.standard.set(Array(newValue), forKey: "sync.pendingDeletes") }
    }

    func attach(_ store: TripStore) {
        self.store = store
        store.onChange = { [weak self] in self?.schedule() }
        store.onDelete = { [weak self] id in
            guard let self else { return }
            self.pendingDeletes.insert(id.uuidString)
            self.schedule()
        }
    }

    /// Called whenever the signed-in account changes (nil = signed out).
    func setUser(_ uid: String?) {
        guard uid != self.uid else { return }
        self.uid = uid
        scheduled?.cancel()
        lastError = nil
        cloudTripCount = nil
        lastSync = uid.flatMap { UserDefaults.standard.object(forKey: "sync.last.\($0)") as? Date }
        cloudVersions = uid.flatMap { UserDefaults.standard.dictionary(forKey: "sync.state.\($0)") as? [String: Double] } ?? [:]
        if uid != nil { schedule(after: 0) }
    }

    /// Syncs a few seconds from now (several changes in a row cause one sync).
    func schedule(after seconds: Double = 3) {
        guard uid != nil else { return }
        scheduled?.cancel()
        scheduled = Task { [weak self] in
            if seconds > 0 { try? await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000)) }
            guard !Task.isCancelled else { return }
            await self?.syncNow()
        }
    }

    // MARK: - Sync

    func syncNow() async {
        guard let uid, let store else { return }
        if syncing { runAgain = true; return }
        syncing = true
        lastError = nil
        defer {
            syncing = false
            if runAgain { runAgain = false; schedule() }
        }
        do {
            let user = db.collection("users").document(uid)
            let tripsRef = user.collection("trips")

            // 1. Trips deleted on this phone → "deleted" markers.
            for id in pendingDeletes {
                let ref = tripsRef.document(id)
                try await PhotoAPI.deleteAll(uid: uid, tripID: id)      // photo files on aerogps.site + records
                try await deleteChunks(of: ref)
                try await ref.setData(["deleted": true, "updatedAt": Date().timeIntervalSince1970.rounded(.down)])
                pendingDeletes.remove(id)
                setCloudVersion(id, nil)
            }

            // 2. What is in the cloud (from the server, so this fails fast when offline).
            let snapshot = try await tripsRef.getDocuments(source: .server)
            var remote: [String: [String: Any]] = [:]
            for doc in snapshot.documents { remote[doc.documentID] = doc.data() }

            // 3. Trips on this phone: upload newer ones, take newer cloud copies, apply deletions.
            for trip in store.trips where !trip.isRecording {
                let id = trip.id.uuidString
                let local = (trip.updatedAt ?? trip.created).timeIntervalSince1970
                guard let r = remote.removeValue(forKey: id) else {
                    try await upload(trip, to: tripsRef.document(id), points: true, oldChunks: 0)
                    continue
                }
                if r["deleted"] as? Bool == true {
                    store.removeLocal(trip.id)
                    setCloudVersion(id, nil)
                    continue
                }
                let cloud = r["updatedAt"] as? Double ?? 0
                if local > cloud + 1.5 {
                    let samePoints = (r["pointCount"] as? Int) == trip.stats.pointCount && r["chunks"] != nil
                    try await upload(trip, to: tripsRef.document(id), points: !samePoints,
                                     oldChunks: r["chunks"] as? Int ?? 0)
                } else if cloud > local + 1.5 {
                    try await download(r, from: tripsRef.document(id), local: trip.stats)
                } else {
                    setCloudVersion(id, cloud)          // already the same in the cloud
                }
            }

            // 4. Trips only in the cloud (e.g. recorded on another phone).
            for (id, r) in remote where r["deleted"] as? Bool != true {
                guard let uuid = UUID(uuidString: id), !store.trips.contains(where: { $0.id == uuid }) else { continue }
                try await download(r, from: tripsRef.document(id), local: nil)
            }

            try await user.setData(["lastSync": Date().timeIntervalSince1970], merge: true)
            cloudTripCount = store.trips.filter { !$0.isRecording }.count
            lastSync = Date()
            UserDefaults.standard.set(lastSync, forKey: "sync.last.\(uid)")
        } catch {
            lastError = Self.describe(error)
        }
    }

    private func upload(_ trip: Trip, to ref: DocumentReference, points: Bool, oldChunks: Int) async throws {
        guard let store else { return }
        var chunkCount = oldChunks
        if points {
            let text = await store.pointsText(trip)
            let size = Self.chunkSize
            let chunks = await Task.detached(priority: .utility) { () -> [String] in     // off the main thread
                let lines = text.split(separator: "\n")
                return stride(from: 0, to: lines.count, by: size).map {
                    lines[$0..<min($0 + size, lines.count)].joined(separator: "\n")
                }
            }.value
            for (i, csv) in chunks.enumerated() {
                try await ref.collection("chunks").document(Self.chunkID(i)).setData(["i": i, "csv": csv])
            }
            for i in chunks.count..<max(oldChunks, chunks.count) {       // the track got shorter
                try await ref.collection("chunks").document(Self.chunkID(i)).delete()
            }
            chunkCount = chunks.count
        }
        let json = String(decoding: try store.encodeTrip(trip), as: UTF8.self)
        try await ref.setData([
            "json": json,
            "updatedAt": (trip.updatedAt ?? trip.created).timeIntervalSince1970.rounded(.down),
            "pointCount": trip.stats.pointCount,
            "chunks": chunkCount,
            "kind": trip.kind.rawValue,
            "date": trip.date.timeIntervalSince1970,
            "deleted": false,
        ])
        setCloudVersion(trip.id.uuidString, (trip.updatedAt ?? trip.created).timeIntervalSince1970.rounded(.down))
    }

    /// Takes the cloud copy of a trip. The track is downloaded too when it differs from the local one:
    /// another number of points, or another start or end (e.g. a trip reversed on the website).
    static func trackChanged(_ local: TripStats?, _ remote: TripStats) -> Bool {
        guard let l = local else { return true }
        func differs(_ a: Double?, _ b: Double?) -> Bool {
            switch (a, b) {
            case (nil, nil): return false
            case let (x?, y?): return abs(x - y) > 1e-6
            default: return true
            }
        }
        return l.pointCount != remote.pointCount
            || differs(l.startLat, remote.startLat) || differs(l.startLon, remote.startLon)
            || differs(l.endLat, remote.endLat) || differs(l.endLon, remote.endLon)
    }

    private func download(_ r: [String: Any], from ref: DocumentReference, local: TripStats?) async throws {
        guard let store, let json = r["json"] as? String,
              var trip = try? store.decodeTrip(Data(json.utf8)) else { return }
        trip.isRecording = false
        var csv: String?
        if Self.trackChanged(local, trip.stats) {
            let snapshot = try await ref.collection("chunks").getDocuments(source: .server)
            let parts = snapshot.documents
                .map { ($0.data()["i"] as? Int ?? 0, $0.data()["csv"] as? String ?? "") }
                .sorted { $0.0 < $1.0 }
                .map { $0.1 }
                .filter { !$0.isEmpty }
            csv = parts.isEmpty ? "" : parts.joined(separator: "\n") + "\n"
        }
        store.applyRemote(trip, pointsCSV: csv)
        setCloudVersion(trip.id.uuidString, r["updatedAt"] as? Double ?? 0)
    }

    private func deleteChunks(of ref: DocumentReference) async throws {
        let snapshot = try await ref.collection("chunks").getDocuments(source: .server)
        for doc in snapshot.documents { try await doc.reference.delete() }
    }

    /// Deletes everything this user stored in the cloud (used when deleting the account).
    static let photoService = URL(string: "https://aerogps.site/api/photos/delete-all")!

    /// Deletes all photos of the signed-in user on the AeroGPS server.
    static func deleteServerPhotos() async throws {
        guard let user = Auth.auth().currentUser else { return }
        let token = try await user.getIDToken()
        var request = URLRequest(url: photoService, timeoutInterval: 30)
        request.httpMethod = "POST"
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        let (_, response) = try await URLSession.shared.data(for: request)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard status == 200 else {
            throw NSError(domain: "AeroGPS", code: status, userInfo: [NSLocalizedDescriptionKey:
                "Couldn't delete your photos on the AeroGPS server (\(status)). Check your connection and try again."])
        }
    }

    func deleteAllCloudData() async throws {
        guard let uid else { return }
        scheduled?.cancel()
        let user = db.collection("users").document(uid)
        // Photos are stored on our server (aerogps.site), not in Firebase: delete them there first.
        try await Self.deleteServerPhotos()
        // Trips shared on the website: the public share documents and the user's list of them.
        let shared = try await user.collection("shared").getDocuments(source: .server)
        for doc in shared.documents {
            if let shareID = doc.data()["shareId"] as? String, !shareID.isEmpty {
                try await db.collection("shares").document(shareID).delete()
            }
            try await doc.reference.delete()
        }
        // Journeys (made on the website), shared journeys and the trips they made public.
        for name in ["sharedJourneys", "publicTrips", "journeys"] {
            let docs = try await user.collection(name).getDocuments(source: .server)
            for doc in docs.documents {
                if name == "sharedJourneys", let shareID = doc.data()["shareId"] as? String, !shareID.isEmpty {
                    try await db.collection("shares").document(shareID).delete()
                }
                if name == "journeys" {              // photo records of photos taken between the trips
                    for photo in try await doc.reference.collection("photos").getDocuments(source: .server).documents {
                        try await photo.reference.delete()
                    }
                }
                try await doc.reference.delete()
            }
        }
        // Community profile: the public profile, the @username and the private settings.
        let settings = try await user.collection("settings").getDocuments(source: .server)
        for doc in settings.documents {
            if doc.documentID == "profile", let name = doc.data()["username"] as? String, !name.isEmpty {
                let reserved = db.collection("usernames").document(name)
                if (try? await reserved.getDocument(source: .server))?.data()?["uid"] as? String == uid { try await reserved.delete() }
            }
            try await doc.reference.delete()
        }
        try? await db.collection("profiles").document(uid).delete()
        let snapshot = try await user.collection("trips").getDocuments(source: .server)
        for doc in snapshot.documents {
            try await deleteChunks(of: doc.reference)
            for photo in try await doc.reference.collection("photos").getDocuments(source: .server).documents {
                try await photo.reference.delete()
            }
            try await doc.reference.delete()
        }
        try await user.delete()
        UserDefaults.standard.removeObject(forKey: "sync.last.\(uid)")
        UserDefaults.standard.removeObject(forKey: "sync.state.\(uid)")
        cloudVersions = [:]
    }

    // MARK: - Per-trip status

    enum TripStatus {
        case phoneOnly      // signed out: the trip exists only on this phone
        case recording      // uploaded once recording stops
        case pending        // changed on the phone, not uploaded yet
        case synced         // the cloud copy matches the phone
    }

    func status(for trip: Trip) -> TripStatus {
        guard uid != nil else { return .phoneOnly }
        if trip.isRecording { return .recording }
        guard let cloud = cloudVersions[trip.id.uuidString] else { return .pending }
        let local = (trip.updatedAt ?? trip.created).timeIntervalSince1970.rounded(.down)
        return abs(local - cloud) < 1.5 ? .synced : .pending
    }

    private func setCloudVersion(_ id: String, _ version: Double?) {
        cloudVersions[id] = version
        if let uid { UserDefaults.standard.set(cloudVersions, forKey: "sync.state.\(uid)") }
    }

    private static func chunkID(_ i: Int) -> String { String(format: "%05d", i) }

    private static func describe(_ error: Error) -> String {
        let ns = error as NSError
        if ns.domain == FirestoreErrorDomain {
            switch ns.code {
            case FirestoreErrorCode.unavailable.rawValue:      return "Offline — will sync when connected."
            case FirestoreErrorCode.permissionDenied.rawValue: return "Cloud access denied — check the Firestore security rules."
            default: break
            }
        }
        return error.localizedDescription
    }
}
