import Foundation
import Network
import CoreLocation
import UIKit
import FirebaseAuth
import FirebaseFirestore

/// A photo of a trip, as stored in Firestore (same record as the website writes, see website/js/photos.js):
///   users/{uid}/trips/{tripId}/photos/{photoId}
///   {url, thumb, width, height, takenAt, lat, lon, alt, placed: "gps"|"track"|null, caption, created, bytes}
/// The image files live on our server (aerogps.site/photos/…), not in Firebase.
struct TripPhoto: Identifiable, Hashable {
    let id: String
    var url: String
    var thumb: String
    var width: Int?
    var height: Int?
    var takenAt: Date?
    var lat: Double?
    var lon: Double?
    var alt: Double?
    var placed: String?
    var caption: String
    var created: Date
    var bytes: Int

    var fullURL: URL? { PhotoAPI.absolute(url) }
    var thumbURL: URL? { PhotoAPI.absolute(thumb) }
    var hasPosition: Bool { lat != nil && lon != nil }
    var mercator: SIMD2<Double>? {
        guard let lat, let lon else { return nil }
        return Mercator.project(CLLocationCoordinate2D(latitude: lat, longitude: lon))
    }
    var sortDate: Date { takenAt ?? created }

    init?(id: String, _ d: [String: Any]) {
        guard let url = d["url"] as? String, let thumb = d["thumb"] as? String else { return nil }
        self.id = id
        self.url = url
        self.thumb = thumb
        width = (d["width"] as? NSNumber)?.intValue
        height = (d["height"] as? NSNumber)?.intValue
        takenAt = (d["takenAt"] as? String).flatMap(PhotoAPI.parseDate)
        lat = (d["lat"] as? NSNumber)?.doubleValue
        lon = (d["lon"] as? NSNumber)?.doubleValue
        alt = (d["alt"] as? NSNumber)?.doubleValue
        placed = d["placed"] as? String
        caption = d["caption"] as? String ?? ""
        created = (d["created"] as? String).flatMap(PhotoAPI.parseDate) ?? Date(timeIntervalSince1970: 0)
        bytes = (d["bytes"] as? NSNumber)?.intValue ?? 0
    }

    var record: [String: Any] {
        func v(_ x: Any?) -> Any { x ?? NSNull() }
        return ["url": url, "thumb": thumb, "width": v(width), "height": v(height),
                "takenAt": v(takenAt.map(PhotoAPI.isoString)), "lat": v(lat), "lon": v(lon), "alt": v(alt),
                "placed": v(placed), "caption": caption, "created": PhotoAPI.isoString(created), "bytes": bytes]
    }
}

/// A photo waiting to be uploaded (taken offline, e.g. in flight). The image is kept in
/// Application Support/PendingPhotos until the upload succeeds.
struct PendingPhoto: Codable, Identifiable, Hashable {
    let id: UUID
    let uid: String
    let tripID: UUID
    let file: String
    /// What the app knows itself (photos taken with the camera here): when and where.
    var takenAt: Date?
    var lat: Double?
    var lon: Double?
    var alt: Double?
    var added: Date
}

/// Calls to the photo service on aerogps.site (server/photos.py).
enum PhotoAPI {
    static let site = URL(string: "https://aerogps.site")!
    static let maxUpload = 28 * 1024 * 1024

    static func absolute(_ path: String) -> URL? {
        if path.hasPrefix("http") { return URL(string: path) }
        return URL(string: path, relativeTo: site)?.absoluteURL
    }

    static func isoString(_ d: Date) -> String { Fmt.iso.string(from: d) }
    static func parseDate(_ s: String) -> Date? { Fmt.iso.date(from: s) ?? Fmt.isoFrac.date(from: s) }

    struct Info {
        var id: String, url: String, thumb: String
        var width: Int?, height: Int?, bytes: Int
        var takenAt: Date?, takenLocal: String?
        var lat: Double?, lon: Double?, alt: Double?
    }

    private static func token() async throws -> String {
        guard let user = Auth.auth().currentUser else { throw failure("Sign in to add photos.") }
        return try await user.getIDToken()
    }

    static func failure(_ text: String, code: Int = 0) -> NSError {
        NSError(domain: "AeroGPS.photos", code: code, userInfo: [NSLocalizedDescriptionKey: text])
    }

    private static func send(_ request: URLRequest) async throws -> [String: Any] {
        let data: Data, response: URLResponse
        do { (data, response) = try await URLSession.shared.data(for: request) }
        catch { throw failure("The photo service can't be reached. Check your connection.", code: -1) }
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
        guard status == 200 else {
            throw failure(json["detail"] as? String ?? "The photo service answered with an error (\(status)).", code: status)
        }
        return json
    }

    /// Uploads one image file; the server strips its metadata and returns where and when it was taken.
    static func upload(_ data: Data, filename: String) async throws -> Info {
        let boundary = "AeroGPS-\(UUID().uuidString)"
        var body = Data()
        body.append("--\(boundary)\r\nContent-Disposition: form-data; name=\"file\"; filename=\"\(filename)\"\r\n".data(using: .utf8)!)
        body.append("Content-Type: application/octet-stream\r\n\r\n".data(using: .utf8)!)
        body.append(data)
        body.append("\r\n--\(boundary)--\r\n".data(using: .utf8)!)
        var r = URLRequest(url: site.appendingPathComponent("api/photos"), timeoutInterval: 120)
        r.httpMethod = "POST"
        r.setValue("multipart/form-data; boundary=\(boundary)", forHTTPHeaderField: "Content-Type")
        r.setValue("Bearer \(try await token())", forHTTPHeaderField: "Authorization")
        r.httpBody = body
        let j = try await send(r)
        guard let id = j["id"] as? String, let url = j["url"] as? String, let thumb = j["thumb"] as? String else {
            throw failure("The photo service sent an unexpected answer.")
        }
        func num(_ k: String) -> Double? { (j[k] as? NSNumber)?.doubleValue }
        return Info(id: id, url: url, thumb: thumb,
                    width: (j["width"] as? NSNumber)?.intValue, height: (j["height"] as? NSNumber)?.intValue,
                    bytes: (j["bytes"] as? NSNumber)?.intValue ?? data.count,
                    takenAt: (j["takenAt"] as? String).flatMap(parseDate), takenLocal: j["takenLocal"] as? String,
                    lat: num("lat"), lon: num("lon"), alt: num("alt"))
    }

    /// Deletes image files on the server (only the signed-in user's own photos are deleted).
    static func deleteFiles(_ ids: [String]) async throws {
        guard !ids.isEmpty else { return }
        var r = URLRequest(url: site.appendingPathComponent("api/photos/delete"), timeoutInterval: 30)
        r.httpMethod = "POST"
        r.setValue("application/json", forHTTPHeaderField: "Content-Type")
        r.setValue("Bearer \(try await token())", forHTTPHeaderField: "Authorization")
        r.httpBody = try JSONSerialization.data(withJSONObject: ["ids": ids])
        _ = try await send(r)
    }

    /// Deletes every photo of a trip: the files on the server and the records in Firestore.
    static func deleteAll(uid: String, tripID: String) async throws {
        let ref = Firestore.firestore().collection("users").document(uid).collection("trips").document(tripID).collection("photos")
        let docs = try await ref.getDocuments(source: .server).documents
        guard !docs.isEmpty else { return }
        try await deleteFiles(docs.map(\.documentID))
        for d in docs { try await d.reference.delete() }
    }
}

/// Photos of trips: loads them, uploads new ones (with an offline queue), edits captions and deletes.
@MainActor
final class PhotoStore: ObservableObject {
    @Published private(set) var photos: [UUID: [TripPhoto]] = [:]
    @Published private(set) var pending: [PendingPhoto] = []
    @Published private(set) var uploadingID: UUID?
    @Published private(set) var loading: Set<UUID> = []
    @Published var lastError: String?

    private(set) var uid: String?
    private weak var store: TripStore?
    private var running = false
    private let monitor = NWPathMonitor()
    private var db: Firestore { Firestore.firestore() }

    private static let dir: URL = {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        let d = base.appendingPathComponent("PendingPhotos", isDirectory: true)
        try? FileManager.default.createDirectory(at: d, withIntermediateDirectories: true)
        return d
    }()
    private static var queueURL: URL { dir.appendingPathComponent("queue.json") }

    init() {
        if let data = try? Data(contentsOf: Self.queueURL),
           let list = try? JSONDecoder().decode([PendingPhoto].self, from: data) {
            pending = list.filter { FileManager.default.fileExists(atPath: Self.dir.appendingPathComponent($0.file).path) }
        }
        monitor.pathUpdateHandler = { [weak self] path in
            guard path.status == .satisfied else { return }
            Task { @MainActor in self?.uploadPending() }
        }
        monitor.start(queue: DispatchQueue(label: "AeroGPS.photos.network"))
    }

    func attach(_ store: TripStore) { self.store = store }

    func setUser(_ uid: String?) {
        guard uid != self.uid else { return }
        self.uid = uid
        photos = [:]
        lastError = nil
        uploadPending()
    }

    /// Photos of a trip, in the order they were taken.
    func list(_ tripID: UUID) -> [TripPhoto] { photos[tripID] ?? [] }
    func pendingList(_ tripID: UUID) -> [PendingPhoto] { pending.filter { $0.tripID == tripID && $0.uid == uid } }
    func localImage(_ p: PendingPhoto) -> UIImage? { UIImage(contentsOfFile: Self.dir.appendingPathComponent(p.file).path) }

    private func ref(_ tripID: UUID) -> CollectionReference? {
        guard let uid else { return nil }
        return db.collection("users").document(uid).collection("trips").document(tripID.uuidString).collection("photos")
    }

    func load(_ tripID: UUID) async {
        guard let ref = ref(tripID) else { return }
        loading.insert(tripID)
        defer { loading.remove(tripID) }
        do {
            let snap = try await ref.getDocuments()
            photos[tripID] = snap.documents.compactMap { TripPhoto(id: $0.documentID, $0.data()) }.sorted { $0.sortDate < $1.sortDate }
        } catch {
            lastError = "Couldn't load the photos: \(error.localizedDescription)"
        }
    }

    // MARK: - Adding

    /// A photo just taken with the camera: we know the time and (while recording) the GPS position.
    func addCamera(_ image: UIImage, to tripID: UUID, location: CLLocation?) {
        let img = image.resized(maxSide: 3000)
        guard let data = img.jpegData(compressionQuality: 0.9) else { return }
        var fix: CLLocation?
        if let l = location, l.horizontalAccuracy >= 0, abs(l.timestamp.timeIntervalSinceNow) < 120 { fix = l }
        enqueue(data, ext: "jpg", tripID: tripID, takenAt: Date(), location: fix)
    }

    /// A photo from the library, as its original file (the server reads its time and GPS from the metadata).
    func addFile(_ data: Data, to tripID: UUID) {
        var data = data, ext = "heic"
        if data.count > PhotoAPI.maxUpload, let img = UIImage(data: data)?.resized(maxSide: 3000),
           let jpg = img.jpegData(compressionQuality: 0.88) {
            data = jpg; ext = "jpg"       // very large originals: re-encoded (their metadata is lost)
        }
        enqueue(data, ext: ext, tripID: tripID, takenAt: nil, location: nil)
    }

    private func enqueue(_ data: Data, ext: String, tripID: UUID, takenAt: Date?, location: CLLocation?) {
        guard let uid else { lastError = "Sign in to add photos."; return }
        let id = UUID()
        let file = "\(id.uuidString).\(ext)"
        do { try data.write(to: Self.dir.appendingPathComponent(file), options: .atomic) }
        catch { lastError = "Couldn't save the photo: \(error.localizedDescription)"; return }
        let alt: Double? = location.flatMap { $0.verticalAccuracy >= 0 ? $0.altitude : nil }
        pending.append(PendingPhoto(id: id, uid: uid, tripID: tripID, file: file, takenAt: takenAt,
                                    lat: location?.coordinate.latitude, lon: location?.coordinate.longitude,
                                    alt: alt, added: Date()))
        saveQueue()
        uploadPending()
    }

    private func saveQueue() {
        if let data = try? JSONEncoder().encode(pending) { try? data.write(to: Self.queueURL, options: .atomic) }
    }

    private func drop(_ p: PendingPhoto) {
        try? FileManager.default.removeItem(at: Self.dir.appendingPathComponent(p.file))
        pending.removeAll { $0.id == p.id }
        saveQueue()
    }

    /// Uploads waiting photos of the signed-in user, one at a time. Stops at the first network error
    /// (tried again when the connection comes back, the app becomes active or a photo is added).
    func uploadPending() {
        guard !running, let uid, let store else { return }
        running = true
        Task {
            defer { running = false; uploadingID = nil }
            while let p = pending.first(where: { $0.uid == uid && $0.uid == self.uid }) {
                guard let trip = store.trips.first(where: { $0.id == p.tripID }) else { drop(p); continue }   // trip deleted
                guard let data = try? Data(contentsOf: Self.dir.appendingPathComponent(p.file)) else { drop(p); continue }
                uploadingID = p.id
                do {
                    let info = try await PhotoAPI.upload(data, filename: p.file)
                    let points = await store.points(for: trip)
                    let photo = Self.place(info, pending: p, trip: trip, points: points)
                    try await db.collection("users").document(uid).collection("trips").document(trip.id.uuidString)
                        .collection("photos").document(info.id).setData(photo.record)
                    var list = photos[trip.id] ?? []
                    list.append(photo)
                    photos[trip.id] = list.sorted { $0.sortDate < $1.sortDate }
                    drop(p)
                    lastError = nil
                } catch {
                    let code = (error as NSError).code
                    if code == 415 || code == 413 { drop(p) }             // never going to work: not a photo / too big
                    lastError = error.localizedDescription
                    if code != 415 && code != 413 { break }
                }
            }
        }
    }

    // MARK: - Where a photo belongs (same rules as the website)

    static func place(_ info: PhotoAPI.Info, pending p: PendingPhoto, trip: Trip, points: [TripPoint]) -> TripPhoto {
        var d: [String: Any] = ["url": info.url, "thumb": info.thumb, "caption": "", "created": PhotoAPI.isoString(Date()),
                                "bytes": info.bytes]
        if let w = info.width { d["width"] = w }
        if let h = info.height { d["height"] = h }
        var photo = TripPhoto(id: info.id, d)!

        // Position: our own GPS fix (camera), else the photo's GPS, else its time on the track.
        let lat = p.lat ?? info.lat, lon = p.lon ?? info.lon
        // Time: our clock (camera), else the photo's UTC time, else its local time read where it was taken.
        var when = p.takenAt ?? info.takenAt
        if when == nil, let local = info.takenLocal {
            var zone: TimeZone?
            if let lat, let lon { zone = Airports.shared.nearest(lat: lat, lon: lon, maxKm: 400)?.tz }
            when = localDate(local, in: zone ?? tripZone(trip, points))
        }
        photo.takenAt = when
        if let lat, let lon {
            photo.lat = lat; photo.lon = lon
            photo.alt = p.lat != nil ? p.alt : info.alt
            photo.placed = "gps"
        } else if let when, let pos = position(at: when, in: points) {
            photo.lat = pos.lat; photo.lon = pos.lon; photo.alt = pos.alt
            photo.placed = "track"
        }
        return photo
    }

    private static func tripZone(_ trip: Trip, _ points: [TripPoint]) -> TimeZone {
        if let tz = trip.fromAirport?.tz { return tz }
        if let p = points.first(where: \.hasGoodPosition),
           let tz = Airports.shared.nearest(lat: p.lat, lon: p.lon, maxKm: 400)?.tz { return tz }
        return .current
    }

    private static func localDate(_ s: String, in zone: TimeZone) -> Date? {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.dateFormat = "yyyy-MM-dd'T'HH:mm:ss"
        f.timeZone = zone
        return f.date(from: String(s.prefix(19)))
    }

    /// Position on the track at a time, or nil when the trip wasn't recording then.
    static func position(at date: Date, in points: [TripPoint]) -> (lat: Double, lon: Double, alt: Double?)? {
        let pts = points.filter(\.hasGoodPosition)
        guard let first = pts.first, let last = pts.last else { return nil }
        let t = date.timeIntervalSince1970
        guard t >= first.t - 300, t <= last.t + 300 else { return nil }
        var lo = 0, hi = pts.count - 1
        while lo < hi { let m = (lo + hi) / 2; if pts[m].t < t { lo = m + 1 } else { hi = m } }
        let b = pts[lo], a = pts[max(0, lo - 1)]
        if abs(b.t - t) > 600 && abs(a.t - t) > 600 { return nil }     // GPS was off around then
        let span = b.t - a.t
        let f = span > 0 ? min(1, max(0, (t - a.t) / span)) : 0
        let alt: Double? = a.vAcc >= 0 ? Double(a.alt) + Double(b.alt - a.alt) * f : nil
        return (a.lat + (b.lat - a.lat) * f, a.lon + (b.lon - a.lon) * f, alt)
    }

    // MARK: - Editing

    func setCaption(_ photo: TripPhoto, in tripID: UUID, to text: String) async {
        guard let ref = ref(tripID) else { return }
        var p = photo
        p.caption = String(text.trimmingCharacters(in: .whitespacesAndNewlines).prefix(300))
        guard p.caption != photo.caption else { return }
        do {
            try await ref.document(p.id).setData(p.record)
            if let i = photos[tripID]?.firstIndex(where: { $0.id == p.id }) { photos[tripID]?[i] = p }
        } catch {
            lastError = "Couldn't save the caption: \(error.localizedDescription)"
        }
    }

    func delete(_ photo: TripPhoto, in tripID: UUID) async -> Bool {
        guard let ref = ref(tripID) else { return false }
        do {
            try await PhotoAPI.deleteFiles([photo.id])
            try await ref.document(photo.id).delete()
            photos[tripID]?.removeAll { $0.id == photo.id }
            return true
        } catch {
            lastError = error.localizedDescription
            return false
        }
    }

    func cancel(_ p: PendingPhoto) { drop(p) }
}

extension UIImage {
    /// Scaled down so the longest side is at most `maxSide` pixels (upright).
    func resized(maxSide: CGFloat) -> UIImage {
        let w = size.width * scale, h = size.height * scale
        let k = min(1, maxSide / max(w, h))
        if k >= 1 && imageOrientation == .up { return self }
        let target = CGSize(width: (w * k).rounded(), height: (h * k).rounded())
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        return UIGraphicsImageRenderer(size: target, format: format).image { _ in draw(in: CGRect(origin: .zero, size: target)) }
    }
}
