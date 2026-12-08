import SwiftUI
import CoreLocation

/// Journeys list (Trips tab → Journeys).
struct JourneysView: View {
    @EnvironmentObject private var journeys: JourneyStore
    @EnvironmentObject private var auth: AuthManager
    @State private var creating = false
    @State private var pendingDelete: Journey?
    @State private var period = Period.all

    private func inPeriod(_ j: Journey) -> Bool {
        guard period != .all else { return true }
        guard let a = journeys.start(j) else { return false }
        return period.overlaps(a, journeys.end(j) ?? a)
    }

    var body: some View {
        let shown = journeys.journeys.filter(inPeriod)
        List {
            if !journeys.journeys.isEmpty {
                Section {
                    HStack {
                        PeriodMenu(period: $period, dates: journeys.journeys.flatMap { j in journeys.trips(of: j).map(\.date) })
                        Spacer()
                    }
                    .listRowBackground(Color.clear)
                    .listRowInsets(EdgeInsets())
                }
            }
            if auth.account == nil {
                Text("Sign in on the Profile tab to group your trips into journeys.")
                    .font(.subheadline).foregroundColor(.secondary)
            } else if !journeys.loaded {
                HStack { ProgressView(); Text("Loading journeys…").foregroundColor(.secondary) }
            } else if journeys.journeys.isEmpty {
                Text("A journey groups several trips: a holiday, a business trip with its flights, drives and train rides. "
                     + "Tap + to make one, or add a trip to a journey from the trip's page.")
                    .font(.subheadline).foregroundColor(.secondary)
            }
            if !journeys.journeys.isEmpty && shown.isEmpty {
                Text("No journeys in \(period.title).").font(.subheadline).foregroundColor(.secondary)
            }
            ForEach(shown) { j in
                NavigationLink(value: TripsRoute.journey(j.id)) { JourneyRow(journey: j) }
                    .swipeActions {
                        Button { pendingDelete = j } label: { Label("Delete", systemImage: "trash") }.tint(.red)
                    }
            }
            if let e = journeys.lastError {
                Text(e).font(.caption).foregroundColor(.orange)
            }
        }
        .navigationTitle("Journeys")
        .toolbar {
            ToolbarItem(placement: .navigationBarTrailing) {
                Button { creating = true } label: { Image(systemName: "plus") }
                    .disabled(auth.account == nil)
            }
        }
        .refreshable { await journeys.load() }
        .sheet(isPresented: $creating) {
            JourneyEditSheet(journeyID: nil, tripIDs: []).environmentObject(journeys)
        }
        .confirmationDialog("Delete the journey “\(pendingDelete?.name ?? "")”? Its trips (and their photos) are kept; photos added between the trips are deleted.",
                            isPresented: Binding(get: { pendingDelete != nil }, set: { if !$0 { pendingDelete = nil } }),
                            titleVisibility: .visible) {
            Button("Delete journey", role: .destructive) {
                if let j = pendingDelete {
                    Task {
                        do { try await journeys.delete(j.id) } catch { journeys.lastError = "Couldn't delete the journey: \(error.localizedDescription)" }
                    }
                }
                pendingDelete = nil
            }
        }
    }
}

struct JourneyRow: View {
    let journey: Journey
    @EnvironmentObject private var journeys: JourneyStore

    var body: some View {
        let trips = journeys.trips(of: journey)
        let km = trips.reduce(0) { $0 + $1.stats.distance } / 1000
        HStack(spacing: 12) {
            Image(systemName: "map.fill")
                .foregroundColor(.white)
                .frame(width: 36, height: 36)
                .background(Color.indigo)
                .clipShape(RoundedRectangle(cornerRadius: 9))
            VStack(alignment: .leading, spacing: 2) {
                Text(journey.name).font(.headline).lineLimit(1)
                Text([JourneyFormat.span(journeys.start(journey), journeys.end(journey)),
                      "\(trips.count) trip\(trips.count == 1 ? "" : "s")",
                      km >= 1 ? "\(Fmt.group(km)) km" : nil].compactMap { $0 }.joined(separator: " · "))
                    .font(.caption).foregroundColor(.secondary).lineLimit(1)
            }
        }
        .padding(.vertical, 2)
    }
}

enum JourneyFormat {
    static func span(_ a: Date?, _ b: Date?) -> String? {
        guard let a else { return nil }
        let f = DateFormatter()
        f.dateFormat = "d MMM"
        let y = DateFormatter()
        y.dateFormat = "d MMM yyyy"
        guard let b, !Calendar.current.isDate(a, inSameDayAs: b) else { return y.string(from: a) }
        return "\(f.string(from: a)) – \(y.string(from: b))"
    }

    static func days(_ a: Date?, _ b: Date?) -> Int {
        guard let a, let b else { return 0 }
        let c = Calendar.current
        return (c.dateComponents([.day], from: c.startOfDay(for: a), to: c.startOfDay(for: b)).day ?? 0) + 1
    }

    /// "1 day 9h", "15h"
    static func stay(_ s: TimeInterval) -> String {
        let h = Int((s / 3600).rounded())
        if h < 24 { return "\(h)h" }
        let d = h / 24, r = h % 24
        return "\(d) day\(d == 1 ? "" : "s")\(r > 0 ? " \(r)h" : "")"
    }

    /// Where a trip ended / started (city of the airport, or the place typed).
    static func place(_ t: Trip, end: Bool) -> String? {
        if let a = end ? t.toAirport : t.fromAirport { return a.city.isEmpty ? a.name : a.city }
        let s = (end ? t.to : t.from).trimmed
        return s.isEmpty ? nil : s
    }
}

/// One journey: map with all its trips, summary, timeline with the photos between trips, photos & videos.
struct JourneyDetailView: View {
    let journeyID: String

    @EnvironmentObject private var journeys: JourneyStore
    @EnvironmentObject private var store: TripStore
    @EnvironmentObject private var photos: PhotoStore
    @EnvironmentObject private var auth: AuthManager
    @Environment(\.dismiss) private var dismiss

    @State private var tracks: [UUID: [SIMD2<Double>]] = [:]
    @State private var editing = false
    @State private var adding = false
    @State private var confirmDelete = false
    @State private var viewing: ViewerStart?
    @State private var fullMap = false

    var body: some View {
        if let j = journeys.journey(journeyID) {
            content(j)
        } else {
            Text("This journey was deleted.").foregroundColor(.secondary)
        }
    }

    private func content(_ j: Journey) -> some View {
        let trips = journeys.trips(of: j)
        let items = mediaItems(j, trips)
        let map = TripMapView(track: [], from: nil, to: nil, showsCities: false,
                              photos: items.compactMap { $0.photo.mercator },
                              tracks: trips.compactMap { t in tracks[t.id].map { ColoredTrack(points: $0, color: t.kind.color) } })
        return List {
            if !trips.isEmpty {
                Section {
                    map.frame(height: 300)
                        .overlay(alignment: .topTrailing) {
                            Button { fullMap = true } label: {
                                Image(systemName: "arrow.up.left.and.arrow.down.right.circle.fill")
                                    .font(.system(size: 28))
                                    .symbolRenderingMode(.palette)
                                    .foregroundStyle(Color.white, Color.black.opacity(0.45))
                            }
                            .padding(8)
                        }
                        .listRowInsets(EdgeInsets())
                }
            }
            if !j.comment.isEmpty {
                Section("Comment") { Text(j.comment).font(.subheadline) }
            }
            summary(j, trips)
            timeline(j, trips, items)
            photosSection(j, trips, items)
            Section {
                if let url = j.webURL {
                    Link(destination: url) {
                        Label("Play the journey & make a video (website)", systemImage: "play.rectangle")
                    }
                }
                Button { editing = true } label: { Label("Edit name and comment", systemImage: "square.and.pencil") }
                Button(role: .destructive) { confirmDelete = true } label: { Label("Delete journey", systemImage: "trash") }
            } footer: {
                if journeys.shared[j.id] != nil { Text("This journey is shared by link on the website.") }
            }
        }
        .navigationTitle(j.name)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .navigationBarTrailing) {
                Button { adding = true } label: { Label("Add trips", systemImage: "plus") }
            }
        }
        .task(id: j.tripIds) {
            await photos.load(.journey(j.id))
            for t in trips {
                if photos.list(.trip(t.id)).isEmpty { await photos.load(.trip(t.id)) }
                if tracks[t.id] == nil {
                    let pts = await store.points(for: t)
                    let good = pts.filter(\.hasGoodPosition)
                    let step = max(1, good.count / 2000)
                    tracks[t.id] = stride(from: 0, to: good.count, by: step).map { good[$0].mercator }
                }
            }
        }
        .sheet(isPresented: $editing) {
            JourneyEditSheet(journeyID: j.id, tripIDs: []).environmentObject(journeys)
        }
        .sheet(isPresented: $adding) {
            AddTripsSheet(journeyID: j.id).environmentObject(journeys).environmentObject(store)
        }
        .fullScreenCover(item: $viewing) { start in
            PhotoViewer(items: { mediaItems(j, journeys.trips(of: j)) }, startID: start.id,
                        moves: stopChoices(trips), journeyID: j.id)
                .environmentObject(photos)
        }
        .fullScreenCover(isPresented: $fullMap) {
            ZStack(alignment: .topLeading) {
                map.ignoresSafeArea()
                Button { fullMap = false } label: {
                    Image(systemName: "xmark").font(.system(size: 17, weight: .semibold))
                        .frame(width: 42, height: 42).background(.ultraThinMaterial).clipShape(Circle())
                }
                .foregroundColor(.primary)
                .padding(12)
            }
        }
        .confirmationDialog("Delete this journey? Its trips (and their photos) are kept; photos added between the trips are deleted.",
                            isPresented: $confirmDelete, titleVisibility: .visible) {
            Button("Delete journey", role: .destructive) {
                Task {
                    do { try await journeys.delete(j.id); dismiss() }
                    catch { journeys.lastError = "Couldn't delete the journey: \(error.localizedDescription)" }
                }
            }
        }
    }

    // MARK: Sections

    private func summary(_ j: Journey, _ trips: [Trip]) -> some View {
        let start = journeys.start(j), end = journeys.end(j)
        let km = trips.reduce(0) { $0 + $1.stats.distance } / 1000
        let time = trips.reduce(0) { $0 + ($1.travelTime ?? $1.stats.duration ?? 0) }
        return Section("Summary") {
            if trips.isEmpty {
                Text("No trips yet. Tap + to add trips to this journey.").font(.subheadline).foregroundColor(.secondary)
            } else {
                Grid(alignment: .leading, horizontalSpacing: 16, verticalSpacing: 8) {
                    GridRow { stat("Trips", "\(trips.count)"); stat("Days", "\(JourneyFormat.days(start, end))") }
                    GridRow { stat("Distance", km >= 1 ? "\(Fmt.group(km)) km" : "—"); stat("Time travelling", Fmt.duration(time)) }
                    GridRow { stat("Dates", JourneyFormat.span(start, end) ?? "—").gridCellColumns(2) }
                }
                .padding(.vertical, 4)
            }
            if let e = journeys.lastError { Text(e).font(.caption).foregroundColor(.orange) }
        }
    }

    private func stat(_ label: String, _ value: String) -> some View {
        VStack(alignment: .leading, spacing: 1) {
            Text(label).font(.caption).foregroundColor(.secondary)
            Text(value).font(.system(.subheadline, design: .rounded).weight(.semibold)).monospacedDigit()
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder
    private func timeline(_ j: Journey, _ trips: [Trip], _ items: [MediaItem]) -> some View {
        if !trips.isEmpty {
            Section("Trips") {
                ForEach(0...trips.count, id: \.self) { k in
                    if k > 0, k < trips.count {
                        let prev = trips[k - 1], gap = trips[k].date.timeIntervalSince(prev.stats.lastFix ?? prev.date)
                        if gap >= 3 * 3600 {
                            Label("\(JourneyFormat.stay(gap))\(JourneyFormat.place(prev, end: true).map { " in \($0)" } ?? "")",
                                  systemImage: "bed.double")
                                .font(.caption).foregroundColor(.secondary)
                        }
                    }
                    let stops = items.filter { slot(of: $0, trips) == k && isStop($0) }
                    if !stops.isEmpty {
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 6) {
                                ForEach(stops) { item in
                                    Button { viewing = ViewerStart(id: item.id) } label: { Thumb(photo: item.photo).frame(width: 56, height: 56) }
                                        .buttonStyle(.plain)
                                }
                            }
                        }
                    }
                    if k < trips.count {
                        let t = trips[k]
                        NavigationLink(value: t.id) { TripRow(trip: t) }
                            .swipeActions {
                                Button {
                                    Task {
                                        do { try await journeys.remove(t.id, from: j.id) }
                                        catch { journeys.lastError = "Couldn't remove the trip: \(error.localizedDescription)" }
                                    }
                                } label: { Label("Remove", systemImage: "minus.circle") }
                                .tint(.orange)
                            }
                    }
                }
            }
        }
    }

    private func photosSection(_ j: Journey, _ trips: [Trip], _ items: [MediaItem]) -> some View {
        let owner = PhotoOwner.journey(j.id)
        return Section {
            MediaGrid(items: items, pending: photos.pendingList(owner)) { viewing = ViewerStart(id: $0.id) }
            AddMediaButtons(owner: owner, location: {
                trips.contains(where: \.isRecording) ? store.lastFix : nil
            })
            UploadStatus(owner: owner)
            if let r = photos.journeyResult {
                Text(r).font(.caption).foregroundColor(.secondary)
            }
        } header: {
            Text(items.isEmpty ? "Photos & videos" : "Photos & videos (\(items.count))")
        } footer: {
            Text("Add the photos and videos of the whole journey: those taken during a trip go to that trip, "
                 + "the others are shown between the trips, where they were taken.")
        }
    }

    // MARK: Photos of the journey

    private func isStop(_ item: MediaItem) -> Bool {
        if case .journey = item.owner { return true }
        return false
    }

    /// All photos: the trips' own and those between trips, in the order of the journey.
    private func mediaItems(_ j: Journey, _ trips: [Trip]) -> [MediaItem] {
        var out: [(MediaItem, Date)] = []
        for t in trips {
            for p in photos.list(.trip(t.id)) { out.append((MediaItem(photo: p, owner: .trip(t.id)), p.sortDate)) }
        }
        for p in photos.list(.journey(j.id)) {
            var item = MediaItem(photo: p, owner: .journey(j.id))
            let k = slot(of: item, trips)
            item.stopLabel = stopLabel(k, trips)
            let order: Date
            if trips.isEmpty { order = p.sortDate }
            else if k == 0 { order = trips[0].date.addingTimeInterval(-1) }
            else { order = (trips[k - 1].stats.lastFix ?? trips[k - 1].date).addingTimeInterval(1) }
            out.append((item, order))
        }
        return out.sorted { $0.1 < $1.1 }.map(\.0)
    }

    /// Slot k = before trip k (trips.count = after the last), same rules as the website.
    private func slot(of item: MediaItem, _ trips: [Trip]) -> Int {
        let p = item.photo
        if let a = p.after {
            if a.isEmpty { return 0 }
            if let i = trips.firstIndex(where: { $0.id.uuidString == a }) { return i + 1 }
        }
        guard let when = p.takenAt else { return trips.count }
        return trips.filter { $0.date < when }.count
    }

    private func stopLabel(_ k: Int, _ trips: [Trip]) -> String? {
        guard !trips.isEmpty else { return nil }
        if k == 0 { return "Before \(trips[0].route)" }
        let place = JourneyFormat.place(trips[k - 1], end: true).map { " · \($0)" } ?? ""
        return k == trips.count ? "After the last trip\(place)" : "After \(trips[k - 1].route)\(place)"
    }

    private func stopChoices(_ trips: [Trip]) -> [StopChoice] {
        [StopChoice(value: "", label: stopLabel(0, trips) ?? "Start")]
            + trips.indices.map { i in StopChoice(value: trips[i].id.uuidString, label: stopLabel(i + 1, trips) ?? "") }
    }
}

/// New journey, or name / comment of an existing one.
struct JourneyEditSheet: View {
    let journeyID: String?
    /// New journey: trips to put in it.
    let tripIDs: [UUID]

    @EnvironmentObject private var journeys: JourneyStore
    @Environment(\.dismiss) private var dismiss
    @State private var name = ""
    @State private var comment = ""
    @State private var saving = false
    @State private var error: String?

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("Name, e.g. Norway in winter", text: $name)
                    TextField("Comment (optional)", text: $comment, axis: .vertical).lineLimit(2...6)
                }
                if let error { Text(error).foregroundColor(.orange) }
            }
            .navigationTitle(journeyID == nil ? "New journey" : "Edit journey")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    if saving { ProgressView() } else {
                        Button(journeyID == nil ? "Create" : "Save") { save() }
                            .disabled(name.trimmed.isEmpty)
                    }
                }
            }
            .onAppear {
                if let id = journeyID, let j = journeys.journey(id) { name = j.name; comment = j.comment }
            }
        }
        .presentationDetents([.medium])
    }

    private func save() {
        saving = true
        Task {
            do {
                if let id = journeyID { try await journeys.update(id, name: name, comment: comment) }
                else { try await journeys.create(name: name, comment: comment, trips: tripIDs) }
                dismiss()
            } catch {
                self.error = "That didn't work: \(error.localizedDescription)"
            }
            saving = false
        }
    }
}

/// Pick trips to add to a journey (a trip in another journey moves).
struct AddTripsSheet: View {
    let journeyID: String

    @EnvironmentObject private var journeys: JourneyStore
    @EnvironmentObject private var store: TripStore
    @Environment(\.dismiss) private var dismiss
    @State private var selected: Set<UUID> = []
    @State private var saving = false
    @State private var error: String?

    var body: some View {
        let inThis = Set(journeys.journey(journeyID)?.tripIds ?? [])
        let candidates = store.trips.filter { !$0.isRecording && !inThis.contains($0.id.uuidString) }
        NavigationStack {
            List {
                if candidates.isEmpty {
                    Text("All your trips are already in this journey.").foregroundColor(.secondary)
                }
                ForEach(candidates) { t in
                    Button {
                        if selected.contains(t.id) { selected.remove(t.id) } else { selected.insert(t.id) }
                    } label: {
                        HStack(spacing: 10) {
                            Image(systemName: selected.contains(t.id) ? "checkmark.circle.fill" : "circle")
                                .foregroundColor(selected.contains(t.id) ? .accentColor : .secondary)
                                .font(.title3)
                            VStack(alignment: .leading, spacing: 2) {
                                Label(t.title, systemImage: t.kind.icon).font(.subheadline).lineLimit(1)
                                HStack(spacing: 4) {
                                    Text(t.date, style: .date)
                                    if let other = journeys.journey(for: t.id) { Text("· moves from “\(other.name)”") }
                                }
                                .font(.caption).foregroundColor(.secondary)
                            }
                        }
                    }
                    .foregroundColor(.primary)
                }
                if let error { Text(error).foregroundColor(.orange) }
            }
            .navigationTitle("Add trips")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    if saving { ProgressView() } else {
                        Button(selected.isEmpty ? "Add" : "Add \(selected.count)") { save() }.disabled(selected.isEmpty)
                    }
                }
            }
        }
    }

    private func save() {
        saving = true
        Task {
            do { try await journeys.add(Array(selected), to: journeyID); dismiss() }
            catch { self.error = "Couldn't add the trips: \(error.localizedDescription)" }
            saving = false
        }
    }
}

/// "Journey" section on a trip's page.
struct TripJourneySection: View {
    let trip: Trip

    @EnvironmentObject private var journeys: JourneyStore
    @EnvironmentObject private var auth: AuthManager
    @State private var creating = false
    @State private var working = false

    var body: some View {
        if auth.account != nil {
            Section("Journey") {
                if let j = journeys.journey(for: trip.id) {
                    NavigationLink(value: TripsRoute.journey(j.id)) {
                        Label(j.name, systemImage: "map")
                    }
                    Button(role: .destructive) {
                        run { try await journeys.remove(trip.id, from: j.id) }
                    } label: {
                        Label("Remove from journey", systemImage: "minus.circle")
                    }
                    .disabled(working)
                } else {
                    Menu {
                        ForEach(journeys.journeys) { j in
                            Button(j.name) { run { try await journeys.add([trip.id], to: j.id) } }
                        }
                        if !journeys.journeys.isEmpty { Divider() }
                        Button { creating = true } label: { Label("New journey…", systemImage: "plus") }
                    } label: {
                        Label(working ? "Adding…" : "Add to a journey", systemImage: "plus.circle")
                    }
                    .disabled(working)
                }
            }
            .sheet(isPresented: $creating) {
                JourneyEditSheet(journeyID: nil, tripIDs: [trip.id]).environmentObject(journeys)
            }
        }
    }

    private func run(_ action: @escaping () async throws -> Void) {
        working = true
        Task {
            do { try await action() } catch { journeys.lastError = error.localizedDescription }
            working = false
        }
    }
}
