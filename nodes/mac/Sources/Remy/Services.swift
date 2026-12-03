import Foundation

/// Where Remy's cloud lives: the brain (the agent, one per home) and the
/// jarvis-keys Worker, which mints Live voice sessions with its OpenAI key.
enum Services {
    #if REMY_SCREENS_STAGING
    static let screensStaging = Bundle.main.bundleIdentifier == "com.karanvirkang.remy.screens-staging"
    #else
    static let screensStaging = false
    #endif
    static let brain = URL(string: screensStaging
        ? "https://remy-brain-staging.gokayakusa.workers.dev"
        : "https://remy-brain.gokayakusa.workers.dev")!
    static let keys = URL(string: "https://jarvis-keys.gokayakusa.workers.dev")!

    @MainActor private static var registering: Task<String, Error>?

    static let isEvalBundle: Bool = {
        #if DEBUG
        return Bundle.main.bundleIdentifier == "com.karanvirkang.remy.eval"
        #else
        return false
        #endif
    }()
    private static let installAccount = isEvalBundle ? "eval-install-token" : "install-token"

    /// This Mac's jarvis-keys install token, registered on first use. The brain
    /// link and the voice both ask for it at launch, so they share one
    /// registration; two would leave each with a different install and home.
    @MainActor static func installToken() async throws -> String {
        if let token = Keychain.read(installAccount) { return token }
        if let registering { return try await registering.value }
        let task = Task { try await register() }
        registering = task
        defer { registering = nil }
        return try await task.value
    }

    /// Signed out: the next use registers a new token. The device key stays, so this Mac can sign back in.
    @MainActor static func forgetInstallToken() {
        Keychain.delete(installAccount)
    }

    private static func register() async throws -> String {
        let token = try await mintToken()
        Keychain.write(installAccount, token)
        return token
    }

    /// A new jarvis-keys install token, not yet this Mac's: a re-link (`Relink`) signs it in before it takes over.
    static func mintToken() async throws -> String {
        var request = URLRequest(url: keys.appending(path: "v1/installs"), timeoutInterval: 10)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = Data("{}".utf8)
        let (data, response) = try await URLSession.shared.data(for: request)
        guard (response as? HTTPURLResponse)?.statusCode == 201,
              let token = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["token"] as? String else {
            throw VoiceError("Remy's voice service didn't register this Mac.")
        }
        return token
    }

    /// The node token from the pairing before installs had their own homes.
    /// The brain uses it once, to keep this Mac in the home it already had.
    static var pairedNodeToken: String? { isEvalBundle || screensStaging ? nil : Keychain.read("node-token") }
}
