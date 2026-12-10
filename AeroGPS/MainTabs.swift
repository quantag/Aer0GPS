import SwiftUI

/// Journeys tab: the journeys list with its own navigation (journey → trip).
struct JourneysTab: View {
    var body: some View {
        NavigationStack {
            JourneysView()
                .navigationDestination(for: UUID.self) { id in TripDetailView(tripID: id) }
                .navigationDestination(for: TripsRoute.self) { route in
                    switch route {
                    case .journeys: JourneysView()
                    case .journey(let id): JourneyDetailView(journeyID: id)
                    }
                }
        }
    }
}

/// Photos tab: every photo and video, grouped by journey (with the photos of its trips) and by trip.
struct PhotosTab: View {
    @EnvironmentObject private var photos: PhotoStore
    @EnvironmentObject private var store: TripStore
    @EnvironmentObject private var journeys: JourneyStore
    @EnvironmentObject private var auth: AuthManager

    @State private var onlyVideos = false
    @State private var viewing: GroupStart?
    @State private var loadingAll = false

    struct MediaGroup: Identifiable {
        let id: String
        let title: String
        let subtitle: String?
        let icon: String
        let color: Color
        let journeyID: String?
        let tripID: UUID?
        let items: [MediaItem]
        let date: Date
    }

    struct GroupStart: Identifiable {
        let group: String
        let photo: String
        var id: String { group + "/" + photo }
    }

    private func media(_ owner: PhotoOwner) -> [MediaItem] {
        photos.list(owner).map { MediaItem(photo: $0, owner: owner) }
    }

    private var groups: [MediaGroup] {
        var out: [MediaGroup] = []
        var inJourney = Set<UUID>()
        for j in journeys.journeys {
            let trips = journeys.trips(of: j)
            trips.forEach { inJourney.insert($0.id) }
            var items = media(.journey(j.id))
            for t in trips { items += media(.trip(t.id)) }
            items.sort { $0.photo.sortDate < $1.photo.sortDate }
            guard !items.isEmpty else { continue }
            out.append(MediaGroup(id: "j-\(j.id)", title: j.name,
                             subtitle: JourneyFormat.span(journeys.start(j), journeys.end(j)),
                             icon: "map.fill", color: .indigo, journeyID: j.id, tripID: nil,
                             items: items, date: journeys.start(j) ?? items[0].photo.sortDate))
        }
        for t in store.trips where !inJourney.contains(t.id) {
            let items = media(.trip(t.id))
            guard !items.isEmpty else { continue }
            out.append(MediaGroup(id: "t-\(t.id)", title: t.title, subtitle: Fmt.day.string(from: t.date),
                             icon: t.kind.icon, color: t.kind.color, journeyID: nil, tripID: t.id,
                             items: items, date: t.date))
        }
        return out.sorted { $0.date > $1.date }
    }

    private func shown(_ g: MediaGroup) -> [MediaItem] {
        onlyVideos ? g.items.filter(\.photo.isVideo) : g.items
    }

    var body: some View {
        let all = groups
        let total = all.reduce(0) { $0 + $1.items.count }
        let videos = all.reduce(0) { $0 + $1.items.filter(\.photo.isVideo).count }
        NavigationStack {
            List {
                if auth.account == nil {
                    Text("Sign in on the Profile tab to keep photos and videos of your trips.")
                        .font(.subheadline).foregroundColor(.secondary)
                } else if all.isEmpty {
                    if loadingAll {
                        HStack { ProgressView(); Text("Loading photos…").foregroundColor(.secondary) }
                    } else {
                        Text("No photos yet. Add them from a trip or a journey, or take them while recording a trip.")
                            .font(.subheadline).foregroundColor(.secondary)
                    }
                } else {
                    Section {
                        Picker("Show", selection: $onlyVideos) {
                            Text("All (\(total))").tag(false)
                            Text("Videos (\(videos))").tag(true)
                        }
                        .pickerStyle(.segmented)
                        .listRowBackground(Color.clear)
                        .listRowInsets(EdgeInsets())
                    }
                    ForEach(all) { g in
                        let items = shown(g)
                        if !items.isEmpty {
                            Section {
                                MediaGrid(items: items, pending: []) { viewing = GroupStart(group: g.id, photo: $0.id) }
                            } header: {
                                if let id = g.journeyID {
                                    NavigationLink(value: TripsRoute.journey(id)) { header(g, count: items.count) }.buttonStyle(.plain)
                                } else if let id = g.tripID {
                                    NavigationLink(value: id) { header(g, count: items.count) }.buttonStyle(.plain)
                                }
                            }
                        }
                    }
                }
                if !photos.pending.isEmpty {
                    Section("Waiting to upload") {
                        MediaGrid(items: [], pending: photos.pending) { _ in }
                    }
                }
            }
            .navigationTitle("Photos")
            .navigationDestination(for: UUID.self) { id in TripDetailView(tripID: id) }
            .navigationDestination(for: TripsRoute.self) { route in
                switch route {
                case .journeys: JourneysView()
                case .journey(let id): JourneyDetailView(journeyID: id)
                }
            }
            .task(id: auth.account?.uid) { await reload() }
            .refreshable { await reload() }
            .fullScreenCover(item: $viewing) { start in
                PhotoViewer(items: { groups.first { $0.id == start.group }.map(shown) ?? [] }, startID: start.photo)
                    .environmentObject(photos)
            }
        }
    }

    private func header(_ g: MediaGroup, count: Int) -> some View {
        HStack(spacing: 8) {
            Image(systemName: g.icon).foregroundColor(g.color)
            Text(g.title).lineLimit(1)
            if let s = g.subtitle {
                Text(s).foregroundColor(.secondary).lineLimit(1)
            }
            Spacer()
            Text("\(count)").foregroundColor(.secondary)
            Image(systemName: "chevron.right").font(.caption2).foregroundColor(.secondary)
        }
        .font(.subheadline.weight(.semibold))
        .textCase(nil)
    }

    private func reload() async {
        guard auth.account != nil else { return }
        loadingAll = true
        await photos.loadAll()
        loadingAll = false
    }
}
