import SwiftUI
import AuthenticationServices
import GoogleSignInSwift

/// Profile tab: optional sign-in (Apple or Google), account info, cloud backup status.
struct ProfileScreen: View {
    @EnvironmentObject private var auth: AuthManager
    @EnvironmentObject private var cloud: CloudSync
    @EnvironmentObject private var store: TripStore
    @EnvironmentObject private var profiles: ProfileStore
    @EnvironmentObject private var photos: PhotoStore
    @Environment(\.colorScheme) private var colorScheme

    @State private var confirmSignOut = false
    @State private var confirmDelete = false

    var body: some View {
        NavigationStack {
            List {
                if !auth.isConfigured {
                    notConfiguredSection
                } else if let account = auth.account {
                    accountSection(account)
                    backupSection
                    accountActions
                } else {
                    signInSection
                }
                aboutSection
            }
            .navigationTitle("Profile")
            .task {
                await profiles.load()
                await photos.loadAll()
            }               // opening the tab shows the latest (web edits too)
            .refreshable { await profiles.load() }
            .overlay {
                if auth.busy {
                    ProgressView()
                        .padding(24)
                        .background(.regularMaterial)
                        .clipShape(RoundedRectangle(cornerRadius: 14))
                }
            }
            .alert("Sign-in", isPresented: Binding(get: { auth.error != nil },
                                                   set: { if !$0 { auth.error = nil } })) {
                Button("OK") { auth.error = nil }
            } message: {
                Text(auth.error ?? "")
            }
            .confirmationDialog("Sign out? Your trips stay on this phone.",
                                isPresented: $confirmSignOut, titleVisibility: .visible) {
                Button("Sign out", role: .destructive) { auth.signOut() }
            }
            .confirmationDialog("Delete your account and all trips stored in the cloud? Trips on this phone are kept. "
                                + "You will be asked to sign in once more to confirm.",
                                isPresented: $confirmDelete, titleVisibility: .visible) {
                Button("Delete account", role: .destructive) {
                    Task { _ = await auth.deleteAccount { try await cloud.deleteAllCloudData() } }
                }
            }
        }
    }

    // MARK: - Signed out

    private var signInSection: some View {
        Section {
            VStack(alignment: .leading, spacing: 8) {
                Image(systemName: "icloud.and.arrow.up")
                    .font(.system(size: 34))
                    .foregroundColor(.accentColor)
                Text("Back up your trips").font(.title3.weight(.semibold))
                Text("Signing in is optional — AeroGPS works fully without an account. "
                     + "Signed in, your trips are saved to the cloud and restored on any phone where you sign in.")
                    .font(.subheadline)
                    .foregroundColor(.secondary)
            }
            .padding(.vertical, 6)

            SignInWithAppleButton(.signIn) { request in
                auth.prepareAppleRequest(request)
            } onCompletion: { result in
                Task { await auth.handleApple(result) }
            }
            .signInWithAppleButtonStyle(colorScheme == .dark ? .white : .black)
            .frame(height: 46)
            .listRowSeparator(.hidden)

            GoogleSignInButton(scheme: colorScheme == .dark ? .dark : .light, style: .wide) {
                Task { await auth.signInWithGoogle() }
            }
            .frame(maxWidth: .infinity)
            .listRowSeparator(.hidden)
        } footer: {
            Text("Only your name, email and trips are stored. You can delete your account and cloud data at any time.")
        }
        .disabled(auth.busy)
    }

    private var notConfiguredSection: some View {
        Section {
            Label("Cloud sign-in isn't set up in this build", systemImage: "icloud.slash")
            Text("Add GoogleService-Info.plist from the Firebase console to the app target to enable "
                 + "Sign in with Apple / Google and cloud backup. See README → Cloud backup setup.")
                .font(.footnote)
                .foregroundColor(.secondary)
        }
    }

    // MARK: - Signed in

    /// One header: your picture (Google/Apple one until you choose your own), name, e-mail or @username.
    /// Tapping it opens the profile editor.
    private func accountSection(_ a: AuthManager.Account) -> some View {
        Section {
            NavigationLink {
                CommunityProfileView()
            } label: {
                HStack(spacing: 14) {
                    ProfileAvatar(profile: profiles.profile, size: 56)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(!profiles.profile.name.isEmpty ? profiles.profile.name
                             : a.name?.isEmpty == false ? a.name! : "Signed in").font(.headline)
                        if !profiles.profile.username.isEmpty {
                            Text("@\(profiles.profile.username)").font(.subheadline).foregroundColor(.secondary)
                        } else if let email = a.email {
                            Text(email).font(.subheadline).foregroundColor(.secondary).lineLimit(1)
                        }
                        Text(profiles.profile.isPublic ? "🌍 Public profile" : "🔒 Private profile")
                            .font(.caption).foregroundColor(.secondary)
                    }
                }
                .padding(.vertical, 4)
            }
            if let email = a.email, !profiles.profile.username.isEmpty {
                LabeledContent("E-mail") { Text(email).lineLimit(1) }
            }
            HStack {
                Text("Signed in with")
                Spacer()
                Image(systemName: a.providerName == "Apple" ? "apple.logo" : "g.circle").foregroundColor(.secondary)
                Text(a.providerName).foregroundColor(.secondary)
            }
            if let created = a.created {
                LabeledContent("Member since") {
                    Text(created, style: .date)
                }
            }
        } footer: {
            Text("Tap your name to change your picture, name, @username, and whether others can see your profile.")
        }
    }

    private var backupSection: some View {
        Section {
            HStack {
                if cloud.syncing {
                    ProgressView().padding(.trailing, 4)
                    Text("Syncing…")
                } else if let error = cloud.lastError {
                    Image(systemName: "exclamationmark.icloud").foregroundColor(.orange)
                    Text(error).font(.subheadline)
                } else if let last = cloud.lastSync {
                    Image(systemName: "checkmark.icloud").foregroundColor(.green)
                    TimelineView(.periodic(from: .now, by: 30)) { ctx in
                        Text("Synced \(Self.ago(last, now: ctx.date))")
                    }
                } else {
                    Image(systemName: "icloud").foregroundColor(.secondary)
                    Text("Not synced yet")
                }
                Spacer()
            }
            LabeledContent("Trips on this phone", value: "\(store.trips.count)")
            // Photos and videos live on aerogps.site, not on the phone: show what is stored, and what still waits to upload.
            LabeledContent("Photos & videos in the cloud") {
                if photos.loadedAll { Text(photos.totalText) } else { ProgressView() }
            }
            if !photos.pending.isEmpty {
                LabeledContent("Waiting to upload", value: "\(photos.pending.count)")
            }
            Button {
                Task { await cloud.syncNow() }
            } label: {
                Label("Sync now", systemImage: "arrow.triangle.2.circlepath")
            }
            .disabled(cloud.syncing)
        } header: {
            Text("Cloud backup")
        } footer: {
            Text("Trips sync automatically after recording and after edits. A trip being recorded is uploaded "
                 + "when you stop it. Deleting a trip deletes it on all your devices.")
        }
    }

    private var accountActions: some View {
        Section {
            Button("Sign out") { confirmSignOut = true }
            Button("Delete account", role: .destructive) { confirmDelete = true }
        }
        .disabled(auth.busy)
    }

    // MARK: - About

    private var aboutSection: some View {
        Section("About") {
            LabeledContent("Version", value: Self.version)
            if auth.account == nil {
                LabeledContent("Trips on this phone", value: "\(store.trips.count)")
            }
        }
    }

    /// "just now", "5 min ago", "2 h ago", "yesterday" — no seconds.
    private static func ago(_ d: Date, now: Date) -> String {
        if now.timeIntervalSince(d) < 60 { return "just now" }
        let f = RelativeDateTimeFormatter()
        f.unitsStyle = .short
        f.dateTimeStyle = .named
        let minutes = (now.timeIntervalSince(d) / 60).rounded(.down) * 60
        return f.localizedString(for: now.addingTimeInterval(-minutes), relativeTo: now)
    }

    private static var version: String {
        let info = Bundle.main.infoDictionary
        let v = info?["CFBundleShortVersionString"] as? String ?? "?"
        let b = info?["CFBundleVersion"] as? String ?? "?"
        return "\(v) (\(b))"
    }
}
