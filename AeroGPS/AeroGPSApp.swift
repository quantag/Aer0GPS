import SwiftUI

@main
struct AeroGPSApp: App {
    @StateObject private var sensors = SensorManager()
    @StateObject private var trips = TripStore()
    // AuthManager starts Firebase (when configured), so it is created before CloudSync uses it.
    @StateObject private var auth = AuthManager()
    @StateObject private var cloud = CloudSync()
    @StateObject private var photos = PhotoStore()
    @StateObject private var journeys = JourneyStore()
    @StateObject private var profiles = ProfileStore()
    @Environment(\.scenePhase) private var scenePhase

    var body: some Scene {
        WindowGroup {
            TabView {
                FeedScreen()
                    .tabItem { Label("Feed", systemImage: "house") }
                // Map and Data live inside Trips while a trip is recording.
                TripsScreen()
                    .tabItem { Label("Trips", systemImage: "airplane") }
                JourneysTab()
                    .tabItem { Label("Journeys", systemImage: "map.fill") }
                PhotosTab()
                    .tabItem { Label("Photos", systemImage: "photo.on.rectangle") }
                ProfileScreen()
                    .tabItem { Label("Profile", systemImage: "person.crop.circle") }
            }
            .environmentObject(sensors)
            .environmentObject(trips)
            .environmentObject(auth)
            .environmentObject(cloud)
            .environmentObject(photos)
            .environmentObject(journeys)
            .environmentObject(profiles)
            .onAppear {
                let store = trips
                sensors.onFix = { [weak store] l in store?.ingest(l) }
                sensors.start()
                cloud.attach(trips)
                cloud.setUser(auth.account?.uid)
                journeys.attach(trips)
                photos.attach(trips, journeys: journeys)
                let syncDelete = trips.onDelete
                let js = journeys
                trips.onDelete = { [weak js] id in
                    syncDelete?(id)
                    js?.tripDeleted(id)               // a deleted trip leaves its journey
                }
                journeys.setUser(auth.account?.uid)
                photos.setUser(auth.account?.uid)
                profiles.attach(trips)
                profiles.setUser(auth.account?.uid)
            }
            .onChange(of: auth.account?.uid) { uid in
                cloud.setUser(uid)
                journeys.setUser(uid)
                photos.setUser(uid)
                profiles.setUser(uid)
            }
            .onChange(of: scenePhase) { phase in
                if phase == .active {
                    cloud.schedule(after: 1)
                    photos.uploadPending()
                    Task { await journeys.load() }
                    Task { await profiles.load() }            // picks up changes made on the web; also refreshes public numbers
                }
            }
            .onOpenURL { url in
                auth.handle(url)
            }
        }
    }
}
