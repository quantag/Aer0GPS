import SwiftUI
import PhotosUI
import Photos
import UIKit
import CoreLocation

/// "Photos" section of a trip: thumbnails, take a photo, add from the library. Tapping opens the viewer
/// (caption, delete). Needs an account: the photos are stored on aerogps.site with the trip's backup.
struct PhotosSection: View {
    let trip: Trip

    @EnvironmentObject private var photos: PhotoStore
    @EnvironmentObject private var store: TripStore
    @EnvironmentObject private var auth: AuthManager

    @State private var picked: [PhotosPickerItem] = []
    @State private var camera = false
    @State private var viewing: ViewerStart?
    @State private var reading = 0

    struct ViewerStart: Identifiable { let id: String }

    private let columns = [GridItem(.adaptive(minimum: 74, maximum: 120), spacing: 4)]

    var body: some View {
        let list = photos.list(trip.id)
        let waiting = photos.pendingList(trip.id)
        Section {
            if auth.account == nil {
                Text("Sign in on the Profile tab to add photos to your trips.")
                    .font(.subheadline).foregroundColor(.secondary)
            } else {
                if !list.isEmpty || !waiting.isEmpty {
                    LazyVGrid(columns: columns, spacing: 4) {
                        ForEach(list) { p in
                            Button { viewing = ViewerStart(id: p.id) } label: { Thumb(photo: p) }
                                .buttonStyle(.plain)
                        }
                        ForEach(waiting) { p in
                            PendingThumb(photo: p, image: photos.localImage(p), uploading: photos.uploadingID == p.id)
                                .contextMenu {
                                    Button(role: .destructive) { photos.cancel(p) } label: {
                                        Label("Don't upload", systemImage: "xmark.circle")
                                    }
                                }
                        }
                    }
                    .padding(.vertical, 4)
                } else if photos.loading.contains(trip.id) {
                    HStack { ProgressView(); Text("Loading photos…").font(.subheadline).foregroundColor(.secondary) }
                }
                if UIImagePickerController.isSourceTypeAvailable(.camera) {
                    Button { camera = true } label: { Label("Take photo", systemImage: "camera") }
                }
                PhotosPicker(selection: $picked, maxSelectionCount: 30, matching: .images, preferredItemEncoding: .current) {
                    Label(reading > 0 ? "Reading \(reading) photo\(reading == 1 ? "" : "s")…" : "Add from library",
                          systemImage: "photo.on.rectangle.angled")
                }
                .disabled(reading > 0)
                if !waiting.isEmpty {
                    HStack(spacing: 8) {
                        if photos.uploadingID != nil { ProgressView() } else { Image(systemName: "clock").foregroundColor(.secondary) }
                        Text(photos.uploadingID != nil ? "Uploading \(waiting.count) photo\(waiting.count == 1 ? "" : "s")…"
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
        } header: {
            Text(list.isEmpty ? "Photos" : "Photos (\(list.count))")
        } footer: {
            if auth.account != nil {
                Text(trip.isRecording
                     ? "Photos taken now get the current GPS position. Without a connection they upload later."
                     : "Each photo is placed on the map by its GPS position, or by its time on your track.")
            }
        }
        .task(id: "\(trip.id)-\(auth.account?.uid ?? "")") {
            if auth.account != nil { await photos.load(trip.id) }
        }
        .onChange(of: picked) { items in
            guard !items.isEmpty else { return }
            picked = []
            reading = items.count
            Task {
                for item in items {
                    if let data = try? await item.loadTransferable(type: Data.self) {
                        photos.addFile(data, to: trip.id)
                    }
                    reading -= 1
                }
            }
        }
        .fullScreenCover(isPresented: $camera) {
            CameraPicker { image in
                camera = false
                guard let image else { return }
                let fix = trip.isRecording ? store.lastFix : nil
                photos.addCamera(image, to: trip.id, location: fix)
                saveToLibrary(image, location: fix)
            }
            .ignoresSafeArea()
        }
        .fullScreenCover(item: $viewing) { start in
            PhotoViewer(tripID: trip.id, startID: start.id)
                .environmentObject(photos)
        }
    }

    /// Photos taken in AeroGPS also go to the photo library, with their time and place.
    private func saveToLibrary(_ image: UIImage, location: CLLocation?) {
        PHPhotoLibrary.requestAuthorization(for: .addOnly) { status in
            guard status == .authorized || status == .limited else { return }
            PHPhotoLibrary.shared().performChanges {
                let r = PHAssetChangeRequest.creationRequestForAsset(from: image)
                r.creationDate = Date()
                r.location = location
            }
        }
    }
}

private struct Thumb: View {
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
            .clipShape(RoundedRectangle(cornerRadius: 6))
    }
}

/// Full-screen photos of a trip: swipe between them, edit the caption, delete.
struct PhotoViewer: View {
    let tripID: UUID
    let startID: String

    @EnvironmentObject private var photos: PhotoStore
    @Environment(\.dismiss) private var dismiss
    @State private var current: String = ""
    @State private var caption = ""
    @State private var confirmDelete = false
    @State private var deleting = false
    @State private var deleteError: String?
    @FocusState private var editing: Bool

    var body: some View {
        let list = photos.list(tripID)
        let index = list.firstIndex { $0.id == current }
        ZStack {
            Color.black.ignoresSafeArea()
            TabView(selection: $current) {
                ForEach(list) { p in
                    AsyncImage(url: p.fullURL) { phase in
                        if let img = phase.image { img.resizable().scaledToFit() }
                        else if phase.error != nil {
                            Label("Couldn't load the photo", systemImage: "exclamationmark.triangle").foregroundColor(.white)
                        } else { ProgressView().tint(.white) }
                    }
                    .tag(p.id)
                }
            }
            .tabViewStyle(.page(indexDisplayMode: .never))
            .ignoresSafeArea()
            .onTapGesture { editing = false }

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
                    let p = list[index]
                    VStack(alignment: .leading, spacing: 6) {
                        TextField("Add a caption…", text: $caption, axis: .vertical)
                            .lineLimit(1...4)
                            .focused($editing)
                            .submitLabel(.done)
                            .onSubmit { save(p) }
                            .onChange(of: editing) { on in if !on { save(p) } }
                            .padding(10)
                            .background(.ultraThinMaterial)
                            .clipShape(RoundedRectangle(cornerRadius: 10))
                        Text(meta(p)).font(.caption).foregroundColor(.white.opacity(0.8))
                    }
                    .padding()
                }
            }
        }
        .onAppear {
            current = startID
            caption = photos.list(tripID).first { $0.id == startID }?.caption ?? ""
        }
        .onChange(of: current) { id in
            caption = photos.list(tripID).first { $0.id == id }?.caption ?? ""
        }
        .onChange(of: list.isEmpty) { empty in if empty { dismiss() } }
        .confirmationDialog("Delete this photo?", isPresented: $confirmDelete, titleVisibility: .visible) {
            Button("Delete photo", role: .destructive) {
                guard let index else { return }
                let p = list[index]
                let next = index + 1 < list.count ? list[index + 1].id : index > 0 ? list[index - 1].id : nil
                deleting = true
                Task {
                    if await photos.delete(p, in: tripID) {
                        if let next { current = next } else { dismiss() }
                    } else {
                        deleteError = photos.lastError ?? "Check your connection and try again."
                    }
                    deleting = false
                }
            }
        } message: {
            Text("It is removed from this trip, the website and any shared links. This can't be undone.")
        }
        .alert("Couldn't delete the photo", isPresented: Binding(get: { deleteError != nil }, set: { if !$0 { deleteError = nil } })) {
            Button("OK", role: .cancel) {}
        } message: {
            Text(deleteError ?? "")
        }
    }

    private func save(_ p: TripPhoto) {
        let text = caption
        Task { await photos.setCaption(p, in: tripID, to: text) }
    }

    private func meta(_ p: TripPhoto) -> String {
        var parts: [String] = []
        if let t = p.takenAt { parts.append(Fmt.dateTime.string(from: t)) }
        switch p.placed {
        case "gps": parts.append("GPS position")
        case "track": parts.append("placed by time on the track")
        default: parts.append("no position")
        }
        return parts.joined(separator: " · ")
    }
}

/// The system camera, returning the photo taken (nil when cancelled).
struct CameraPicker: UIViewControllerRepresentable {
    let done: (UIImage?) -> Void

    func makeUIViewController(context: Context) -> UIImagePickerController {
        let c = UIImagePickerController()
        c.sourceType = .camera
        c.cameraCaptureMode = .photo
        c.delegate = context.coordinator
        return c
    }

    func updateUIViewController(_ vc: UIImagePickerController, context: Context) {}

    func makeCoordinator() -> Coordinator { Coordinator(done) }

    final class Coordinator: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
        let done: (UIImage?) -> Void
        init(_ done: @escaping (UIImage?) -> Void) { self.done = done }

        func imagePickerController(_ picker: UIImagePickerController,
                                   didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
            done(info[.originalImage] as? UIImage)
        }

        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) { done(nil) }
    }
}
