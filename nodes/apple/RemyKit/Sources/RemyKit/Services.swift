import Foundation

/// Where Remy's cloud lives: the brain (one per home) and jarvis-keys, which
/// registers this device's install and mints Live voice sessions.
public enum Services {
    /// The production brain, unless the app's Info.plist names another (RemyBrainURL, for staging).
    public static let brain = (Bundle.main.object(forInfoDictionaryKey: "RemyBrainURL") as? String)
        .flatMap { $0.isEmpty ? nil : URL(string: $0) } ?? URL(string: "https://remy-brain.gokayakusa.workers.dev")!
    public static let keys = URL(string: "https://jarvis-keys.gokayakusa.workers.dev")!

    @MainActor private static var registering: Task<String, Error>?

    /// This device's jarvis-keys install token, registered on first use. The
    /// brain link, sign-in and the voice share one registration.
    @MainActor public static func installToken() async throws -> String {
        if let token = Keychain.read("install-token") { return token }
        if let registering { return try await registering.value }
        let task = Task { try await register() }
        registering = task
        defer { registering = nil }
        return try await task.value
    }

    /// The SHA-256 of the install token in hex: how the brain names this
    /// device, and what the owner's bind-owner command takes. Never the token.
    @MainActor public static func installID() async throws -> String {
        SHA256Hex.of(try await installToken())
    }

    /// Signed out for good (revoked or unbound): the next sign-in starts as a
    /// new install with new keys, since a device key registers only on a new token's first sign-in.
    @MainActor public static func forgetInstall() {
        Keychain.delete("install-token")
        DeviceKey.forget()
        ApprovalKey.forget()
    }

    private static func register() async throws -> String {
        var request = URLRequest(url: keys.appending(path: "v1/installs"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = Data("{}".utf8)
        let (data, response) = try await URLSession.shared.data(for: request)
        guard (response as? HTTPURLResponse)?.statusCode == 201,
              let token = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["token"] as? String else {
            throw RemyError("Remy's service didn't register this iPhone. Try again in a moment.")
        }
        guard Keychain.write("install-token", token) else { throw RemyError("Remy couldn't save its sign-in on this iPhone.") }
        return token
    }
}

public struct RemyError: LocalizedError, Equatable {
    public let message: String
    public init(_ message: String) { self.message = message }
    public var errorDescription: String? { message }
}
