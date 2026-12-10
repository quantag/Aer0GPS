import Foundation
import Network
import CoreLocation
import UIKit
import AVFoundation
import FirebaseAuth
import FirebaseFirestore

/// Where a photo record is stored: under a trip, or under a journey (taken between its trips).
enum PhotoOwner: Hashable {
    case trip(UUID)
    case journey(String)

    func collection(_ uid: String) -> CollectionReference {
        let user = Firestore.firestore().collection("users").document(uid)
        switch self {
        case .trip(let id): return user.collection("trips").document(id.uuidString).collection("photos")
        case .journey(let id): return user.collection("journeys").document(id).collection("photos")
        }
    }
}

/// A photo or short video, as stored in Firestore (same record as the website writes, see website/js/photos.js):
///   {url, thumb, width, height, takenAt, lat, lon, alt, placed: "gps"|"track"|null, caption, created, bytes}
///   videos also {kind: "video", video: <mp4 url>, duration}; url / thumb are then the poster frame.
///   journey photos may have `after`: the trip id they follow ("" = before the first trip), set when moved.
/// The files live on our server (aerogps.site/photos/…), not in Firebase.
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
    var kind: String?
    var video: String?
    var duration: Double?
    var after: String?

    var fullURL: URL? { PhotoAPI.absolute(url) }
    var thumbURL: URL? { PhotoAPI.absolute(thumb) }
    var videoURL: URL? { video.flatMap(PhotoAPI.absolute) }
    var isVideo: Bool { kind == "video" && video != nil }
    var hasPosition: Bool { lat != nil && lon != nil }
    var mercator: SIMD2<Double>? {
        guard let lat, let lon else { return nil }
        return Mercator.project(CLLocationCoordinate2D(latitude: lat, longitude: lon))
    }
    var sortDate: Date { takenAt ?? created }
    var lengthText: String {
        let s = Int((duration ?? 0).rounded())
        return String(format: "%d:%02d", s / 60, s % 60)
    }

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
        kind = d["kind"] as? String
        video = d["video"] as? String
        duration = (d["duration"] as? NSNumber)?.doubleValue
        after = d["after"] as? String
    }

    var record: [String: Any] {
        func v(_ x: Any?) -> Any { x ?? NSNull() }
        var r: [String: Any] = ["url": url, "thumb": thumb, "width": v(width), "height": v(height),
                                "takenAt": v(takenAt.map(PhotoAPI.isoString)), "lat": v(lat), "lon": v(lon), "alt": v(alt),
                                "placed": v(placed), "caption": caption, "created": PhotoAPI.isoString(created), "bytes": bytes]
        if let kind { r["kind"] = kind }
        if let video { r["video"] = video }
        if let duration { r["duration"] = duration }
        if let after { r["after"] = after }
        return r
    }
}

/// A photo or video waiting to be uploaded (taken offline, e.g. in flight). The file is kept in
/// Application Support/PendingPhotos until the upload succeeds.
struct PendingPhoto: Codable, Identifiable, Hashable {
    let id: UUID
    let uid: String
    /// Added to a trip…
    var tripID: UUID?
    /// …or to a journey: placed on the trip it was taken on, else between the trips.
    var journeyID: String?
    let file: String
    var video: Bool?
    /// What the app knows itself (taken with the camera here): when and where.
    var takenAt: Date?
    var lat: Double?
    var lon: Double?
    var alt: Double?
    var added: Date

    var isVideo: Bool { video == true }
    var poster: String { "\(id.uuidString)_poster.jpg" }
}

/// Calls to the photo service on aerogps.site (server/photos.py, server/videos.py).
enum PhotoAPI {
    static let site = URL(string: "https://aerogps.site")!
    static let maxPhoto = 28 * 1024 * 1024
    static let maxVideo = 200 * 1024 * 1024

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
        var kind: String?, video: String?, duration: Double?
    }

    private static func token() async throws -> String {
        guard let user = Auth.auth().currentUser else { throw failure("Sign in to add photos.") }
        return try await user.getIDToken()
    }

    static func failure(_ text: String, code: Int = 0) -> NSError {
        NSError(domain: "AeroGPS.photos", code: code, userInfo: [NSLocalizedDescriptionKey: text])
    }

    private static func check(_ data: Data, _ response: URLResponse) throws -> [String: Any] {
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
        guard status == 200 else {
            throw failure(json["detail"] as? String ?? "The photo service answered with an error (\(status)).", code: status)
        }
        return json
    }

    private static func send(_ request: URLRequest) async throws -> [String: Any] {
        let data: Data, response: URLResponse
        do { (data, response) = try await URLSession.shared.data(for: request) }
        catch { throw failure("The photo service can't be reached. Check your connection.", code: -1) }
        return try check(data, response)
    }

    /// Uploads one photo or video file (streamed from disk). The server strips its metadata and
    /// returns where and when it was taken; videos are converted, which can take a minute.
    static func upload(file: URL) async throws -> Info {
        let boundary = "AeroGPS-\(UUID().uuidString)"
        let body = FileManager.default.temporaryDirectory.appendingPathComponent("upload-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: body) }
        FileManager.default.createFile(atPath: body.path, contents: nil)
        let out = try FileHandle(forWritingTo: body)
        out.write("--\(boundary)\r\nContent-Disposition: form-data; name=\"file\"; filename=\"\(file.lastPathComponent)\"\r\nContent-Type: application/octet-stream\r\n\r\n".data(using: .utf8)!)
        let input = try FileHandle(forReadingFrom: file)
        while let chunk = try input.read(upToCount: 1 << 20), !chunk.isEmpty { out.write(chunk) }
        try input.close()
        out.write("\r\n--\(boundary)--\r\n".data(using: .utf8)!)
        try out.close()

        var r = URLRequest(url: site.appendingPathComponent("api/photos"), timeoutInterval: 300)
        r.httpMethod = "POST"
        r.setValue("multipart/form-data; boundary=\(boundary)", forHTTPHeaderField: "Content-Type")
        r.setValue("Bearer \(try await token())", forHTTPHeaderField: "Authorization")
        let data: Data, response: URLResponse
        do { (data, response) = try await URLSession.shared.upload(for: r, fromFile: body) }
        catch { throw failure("The photo service can't be reached. Check your connection.", code: -1) }
        let j = try check(data, response)
        guard let id = j["id"] as? String, let url = j["url"] as? String, let thumb = j["thumb"] as? String else {
            throw failure("The photo service sent an unexpected answer.")
        }
        func num(_ k: String) -> Double? { (j[k] as? NSNumber)?.doubleValue }
        return Info(id: id, url: url, thumb: thumb,
                    width: (j["width"] as? NSNumber)?.intValue, height: (j["height"] as? NSNumber)?.intValue,
                    bytes: (j["bytes"] as? NSNumber)?.intValue ?? 0,
                    takenAt: (j["takenAt"] as? String).flatMap(parseDate), takenLocal: j["takenLocal"] as? String,
                    lat: num("lat"), lon: num("lon"), alt: num("alt"),
                    kind: j["kind"] as? String, video: j["video"] as? String, duration: num("duration"))
    }

    /// Deletes files on the server (only the signed-in user's own are deleted).
    static func deleteFiles(_ ids: [String]) async throws {
        guard !ids.isEmpty else { return }
        var r = URLRequest(url: site.appendingPathComponent("api/photos/delete"), timeoutInterval: 30)
        r.httpMethod = "POST"
        r.setValue("application/json", forHTTPHeaderField: "Content-Type")
        r.setValue("Bearer \(try await token())", forHTTPHeaderField: "Authorization")
        r.httpBody = try JSONSerialization.data(withJSONObject: ["ids": ids])
        _ = try await send(r)
    }

    /// Deletes every photo of a trip or journey: the files on the server and the records in Firestore.
    static func deleteAll(uid: String, owner: PhotoOwner) async throws {
        let docs = try await owner.collection(uid).getDocuments(source: .server).documents
        guard !docs.isEmpty else { return }
        try await deleteFiles(docs.map(\.documentID))
        for d in docs { try await d.reference.delete() }
    }

    static func deleteAll(uid: String, tripID: String) async throws {
        guard let id = UUID(uuidString: tripID) else { return }
        try await deleteAll(uid: uid, owner: .trip(id))
    }
}

/// Photos and videos of trips and journeys: loads them, uploads new ones (with an offline queue),
/// edits captions, moves and deletes.
@MainActor
final class PhotoStore: ObservableObject {
    @Published private(set) var photos: [PhotoOwner: [TripPhoto]] = [:]
    @Published private(set) var pending: [PendingPhoto] = []
    @Published private(set) var uploadingID: UUID?
    @Published private(set) var loading: Set<PhotoOwner> = []
    @Published var lastError: String?
    /// Every trip's and journey's photos have been loaded at least once (Photos tab, Profile counts).
    @Published private(set) var loadedAll = false
    /// After a journey upload: where the last one went.
    @Published var journeyResult: String?

    private(set) var uid: String?
    private weak var store: TripStore?
    private weak var journeys: JourneyStore?
    private var running = false
    private let monitor = NWPathMonitor()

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

    func attach(_ store: TripStore, journeys: JourneyStore) {
        self.store = store
        self.journeys = journeys
    }

    func setUser(_ uid: String?) {
        guard uid != self.uid else { return }
        self.uid = uid
        photos = [:]
        loadedAll = false
        lastError = nil
        uploadPending()
    }

    /// Photos of a trip or journey, in the order they were taken.
    func list(_ owner: PhotoOwner) -> [TripPhoto] { photos[owner] ?? [] }
    func list(_ tripID: UUID) -> [TripPhoto] { list(.trip(tripID)) }
    func pendingList(_ owner: PhotoOwner) -> [PendingPhoto] {
        pending.filter { p in
            guard p.uid == uid else { return false }
            switch owner {
            case .trip(let id): return p.tripID == id
            case .journey(let id): return p.journeyID == id
            }
        }
    }
    func localImage(_ p: PendingPhoto) -> UIImage? {
        UIImage(contentsOfFile: Self.dir.appendingPathComponent(p.isVideo ? p.poster : p.file).path)
    }

    func load(_ owner: PhotoOwner) async {
        guard let uid else { return }
        loading.insert(owner)
        defer { loading.remove(owner) }
        do {
            let snap = try await owner.collection(uid).getDocuments()
            photos[owner] = snap.documents.compactMap { TripPhoto(id: $0.documentID, $0.data()) }.sorted { $0.sortDate < $1.sortDate }
        } catch {
            lastError = "Couldn't load the photos: \(error.localizedDescription)"
        }
    }

    /// Photos of every trip and journey (Photos tab).
    func loadAll() async {
        guard uid != nil else { return }
        let owners = (store?.trips.filter { !$0.isRecording }.map { PhotoOwner.trip($0.id) } ?? [])
                   + (journeys?.journeys.map { PhotoOwner.journey($0.id) } ?? [])
        await withTaskGroup(of: Void.self) { group in
            for o in owners { group.addTask { await self.load(o) } }
        }
        loadedAll = true
    }

    /// "120 · 8 videos"
    var totalText: String {
        let all = photos.values.flatMap { $0 }
        let videos = all.filter(\.isVideo).count
        return videos > 0 ? "\(all.count) · \(videos) video\(videos == 1 ? "" : "s")" : "\(all.count)"
    }

    // MARK: - Adding

    /// A photo just taken with the camera: we know the time and (while recording) the GPS position.
    func addCamera(_ image: UIImage, to owner: PhotoOwner, location: CLLocation?) {
        guard let data = image.resized(maxSide: 3000).jpegData(compressionQuality: 0.9) else { return }
        let id = UUID()
        guard save(data, as: "\(id.uuidString).jpg") else { return }
        enqueue(id, file: "\(id.uuidString).jpg", video: false, owner: owner, takenAt: Date(), location: fresh(location))
    }

    /// A video just filmed with the camera (the file is moved into the queue).
    func addCameraVideo(_ url: URL, to owner: PhotoOwner, location: CLLocation?) {
        addVideoFile(url, to: owner, takenAt: Date(), location: fresh(location))
    }

    /// A photo from the library, as its original file (the server reads its time and GPS from the metadata).
    func addFile(_ data: Data, to owner: PhotoOwner) {
        var data = data, ext = "heic"
        if data.count > PhotoAPI.maxPhoto, let img = UIImage(data: data)?.resized(maxSide: 3000),
           let jpg = img.jpegData(compressionQuality: 0.88) {
            data = jpg; ext = "jpg"       // very large originals: re-encoded (their metadata is lost)
        }
        let id = UUID()
        guard save(data, as: "\(id.uuidString).\(ext)") else { return }
        enqueue(id, file: "\(id.uuidString).\(ext)", video: false, owner: owner, takenAt: nil, location: nil)
    }

    /// A video file (from the library or the camera), moved into the queue.
    func addVideoFile(_ url: URL, to owner: PhotoOwner, takenAt: Date? = nil, location: CLLocation? = nil) {
        let size = (try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
        if size > PhotoAPI.maxVideo {
            lastError = "This video is larger than 200 MB. Trim it in Photos first (AeroGPS keeps up to 60 seconds)."
            try? FileManager.default.removeItem(at: url)
            return
        }
        let id = UUID()
        let ext = url.pathExtension.isEmpty ? "mov" : url.pathExtension.lowercased()
        let file = "\(id.uuidString).\(ext)"
        let dst = Self.dir.appendingPathComponent(file)
        do {
            try FileManager.default.moveItem(at: url, to: dst)
        } catch {
            do { try FileManager.default.copyItem(at: url, to: dst) }
            catch { lastError = "Couldn't save the video: \(error.localizedDescription)"; return }
        }
        // A still frame, to show the video in the queue.
        let gen = AVAssetImageGenerator(asset: AVURLAsset(url: dst))
        gen.appliesPreferredTrackTransform = true
        gen.maximumSize = CGSize(width: 400, height: 400)
        if let cg = try? gen.copyCGImage(at: CMTime(seconds: 0.3, preferredTimescale: 600), actualTime: nil),
           let jpg = UIImage(cgImage: cg).jpegData(compressionQuality: 0.8) {
            try? jpg.write(to: Self.dir.appendingPathComponent("\(id.uuidString)_poster.jpg"))
        }
        enqueue(id, file: file, video: true, owner: owner, takenAt: takenAt, location: location)
    }

    private func fresh(_ l: CLLocation?) -> CLLocation? {
        guard let l, l.horizontalAccuracy >= 0, abs(l.timestamp.timeIntervalSinceNow) < 120 else { return nil }
        return l
    }

    private func save(_ data: Data, as file: String) -> Bool {
        do { try data.write(to: Self.dir.appendingPathComponent(file), options: .atomic); return true }
        catch { lastError = "Couldn't save the photo: \(error.localizedDescription)"; return false }
    }

    private func enqueue(_ id: UUID, file: String, video: Bool, owner: PhotoOwner, takenAt: Date?, location: CLLocation?) {
        guard let uid else { lastError = "Sign in to add photos."; return }
        var p = PendingPhoto(id: id, uid: uid, tripID: nil, journeyID: nil, file: file, video: video ? true : nil,
                             takenAt: takenAt, lat: location?.coordinate.latitude, lon: location?.coordinate.longitude,
                             alt: location.flatMap { $0.verticalAccuracy >= 0 ? $0.altitude : nil }, added: Date())
        switch owner {
        case .trip(let t): p.tripID = t
        case .journey(let j): p.journeyID = j
        }
        pending.append(p)
        saveQueue()
        uploadPending()
    }

    private func saveQueue() {
        if let data = try? JSONEncoder().encode(pending) { try? data.write(to: Self.queueURL, options: .atomic) }
    }

    private func drop(_ p: PendingPhoto) {
        try? FileManager.default.removeItem(at: Self.dir.appendingPathComponent(p.file))
        try? FileManager.default.removeItem(at: Self.dir.appendingPathComponent(p.poster))
        pending.removeAll { $0.id == p.id }
        saveQueue()
    }

    func cancel(_ p: PendingPhoto) { drop(p) }

    /// Uploads waiting photos and videos of the signed-in user, one at a time. Stops at the first network
    /// error (tried again when the connection comes back, the app becomes active or something is added).
    func uploadPending() {
        guard !running, let uid, let store else { return }
        running = true
        Task {
            defer { running = false; uploadingID = nil }
            var skip = Set<UUID>()                                 // journeys not loaded yet: later
            while let p = pending.first(where: { $0.uid == uid && $0.uid == self.uid && !skip.contains($0.id) }) {
                let file = Self.dir.appendingPathComponent(p.file)
                guard FileManager.default.fileExists(atPath: file.path) else { drop(p); continue }
                // Still wanted? (the trip or journey may have been deleted meanwhile)
                var journeyTrips: [Trip] = []
                if let t = p.tripID {
                    guard store.trips.contains(where: { $0.id == t }) else { drop(p); continue }
                } else if let j = p.journeyID {
                    if let journeys, let journey = journeys.journey(j) {
                        journeyTrips = journeys.trips(of: journey)
                    } else {
                        if journeys?.loaded == true { drop(p) } else { skip.insert(p.id) }
                        continue
                    }
                } else { drop(p); continue }
                uploadingID = p.id
                do {
                    let info = try await PhotoAPI.upload(file: file)
                    let (owner, photo) = await place(info, pending: p, journeyTrips: journeyTrips)
                    try await owner.collection(uid).document(info.id).setData(photo.record)
                    var list = photos[owner] ?? []
                    list.append(photo)
                    photos[owner] = list.sorted { $0.sortDate < $1.sortDate }
                    if p.journeyID != nil {
                        if case .trip = owner { journeyResult = "Added to the trip it was taken on." }
                        else { journeyResult = "Shown between the trips, where it was taken." }
                    }
                    drop(p)
                    lastError = nil
                } catch {
                    let code = (error as NSError).code
                    let hopeless = code == 415 || code == 413
                    if hopeless { drop(p) }                       // not a photo / video, or too big
                    lastError = error.localizedDescription
                    if !hopeless { break }
                }
            }
        }
    }

    // MARK: - Where a photo belongs (same rules as the website)

    private func place(_ info: PhotoAPI.Info, pending p: PendingPhoto, journeyTrips: [Trip]) async -> (PhotoOwner, TripPhoto) {
        guard let store else {
            return (p.tripID.map { PhotoOwner.trip($0) } ?? PhotoOwner.journey(p.journeyID ?? ""), Self.record(info, p, when: p.takenAt ?? info.takenAt, points: []))
        }
        if let t = p.tripID, let trip = store.trips.first(where: { $0.id == t }) {
            let points = await store.points(for: trip)
            return (.trip(t), Self.record(info, p, when: Self.timeOf(info, p, zone: Self.tripZone(trip, points)), points: points))
        }
        // Journey: the trip it was taken on (±10 min), else between the trips.
        let slack: TimeInterval = 600
        for trip in journeyTrips {
            let points = await store.points(for: trip)
            if let w = Self.timeOf(info, p, zone: Self.tripZone(trip, points)),
               w >= trip.date.addingTimeInterval(-slack), w <= (trip.stats.lastFix ?? trip.date).addingTimeInterval(slack) {
                return (.trip(trip.id), Self.record(info, p, when: w, points: points))
            }
        }
        var when: Date?
        for trip in journeyTrips.reversed() where when == nil {        // local time read where the previous trip ended
            let points = await store.points(for: trip)
            if let w = Self.timeOf(info, p, zone: Self.arrivalZone(trip, points)), w >= (trip.stats.lastFix ?? trip.date) { when = w }
        }
        if when == nil, let first = journeyTrips.first {
            let points = await store.points(for: first)
            when = Self.timeOf(info, p, zone: Self.tripZone(first, points))
        }
        return (.journey(p.journeyID ?? ""), Self.record(info, p, when: when, points: []))
    }

    private static func timeOf(_ info: PhotoAPI.Info, _ p: PendingPhoto, zone: TimeZone) -> Date? {
        if let t = p.takenAt ?? info.takenAt { return t }
        guard let local = info.takenLocal else { return nil }
        var z = zone
        if let lat = p.lat ?? info.lat, let lon = p.lon ?? info.lon,
           let tz = Airports.shared.nearest(lat: lat, lon: lon, maxKm: 400)?.tz { z = tz }
        return localDate(local, in: z)
    }

    private static func record(_ info: PhotoAPI.Info, _ p: PendingPhoto, when: Date?, points: [TripPoint]) -> TripPhoto {
        var d: [String: Any] = ["url": info.url, "thumb": info.thumb, "caption": "", "created": PhotoAPI.isoString(Date()),
                                "bytes": info.bytes]
        if let w = info.width { d["width"] = w }
        if let h = info.height { d["height"] = h }
        if info.kind == "video", let v = info.video {
            d["kind"] = "video"
            d["video"] = v
            if let dur = info.duration { d["duration"] = dur }
        }
        var photo = TripPhoto(id: info.id, d)!
        photo.takenAt = when
        // Position: our own GPS fix (camera), else the photo's GPS, else its time on the track.
        if let lat = p.lat ?? info.lat, let lon = p.lon ?? info.lon {
            photo.lat = lat; photo.lon = lon
            photo.alt = p.lat != nil ? p.alt : info.alt
            photo.placed = "gps"
        } else if let when, let pos = position(at: when, in: points) {
            photo.lat = pos.lat; photo.lon = pos.lon; photo.alt = pos.alt
            photo.placed = "track"
        }
        return photo
    }

    static func tripZone(_ trip: Trip, _ points: [TripPoint]) -> TimeZone {
        if let tz = trip.fromAirport?.tz { return tz }
        if let p = points.first(where: \.hasGoodPosition),
           let tz = Airports.shared.nearest(lat: p.lat, lon: p.lon, maxKm: 400)?.tz { return tz }
        return .current
    }

    static func arrivalZone(_ trip: Trip, _ points: [TripPoint]) -> TimeZone {
        if let tz = trip.toAirport?.tz { return tz }
        if let p = points.last(where: \.hasGoodPosition),
           let tz = Airports.shared.nearest(lat: p.lat, lon: p.lon, maxKm: 400)?.tz { return tz }
        return tripZone(trip, points)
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

    private func save(_ p: TripPhoto, in owner: PhotoOwner) async -> Bool {
        guard let uid else { return false }
        do {
            try await owner.collection(uid).document(p.id).setData(p.record)
            if let i = photos[owner]?.firstIndex(where: { $0.id == p.id }) { photos[owner]?[i] = p }
            return true
        } catch {
            lastError = "Couldn't save: \(error.localizedDescription)"
            return false
        }
    }

    func setCaption(_ photo: TripPhoto, in owner: PhotoOwner, to text: String) async {
        var p = photo
        p.caption = String(text.trimmed.prefix(300))
        guard p.caption != photo.caption else { return }
        _ = await save(p, in: owner)
    }

    /// Journey photos: show after this trip ("" = before the first trip).
    func move(_ photo: TripPhoto, in journey: String, after: String) async {
        var p = photo
        p.after = after
        _ = await save(p, in: .journey(journey))
    }

    func delete(_ photo: TripPhoto, in owner: PhotoOwner) async -> Bool {
        guard let uid else { return false }
        do {
            try await PhotoAPI.deleteFiles([photo.id])
            try await owner.collection(uid).document(photo.id).delete()
            photos[owner]?.removeAll { $0.id == photo.id }
            return true
        } catch {
            lastError = error.localizedDescription
            return false
        }
    }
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
