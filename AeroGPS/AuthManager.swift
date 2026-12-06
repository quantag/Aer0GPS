import Foundation
import SwiftUI
import UIKit
import AuthenticationServices
import CryptoKit
import FirebaseCore
import FirebaseAuth
import GoogleSignIn

/// Optional sign-in with Google or Apple (Firebase Authentication). The app works fully without it;
/// signed in, trips are backed up to the cloud (see `CloudSync`).
///
/// Firebase is only started when GoogleService-Info.plist is in the app bundle; without it the
/// Profile tab explains that cloud sign-in isn't set up, and nothing else changes.
@MainActor
final class AuthManager: ObservableObject {

    struct Account: Equatable {
        let uid: String
        let name: String?
        let email: String?
        let photoURL: URL?
        let providers: [String]          // "google.com", "apple.com"
        let created: Date?

        var providerName: String {
            if providers.contains("apple.com") { return "Apple" }
            if providers.contains("google.com") { return "Google" }
            return "—"
        }
    }

    @Published private(set) var account: Account?
    @Published private(set) var busy = false
    @Published var error: String?

    /// False when GoogleService-Info.plist is missing: sign-in is unavailable.
    let isConfigured: Bool

    private var listener: NSObjectProtocol?
    private var appleNonce: String?
    private let appleCoordinator = AppleSignInCoordinator()

    init() {
        isConfigured = Self.configureFirebase()
        guard isConfigured else { return }
        // Called on the main thread, also right away with the current user.
        listener = Auth.auth().addStateDidChangeListener { [weak self] _, user in
            MainActor.assumeIsolated { self?.account = user.map(Self.makeAccount) }
        }
    }

    /// Starts Firebase if its configuration file is present. Safe to call more than once.
    private static func configureFirebase() -> Bool {
        if FirebaseApp.app() != nil { return true }
        guard Bundle.main.path(forResource: "GoogleService-Info", ofType: "plist") != nil else { return false }
        FirebaseApp.configure()
        return true
    }

    private static func makeAccount(_ u: User) -> Account {
        Account(uid: u.uid, name: u.displayName, email: u.email, photoURL: u.photoURL,
                providers: u.providerData.map { $0.providerID }, created: u.metadata.creationDate)
    }

    private func refreshAccount() {
        account = Auth.auth().currentUser.map(Self.makeAccount)
    }

    // MARK: - Google

    func signInWithGoogle() async {
        guard isConfigured else { return }
        busy = true
        defer { busy = false }
        do {
            let credential = try await googleCredential()
            _ = try await Auth.auth().signIn(with: credential)
            refreshAccount()
        } catch {
            report(error)
        }
    }

    /// Runs the Google sign-in screen and returns a Firebase credential.
    private func googleCredential() async throws -> AuthCredential {
        guard let clientID = FirebaseApp.app()?.options.clientID else {
            throw AuthProblem("Google sign-in is not enabled in GoogleService-Info.plist (no CLIENT_ID).")
        }
        // Google Sign-In stops the app if its URL scheme is missing, so check first.
        let scheme = clientID.split(separator: ".").reversed().joined(separator: ".")
        guard Self.hasURLScheme(scheme) else {
            throw AuthProblem("Add the URL scheme \(scheme) to Info.plist (URL Types) to use Google sign-in.")
        }
        guard let presenter = Self.topViewController else { throw AuthProblem("No window to show Google sign-in.") }
        GIDSignIn.sharedInstance.configuration = GIDConfiguration(clientID: clientID)

        let result: GIDSignInResult = try await withCheckedThrowingContinuation { continuation in
            GIDSignIn.sharedInstance.signIn(withPresenting: presenter) { result, error in
                if let result {
                    continuation.resume(returning: result)
                } else {
                    continuation.resume(throwing: error ?? AuthProblem("Google sign-in failed."))
                }
            }
        }
        guard let idToken = result.user.idToken?.tokenString else {
            throw AuthProblem("Google did not return an ID token.")
        }
        return GoogleAuthProvider.credential(withIDToken: idToken, accessToken: result.user.accessToken.tokenString)
    }

    /// Google redirects back to the app through this URL.
    func handle(_ url: URL) {
        _ = GIDSignIn.sharedInstance.handle(url)
    }

    // MARK: - Apple

    /// For `SignInWithAppleButton(onRequest:)`.
    func prepareAppleRequest(_ request: ASAuthorizationAppleIDRequest) {
        let nonce = Self.randomNonce()
        appleNonce = nonce
        request.requestedScopes = [.fullName, .email]
        request.nonce = Self.sha256(nonce)
    }

    /// For `SignInWithAppleButton(onCompletion:)`.
    func handleApple(_ result: Result<ASAuthorization, Error>) async {
        switch result {
        case .failure(let error):
            report(error)
        case .success(let authorization):
            guard let apple = authorization.credential as? ASAuthorizationAppleIDCredential,
                  let nonce = appleNonce,
                  let tokenData = apple.identityToken,
                  let token = String(data: tokenData, encoding: .utf8) else {
                error = "Sign in with Apple failed."
                return
            }
            busy = true
            defer { busy = false }
            do {
                let credential = OAuthProvider.appleCredential(withIDToken: token, rawNonce: nonce,
                                                               fullName: apple.fullName)
                _ = try await Auth.auth().signIn(with: credential)
                refreshAccount()
            } catch {
                report(error)
            }
        }
    }

    // MARK: - Sign out / delete

    func signOut() {
        do {
            try Auth.auth().signOut()
            GIDSignIn.sharedInstance.signOut()
        } catch {
            report(error)
        }
    }

    /// Deletes the account. Asks the user to sign in once more (Firebase requires a recent sign-in,
    /// and Apple requires revoking its token), then deletes the cloud data with `deleteData`,
    /// then the account itself. Returns true when the account was deleted.
    func deleteAccount(deleteData: () async throws -> Void) async -> Bool {
        guard let user = Auth.auth().currentUser else { return false }
        busy = true
        defer { busy = false }
        do {
            let providers = user.providerData.map { $0.providerID }
            if providers.contains("apple.com") {
                let nonce = Self.randomNonce()
                let apple = try await appleCoordinator.signIn(nonceHash: Self.sha256(nonce))
                guard let tokenData = apple.identityToken, let token = String(data: tokenData, encoding: .utf8),
                      let codeData = apple.authorizationCode, let code = String(data: codeData, encoding: .utf8) else {
                    throw AuthProblem("Sign in with Apple did not return a token.")
                }
                let credential = OAuthProvider.appleCredential(withIDToken: token, rawNonce: nonce, fullName: nil)
                _ = try await user.reauthenticate(with: credential)
                try await deleteData()
                try await Auth.auth().revokeToken(withAuthorizationCode: code)
            } else if providers.contains("google.com") {
                _ = try await user.reauthenticate(with: try await googleCredential())
                try await deleteData()
                GIDSignIn.sharedInstance.disconnect { _ in }     // revoke the app's Google access
            } else {
                try await deleteData()
            }
            try await user.delete()
            GIDSignIn.sharedInstance.signOut()
            refreshAccount()
            return true
        } catch {
            report(error)
            return false
        }
    }

    // MARK: - Helpers

    private func report(_ error: Error) {
        let ns = error as NSError
        // The user closed the sign-in sheet: not an error.
        if ns.domain == ASAuthorizationError.errorDomain && ns.code == ASAuthorizationError.canceled.rawValue { return }
        if ns.domain == "com.google.GIDSignIn" && ns.code == -5 { return }     // kGIDSignInErrorCodeCanceled
        self.error = (error as? AuthProblem)?.message ?? error.localizedDescription
    }

    static func hasURLScheme(_ scheme: String) -> Bool {
        let types = Bundle.main.object(forInfoDictionaryKey: "CFBundleURLTypes") as? [[String: Any]] ?? []
        return types.contains { ($0["CFBundleURLSchemes"] as? [String] ?? []).contains(scheme) }
    }

    static var keyWindow: UIWindow? {
        UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .flatMap(\.windows)
            .first { $0.isKeyWindow }
    }

    static var topViewController: UIViewController? {
        var vc = keyWindow?.rootViewController
        while let presented = vc?.presentedViewController { vc = presented }
        return vc
    }

    /// Random string for the Sign in with Apple nonce (SystemRandomNumberGenerator is cryptographically secure).
    static func randomNonce(length: Int = 32) -> String {
        let charset = Array("0123456789ABCDEFGHIJKLMNOPQRSTUVXYZabcdefghijklmnopqrstuvwxyz-._")
        var generator = SystemRandomNumberGenerator()
        return String((0..<length).map { _ in charset.randomElement(using: &generator)! })
    }

    static func sha256(_ s: String) -> String {
        SHA256.hash(data: Data(s.utf8)).map { String(format: "%02x", $0) }.joined()
    }
}

struct AuthProblem: Error {
    let message: String
    init(_ message: String) { self.message = message }
}

/// Runs Sign in with Apple without the button (needed again before deleting the account).
final class AppleSignInCoordinator: NSObject, ASAuthorizationControllerDelegate,
                                    ASAuthorizationControllerPresentationContextProviding {
    private var continuation: CheckedContinuation<ASAuthorizationAppleIDCredential, Error>?

    @MainActor
    func signIn(nonceHash: String) async throws -> ASAuthorizationAppleIDCredential {
        let request = ASAuthorizationAppleIDProvider().createRequest()
        request.requestedScopes = []
        request.nonce = nonceHash
        let controller = ASAuthorizationController(authorizationRequests: [request])
        controller.delegate = self
        controller.presentationContextProvider = self
        return try await withCheckedThrowingContinuation { continuation in
            self.continuation = continuation
            controller.performRequests()
        }
    }

    func authorizationController(controller: ASAuthorizationController,
                                 didCompleteWithAuthorization authorization: ASAuthorization) {
        if let credential = authorization.credential as? ASAuthorizationAppleIDCredential {
            continuation?.resume(returning: credential)
        } else {
            continuation?.resume(throwing: AuthProblem("Sign in with Apple failed."))
        }
        continuation = nil
    }

    func authorizationController(controller: ASAuthorizationController, didCompleteWithError error: Error) {
        continuation?.resume(throwing: error)
        continuation = nil
    }

    func presentationAnchor(for controller: ASAuthorizationController) -> ASPresentationAnchor {
        MainActor.assumeIsolated { AuthManager.keyWindow ?? UIWindow() }
    }
}
