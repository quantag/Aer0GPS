import Foundation
import FirebaseFirestore

/// A journey: several trips grouped together (made in the app or on the website).
///   users/{uid}/journeys/{id}   {name, comment, tripIds, created, updatedAt}
/// Photos taken between its trips: users/{uid}/journeys/{id}/photos (see PhotoStore).
/// Shared on the website: users/{uid}/sharedJourneys/{id} {shareId}, and users/{uid}/publicTrips/{tripId}
/// {journeyId} for each of its trips (lets a shared link read them; kept in step by `syncPublicTrips`).
struct Journey: Identifiable, Hashable {
    let id: String
    var name: String
    var comment: String
    var tripIds: [String]
    var created: Double
    var updatedAt: Double

    var record: [String: Any] {
        ["name": name, "comment": comment, "tripIds": tripIds, "created": created, "updatedAt": updatedAt]
    }

    /// Address of the journey on the website (Play / video / sharing are there).
    var webURL: URL? { URL(string: "https://aerogps.site/trips.html#/journey/\(id)") }
}

/// Navigation targets in the Trips tab.
enum TripsRoute: Hashable {
    case journeys
    case journey(String)
}

@MainActor
final class JourneyStore: ObservableObject {
    @Published private(set) var journeys: [Journey] = []
    @Published private(set) var loaded = false
    @Published var lastError: String?
    /// journey id → shareId (shared on the website)
    @Published private(set) var shared: [String: String] = [:]
    private var publicTrips: [String: String] = [:]

    private(set) var uid: String?
    private weak var store: TripStore?
    private var db: Firestore { Firestore.firestore() }

    func attach(_ store: TripStore) { self.store = store }

    func setUser(_ uid: String?) {
        guard uid != self.uid else { return }
        self.uid = uid
        journeys = []; shared = [:]; publicTrips = [:]; loaded = false
        if uid != nil { Task { await load() } }
    }

    private func user() -> DocumentReference? { uid.map { db.collection("users").document($0) } }

    func load() async {
        guard let user = user() else { return }
        do {
            async let js = user.collection("journeys").getDocuments()
            async let sj = user.collection("sharedJourneys").getDocuments()
            async let pt = user.collection("publicTrips").getDocuments()
            let (a, b, c) = try await (js, sj, pt)
            journeys = a.documents.map { d in
                let r = d.data()
                return Journey(id: d.documentID, name: r["name"] as? String ?? "Journey", comment: r["comment"] as? String ?? "",
                               tripIds: (r["tripIds"] as? [Any] ?? []).compactMap { $0 as? String },
                               created: (r["created"] as? NSNumber)?.doubleValue ?? 0,
                               updatedAt: (r["updatedAt"] as? NSNumber)?.doubleValue ?? 0)
            }
            shared = Dictionary(uniqueKeysWithValues: b.documents.compactMap { d in
                (d.data()["shareId"] as? String).map { (d.documentID, $0) } })
            publicTrips = Dictionary(uniqueKeysWithValues: c.documents.compactMap { d in
                (d.data()["journeyId"] as? String).map { (d.documentID, $0) } })
            sort()
            loaded = true
            lastError = nil
        } catch {
            lastError = "Couldn't load your journeys: \(error.localizedDescription)"
        }
    }

    // MARK: - Reading

    func journey(_ id: String) -> Journey? { journeys.first { $0.id == id } }
    func journey(for trip: UUID) -> Journey? { journeys.first { $0.tripIds.contains(trip.uuidString) } }

    /// The journey's trips on this phone, oldest first.
    func trips(of j: Journey) -> [Trip] {
        guard let store else { return [] }
        let ids = Set(j.tripIds)
        return store.trips.filter { ids.contains($0.id.uuidString) }.sorted { $0.date < $1.date }
    }

    func start(_ j: Journey) -> Date? { trips(of: j).first?.date }
    func end(_ j: Journey) -> Date? { trips(of: j).map { $0.stats.lastFix ?? $0.date }.max() }

    private func sort() {
        journeys.sort { (start($0) ?? Date(timeIntervalSince1970: $0.created)) > (start($1) ?? Date(timeIntervalSince1970: $1.created)) }
    }

    // MARK: - Changes

    private static func newID(_ n: Int = 20) -> String {
        let abc = Array("ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789")
        return String((0..<n).map { _ in abc.randomElement()! })      // SystemRandomNumberGenerator: no bias
    }
    private var now: Double { Date().timeIntervalSince1970.rounded(.down) }

    @discardableResult
    func create(name: String, comment: String = "", trips: [UUID] = []) async throws -> Journey {
        guard let user = user() else { throw PhotoAPI.failure("Sign in to make journeys.") }
        let j = Journey(id: Self.newID(), name: name.trimmed.isEmpty ? "Journey" : name.trimmed, comment: comment.trimmed,
                        tripIds: [], created: now, updatedAt: now)
        try await user.collection("journeys").document(j.id).setData(j.record)
        journeys.append(j)
        if !trips.isEmpty { try await add(trips, to: j.id) } else { sort() }
        return journey(j.id) ?? j
    }

    func update(_ id: String, name: String, comment: String) async throws {
        guard let user = user(), var j = journey(id) else { return }
        j.name = name.trimmed.isEmpty ? "Journey" : name.trimmed
        j.comment = comment.trimmed
        j.updatedAt = now
        try await user.collection("journeys").document(id).setData(j.record)
        replace(j)
    }

    /// Adds trips to a journey, taking them out of any other journey (a trip belongs to one journey).
    func add(_ tripIDs: [UUID], to id: String) async throws {
        guard let user = user(), var j = journey(id) else { return }
        let ids = tripIDs.map(\.uuidString)
        var changed: [Journey] = []
        for var other in journeys where other.id != id && other.tripIds.contains(where: ids.contains) {
            other.tripIds.removeAll(where: ids.contains)
            changed.append(other)
        }
        for t in ids where !j.tripIds.contains(t) { j.tripIds.append(t) }
        changed.append(j)
        let batch = db.batch()
        let t = now
        for var x in changed {
            x.updatedAt = t
            batch.setData(x.record, forDocument: user.collection("journeys").document(x.id))
        }
        try await batch.commit()
        for var x in changed { x.updatedAt = t; replace(x) }
        try await syncPublicTrips()
    }

    func remove(_ tripID: UUID, from id: String) async throws {
        guard let user = user(), var j = journey(id) else { return }
        j.tripIds.removeAll { $0 == tripID.uuidString }
        j.updatedAt = now
        try await user.collection("journeys").document(id).setData(j.record)
        replace(j)
        try await syncPublicTrips()
    }

    /// Deletes the journey (its trips are kept), its photos between trips and its share link.
    func delete(_ id: String) async throws {
        guard let uid, let user = user() else { return }
        if let shareID = shared[id] {
            let batch = db.batch()
            batch.deleteDocument(db.collection("shares").document(shareID))
            batch.deleteDocument(user.collection("sharedJourneys").document(id))
            try await batch.commit()
            shared[id] = nil
        }
        try await PhotoAPI.deleteAll(uid: uid, owner: .journey(id))
        try await user.collection("journeys").document(id).delete()
        journeys.removeAll { $0.id == id }
        try await syncPublicTrips()
    }

    /// A trip deleted on this phone leaves its journey.
    func tripDeleted(_ id: UUID) {
        guard let j = journey(for: id) else { return }
        Task { try? await remove(id, from: j.id) }
    }

    private func replace(_ j: Journey) {
        if let i = journeys.firstIndex(where: { $0.id == j.id }) { journeys[i] = j } else { journeys.append(j) }
        sort()
    }

    /// publicTrips = exactly the trips of shared journeys.
    private func syncPublicTrips() async throws {
        guard let user = user() else { return }
        var want: [String: String] = [:]
        for jid in shared.keys { for t in journey(jid)?.tripIds ?? [] { want[t] = jid } }
        let batch = db.batch()
        var n = 0
        for (t, jid) in want where publicTrips[t] != jid {
            batch.setData(["journeyId": jid], forDocument: user.collection("publicTrips").document(t)); n += 1
        }
        for t in publicTrips.keys where want[t] == nil {
            batch.deleteDocument(user.collection("publicTrips").document(t)); n += 1
        }
        if n > 0 { try await batch.commit() }
        publicTrips = want
    }
}

extension String {
    var trimmed: String { trimmingCharacters(in: .whitespacesAndNewlines) }
}
