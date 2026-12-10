import SwiftUI
import PhotosUI
import FirebaseAuth
import FirebaseFirestore

/// Community profile, like on Instagram: picture, name, @username, bio, and whether others may see it.
/// Same data as the website (website/js/profile.js):
///   private settings  users/{uid}/settings/profile
///     {name, username, bio, avatar: {id, url, thumb} | null, public, show: {distance, trips, time, countries, kinds}}
///   public profile    profiles/{uid}  {username, name, bio, avatar, stats, updatedAt}   (only while public)
///   usernames/{username} = {uid}   reserves the @username
/// Nothing is public until "Public profile" is switched on.
struct CommunityProfile: Equatable {
    struct Avatar: Equatable { var id: String; var url: String; var thumb: String }
    struct Show: Equatable {
        var distance = true, trips = true, time = false, countries = true, kinds = true
    }

    var name = ""
    var username = ""
    var bio = ""
    var avatar: Avatar?
    var isPublic = false
    var show = Show()

    init() {}

    init(_ d: [String: Any]) {
        name = d["name"] as? String ?? ""
        username = d["username"] as? String ?? ""
        bio = d["bio"] as? String ?? ""
        if let a = d["avatar"] as? [String: Any], let id = a["id"] as? String, let url = a["url"] as? String {
            avatar = Avatar(id: id, url: url, thumb: a["thumb"] as? String ?? url)
        }
        isPublic = d["public"] as? Bool ?? false
        if let s = d["show"] as? [String: Any] {
            show.distance = s["distance"] as? Bool ?? true
            show.trips = s["trips"] as? Bool ?? true
            show.time = s["time"] as? Bool ?? false
            show.countries = s["countries"] as? Bool ?? true
            show.kinds = s["kinds"] as? Bool ?? true
        }
    }

    var settingsRecord: [String: Any] {
        let a: Any = avatar.map { ["id": $0.id, "url": $0.url, "thumb": $0.thumb] as Any } ?? NSNull()
        return ["name": name, "username": username, "bio": bio, "public": isPublic, "avatar": a,
         "show": ["distance": show.distance, "trips": show.trips, "time": show.time, "countries": show.countries, "kinds": show.kinds]]
    }

    var avatarURL: URL? { avatar.flatMap { PhotoAPI.absolute($0.thumb) } }

    static let usernameChars = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyz0123456789_.")
    static let reserved: Set<String> = ["admin", "administrator", "aerogps", "support", "help", "root", "moderator",
                                        "official", "staff", "team", "system", "null", "undefined"]

    /// nil when fine, else why not.
    static func problem(with u: String) -> String? {
        if u.count < 3 || u.count > 30 || !u.unicodeScalars.allSatisfy(usernameChars.contains) {
            return "3–30 characters: small letters, numbers, dots and underscores."
        }
        if reserved.contains(u) || u.contains("aerogps") { return "This username isn't available." }
        return nil
    }
}

/// Numbers a profile may show (only the ones switched on), from the trips on this phone.
struct ProfileStats: Equatable {
    var km: Int?, trips: Int?, hours: Int?, countries: Int?, kinds: [String: Int]?, since: Int?

    init(trips all: [Trip], show: CommunityProfile.Show) {
        let trips = all.filter { !$0.isRecording }
        var dist = 0.0, time = 0.0, countries = Set<String>(), byKind: [TripKind: Double] = [:]
        for t in trips {
            dist += t.stats.distance
            time += t.travelTime ?? 0
            byKind[t.kind, default: 0] += t.stats.distance
            for a in [t.fromAirport, t.toAirport].compactMap({ $0 }) { countries.insert(a.country) }
        }
        if show.distance { km = Int((dist / 1000).rounded()) }
        if show.trips { self.trips = trips.count }
        if show.time { hours = Int((time / 3600).rounded()) }
        if show.countries { self.countries = countries.count }
        if show.kinds {
            kinds = Dictionary(uniqueKeysWithValues: TripKind.allCases.compactMap { k in
                byKind[k].map { (k.rawValue, Int(($0 / 1000).rounded())) } })
        }
        if let first = trips.map(\.date).min() { since = Calendar.current.component(.year, from: first) }
    }

    var record: [String: Any] {
        var r: [String: Any] = [:]
        if let km { r["km"] = km }
        if let trips { r["trips"] = trips }
        if let hours { r["hours"] = hours }
        if let countries { r["countries"] = countries }
        if let kinds { r["kinds"] = kinds }
        if let since { r["since"] = since }
        return r
    }
}

@MainActor
final class ProfileStore: ObservableObject {
    @Published private(set) var profile = CommunityProfile()
    @Published private(set) var loaded = false
    @Published var lastError: String?

    private(set) var uid: String?
    private weak var store: TripStore?
    private var db: Firestore { Firestore.firestore() }

    func attach(_ store: TripStore) { self.store = store }

    func setUser(_ uid: String?) {
        guard uid != self.uid else { return }
        self.uid = uid
        profile = CommunityProfile(); loaded = false
        if uid != nil { Task { await load() } }
    }

    private var settingsRef: DocumentReference? {
        uid.map { db.collection("users").document($0).collection("settings").document("profile") }
    }

    func load() async {
        guard let ref = settingsRef else { return }
        do {
            let d = try await ref.getDocument()
            profile = CommunityProfile(d.data() ?? [:])
            if profile.name.isEmpty, let n = Auth.auth().currentUser?.displayName { profile.name = n }
            loaded = true
            await syncStats()
        } catch {
            lastError = "Couldn't load your profile: \(error.localizedDescription)"
        }
    }

    private func stats(_ p: CommunityProfile) -> ProfileStats { ProfileStats(trips: store?.trips ?? [], show: p.show) }

    private func publicRecord(_ p: CommunityProfile) -> [String: Any] {
        let a: Any = p.avatar.map { ["url": $0.url, "thumb": $0.thumb] as Any } ?? NSNull()
        return ["username": p.username, "name": p.name, "bio": p.bio, "avatar": a,
         "stats": stats(p).record, "updatedAt": Int(Date().timeIntervalSince1970 * 1000)]
    }

    /// Saves and makes the public side match: @username reservation, profiles/{uid}, the name next to public photos.
    func save(_ next: CommunityProfile) async throws {
        guard let uid, let settingsRef else { return }
        let old = profile
        let batch = db.batch()
        if next.isPublic {
            if next.username != old.username || !old.isPublic {
                let taken = try await db.collection("usernames").document(next.username).getDocument()
                if taken.exists, taken.data()?["uid"] as? String != uid {
                    throw PhotoAPI.failure("@\(next.username) is already taken. Try another username.")
                }
                if !taken.exists { batch.setData(["uid": uid], forDocument: db.collection("usernames").document(next.username)) }
            }
            batch.setData(publicRecord(next), forDocument: db.collection("profiles").document(uid))
        } else if old.isPublic {
            batch.deleteDocument(db.collection("profiles").document(uid))
        }
        if old.isPublic, !old.username.isEmpty, old.username != next.username || !next.isPublic {
            batch.deleteDocument(db.collection("usernames").document(old.username))
        }
        batch.setData(next.settingsRecord, forDocument: settingsRef)
        try await batch.commit()
        if let a = old.avatar, a.id != next.avatar?.id { try? await PhotoAPI.deleteFiles([a.id]) }   // old picture
        profile = next
        await tellPhotoService()
    }

    /// How you appear next to your public photos (name, picture, link to your profile while public).
    private func tellPhotoService() async {
        guard let user = Auth.auth().currentUser, let token = try? await user.getIDToken() else { return }
        var r = URLRequest(url: PhotoAPI.site.appendingPathComponent("api/wall/me"), timeoutInterval: 20)
        r.httpMethod = "POST"
        r.setValue("application/json", forHTTPHeaderField: "Content-Type")
        r.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        let avatar: Any = profile.avatar.map { $0.id as Any } ?? NSNull()
        let username: Any = profile.isPublic ? profile.username as Any : NSNull()
        let body: [String: Any] = ["name": profile.name, "avatar": avatar, "username": username]
        r.httpBody = try? JSONSerialization.data(withJSONObject: body)
        _ = try? await URLSession.shared.data(for: r)
    }

    /// Public numbers follow your trips.
    func syncStats() async {
        guard let uid, loaded, profile.isPublic, !profile.username.isEmpty else { return }
        let ref = db.collection("profiles").document(uid)
        let now = stats(profile).record
        if let cur = try? await ref.getDocument(), let s = cur.data()?["stats"] as? [String: Any],
           NSDictionary(dictionary: s).isEqual(to: now) { return }
        try? await ref.setData(publicRecord(profile))
    }

    /// Uploads a new profile picture (kept only once the profile is saved).
    func uploadPicture(_ data: Data) async throws -> CommunityProfile.Avatar {
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("avatar-\(UUID().uuidString).jpg")
        let img = UIImage(data: data)?.resized(maxSide: 1200)
        try (img?.jpegData(compressionQuality: 0.9) ?? data).write(to: file)
        defer { try? FileManager.default.removeItem(at: file) }
        let info = try await PhotoAPI.upload(file: file)
        return .init(id: info.id, url: info.url, thumb: info.thumb)
    }

    var webURL: URL? {
        profile.isPublic ? URL(string: "https://aerogps.site/trips.html#/u/\(profile.username)") : nil
    }
}

// MARK: - Views

struct ProfileAvatar: View {
    let profile: CommunityProfile
    var size: CGFloat = 56

    /// Your own picture if you chose one, otherwise the one from your Google/Apple sign-in.
    private var url: URL? { profile.avatarURL ?? Auth.auth().currentUser?.photoURL }

    var body: some View {
        if let url {
            AsyncImage(url: url) { img in img.resizable().scaledToFill() } placeholder: { initials }
                .frame(width: size, height: size)
                .clipShape(Circle())
        } else {
            initials
        }
    }

    private var initials: some View {
        let letters = profile.name.split(separator: " ").prefix(2).compactMap(\.first).map(String.init).joined()
        return Text(letters.isEmpty ? "?" : letters.uppercased())
            .font(.system(size: size * 0.38, weight: .bold))
            .foregroundColor(.white)
            .frame(width: size, height: size)
            .background(Circle().fill(Color.indigo))
    }
}

/// Edit your community profile.
struct CommunityProfileView: View {
    @EnvironmentObject private var profiles: ProfileStore
    @EnvironmentObject private var store: TripStore
    @Environment(\.dismiss) private var dismiss

    @State private var draft = CommunityProfile()
    @State private var picked: PhotosPickerItem?
    @State private var uploading = false
    @State private var saving = false
    @State private var error: String?
    @State private var started = false

    var body: some View {
        Form {
            Section {
                HStack(spacing: 16) {
                    ZStack {
                        ProfileAvatar(profile: draft, size: 84)
                        if uploading { ProgressView().frame(width: 84, height: 84).background(Circle().fill(.black.opacity(0.35))) }
                    }
                    VStack(alignment: .leading, spacing: 8) {
                        PhotosPicker(selection: $picked, matching: .images) {
                            Text(draft.avatar == nil ? "Add picture" : "Change picture")
                        }
                        if draft.avatar != nil {
                            Button("Use sign-in picture", role: .destructive) { draft.avatar = nil }.font(.subheadline)
                        }
                    }
                }
                .padding(.vertical, 4)
                TextField("Name", text: $draft.name)
                    .textContentType(.name)
                HStack(spacing: 2) {
                    Text("@").foregroundColor(.secondary)
                    TextField("username", text: $draft.username)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .onChange(of: draft.username) { v in
                            let clean = String(v.lowercased().unicodeScalars.filter(CommunityProfile.usernameChars.contains))
                            if clean != v { draft.username = clean }
                        }
                }
                TextField("Bio: a line about you and how you travel", text: $draft.bio, axis: .vertical)
                    .lineLimit(2...5)
                    .onChange(of: draft.bio) { v in if v.count > 150 { draft.bio = String(v.prefix(150)) } }
            } footer: {
                if !draft.username.isEmpty, let p = CommunityProfile.problem(with: draft.username) {
                    Text(p).foregroundColor(.orange)
                } else {
                    Text("Your @username is your profile's address.")
                }
            }

            Section {
                Toggle(isOn: $draft.isPublic) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(draft.isPublic ? "🌍 Public profile" : "🔒 Private profile")
                        Text(draft.isPublic ? "Anyone can see your profile with the things you choose below, and your public photos."
                                            : "Only you can see your profile. Nothing is shared.")
                            .font(.caption).foregroundColor(.secondary)
                    }
                }
                if draft.isPublic {
                    Toggle("Distance (km)", isOn: $draft.show.distance)
                    Toggle("Number of trips", isOn: $draft.show.trips)
                    Toggle("Number of countries", isOn: $draft.show.countries)
                    Toggle("Time travelling", isOn: $draft.show.time)
                    Toggle("How you travel (by type)", isOn: $draft.show.kinds)
                }
            } header: {
                Text("Who can see it")
            } footer: {
                Text("Your trips, journeys, routes and private photos are never shown.")
            }

            Section("How others see you") {
                ProfilePreview(profile: draft, stats: ProfileStats(trips: store.trips, show: draft.show))
            }

            if profiles.profile.isPublic, let url = profiles.webURL {
                Section {
                    Link(destination: url) { Label("Open your profile page", systemImage: "safari") }
                    ShareLink(item: url) { Label("Share your profile", systemImage: "square.and.arrow.up") }
                }
            }
            if let error { Section { Text(error).foregroundColor(.orange) } }
        }
        .navigationTitle("Your profile")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .confirmationAction) {
                if saving { ProgressView() } else {
                    Button("Save") { save() }.disabled(uploading || draft == profiles.profile)
                }
            }
        }
        .onAppear {
            if !started { draft = profiles.profile; started = true }
        }
        .onChange(of: picked) { item in
            guard let item else { return }
            picked = nil
            uploading = true
            Task {
                do {
                    guard let data = try await item.loadTransferable(type: Data.self) else { throw PhotoAPI.failure("Couldn't read the picture.") }
                    draft.avatar = try await profiles.uploadPicture(data)
                } catch { self.error = error.localizedDescription }
                uploading = false
            }
        }
    }

    private func save() {
        error = nil
        draft.name = draft.name.trimmed
        draft.bio = draft.bio.trimmed
        if draft.name.isEmpty { error = "Enter your name."; return }
        if draft.isPublic {
            if draft.username.isEmpty { error = "Choose a username for your public profile."; return }
            if let p = CommunityProfile.problem(with: draft.username) { error = p; return }
        }
        saving = true
        Task {
            do { try await profiles.save(draft); dismiss() }
            catch { self.error = error.localizedDescription }
            saving = false
        }
    }
}

/// The Instagram-like header: picture, name, @username, numbers, bio, how you travel.
struct ProfilePreview: View {
    let profile: CommunityProfile
    let stats: ProfileStats

    var body: some View {
        if !profile.isPublic {
            HStack(spacing: 12) {
                ProfileAvatar(profile: profile, size: 48)
                VStack(alignment: .leading) {
                    Text(profile.name.isEmpty ? "Your name" : profile.name).font(.headline)
                    Text("🔒 This profile is private.").font(.caption).foregroundColor(.secondary)
                }
            }
        } else {
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 14) {
                    ProfileAvatar(profile: profile, size: 72)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(profile.name.isEmpty ? "Your name" : profile.name).font(.title3.weight(.bold))
                        if !profile.username.isEmpty { Text("@\(profile.username)").font(.subheadline).foregroundColor(.secondary) }
                    }
                }
                HStack(spacing: 16) {
                    if let km = stats.km { number(Fmt.group(Double(km)), "km") }
                    if let n = stats.trips { number("\(n)", n == 1 ? "trip" : "trips") }
                    if let n = stats.countries { number("\(n)", n == 1 ? "country" : "countries") }
                    if let h = stats.hours { number(Fmt.group(Double(h)), "hours") }
                }
                if !profile.bio.isEmpty { Text(profile.bio).font(.subheadline) }
                if let kinds = stats.kinds, kinds.values.reduce(0, +) > 0 {
                    let total = Double(kinds.values.reduce(0, +))
                    let list = TripKind.allCases.compactMap { k in kinds[k.rawValue].flatMap { $0 > 0 ? (k, Double($0)) : nil } }
                    GeometryReader { geo in
                        HStack(spacing: 2) {
                            ForEach(list, id: \.0) { k, v in
                                k.color.frame(width: max(3, (geo.size.width - CGFloat(list.count - 1) * 2) * v / total))
                            }
                        }
                    }
                    .frame(height: 8)
                    .clipShape(RoundedRectangle(cornerRadius: 4))
                    HStack(spacing: 10) {
                        ForEach(list, id: \.0) { k, v in
                            Label("\(Int((100 * v / total).rounded()))%", systemImage: k.icon)
                                .font(.caption).foregroundColor(.secondary)
                        }
                    }
                }
                if let y = stats.since { Text("Travelling with AeroGPS since \(String(y))").font(.caption).foregroundColor(.secondary) }
            }
            .padding(.vertical, 4)
        }
    }

    private func number(_ v: String, _ label: String) -> some View {
        HStack(spacing: 3) {
            Text(v).font(.headline).monospacedDigit()
            Text(label).font(.subheadline).foregroundColor(.secondary)
        }
    }
}
