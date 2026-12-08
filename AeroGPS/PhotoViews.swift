import SwiftUI
import PhotosUI
import Photos
import UIKit
import AVKit
import CoreLocation
import CoreTransferable
import UniformTypeIdentifiers

/// One photo or video shown in a grid / the viewer, with where it is stored.
struct MediaItem: Identifiable, Hashable {
    let photo: TripPhoto
    let owner: PhotoOwner
    /// Journey photos between trips: where they are shown ("After SAW → ASR · Kayseri").
    var stopLabel: String?
    var id: String { photo.id }
}

/// "Photos & videos" section of a trip: thumbnails, take a photo or video, add from the library.
/// Tapping opens the viewer (play, caption, delete). Needs an account: files are stored on aerogps.site.
struct PhotosSection: View {
    let trip: Trip

    @EnvironmentObject private var photos: PhotoStore
    @EnvironmentObject private var store: TripStore
    @EnvironmentObject private var auth: AuthManager
    @State private var viewing: ViewerStart?

    private var owner: PhotoOwner { .trip(trip.id) }

    var body: some View {
        let list = photos.list(owner)
        let items = list.map { MediaItem(photo: $0, owner: owner) }
        Section {
            if auth.account == nil {
                Text("Sign in on the Profile tab to add photos and videos to your trips.")
                    .font(.subheadline).foregroundColor(.secondary)
            } else {
                MediaGrid(items: items, pending: photos.pendingList(owner)) { viewing = ViewerStart(id: $0.id) }
                if items.isEmpty && photos.pendingList(owner).isEmpty && photos.loading.contains(owner) {
                    HStack { ProgressView(); Text("Loading photos…").font(.subheadline).foregroundColor(.secondary) }
                }
                AddMediaButtons(owner: owner, location: { trip.isRecording ? store.lastFix : nil })
                UploadStatus(owner: owner)
            }
        } header: {
            Text(list.isEmpty ? "Photos & videos" : "Photos & videos (\(list.count))")
        } footer: {
            if auth.account != nil {
                Text(trip.isRecording
                     ? "Photos and videos taken now get the current GPS position. Without a connection they upload later."
                     : "Each one is placed on the map by its GPS position, or by its time on your track. Videos are kept up to 60 seconds.")
            }
        }
        .task(id: "\(trip.id)-\(auth.account?.uid ?? "")") {
            if auth.account != nil { await photos.load(owner) }
        }
        .fullScreenCover(item: $viewing) { start in
            PhotoViewer(items: { photos.list(owner).map { MediaItem(photo: $0, owner: owner) } }, startID: start.id)
                .environmentObject(photos)
        }
    }
}

struct ViewerStart: Identifiable { let id: String }

/// Thumbnails of uploaded photos / videos and of those still waiting to upload.
struct MediaGrid: View {
    let items: [MediaItem]
    let pending: [PendingPhoto]
    var size: CGFloat = 74
    let open: (MediaItem) -> Void

    @EnvironmentObject private var photos: PhotoStore

    var body: some View {
        if !items.isEmpty || !pending.isEmpty {
            LazyVGrid(columns: [GridItem(.adaptive(minimum: size, maximum: size * 1.6), spacing: 4)], spacing: 4) {
                ForEach(items) { item in
                    Button { open(item) } label: { Thumb(photo: item.photo) }
                        .buttonStyle(.plain)
                }
                ForEach(pending) { p in
                    PendingThumb(photo: p, image: photos.localImage(p), uploading: photos.uploadingID == p.id)
                        .contextMenu {
                            Button(role: .destructive) { photos.cancel(p) } label: {
                                Label("Don't upload", systemImage: "xmark.circle")
                            }
                        }
                }
            }
            .padding(.vertical, 4)
        }
    }
}

/// "Take photo or video" and "Add from library".
struct AddMediaButtons: View {
    let owner: PhotoOwner
    /// Current GPS fix to give camera shots (nil when not recording).
    let location: () -> CLLocation?

    @EnvironmentObject private var photos: PhotoStore
    @State private var picked: [PhotosPickerItem] = []
    @State private var camera = false
    @State private var reading = 0

    var body: some View {
        Group {
            if UIImagePickerController.isSourceTypeAvailable(.camera) {
                Button { camera = true } label: { Label("Take photo or video", systemImage: "camera") }
            }
            PhotosPicker(selection: $picked, maxSelectionCount: 30, matching: .any(of: [.images, .videos]),
                         preferredItemEncoding: .current) {
                Label(reading > 0 ? "Reading \(reading)…" : "Add from library", systemImage: "photo.on.rectangle.angled")
            }
            .disabled(reading > 0)
        }
        .onChange(of: picked) { items in
            guard !items.isEmpty else { return }
            picked = []
            reading = items.count
            Task {
                for item in items {
                    if item.supportedContentTypes.contains(where: { $0.conforms(to: .movie) }) {
                        if let movie = try? await item.loadTransferable(type: PickedMovie.self) {
                            photos.addVideoFile(movie.url, to: owner)
                        } else {
                            photos.lastError = "Couldn't read a video from the library."
                        }
                    } else if let data = try? await item.loadTransferable(type: Data.self) {
                        photos.addFile(data, to: owner)
                    }
                    reading -= 1
                }
            }
        }
        .fullScreenCover(isPresented: $camera) {
            CameraPicker { result in
                camera = false
                let fix = location()
                switch result {
                case .photo(let image):
                    photos.addCamera(image, to: owner, location: fix)
                    Library.save(image: image, location: fix)
                case .video(let url):
                    Library.save(video: url, location: fix) {         // copy to Photos first, then queue (moves the file)
                        Task { @MainActor in photos.addCameraVideo(url, to: owner, location: fix) }
                    }
                case .cancelled:
                    break
                }
            }
            .ignoresSafeArea()
        }
    }
}

/// "Uploading 2…" / "2 waiting for a connection" and errors.
struct UploadStatus: View {
    let owner: PhotoOwner
    @EnvironmentObject private var photos: PhotoStore

    var body: some View {
        let waiting = photos.pendingList(owner)
        if !waiting.isEmpty {
            HStack(spacing: 8) {
                if photos.uploadingID != nil { ProgressView() } else { Image(systemName: "clock").foregroundColor(.secondary) }
                Text(photos.uploadingID != nil
                     ? "Uploading \(waiting.count)…\(waiting.contains(where: \.isVideo) ? " Videos take a little longer." : "")"
                     : "\(waiting.count) waiting for a connection")
                    .font(.subheadline).foregroundColor(.secondary)
                Spacer()
                if photos.uploadingID == nil {
                    Button("Retry") { photos.uploadPending() }.font(.subheadline)
                }
            }
        }
        if let e = photos.lastError {
            Text(e).font(.caption).foregroundColor(.orange)
        }
    }
}

/// A video picked from the library, copied to a temporary file we own.
struct PickedMovie: Transferable {
    let url: URL

    static var transferRepresentation: some TransferRepresentation {
        FileRepresentation(contentType: .movie) { movie in
            SentTransferredFile(movie.url)
        } importing: { received in
            let ext = received.file.pathExtension.isEmpty ? "mov" : received.file.pathExtension
            let dst = FileManager.default.temporaryDirectory.appendingPathComponent("\(UUID().uuidString).\(ext)")
            try FileManager.default.copyItem(at: received.file, to: dst)
            return PickedMovie(url: dst)
        }
    }
}

/// Saving what was taken with the camera in AeroGPS to the photo library, with its time and place.
enum Library {
    static func save(image: UIImage, location: CLLocation?) {
        PHPhotoLibrary.requestAuthorization(for: .addOnly) { status in
            guard status == .authorized || status == .limited else { return }
            PHPhotoLibrary.shared().performChanges({
                let r = PHAssetChangeRequest.creationRequestForAsset(from: image)
                r.creationDate = Date()
                r.location = location
            }, completionHandler: nil)
        }
    }

    /// Copies the video into the library, then calls `then` on the main queue (which may move the file).
    static func save(video url: URL, location: CLLocation?, then: @escaping () -> Void) {
        PHPhotoLibrary.requestAuthorization(for: .addOnly) { status in
            guard status == .authorized || status == .limited else { DispatchQueue.main.async(execute: then); return }
            PHPhotoLibrary.shared().performChanges({
                if let r = PHAssetChangeRequest.creationRequestForAssetFromVideo(atFileURL: url) {
                    r.creationDate = Date()
                    r.location = location
                }
            }, completionHandler: { _, _ in DispatchQueue.main.async(execute: then) })
        }
    }
}

struct Thumb: View {
    let photo: TripPhoto

    var body: some View {
        Color.secondary.opacity(0.15)
            .aspectRatio(1, contentMode: .fit)
            .overlay {
                AsyncImage(url: photo.thumbURL) { phase in
                    if let img = phase.image { img.resizable().scaledToFill() }
                    else if phase.error != nil { Image(systemName: "photo").foregroundColor(.secondary) }
                    else { ProgressView() }
                }
            }
            .clipped()
            .overlay(alignment: .bottomLeading) {
                if photo.isVideo {
                    Text("▶ \(photo.lengthText)")
                        .font(.system(size: 10, weight: .semibold)).foregroundColor(.white)
                        .padding(.horizontal, 5).padding(.vertical, 1)
                        .background(Color.black.opacity(0.55)).clipShape(RoundedRectangle(cornerRadius: 5))
                        .padding(3)
                }
            }
            .overlay(alignment: .bottomTrailing) {
                if photo.hasPosition {
                    Image(systemName: "mappin.circle.fill")
                        .symbolRenderingMode(.palette)
                        .foregroundStyle(Color.white, Color.purple)
                        .font(.system(size: 14))
                        .padding(3)
                }
            }
            .clipShape(RoundedRectangle(cornerRadius: 6))
    }
}

private struct PendingThumb: View {
    let photo: PendingPhoto
    let image: UIImage?
    let uploading: Bool

    var body: some View {
        Color.secondary.opacity(0.15)
            .aspectRatio(1, contentMode: .fit)
            .overlay {
                if let image { Image(uiImage: image).resizable().scaledToFill().opacity(0.55) }
            }
            .clipped()
            .overlay {
                if uploading { ProgressView().tint(.white) }
                else { Image(systemName: "icloud.and.arrow.up").foregroundColor(.white).shadow(radius: 2) }
            }
            .overlay(alignment: .bottomLeading) {
                if photo.isVideo {
                    Image(systemName: "video.fill").font(.system(size: 10)).foregroundColor(.white).padding(4)
                }
            }
            .clipShape(RoundedRectangle(cornerRadius: 6))
    }
}

/// A place a journey photo can be moved to: after a trip (value = its id) or before the first ("").
struct StopChoice: Hashable {
    let value: String
    let label: String
}

/// Full screen: swipe between photos and videos, play, edit the caption, delete; journey photos can be moved.
struct PhotoViewer: View {
    let items: () -> [MediaItem]
    let startID: String
    var moves: [StopChoice] = []
    var journeyID: String?

    @EnvironmentObject private var photos: PhotoStore
    @Environment(\.dismiss) private var dismiss
    @State private var current: String = ""
    @State private var caption = ""
    @State private var confirmDelete = false
    @State private var deleting = false
    @State private var deleteError: String?
    @FocusState private var editing: Bool

    var body: some View {
        let list = items()
        let index = list.firstIndex { $0.id == current }
        ZStack {
            Color.black.ignoresSafeArea()
            TabView(selection: $current) {
                ForEach(list) { item in
                    page(item).tag(item.id)
                }
            }
            .tabViewStyle(.page(indexDisplayMode: .never))
            .ignoresSafeArea()

            VStack {
                HStack {
                    Button { dismiss() } label: {
                        Image(systemName: "xmark").font(.system(size: 17, weight: .semibold))
                            .frame(width: 40, height: 40).background(.ultraThinMaterial).clipShape(Circle())
                    }
                    Spacer()
                    if let index { Text("\(index + 1) / \(list.count)").font(.subheadline).foregroundColor(.white) }
                    Spacer()
                    Button { confirmDelete = true } label: {
                        Group { if deleting { ProgressView() } else { Image(systemName: "trash") } }
                            .font(.system(size: 17, weight: .semibold))
                            .frame(width: 40, height: 40).background(.ultraThinMaterial).clipShape(Circle())
                    }
                    .disabled(deleting || index == nil)
                }
                .foregroundColor(.primary)
                .padding(.horizontal)

                Spacer()

                if let index {
                    bottom(list[index])
                }
            }
        }
        .onAppear {
            current = startID
            caption = items().first { $0.id == startID }?.photo.caption ?? ""
        }
        .onChange(of: current) { id in
            editing = false
            caption = items().first { $0.id == id }?.photo.caption ?? ""
        }
        .onChange(of: list.isEmpty) { empty in if empty { dismiss() } }
        .confirmationDialog(list.first { $0.id == current }?.photo.isVideo == true ? "Delete this video?" : "Delete this photo?",
                            isPresented: $confirmDelete, titleVisibility: .visible) {
            Button("Delete", role: .destructive) { delete(list) }
        } message: {
            Text("It is removed from the trip, the website and any shared links. This can't be undone.")
        }
        .alert("Couldn't delete", isPresented: Binding(get: { deleteError != nil }, set: { if !$0 { deleteError = nil } })) {
            Button("OK", role: .cancel) {}
        } message: {
            Text(deleteError ?? "")
        }
    }

    @ViewBuilder
    private func page(_ item: MediaItem) -> some View {
        if item.photo.isVideo, let url = item.photo.videoURL {
            VideoPage(url: url, active: current == item.id)
        } else {
            AsyncImage(url: item.photo.fullURL) { phase in
                if let img = phase.image { img.resizable().scaledToFit() }
                else if phase.error != nil {
                    Label("Couldn't load the photo", systemImage: "exclamationmark.triangle").foregroundColor(.white)
                } else { ProgressView().tint(.white) }
            }
        }
    }

    private func bottom(_ item: MediaItem) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            TextField("Add a caption…", text: $caption, axis: .vertical)
                .lineLimit(1...4)
                .focused($editing)
                .onChange(of: editing) { on in if !on { save(item) } }
                .padding(10)
                .background(.ultraThinMaterial)
                .clipShape(RoundedRectangle(cornerRadius: 10))
            Text(meta(item)).font(.caption).foregroundColor(.white.opacity(0.8))
            if let jid = journeyID, isStop(item), !moves.isEmpty {
                Menu {
                    ForEach(moves, id: \.self) { m in
                        Button(m.label) { Task { await photos.move(item.photo, in: jid, after: m.value) } }
                    }
                } label: {
                    Label("Show in the journey…", systemImage: "arrow.up.arrow.down")
                        .font(.caption.weight(.semibold))
                        .padding(.horizontal, 10).padding(.vertical, 6)
                        .background(.ultraThinMaterial).clipShape(Capsule())
                }
            }
        }
        .padding(.horizontal)
        .padding(.bottom, item.photo.isVideo ? 56 : 16)      // above the video controls
    }

    private func isStop(_ item: MediaItem) -> Bool {
        if case .journey = item.owner { return true }
        return false
    }

    private func delete(_ list: [MediaItem]) {
        guard let index = list.firstIndex(where: { $0.id == current }) else { return }
        let item = list[index]
        let next = index + 1 < list.count ? list[index + 1].id : index > 0 ? list[index - 1].id : nil
        deleting = true
        Task {
            if await photos.delete(item.photo, in: item.owner) {
                if let next { current = next } else { dismiss() }
            } else {
                deleteError = photos.lastError ?? "Check your connection and try again."
            }
            deleting = false
        }
    }

    private func save(_ item: MediaItem) {
        let text = caption
        Task { await photos.setCaption(item.photo, in: item.owner, to: text) }
    }

    private func meta(_ item: MediaItem) -> String {
        let p = item.photo
        var parts: [String] = []
        if let t = p.takenAt { parts.append(Fmt.dateTime.string(from: t)) }
        if let s = item.stopLabel { parts.append(s) }
        switch p.placed {
        case "gps": parts.append("GPS position")
        case "track": parts.append("placed by time on the track")
        default: parts.append("no position")
        }
        return parts.joined(separator: " · ")
    }
}

/// A video page in the viewer: plays while it is the page shown.
private struct VideoPage: View {
    let url: URL
    let active: Bool
    @State private var player: AVPlayer?

    var body: some View {
        VideoPlayer(player: player)
            .onAppear {
                if player == nil { player = AVPlayer(url: url) }
                if active { player?.play() }
            }
            .onDisappear { player?.pause() }
            .onChange(of: active) { on in if on { player?.play() } else { player?.pause() } }
    }
}

/// The system camera (photo, or video up to 60 s).
struct CameraPicker: UIViewControllerRepresentable {
    enum Result { case photo(UIImage), video(URL), cancelled }
    let done: (Result) -> Void

    func makeUIViewController(context: Context) -> UIImagePickerController {
        let c = UIImagePickerController()
        c.sourceType = .camera
        c.mediaTypes = [UTType.image.identifier, UTType.movie.identifier]
        c.videoMaximumDuration = 60
        c.videoQuality = .typeHigh
        c.delegate = context.coordinator
        return c
    }

    func updateUIViewController(_ vc: UIImagePickerController, context: Context) {}

    func makeCoordinator() -> Coordinator { Coordinator(done) }

    final class Coordinator: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
        let done: (Result) -> Void
        init(_ done: @escaping (Result) -> Void) { self.done = done }

        func imagePickerController(_ picker: UIImagePickerController,
                                   didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
            if let url = info[.mediaURL] as? URL {
                // The picker deletes its file soon: keep a copy of our own.
                let ext = url.pathExtension.isEmpty ? "mov" : url.pathExtension
                let dst = FileManager.default.temporaryDirectory.appendingPathComponent("\(UUID().uuidString).\(ext)")
                if (try? FileManager.default.copyItem(at: url, to: dst)) != nil { done(.video(dst)) } else { done(.cancelled) }
            } else if let image = info[.originalImage] as? UIImage {
                done(.photo(image))
            } else {
                done(.cancelled)
            }
        }

        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) { done(.cancelled) }
    }
}
