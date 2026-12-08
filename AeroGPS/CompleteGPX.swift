import Foundation

/// The complete single-file format: one GPX 1.1 file per trip with the track, every trip detail and every note.
///
/// The standard GPX parts (track, waypoints, names) open in any GPX app. AeroGPS data is in `<extensions>`
/// elements under the `ag:` namespace below, which other apps ignore:
///   metadata/extensions/ag:trip  id, type, dates, route, flight / vehicle details, comment, statistics,
///                                and notes that have no position
///   wpt + ag:note                notes with a position (fuel and food fields included)
///   trkpt + ag:p                 s speed m/s, c course °, h / v horizontal / vertical accuracy m,
///                                sa speed accuracy m/s, a altitude when GPS marked it invalid (no <ele>)
/// Photos (later) will travel in a ZIP next to this file.
enum CompleteGPX {
    static let namespace = "https://quantag-it.com/xmlns/aerogps/1"
    static let formatVersion = 1

    static func make(_ trip: Trip, points pts: [TripPoint]) -> String {
        let x = TripExport.xml
        let iso = { (d: Date) in Fmt.iso.string(from: d) }
        var o = ""
        o.reserveCapacity(pts.count * 200 + 4096)

        o += "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n"
        o += "<gpx version=\"1.1\" creator=\"AeroGPS\" xmlns=\"http://www.topografix.com/GPX/1/1\" "
        o += "xmlns:ag=\"\(namespace)\">\n"

        // Metadata: standard name / description / time / bounds, then the AeroGPS trip record.
        o += "  <metadata>\n"
        o += "    <name>\(x(trip.title))</name>\n"
        let desc = [trip.airline, trip.aircraft, trip.vehicle, trip.notes].filter { !$0.isEmpty }.joined(separator: " · ")
        if !desc.isEmpty { o += "    <desc>\(x(desc))</desc>\n" }
        o += "    <time>\(iso(trip.date))</time>\n"
        if let first = pts.first {
            var minLat = first.lat, maxLat = first.lat, minLon = first.lon, maxLon = first.lon
            for p in pts {
                minLat = min(minLat, p.lat); maxLat = max(maxLat, p.lat)
                minLon = min(minLon, p.lon); maxLon = max(maxLon, p.lon)
            }
            o += String(format: "    <bounds minlat=\"%.7f\" minlon=\"%.7f\" maxlat=\"%.7f\" maxlon=\"%.7f\"/>\n",
                        minLat, minLon, maxLat, maxLon)
        }
        o += "    <extensions>\n"
        o += "      <ag:trip version=\"\(formatVersion)\" id=\"\(trip.id.uuidString)\" kind=\"\(trip.kind.rawValue)\""
        o += " created=\"\(iso(trip.created))\""
        if let u = trip.updatedAt { o += " updated=\"\(iso(u))\"" }
        if trip.autoFrom { o += " autoFrom=\"true\"" }
        if trip.autoTo { o += " autoTo=\"true\"" }
        if trip.imported { o += " imported=\"true\"" }
        o += ">\n"
        let fields: [(String, String)] = [
            ("from", trip.from), ("to", trip.to), ("flightNumber", trip.flightNumber), ("airline", trip.airline),
            ("aircraft", trip.aircraft), ("seat", trip.seat), ("vehicle", trip.vehicle), ("comment", trip.notes),
        ]
        for (tag, value) in fields where !value.isEmpty {
            o += "        <ag:\(tag)>\(x(value))</ag:\(tag)>\n"
        }
        o += "        <ag:stats\(statsAttributes(trip.stats))/>\n"
        for n in trip.tripNotes where !n.hasPosition {
            o += "        \(noteElement(n))\n"
        }
        o += "      </ag:trip>\n"
        o += "    </extensions>\n"
        o += "  </metadata>\n"

        // Notes with a position: standard waypoints (pins in other apps) carrying the full note.
        for n in trip.tripNotes {
            guard let lat = n.lat, let lon = n.lon else { continue }
            o += String(format: "  <wpt lat=\"%.7f\" lon=\"%.7f\">", lat, lon)
            if let alt = n.alt { o += String(format: "<ele>%.1f</ele>", alt) }
            o += "<time>\(iso(n.date))</time><name>\(x(n.kind.emoji + " " + n.headline))</name>"
            if let d = n.detail { o += "<desc>\(x(d))</desc>" }
            o += "<type>\(n.kind.name)</type><extensions>\(noteElement(n))</extensions></wpt>\n"
        }

        // Track.
        o += "  <trk>\n"
        o += "    <name>\(x(trip.title))</name>\n"
        o += "    <type>\(trip.kind.rawValue)</type>\n"
        o += "    <trkseg>\n"
        for p in pts {
            o += String(format: "      <trkpt lat=\"%.7f\" lon=\"%.7f\">", p.lat, p.lon)
            if p.vAcc >= 0 { o += String(format: "<ele>%.1f</ele>", p.alt) }
            o += "<time>\(Fmt.isoFrac.string(from: p.date))</time><extensions><ag:p"
            if p.spd >= 0 { o += String(format: " s=\"%.2f\"", p.spd) }
            if p.crs >= 0 { o += String(format: " c=\"%.1f\"", p.crs) }
            if p.hAcc >= 0 { o += String(format: " h=\"%.1f\"", p.hAcc) }
            if p.vAcc >= 0 {
                o += String(format: " v=\"%.1f\"", p.vAcc)
            } else {
                o += String(format: " a=\"%.1f\"", p.alt)
            }
            if p.spdAcc >= 0 { o += String(format: " sa=\"%.2f\"", p.spdAcc) }
            o += "/></extensions></trkpt>\n"
        }
        o += "    </trkseg>\n"
        o += "  </trk>\n"
        o += "</gpx>\n"
        return o
    }

    /// ` firstFix="…" lastFix="…" …` — informative; AeroGPS recomputes statistics from the track on import.
    private static func statsAttributes(_ s: TripStats) -> String {
        let iso = { (d: Date?) in d.map { Fmt.iso.string(from: $0) } }
        let f = { (v: Double?, dec: Int) in v.map { String(format: "%.\(dec)f", $0) } }
        let pairs: [(String, String?)] = [
            ("firstFix", iso(s.firstFix)), ("lastFix", iso(s.lastFix)),
            ("takeoff", iso(s.takeoff)), ("landing", iso(s.landing)),
            ("airTime", f(s.airTime, 0)), ("movingTime", f(s.movingTime, 0)),
            ("distance", f(s.distance, 0)), ("maxSpeed", f(s.maxSpeed, 2)),
            ("maxAltitude", f(s.maxAltitude, 1)), ("minAltitude", f(s.minAltitude, 1)),
            ("maxClimb", f(s.maxClimb, 2)), ("maxDescent", f(s.maxDescent, 2)),
            ("ascent", f(s.ascent, 0)), ("descent", f(s.descent, 0)),
            ("longestGap", f(s.longestGap, 0)), ("pointCount", "\(s.pointCount)"),
        ]
        return pairs.compactMap { k, v in v.map { " \(k)=\"\($0)\"" } }.joined()
    }

    /// `<ag:note id kind time …><ag:text>…</ag:text><ag:food>…</ag:food></ag:note>`
    private static func noteElement(_ n: TripNote) -> String {
        let x = TripExport.xml
        var s = "<ag:note id=\"\(n.id.uuidString)\" kind=\"\(n.kind.rawValue)\" time=\"\(Fmt.iso.string(from: n.date))\""
        if let p = n.price { s += String(format: " price=\"%.2f\"", p) }
        if n.price != nil && !n.currency.isEmpty { s += " currency=\"\(x(n.currency))\"" }
        if n.kind == .fuel {
            if let a = n.amount { s += String(format: " amount=\"%.2f\"", a) }
            if !n.fuelType.isEmpty { s += " fuelType=\"\(x(n.fuelType))\" unit=\"\(n.unit)\"" }
        }
        s += ">"
        if !n.text.isEmpty { s += "<ag:text>\(x(n.text))</ag:text>" }
        if n.kind == .food && !n.food.isEmpty { s += "<ag:food>\(x(n.food))</ag:food>" }
        return s + "</ag:note>"
    }
}
