import Foundation
import CoreLocation
import UIKit

/// Saves trips and records the active one.
///
/// On disk (Application Support/Trips/<uuid>/):
///  - trip.json   — details and cached statistics (`Trip`)
///  - points.csv  — one line per fix, appended while recording (see `TripPoint.csvLine`)
///
/// Points are appended every few seconds, so at most a few seconds are lost if the app is killed.
/// A trip that was still recording when the app was killed keeps recording after relaunch.
@MainActor
final class TripStore: ObservableObject {

    /// Newest first.
    @Published private(set) var trips: [Trip] = []
    /// Points of the trip being recorded (kept in memory for live stats and the map).
    @Published private(set) var activePoints: [TripPoint] = []
    @Published var lastError: String?

    /// Called after a finished trip was created or changed on this phone (used by cloud sync).
    var onChange: (@MainActor () -> Void)?
    /// Called after the user deleted a trip on this phone (used by cloud sync).
    var onDelete: (@MainActor (UUID) -> Void)?

    var activeTrip: Trip? { trips.first(where: \.isRecording) }
    /// Latest GPS fix (not published: reading it doesn't make views redraw on every sensor update).
    private(set) var lastFix: CLLocation?

    private let root: URL
    private var pending: [TripPoint] = []
    private var lastFlush = Date()
    private var lastStatsUpdate = Date.distantPast
    private var observers: [NSObjectProtocol] = []

    private let encoder: JSONEncoder = {
        let e = JSONEncoder()
        e.outputFormatting = [.prettyPrinted, .sortedKeys]
        e.dateEncodingStrategy = .iso8601
        return e
    }()
    private let decoder: JSONDecoder = {
        let d = JSONDecoder()
        d.dateDecodingStrategy = .iso8601
        return d
    }()

    init() {
        let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        root = support.appendingPathComponent("Trips", isDirectory: true)
        try? FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        load()

        let nc = NotificationCenter.default
        for name in [UIApplication.didEnterBackgroundNotification, UIApplication.willTerminateNotification] {
            observers.append(nc.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.flush() }
            })
        }
    }

    // MARK: - Paths

    private func dir(_ id: UUID) -> URL { root.appendingPathComponent(id.uuidString, isDirectory: true) }
    private func metaURL(_ id: UUID) -> URL { dir(id).appendingPathComponent("trip.json") }
    private func pointsURL(_ id: UUID) -> URL { dir(id).appendingPathComponent("points.csv") }

    // MARK: - Load / save

    private func load() {
        let fm = FileManager.default
        let dirs = (try? fm.contentsOfDirectory(at: root, includingPropertiesForKeys: nil)) ?? []
        var loaded: [Trip] = []
        for d in dirs {
            guard let data = try? Data(contentsOf: d.appendingPathComponent("trip.json")),
                  let trip = try? decoder.decode(Trip.self, from: data) else { continue }
            loaded.append(trip)
        }
        trips = loaded.sorted { $0.date > $1.date }

        // Only one trip can record; resume it (the app was killed or crashed mid-flight).
        let recording = trips.indices.filter { trips[$0].isRecording }
        for i in recording.dropFirst() {
            trips[i].isRecording = false
            save(trips[i])
        }
        if let i = recording.first {
            activePoints = readPoints(trips[i].id)
        }

        // Trips whose cached statistics predate the current calculation (e.g. no driving stats yet).
        let stale = trips.filter {
            !$0.isRecording && $0.stats.pointCount > 0 && $0.stats.version != TripStats.currentVersion
        }
        if !stale.isEmpty {
            Task { for t in stale { await recomputeStats(t) } }
        }
    }

    /// Recomputes a trip's statistics from its saved points (off the main thread).
    private func recomputeStats(_ trip: Trip) async {
        let pts = await points(for: trip)
        let kind = trip.kind
        let stats = await Task.detached(priority: .utility) { TripStats.compute(pts, kind: kind) }.value
        guard let i = trips.firstIndex(where: { $0.id == trip.id }), !trips[i].isRecording else { return }
        trips[i].stats = stats
        save(trips[i])
    }

    /// Writes trip.json. `touch` marks the trip as changed now (its `updatedAt`), which tells cloud sync
    /// to upload it; changes that came from the cloud are saved with `touch: false`.
    private func save(_ trip: Trip, touch: Bool = true) {
        var t = trip
        if touch {
            t.updatedAt = Date()
            if let i = trips.firstIndex(where: { $0.id == t.id }) { trips[i].updatedAt = t.updatedAt }
        }
        do {
            try FileManager.default.createDirectory(at: dir(t.id), withIntermediateDirectories: true)
            try encoder.encode(t).write(to: metaURL(t.id), options: .atomic)
        } catch {
            lastError = "Could not save trip: \(error.localizedDescription)"
        }
        if touch && !t.isRecording { onChange?() }
    }

    // MARK: - Cloud sync support

    func encodeTrip(_ trip: Trip) throws -> Data { try encoder.encode(trip) }
    func decodeTrip(_ data: Data) throws -> Trip { try decoder.decode(Trip.self, from: data) }

    /// The saved points file as text (one CSV line per fix), read off the main thread.
    func pointsText(_ trip: Trip) async -> String {
        let url = pointsURL(trip.id)
        return await Task.detached(priority: .utility) {
            (try? String(contentsOf: url, encoding: .utf8)) ?? ""
        }.value
    }

    /// Stores a trip that came from the cloud (new, or newer than the local copy), without marking it changed.
    /// `pointsCSV` replaces the points file when given.
    func applyRemote(_ remote: Trip, pointsCSV: String?) {
        if let csv = pointsCSV {
            do {
                try FileManager.default.createDirectory(at: dir(remote.id), withIntermediateDirectories: true)
                try csv.write(to: pointsURL(remote.id), atomically: true, encoding: .utf8)
            } catch {
                lastError = "Could not save downloaded track: \(error.localizedDescription)"
                return
            }
        }
        save(remote, touch: false)
        if let i = trips.firstIndex(where: { $0.id == remote.id }) {
            trips[i] = remote
        } else {
            trips.append(remote)
        }
        sortTrips()
    }

    /// Removes a trip that was deleted on another device (no delete notification back to sync).
    func removeLocal(_ id: UUID) {
        guard let trip = trips.first(where: { $0.id == id }), !trip.isRecording else { return }
        try? FileManager.default.removeItem(at: dir(id))
        trips.removeAll { $0.id == id }
    }

    private func readPoints(_ id: UUID) -> [TripPoint] {
        guard let text = try? String(contentsOf: pointsURL(id), encoding: .utf8) else { return [] }
        return TripPoint.parse(text)
    }

    /// Points of a trip, read off the main thread (the active trip comes from memory).
    func points(for trip: Trip) async -> [TripPoint] {
        if trip.isRecording { return activePoints }
        let url = pointsURL(trip.id)
        return await Task.detached(priority: .userInitiated) {
            guard let text = try? String(contentsOf: url, encoding: .utf8) else { return [TripPoint]() }
            return TripPoint.parse(text)
        }.value
    }

    // MARK: - Recording

    /// Starts a new trip with the given details (all optional; they can be filled in later).
    func startRecording(_ details: Trip = Trip()) {
        if activeTrip != nil { stopRecording() }
        var t = details
        t.id = UUID()
        t.created = Date()
        t.isRecording = true
        t.stats = TripStats()
        t.updatedAt = Date()
        activePoints = []
        pending = []
        lastFlush = Date()
        lastStatsUpdate = .distantPast
        save(t)
        FileManager.default.createFile(atPath: pointsURL(t.id).path, contents: nil)
        trips.insert(t, at: 0)
    }

    func stopRecording() {
        guard let i = trips.firstIndex(where: \.isRecording) else { return }
        flush()
        trips[i].isRecording = false
        trips[i].stats = TripStats.compute(activePoints, kind: trips[i].kind)
        trips[i].autoDetectAirports()
        save(trips[i])
        activePoints = []
        sortTrips()
    }

    /// Called for every CoreLocation fix. Keeps at most one point per second.
    func ingest(_ l: CLLocation) {
        lastFix = l
        guard let i = trips.firstIndex(where: \.isRecording) else { return }
        let now = Date()
        // Skip invalid and cached/stale fixes (iOS replays old fixes after a restart).
        guard l.horizontalAccuracy >= 0, now.timeIntervalSince(l.timestamp) < 10 else { return }
        let p = TripPoint(l)
        if let last = activePoints.last, p.t - last.t < 0.9 { return }
        activePoints.append(p)
        pending.append(p)
        if pending.count >= 30 || now.timeIntervalSince(lastFlush) >= 10 { flush() }
        // Live statistics: every 5 s on screen, every 60 s in the background (saves CPU and battery).
        let statsInterval: TimeInterval = UIApplication.shared.applicationState == .active ? 5 : 60
        if now.timeIntervalSince(lastStatsUpdate) >= statsInterval {
            lastStatsUpdate = now
            trips[i].stats = TripStats.compute(activePoints, kind: trips[i].kind)
            trips[i].autoDetectAirports()
            save(trips[i])
        }
    }

    /// Appends buffered points to the active trip's points.csv.
    func flush() {
        guard !pending.isEmpty, let trip = activeTrip else { return }
        let url = pointsURL(trip.id)
        let data = Data((pending.map(\.csvLine).joined(separator: "\n") + "\n").utf8)
        do {
            if !FileManager.default.fileExists(atPath: url.path) {
                try FileManager.default.createDirectory(at: dir(trip.id), withIntermediateDirectories: true)
                FileManager.default.createFile(atPath: url.path, contents: nil)
            }
            let h = try FileHandle(forWritingTo: url)
            defer { try? h.close() }
            try h.seekToEnd()
            try h.write(contentsOf: data)
            pending.removeAll()
            lastFlush = Date()
        } catch {
            lastError = "Could not write track: \(error.localizedDescription)"
            if pending.count > 3600 { pending.removeFirst(pending.count - 3600) }   // don't grow forever
        }
    }

    // MARK: - Editing

    /// Saves the user-editable fields (statistics stay as recorded).
    func updateDetails(_ edited: Trip) {
        guard let i = trips.firstIndex(where: { $0.id == edited.id }) else { return }
        let old = trips[i]
        var t = old
        t.kind = edited.kind
        t.from = edited.from
        t.to = edited.to
        if old.kind != edited.kind {
            // Airports detected for a flight make no sense for a drive (and vice versa).
            if old.autoFrom && edited.from == old.from { t.from = "" }
            if old.autoTo && edited.to == old.to { t.to = "" }
            t.autoFrom = false
            t.autoTo = false
        } else {
            if edited.from != old.from { t.autoFrom = false }
            if edited.to != old.to { t.autoTo = false }
        }
        t.flightNumber = edited.flightNumber
        t.airline = edited.airline
        t.aircraft = edited.aircraft
        t.seat = edited.seat
        t.vehicle = edited.vehicle
        t.notes = edited.notes
        t.autoDetectAirports()          // e.g. switched to Airplane: fill empty codes from the track
        trips[i] = t
        save(t)
        // Moving time depends on the type (walking counts slower speeds as moving).
        if old.kind.movingSpeed != t.kind.movingSpeed && !t.isRecording {
            Task { await recomputeStats(t) }
        }
    }

    /// Re-reads the track, recomputes statistics and re-detects both airports (replacing typed codes).
    func redetect(_ trip: Trip) async {
        let pts = await points(for: trip)
        guard let i = trips.firstIndex(where: { $0.id == trip.id }) else { return }
        trips[i].stats = TripStats.compute(pts, kind: trips[i].kind)
        trips[i].autoDetectAirports(overwrite: true)
        save(trips[i])
    }

    // MARK: - Notes

    /// Adds the note, or replaces the one with the same id. Notes are kept in time order.
    func saveNote(_ note: TripNote, in tripID: UUID) {
        guard let i = trips.firstIndex(where: { $0.id == tripID }) else { return }
        if let j = trips[i].tripNotes.firstIndex(where: { $0.id == note.id }) {
            trips[i].tripNotes[j] = note
        } else {
            trips[i].tripNotes.append(note)
        }
        trips[i].tripNotes.sort { $0.date < $1.date }
        save(trips[i])
    }

    func deleteNote(_ noteID: UUID, in tripID: UUID) {
        guard let i = trips.firstIndex(where: { $0.id == tripID }) else { return }
        trips[i].tripNotes.removeAll { $0.id == noteID }
        save(trips[i])
    }

    /// A new note at the current position: the latest GPS fix if recent, else the trip's last recorded point.
    func newNote(_ kind: NoteKind, for trip: Trip, location: CLLocation? = nil) -> TripNote {
        let fix = location ?? lastFix
        var n = TripNote()
        n.kind = kind
        if kind != .generic { n.currency = NoteDefaults.currency }
        if kind == .fuel { n.fuelType = NoteDefaults.fuelType }
        guard trip.isRecording else { return n }        // added afterwards: no position
        if let l = fix, l.horizontalAccuracy >= 0, Date().timeIntervalSince(l.timestamp) < 60 {
            n.lat = l.coordinate.latitude
            n.lon = l.coordinate.longitude
            if l.verticalAccuracy >= 0 { n.alt = l.altitude }
        } else if let p = activePoints.last {
            n.lat = p.lat
            n.lon = p.lon
            if p.vAcc >= 0 { n.alt = Double(p.alt) }
        }
        return n
    }

    func delete(_ trip: Trip) {
        if trip.isRecording {
            pending.removeAll()
            activePoints = []
        }
        try? FileManager.default.removeItem(at: dir(trip.id))
        trips.removeAll { $0.id == trip.id }
        onDelete?(trip.id)
    }

    private func sortTrips() {
        trips.sort { $0.date > $1.date }
    }

    // MARK: - Export

    enum ExportKind { case complete, gpx, csv, summary, notes }

    /// Writes export files for one trip to a temporary folder and returns their URLs.
    /// The files are built and written off the main thread (a long trip has tens of thousands of points).
    func exportFiles(_ trip: Trip, kinds: [ExportKind]) async -> [URL] {
        let pts = await points(for: trip)
        let result = await Task.detached(priority: .userInitiated) {
            Self.writeFiles(kinds.map { Self.render(trip, pts, $0) })
        }.value
        return finish(result)
    }

    /// Logbook CSV (one row per trip), one GPX with every track and note, and a notes CSV if there are notes.
    func exportAll() async -> [URL] {
        var all: [(Trip, [TripPoint])] = []
        for t in trips.sorted(by: { $0.date < $1.date }) {
            all.append((t, await points(for: t)))
        }
        let snapshot = trips
        let stamp = Fmt.day.string(from: Date())
        let result = await Task.detached(priority: .userInitiated) { () -> ([URL], String?) in
            var files = [("AeroGPS logbook \(stamp).csv", TripExport.logbookCSV(snapshot)),
                         ("AeroGPS all tracks \(stamp).gpx", TripExport.gpx(all))]
            if snapshot.contains(where: { !$0.tripNotes.isEmpty }) {
                files.append(("AeroGPS notes \(stamp).csv", TripExport.notesCSV(snapshot)))
            }
            return Self.writeFiles(files)
        }.value
        return finish(result)
    }

    /// One complete GPX per trip (track, details, notes) — a full backup of every trip.
    func exportAllComplete() async -> [URL] {
        var urls: [URL] = []
        for t in trips.sorted(by: { $0.date < $1.date }) {
            let pts = await points(for: t)
            let result = await Task.detached(priority: .userInitiated) {
                Self.writeFiles([Self.render(t, pts, .complete)])
            }.value
            urls += finish(result)
        }
        return urls
    }

    private nonisolated static func render(_ trip: Trip, _ pts: [TripPoint], _ kind: ExportKind) -> (String, String) {
        switch kind {
        case .complete: return ("\(trip.fileName) complete.gpx", CompleteGPX.make(trip, points: pts))
        case .gpx:      return ("\(trip.fileName).gpx", TripExport.gpx([(trip, pts)]))
        case .csv:      return ("\(trip.fileName).csv", TripExport.pointsCSV(pts))
        case .summary:  return ("\(trip.fileName).txt", TripExport.summary(trip))
        case .notes:    return ("\(trip.fileName) notes.csv", TripExport.notesCSV([trip]))
        }
    }

    /// Writes (name, text) pairs to the temporary Export folder. Returns the written files and the last error.
    private nonisolated static func writeFiles(_ files: [(String, String)]) -> ([URL], String?) {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("Export", isDirectory: true)
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        var urls: [URL] = []
        var failure: String?
        for (name, text) in files {
            let url = folder.appendingPathComponent(name)
            do {
                try text.write(to: url, atomically: true, encoding: .utf8)
                urls.append(url)
            } catch {
                failure = "Export failed: \(error.localizedDescription)"
            }
        }
        return (urls, failure)
    }

    private func finish(_ result: ([URL], String?)) -> [URL] {
        if let failure = result.1 { lastError = failure }
        return result.0
    }

    // MARK: - Totals

    struct Totals {
        var count = 0
        var travelTime: TimeInterval = 0     // air time for flights, moving time for drives
        var distance: Double = 0
        var maxAltitude: Double?
        var maxSpeed: Double = 0
        var longest: Trip?
        var airports = 0
        var countries = 0
    }

    /// Totals over all trips of one type (every trip when `kind` is nil) in a period.
    func totals(_ kind: TripKind?, period: Period = .all) -> Totals {
        var t = Totals()
        var airports = Set<String>(), countries = Set<String>()
        for trip in trips where (kind == nil || trip.kind == kind) && !trip.isRecording && period.contains(trip.date) {
            let s = trip.stats
            t.count += 1
            t.travelTime += trip.travelTime ?? 0
            t.distance += s.distance
            if let a = s.maxAltitude { t.maxAltitude = max(t.maxAltitude ?? a, a) }
            t.maxSpeed = max(t.maxSpeed, s.maxSpeed)
            if (trip.travelTime ?? 0) > (t.longest?.travelTime ?? 0) { t.longest = trip }
            for a in [trip.fromAirport, trip.toAirport].compactMap({ $0 }) {
                airports.insert(a.iata)
                countries.insert(a.country)
            }
        }
        t.airports = airports.count
        t.countries = countries.count
        return t
    }
}
