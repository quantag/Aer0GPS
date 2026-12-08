import SwiftUI
import CoreLocation
import UIKit

/// Trips tab: record trips (flights, drives, train and bike rides, walks, voyages), list saved trips,
/// overall statistics, export the logbook.
struct TripsScreen: View {
    @EnvironmentObject private var store: TripStore
    @EnvironmentObject private var cloud: CloudSync
    @EnvironmentObject private var journeys: JourneyStore

    @State private var newTrip: Trip?
    @State private var editing: Trip?
    @State private var share: ShareItem?
    @State private var confirmStop = false
    @State private var pendingDelete: Trip?
    @State private var exporting = false
    /// nil = all types
    @State private var filter: TripKind?
    /// Year / month shown (Trips list and totals).
    @State private var period = Period.all
    @State private var noteSheet: NoteSheet?
    /// Type selected for the next "Start trip" (remembered between launches).
    @AppStorage("trips.startKind") private var startKindRaw = TripKind.airplane.rawValue
    private var startKind: TripKind { TripKind(rawValue: startKindRaw) ?? .airplane }

    private var finished: [Trip] {
        store.trips.filter { !$0.isRecording && (filter == nil || $0.kind == filter) && period.contains($0.date) }
    }
    private var hasFinished: Bool { store.trips.contains { !$0.isRecording } }

    var body: some View {
        NavigationStack {
            List {
                recordingSection
                Section {
                    NavigationLink(value: TripsRoute.journeys) {
                        Label {
                            HStack {
                                Text("Journeys")
                                Spacer()
                                if !journeys.journeys.isEmpty {
                                    Text("\(journeys.journeys.count)").foregroundColor(.secondary)
                                }
                            }
                        } icon: {
                            Image(systemName: "map.fill").foregroundColor(.indigo)
                        }
                    }
                } footer: {
                    if journeys.journeys.isEmpty {
                        Text("Group trips into a journey: a holiday, a business trip with all its flights and drives.")
                    }
                }
                if hasFinished {
                    Section {
                        filterChips
                            .listRowBackground(Color.clear)
                            .listRowInsets(EdgeInsets())
                    }
                    totalsSection
                }
                tripsSection
            }
            .navigationTitle("Trips")
            .navigationDestination(for: UUID.self) { id in
                TripDetailView(tripID: id)
            }
            .navigationDestination(for: TripsRoute.self) { route in
                switch route {
                case .journeys: JourneysView()
                case .journey(let id): JourneyDetailView(journeyID: id)
                }
            }
            .toolbar {
                ToolbarItem(placement: .navigationBarTrailing) {
                    Menu {
                        Button {
                            exportAll(complete: true)
                        } label: {
                            Label("Complete GPX for every trip", systemImage: "doc.badge.ellipsis")
                        }
                        Button {
                            exportAll(complete: false)
                        } label: {
                            Label("Logbook CSV + all tracks", systemImage: "tablecells")
                        }
                    } label: {
                        if exporting { ProgressView() } else { Image(systemName: "square.and.arrow.up") }
                    }
                    .disabled(store.trips.isEmpty || exporting)
                }
            }
            .sheet(item: $newTrip) { t in
                TripEditView(trip: t, mode: .new).environmentObject(store)
            }
            .sheet(item: $editing) { t in
                TripEditView(trip: t, mode: .edit).environmentObject(store)
            }
            .sheet(item: $share) { item in
                ShareSheet(items: item.urls) { share = nil }
            }
            .sheet(item: $noteSheet) { sheet in
                NoteEditView(sheet: sheet).environmentObject(store)
            }
            .confirmationDialog("Stop recording this trip?", isPresented: $confirmStop, titleVisibility: .visible) {
                Button("Stop recording", role: .destructive) { store.stopRecording() }
            }
            .confirmationDialog("Delete \(pendingDelete?.title ?? "trip")? Its track is removed permanently.",
                                isPresented: Binding(get: { pendingDelete != nil },
                                                     set: { if !$0 { pendingDelete = nil } }),
                                titleVisibility: .visible) {
                Button("Delete trip", role: .destructive) {
                    if let t = pendingDelete { store.delete(t) }
                    pendingDelete = nil
                }
            }
            .alert("Error", isPresented: Binding(get: { store.lastError != nil },
                                                 set: { if !$0 { store.lastError = nil } })) {
                Button("OK") { store.lastError = nil }
            } message: {
                Text(store.lastError ?? "")
            }
        }
    }

    private func exportAll(complete: Bool) {
        exporting = true
        Task {
            let urls = complete ? await store.exportAllComplete() : await store.exportAll()
            exporting = false
            if !urls.isEmpty { share = ShareItem(urls: urls) }
        }
    }

    // MARK: - Recording

    @ViewBuilder
    private var recordingSection: some View {
        if let t = store.activeTrip {
            Section {
                NavigationLink(value: t.id) {
                    RecordingCard(trip: t, location: store.lastFix)
                }
                // One tap per note type: quick to use on the road.
                HStack(spacing: 8) {
                    ForEach(NoteKind.allCases) { k in
                        Button {
                            noteSheet = NoteSheet(tripID: t.id, note: store.newNote(k, for: t),
                                                  isNew: true)
                        } label: {
                            VStack(spacing: 3) {
                                Image(systemName: k.icon).font(.title3)
                                Text(k == .generic ? "Note" : k.name).font(.caption)
                            }
                            .foregroundColor(k.color)
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 8)
                            .background(k.color.opacity(0.12))
                            .clipShape(RoundedRectangle(cornerRadius: 10))
                        }
                    }
                }
                .buttonStyle(.borderless)
                HStack {
                    Button {
                        editing = t
                    } label: {
                        Label("Edit details", systemImage: "square.and.pencil")
                    }
                    Spacer()
                    Button(role: .destructive) {
                        confirmStop = true
                    } label: {
                        Label("Stop", systemImage: "stop.circle.fill")
                    }
                }
                .buttonStyle(.borderless)
            } header: {
                Text("Recording")
            }
        } else {
            Section {
                VStack(spacing: 12) {
                    LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 8), count: 3), spacing: 8) {
                        ForEach(TripKind.allCases) { kind in
                            kindTile(kind)
                        }
                    }
                    Button {
                        store.startRecording(Trip(kind: startKind))
                    } label: {
                        Label("Start trip", systemImage: "record.circle")
                            .font(.headline)
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 14)
                            .foregroundColor(.white)
                            .background(Color.red)
                            .clipShape(RoundedRectangle(cornerRadius: 12))
                    }
                    .buttonStyle(.plain)
                }
                .listRowBackground(Color.clear)
                .listRowInsets(EdgeInsets())
                Button {
                    newTrip = Trip(kind: startKind)
                } label: {
                    Label("New trip with details…", systemImage: "square.and.pencil")
                }
            } footer: {
                Text(startKind == .airplane
                     ? "Departure and arrival airports are detected from takeoff and landing. "
                       + "Details can be added or corrected at any time."
                     : "The route is optional. Details can be added or corrected at any time.")
            }
        }
    }

    /// Selectable trip type for the next "Start trip".
    private func kindTile(_ kind: TripKind) -> some View {
        let selected = kind == startKind
        return Button {
            startKindRaw = kind.rawValue
        } label: {
            VStack(spacing: 5) {
                Image(systemName: kind.icon).font(.title3)
                Text(kind.name).font(.caption.weight(.semibold))
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 10)
            .foregroundColor(selected ? .white : kind.color)
            .background(selected ? kind.color : Color(.secondarySystemGroupedBackground))
            .clipShape(RoundedRectangle(cornerRadius: 12))
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    /// "All" plus one chip per type that has trips.
    private var filterChips: some View {
        let kinds = TripKind.allCases.filter { k in store.trips.contains { !$0.isRecording && $0.kind == k } }
        return ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                PeriodMenu(period: $period, dates: store.trips.filter { !$0.isRecording }.map(\.date))
                chip(nil)
                ForEach(kinds) { chip($0) }
            }
        }
    }

    private func chip(_ kind: TripKind?) -> some View {
        let selected = filter == kind
        return Button {
            filter = kind
        } label: {
            HStack(spacing: 5) {
                if let kind { Image(systemName: kind.icon) }
                Text(kind?.filterName ?? "All")
            }
            .font(.subheadline.weight(.medium))
            .padding(.horizontal, 12)
            .padding(.vertical, 7)
            .foregroundColor(selected ? .white : .primary)
            .background(selected ? (kind?.color ?? Color.accentColor) : Color(.secondarySystemGroupedBackground))
            .clipShape(Capsule())
        }
        .buttonStyle(.plain)
    }

    // MARK: - Totals

    private var totalsSection: some View {
        let t = store.totals(filter, period: period)
        // Mixed totals in metric units; flights in aviation units.
        let units: TripKind = filter ?? .car
        let noun = filter?.plural ?? "Trips"
        let timeLabel = filter?.travelTimeLabel ?? "Travel time"
        let title = filter == nil ? "All trips" : "All \(noun.lowercased())"
        return Section(period == .all ? title : "\(title) · \(period.title)") {
            Grid(alignment: .leading, horizontalSpacing: 16, verticalSpacing: 8) {
                GridRow {
                    stat(noun, "\(t.count)")
                    stat(timeLabel, Fmt.duration(t.travelTime))
                }
                GridRow {
                    stat("Distance", t.distance > 0 ? "\(Fmt.group(t.distance / 1000)) km" : "—")
                    if let f = filter, f != .airplane {
                        stat("Avg speed", t.travelTime > 60 ? Fmt.speedShort(t.distance / t.travelTime, f) : "—")
                    } else {
                        stat("Airports", t.airports > 0 ? "\(t.airports) in \(t.countries) countr\(t.countries == 1 ? "y" : "ies")" : "—")
                    }
                }
                GridRow {
                    stat("Highest", Fmt.altitudeShort(t.maxAltitude, units))
                    stat("Fastest", Fmt.speedShort(t.maxSpeed, units))
                }
                if let l = t.longest {
                    GridRow {
                        stat("Longest", "\(l.route)  \(Fmt.duration(l.travelTime))")
                            .gridCellColumns(2)
                    }
                }
            }
            .padding(.vertical, 4)
        }
    }

    private func stat(_ label: String, _ value: String) -> some View {
        VStack(alignment: .leading, spacing: 1) {
            Text(label).font(.caption).foregroundColor(.secondary)
            Text(value).font(.system(.subheadline, design: .rounded).weight(.semibold)).monospacedDigit()
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    // MARK: - Trip list

    private var tripsSection: some View {
        Section {
            if finished.isEmpty {
                Text(hasFinished ? (period == .all ? "No trips of this type yet." : "No trips of this type in \(period.title).")
                     : "No trips yet. Start recording before you leave (or any time on the way). "
                       + "GPS works in Airplane Mode.")
                    .font(.footnote)
                    .foregroundColor(.secondary)
            }
            ForEach(finished) { t in
                NavigationLink(value: t.id) {
                    TripRow(trip: t, storage: cloud.status(for: t))
                }
                .swipeActions {
                    Button {
                        pendingDelete = t
                    } label: {
                        Label("Delete", systemImage: "trash")
                    }
                    .tint(.red)
                    Button {
                        editing = t
                    } label: {
                        Label("Edit", systemImage: "square.and.pencil")
                    }
                    .tint(.blue)
                }
            }
        } header: {
            Text(filter?.plural ?? "Trips")
        } footer: {
            if !finished.isEmpty {
                if cloud.uid == nil {
                    Label("Trips are stored only on this phone. Sign in on the Profile tab to back them up.",
                          systemImage: "iphone")
                } else {
                    HStack(spacing: 14) {
                        Label("In the cloud", systemImage: "checkmark.icloud.fill")
                        Label("Waiting to upload", systemImage: "icloud.and.arrow.up")
                    }
                }
            }
        }
    }
}

// MARK: - Rows

struct TripRow: View {
    let trip: Trip
    var storage: CloudSync.TripStatus?

    var body: some View {
        let s = trip.stats
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: trip.kind.icon)
                .foregroundColor(trip.kind.color)
                .frame(width: 22)
                .padding(.top, 2)
            VStack(alignment: .leading, spacing: 3) {
                HStack(alignment: .firstTextBaseline) {
                    Text(trip.route)
                        .font(trip.isFlight ? Font.system(.headline, design: .monospaced) : Font.headline)
                        .lineLimit(1)
                    if trip.isFlight && !trip.flightNumber.isEmpty {
                        Text(trip.flightNumber.uppercased()).font(.subheadline).foregroundColor(.secondary)
                    }
                    Spacer()
                    Text(trip.date, style: .date).font(.caption).foregroundColor(.secondary)
                    if let storage { StorageIcon(status: storage) }
                }
                if trip.fromAirport != nil || trip.toAirport != nil {
                    let cities = [trip.fromAirport?.city, trip.toAirport?.city].map { $0 ?? "?" }
                    Text(cities.joined(separator: " → ")).font(.subheadline).foregroundColor(.secondary)
                } else if !trip.isFlight && !trip.vehicle.isEmpty {
                    Text(trip.vehicle).font(.subheadline).foregroundColor(.secondary)
                }
                HStack(spacing: 12) {
                    Label(Fmt.duration(trip.travelTime ?? s.duration), systemImage: "clock")
                    if s.distance > 0 { Label("\(Fmt.group(s.distance / 1000)) km", systemImage: "point.topleft.down.curvedto.point.bottomright.up") }
                    if trip.isFlight {
                        if s.maxAltitude != nil { Label(Fmt.altitudeShort(s.maxAltitude, .airplane), systemImage: "arrow.up") }
                    } else if s.maxSpeed > 0 {
                        Label(Fmt.speedShort(s.maxSpeed, trip.kind), systemImage: "speedometer")
                    }
                }
                .font(.caption)
                .foregroundColor(.secondary)
                .labelStyle(CompactLabelStyle())
            }
        }
        .padding(.vertical, 2)
    }
}

extension TripKind {
    var color: Color {
        switch self {
        case .airplane: return .blue
        case .car:      return .green
        case .bus:      return .yellow
        case .train:    return .purple
        case .bike:     return .orange
        case .foot:     return .teal
        case .ship:     return .cyan
        }
    }
}

/// ☁︎✓ in the cloud, ☁︎↑ waiting to upload, phone = only on this phone.
struct StorageIcon: View {
    let status: CloudSync.TripStatus

    var body: some View {
        Image(systemName: Self.symbol(status))
            .font(.caption)
            .foregroundColor(Self.color(status))
            .accessibilityLabel(Self.text(status))
    }

    static func symbol(_ s: CloudSync.TripStatus) -> String {
        switch s {
        case .synced:    return "checkmark.icloud.fill"
        case .pending:   return "icloud.and.arrow.up"
        case .recording: return "record.circle"
        case .phoneOnly: return "iphone"
        }
    }

    static func color(_ s: CloudSync.TripStatus) -> Color {
        switch s {
        case .synced:    return .green
        case .pending:   return .orange
        case .recording: return .red
        case .phoneOnly: return .secondary
        }
    }

    static func text(_ s: CloudSync.TripStatus) -> String {
        switch s {
        case .synced:    return "On this phone and in the cloud"
        case .pending:   return "On this phone, waiting to upload to the cloud"
        case .recording: return "Uploads to the cloud when recording stops"
        case .phoneOnly: return "Only on this phone — sign in on the Profile tab to back it up"
        }
    }
}

struct CompactLabelStyle: LabelStyle {
    func makeBody(configuration: Configuration) -> some View {
        HStack(spacing: 3) {
            configuration.icon
            configuration.title
        }
    }
}

/// Live summary of the trip being recorded.
struct RecordingCard: View {
    let trip: Trip
    let location: CLLocation?

    var body: some View {
        let s = trip.stats
        let k = trip.kind
        TimelineView(.periodic(from: .now, by: 1)) { ctx in
            VStack(alignment: .leading, spacing: 6) {
                HStack {
                    Circle().fill(Color.red).frame(width: 10, height: 10)
                        .opacity(Int(ctx.date.timeIntervalSince1970) % 2 == 0 ? 1 : 0.3)
                    Image(systemName: k.icon).foregroundColor(.secondary)
                    Text(trip.title)
                        .font(trip.isFlight ? Font.system(.headline, design: .monospaced) : Font.headline)
                        .lineLimit(1)
                    Spacer()
                    Text(Fmt.duration(ctx.date.timeIntervalSince(trip.created))).monospacedDigit()
                }
                Text(phase(s, location)).font(.subheadline).foregroundColor(.secondary)
                if let l = location, ctx.date.timeIntervalSince(l.timestamp) < 10 {
                    HStack(spacing: 14) {
                        value(trip.isFlight ? "GS" : "SPD", l.speed >= 0 ? Fmt.speedShort(max(l.speed, 0.01), k) : "—")
                        value("ALT", l.verticalAccuracy >= 0 ? Fmt.altitudeShort(l.altitude, k) : "—")
                        value("TRK", l.course >= 0 ? String(format: "%03.0f°", l.course) : "—")
                    }
                } else {
                    Text(trip.isFlight ? "No current GPS fix — hold the phone at the window"
                                       : "No current GPS fix")
                        .font(.caption).foregroundColor(.orange)
                }
                HStack(spacing: 14) {
                    value("max", Fmt.speedShort(s.maxSpeed, k))
                    value("max", Fmt.altitudeShort(s.maxAltitude, k))
                    value("dist", s.distance > 0 ? "\(Fmt.group(s.distance / 1000)) km" : "—")
                }
                Text("\(s.pointCount) fixes saved"
                     + (trip.tripNotes.isEmpty ? "" : " · \(trip.tripNotes.count) note\(trip.tripNotes.count == 1 ? "" : "s")"))
                    .font(.caption2).foregroundColor(.secondary)
            }
            .padding(.vertical, 4)
        }
    }

    private func phase(_ s: TripStats, _ l: CLLocation?) -> String {
        if s.pointCount == 0 { return "Waiting for the first GPS fix…" }
        if !trip.isFlight {
            let moving = (l?.speed ?? 0) >= 1.5
            return (moving ? "Moving" : "Stopped") + " · \(trip.kind.travelTimeLabel.lowercased()) \(Fmt.duration(s.movingTime))"
        }
        if let landing = s.landing {
            return "Landed \(Fmt.localTime(landing, trip.toAirport))" + (trip.to.isEmpty ? "" : " at \(trip.to)")
        }
        if let start = s.airborneStart {
            return s.takeoff != nil
                ? "Airborne since \(Fmt.localTime(start, trip.fromAirport))"
                : "Airborne (recording started in flight)"
        }
        return trip.from.isEmpty ? "On the ground" : "On the ground at \(trip.from)"
    }

    private func value(_ label: String, _ v: String) -> some View {
        HStack(spacing: 3) {
            Text(label).foregroundColor(.secondary)
            Text(v).monospacedDigit()
        }
        .font(.system(size: 13, design: .monospaced))
    }
}

// MARK: - Edit / new trip

struct TripEditView: View {
    enum Mode { case new, edit }

    @EnvironmentObject private var store: TripStore
    @Environment(\.dismiss) private var dismiss
    @State private var trip: Trip
    let mode: Mode

    init(trip: Trip, mode: Mode) {
        _trip = State(initialValue: trip)
        self.mode = mode
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Picker("Type", selection: $trip.kind) {
                        ForEach(TripKind.allCases) { k in
                            Label(k.name, systemImage: k.icon).tag(k)
                        }
                    }
                }
                if trip.isFlight { flightFields } else { driveFields }
                Section("Comment") {
                    TextField("About the whole trip (optional)", text: $trip.notes, axis: .vertical)
                        .lineLimit(3...8)
                }
            }
            .scrollDismissesKeyboard(.interactively)
            .navigationTitle(mode == .new ? "New trip" : "Trip details")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(mode == .new ? "Start recording" : "Save") {
                        save()
                        dismiss()
                    }
                    .fontWeight(.semibold)
                }
            }
        }
    }

    @ViewBuilder
    private var flightFields: some View {
        Section {
            AirportField(title: "From", code: $trip.from)
            AirportField(title: "To", code: $trip.to)
        } header: {
            Text("Route")
        } footer: {
            if mode == .new {
                Text("Leave empty to detect the airports from takeoff and landing.")
            }
        }
        Section("Flight") {
            TextField("Flight number, e.g. DY604", text: $trip.flightNumber)
                .textInputAutocapitalization(.characters)
                .autocorrectionDisabled()
            TextField("Airline", text: $trip.airline)
            TextField("Aircraft, e.g. Boeing 737-800", text: $trip.aircraft)
                .autocorrectionDisabled()
            TextField("Seat", text: $trip.seat)
                .textInputAutocapitalization(.characters)
                .autocorrectionDisabled()
        }
    }

    @ViewBuilder
    private var driveFields: some View {
        Section {
            HStack {
                Text("From").foregroundColor(.secondary).frame(width: 44, alignment: .leading)
                TextField("Optional, e.g. Bergen", text: $trip.from)
            }
            HStack {
                Text("To").foregroundColor(.secondary).frame(width: 44, alignment: .leading)
                TextField("Optional, e.g. Voss", text: $trip.to)
            }
        } header: {
            Text("Route")
        } footer: {
            Text("Optional — go wherever you like; the track is recorded either way.")
        }
        if let label = trip.kind.vehicleLabel {
            Section(label) {
                TextField(trip.kind.vehiclePlaceholder, text: $trip.vehicle)
            }
        }
    }

    private func save() {
        var t = trip
        let clean = { (s: String) in s.trimmingCharacters(in: .whitespacesAndNewlines) }
        t.from = clean(t.from)
        t.to = clean(t.to)
        t.flightNumber = clean(t.flightNumber).uppercased().replacingOccurrences(of: " ", with: "")
        t.airline = clean(t.airline)
        t.aircraft = clean(t.aircraft)
        t.seat = clean(t.seat).uppercased()
        t.vehicle = clean(t.vehicle)
        t.notes = clean(t.notes)
        if t.isFlight {
            t.from = t.from.uppercased()
            t.to = t.to.uppercased()
            // Store IATA when the user typed an ICAO code.
            if let a = Airports.shared.find(t.from) { t.from = a.iata }
            if let a = Airports.shared.find(t.to) { t.to = a.iata }
        }
        switch mode {
        case .new:  store.startRecording(t)
        case .edit: store.updateDetails(t)
        }
    }
}

/// Text field for an airport code with the airport's name below and search suggestions (code, city or name).
struct AirportField: View {
    let title: String
    @Binding var code: String
    @FocusState private var focused: Bool

    var body: some View {
        let match = Airports.shared.find(code)
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                Text(title).foregroundColor(.secondary).frame(width: 44, alignment: .leading)
                TextField("Code or city", text: $code)
                    .textInputAutocapitalization(.characters)
                    .autocorrectionDisabled()
                    .focused($focused)
                    .font(.system(.body, design: .monospaced))
                if !code.isEmpty && focused {
                    Button { code = "" } label: {
                        Image(systemName: "xmark.circle.fill").foregroundColor(.secondary)
                    }
                    .buttonStyle(.borderless)
                }
            }
            if let a = match {
                Text(a.title).font(.caption).foregroundColor(.secondary)
            } else if focused && code.count >= 2 {
                let results = Airports.shared.search(code)
                if results.isEmpty {
                    Text("No airport found").font(.caption).foregroundColor(.orange)
                }
                ForEach(results, id: \.iata) { a in
                    Button {
                        code = a.iata
                        focused = false
                    } label: {
                        HStack(spacing: 8) {
                            Text(a.iata).font(.system(.subheadline, design: .monospaced).weight(.bold))
                            Text(a.title).font(.caption).lineLimit(1).foregroundColor(.secondary)
                        }
                    }
                    .buttonStyle(.borderless)
                }
            } else if !code.isEmpty {
                Text("Unknown airport code").font(.caption).foregroundColor(.orange)
            }
        }
    }
}

// MARK: - Sharing

struct ShareItem: Identifiable {
    let id = UUID()
    let urls: [URL]
}

/// System share sheet. `onDone` runs when it closes (shared, saved or cancelled): the sheet closes itself,
/// and without clearing the SwiftUI state that presented it, the next share would not appear.
struct ShareSheet: UIViewControllerRepresentable {
    let items: [Any]
    var onDone: () -> Void = {}

    func makeUIViewController(context: Context) -> UIActivityViewController {
        let vc = UIActivityViewController(activityItems: items, applicationActivities: nil)
        vc.completionWithItemsHandler = { _, _, _, _ in onDone() }
        return vc
    }

    func updateUIViewController(_ vc: UIActivityViewController, context: Context) {}
}

/// Year / month filter for trips and journeys.
enum Period: Hashable {
    case all
    case year(Int)
    case month(Int, Int)            // year, month 1…12

    func contains(_ d: Date) -> Bool {
        let c = Calendar.current.dateComponents([.year, .month], from: d)
        switch self {
        case .all: return true
        case .year(let y): return c.year == y
        case .month(let y, let m): return c.year == y && c.month == m
        }
    }

    /// Any day of [a, b] in this period (journeys).
    func overlaps(_ a: Date, _ b: Date) -> Bool {
        guard self != .all else { return true }
        let cal = Calendar.current
        var day = cal.startOfDay(for: a)
        let last = cal.startOfDay(for: max(a, b))
        var n = 0
        while day <= last && n < 400 {
            if contains(day) { return true }
            guard let next = cal.date(byAdding: .day, value: 1, to: day) else { break }
            day = next
            n += 1
        }
        return false
    }

    private func monthName(_ y: Int, _ m: Int, _ format: String) -> String {
        let f = DateFormatter()
        f.dateFormat = format
        return f.string(from: Calendar.current.date(from: DateComponents(year: y, month: m, day: 1)) ?? Date())
    }

    var title: String {
        switch self {
        case .all: return "All time"
        case .year(let y): return String(y)
        case .month(let y, let m): return monthName(y, m, "LLLL yyyy")
        }
    }

    var short: String {
        switch self {
        case .all: return "All time"
        case .year(let y): return String(y)
        case .month(let y, let m): return monthName(y, m, "LLL yyyy")
        }
    }
}

/// Calendar chip: All time / a year / a month of a year (only those with trips).
struct PeriodMenu: View {
    @Binding var period: Period
    let dates: [Date]

    private struct YM: Hashable { let y: Int; let m: Int }

    var body: some View {
        let cal = Calendar.current
        let pairs = Set(dates.map { d -> YM in
            let c = cal.dateComponents([.year, .month], from: d)
            return YM(y: c.year ?? 0, m: c.month ?? 0)
        })
        let years = Array(Set(pairs.map(\.y))).sorted(by: >)
        let on = period != .all
        Menu {
            Button { period = .all } label: { menuLabel("All time", period == .all) }
            ForEach(years, id: \.self) { y in
                Menu(String(y)) {
                    Button { period = .year(y) } label: { menuLabel("All of \(String(y))", period == .year(y)) }
                    ForEach(pairs.filter { $0.y == y }.map(\.m).sorted(by: >), id: \.self) { m in
                        Button { period = .month(y, m) } label: { menuLabel(Period.month(y, m).title, period == .month(y, m)) }
                    }
                }
            }
        } label: {
            HStack(spacing: 5) {
                Image(systemName: "calendar")
                Text(period.short)
            }
            .font(.subheadline.weight(.medium))
            .padding(.horizontal, 12)
            .padding(.vertical, 7)
            .foregroundColor(on ? .white : .primary)
            .background(on ? Color.accentColor : Color(.secondarySystemGroupedBackground))
            .clipShape(Capsule())
        }
    }

    @ViewBuilder
    private func menuLabel(_ text: String, _ selected: Bool) -> some View {
        if selected { Label(text, systemImage: "checkmark") } else { Text(text) }
    }
}
