import SwiftUI
import AuthenticationServices
import GoogleSignInSwift

/// Profile tab: optional sign-in (Apple or Google), account info, cloud backup status.
struct ProfileScreen: View {
    @EnvironmentObject private var auth: AuthManager
    @EnvironmentObject private var cloud: CloudSync
    @EnvironmentObject private var store: TripStore
    @EnvironmentObject private var profiles: ProfileStore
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
                    communitySection
                    backupSection
                    accountActions
                } else {
                    signInSection
                }
                aboutSection
            }
            .navigationTitle("Profile")
            .task { await profiles.load() }               // opening the tab shows the latest (web edits too)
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

    private func accountSection(_ a: AuthManager.Account) -> some View {
        Section {
            HStack(spacing: 14) {
                avatar(a)
                VStack(alignment: .leading, spacing: 3) {
                    Text(!profiles.profile.name.isEmpty ? profiles.profile.name
                         : a.name?.isEmpty == false ? a.name! : "Signed in").font(.headline)
                    if let email = a.email {
                        Text(email).font(.subheadline).foregroundColor(.secondary).lineLimit(1)
                    }
                    Label("Signed in with \(a.providerName)",
                          systemImage: a.providerName == "Apple" ? "apple.logo" : "g.circle")
                        .font(.caption)
                        .foregroundColor(.secondary)
                }
            }
            .padding(.vertical, 4)
            if let created = a.created {
                LabeledContent("Member since") {
                    Text(created, style: .date)
                }
            }
        }
    }

    @ViewBuilder
    private func avatar(_ a: AuthManager.Account) -> some View {
        let size: CGFloat = 56
        // The picture set in your community profile (app or web) wins over the Apple/Google one.
        if profiles.profile.avatar != nil {
            ProfileAvatar(profile: profiles.profile, size: size)
        } else if let url = a.photoURL {
            AsyncImage(url: url) { image in
                image.resizable().scaledToFill()
            } placeholder: {
                initials(a, size: size)
            }
            .frame(width: size, height: size)
            .clipShape(Circle())
        } else {
            initials(a, size: size)
        }
    }

    private func initials(_ a: AuthManager.Account, size: CGFloat) -> some View {
        let source = a.name ?? a.email ?? "?"
        let letters = source.split(separator: " ").prefix(2).compactMap(\.first).map(String.init).joined()
        return Text(letters.isEmpty ? "?" : letters.uppercased())
            .font(.system(size: size * 0.4, weight: .semibold))
            .foregroundColor(.white)
            .frame(width: size, height: size)
            .background(Circle().fill(Color.accentColor))
    }

    /// Community profile: picture, name, @username, bio; private or public.
    private var communitySection: some View {
        Section {
            NavigationLink {
                CommunityProfileView()
            } label: {
                HStack(spacing: 12) {
                    ProfileAvatar(profile: profiles.profile, size: 46)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(profiles.profile.name.isEmpty ? "Set up your profile" : profiles.profile.name).font(.headline)
                        Text(profiles.profile.username.isEmpty ? "Picture, name, @username, bio" : "@\(profiles.profile.username)")
                            .font(.subheadline).foregroundColor(.secondary)
                    }
                    Spacer()
                    Text(profiles.profile.isPublic ? "🌍 Public" : "🔒 Private")
                        .font(.caption.weight(.semibold))
                        .padding(.horizontal, 8).padding(.vertical, 3)
                        .background(Capsule().fill(profiles.profile.isPublic ? Color.accentColor.opacity(0.18) : Color.secondary.opacity(0.15)))
                }
                .padding(.vertical, 2)
            }
        } header: {
            Text("Community profile")
        } footer: {
            Text(profiles.profile.isPublic ? "Others can see your profile and your public photos." : "Private: nothing is shared until you make your profile public.")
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
                    Text("Synced \(last, style: .relative) ago")
                } else {
                    Image(systemName: "icloud").foregroundColor(.secondary)
                    Text("Not synced yet")
                }
                Spacer()
            }
            LabeledContent("Trips on this phone", value: "\(store.trips.count)")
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

    private static var version: String {
        let info = Bundle.main.infoDictionary
        let v = info?["CFBundleShortVersionString"] as? String ?? "?"
        let b = info?["CFBundleVersion"] as? String ?? "?"
        return "\(v) (\(b))"
    }
}
