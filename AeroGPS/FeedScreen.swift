import SwiftUI
import AVKit

/// One public photo or video on the wall (aerogps.site/api/wall): photos their owners made public.
struct FeedPost: Identifiable, Decodable, Hashable {
    let id: String
    let url: String
    let thumb: String
    let place: String?
    let name: String?
    let caption: String?
    let avatar: String?
    let user: String?
    let kind: String?
    let video: String?
    /// A journey animation made with AeroGPS (vertical 9:16 video).
    let animation: Bool?

    var isAnimation: Bool { animation == true }

    var imageURL: URL? { PhotoAPI.absolute(url) }
    var avatarURL: URL? { avatar.flatMap(PhotoAPI.absolute) }
    var videoURL: URL? { kind == "video" ? video.flatMap(PhotoAPI.absolute) : nil }
    var profileURL: URL? { user.map { URL(string: "https://aerogps.site/trips.html#/u/\($0)")! } }
    var displayName: String { (name?.isEmpty == false ? name! : nil) ?? user ?? "Traveller" }
}

@MainActor
final class FeedStore: ObservableObject {
    @Published private(set) var posts: [FeedPost] = []
    @Published private(set) var loaded = false
    @Published var error: String?

    func load() async {
        struct Answer: Decodable { let items: [FeedPost] }
        do {
            var r = URLRequest(url: PhotoAPI.site.appendingPathComponent("api/wall"), timeoutInterval: 20)
            r.cachePolicy = .reloadRevalidatingCacheData
            let (data, response) = try await URLSession.shared.data(for: r)
            guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw URLError(.badServerResponse) }
            posts = try JSONDecoder().decode(Answer.self, from: data).items
            error = nil
        } catch {
            if posts.isEmpty { self.error = "Couldn't load the feed. Pull down to try again." }
        }
        loaded = true
    }
}

/// Feed tab (first tab): travellers' public photos and videos, Instagram style.
struct FeedScreen: View {
    @StateObject private var feed = FeedStore()

    var body: some View {
        NavigationStack {
            ScrollView {
                LazyVStack(spacing: 18) {
                    if !feed.loaded {
                        ProgressView().padding(.top, 80)
                    } else if let e = feed.error {
                        message(e, icon: "wifi.exclamationmark")
                    } else if feed.posts.isEmpty {
                        message("No public photos yet. Make a photo public from a trip on aerogps.site and it appears here.",
                                icon: "photo.on.rectangle.angled")
                    }
                    ForEach(feed.posts) { FeedPostView(post: $0) }
                }
                .padding(.bottom, 20)
            }
            .navigationTitle("Feed")
            .refreshable { await feed.load() }
            .task { if !feed.loaded { await feed.load() } }
        }
    }

    private func message(_ text: String, icon: String) -> some View {
        VStack(spacing: 10) {
            Image(systemName: icon).font(.largeTitle).foregroundColor(.secondary)
            Text(text).font(.subheadline).foregroundColor(.secondary).multilineTextAlignment(.center)
        }
        .padding(.horizontal, 32).padding(.top, 80)
    }
}

struct FeedPostView: View {
    let post: FeedPost
    @State private var player: AVPlayer?
    @Environment(\.openURL) private var openURL

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            header
            media
            if let c = post.caption, !c.isEmpty {
                (Text(post.displayName).bold() + Text("  ") + Text(c))
                    .font(.subheadline)
                    .padding(.horizontal, 12)
            }
        }
        .onDisappear { player?.pause() }
    }

    private var header: some View {
        HStack(spacing: 10) {
            FeedAvatar(post: post)
            VStack(alignment: .leading, spacing: 1) {
                Text(post.displayName).font(.subheadline.weight(.semibold))
                if post.isAnimation {
                    Label(post.place?.isEmpty == false ? post.place! : "Journey", systemImage: "airplane.departure")
                        .font(.caption).foregroundColor(.secondary)
                } else if let p = post.place, !p.isEmpty {
                    Text(p).font(.caption).foregroundColor(.secondary)
                }
            }
            Spacer()
        }
        .padding(.horizontal, 12)
        .contentShape(Rectangle())
        .onTapGesture { if let u = post.profileURL { openURL(u) } }
    }

    /// 4:5 like Instagram (journey animations 9:16, like a reel); a video shows its poster with a play button until tapped.
    private var media: some View {
        Color(.secondarySystemBackground)
            .aspectRatio(post.isAnimation ? 9 / 16 : 4 / 5, contentMode: .fit)
            .overlay {
                if let player {
                    VideoPlayer(player: player)
                } else {
                    AsyncImage(url: post.imageURL) { phase in
                        if let img = phase.image {
                            img.resizable().scaledToFill()
                        } else if phase.error != nil {
                            Image(systemName: "photo").font(.largeTitle).foregroundColor(.secondary)
                        } else {
                            ProgressView()
                        }
                    }
                    if post.isAnimation {
                        VStack {
                            HStack {
                                Label("Journey animation", systemImage: "map")
                                    .font(.caption.weight(.semibold))
                                    .padding(.horizontal, 8).padding(.vertical, 4)
                                    .background(.ultraThinMaterial).clipShape(Capsule())
                                Spacer()
                            }
                            Spacer()
                        }
                        .padding(10)
                    }
                    if post.videoURL != nil {
                        Image(systemName: "play.fill")
                            .font(.system(size: 26))
                            .foregroundColor(.white)
                            .frame(width: 64, height: 64)
                            .background(.black.opacity(0.45))
                            .clipShape(Circle())
                    }
                }
            }
            .clipped()
            .contentShape(Rectangle())
            .onTapGesture {
                guard player == nil, let url = post.videoURL else { return }
                let p = AVPlayer(url: url)
                player = p
                p.play()
            }
    }
}

struct FeedAvatar: View {
    let post: FeedPost
    var size: CGFloat = 34

    var body: some View {
        Group {
            if let url = post.avatarURL {
                AsyncImage(url: url) { img in img.resizable().scaledToFill() } placeholder: { initials }
            } else {
                initials
            }
        }
        .frame(width: size, height: size)
        .clipShape(Circle())
    }

    private var initials: some View {
        let letters = post.displayName.split(separator: " ").prefix(2).compactMap(\.first).map(String.init).joined()
        return Text(letters.uppercased())
            .font(.system(size: size * 0.38, weight: .bold))
            .foregroundColor(.white)
            .frame(width: size, height: size)
            .background(Color.indigo)
    }
}
