import SwiftUI

@main
struct AeroGPSApp: App {
    @StateObject private var sensors = SensorManager()
    @StateObject private var trips = TripStore()
    // AuthManager starts Firebase (when configured), so it is created before CloudSync uses it.
    @StateObject private var auth = AuthManager()
    @StateObject private var cloud = CloudSync()
    @Environment(\.scenePhase) private var scenePhase

    var body: some Scene {
        WindowGroup {
            TabView {
                ContentView()
                    .tabItem { Label("Data", systemImage: "list.bullet.rectangle") }
                MapScreen()
                    .tabItem { Label("Map", systemImage: "map") }
                TripsScreen()
                    .tabItem { Label("Trips", systemImage: "airplane") }
                ProfileScreen()
                    .tabItem { Label("Profile", systemImage: "person.crop.circle") }
            }
            .environmentObject(sensors)
            .environmentObject(trips)
            .environmentObject(auth)
            .environmentObject(cloud)
            .onAppear {
                let store = trips
                sensors.onFix = { [weak store] l in store?.ingest(l) }
                sensors.start()
                cloud.attach(trips)
                cloud.setUser(auth.account?.uid)
            }
            .onChange(of: auth.account?.uid) { uid in
                cloud.setUser(uid)
            }
            .onChange(of: scenePhase) { phase in
                if phase == .active { cloud.schedule(after: 1) }
            }
            .onOpenURL { url in
                auth.handle(url)
            }
        }
    }
}
