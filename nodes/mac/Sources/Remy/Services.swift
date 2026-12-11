import Foundation

/// Where Remy's cloud lives: the brain (the agent, one per home) and the
/// jarvis-keys Worker, which mints Live voice sessions with its OpenAI key.
enum Services {
    static let brain = URL(string: "https://remy-brain.gokayakusa.workers.dev")!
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
    /// Only a Keychain that answers "no such item" gets a new token: one it can't read right now (locked after sleep,
    /// a denied prompt) still holds this Mac's sign-in, and a new token there would sign the Mac out (KAR-419).
    @MainActor static func installToken() async throws -> String {
        try await installToken(stored: { Keychain.lookup(installAccount) }, register: register)
    }

    @MainActor static func installToken(stored: @MainActor () -> Keychain.Lookup, register: @escaping @MainActor () async throws -> String) async throws -> String {
        switch stored() {
        case .found(let token): return token
        case .unreadable: throw VoiceError("Remy can't read its sign-in from the Keychain yet. It'll try again.")
        case .missing: break
        }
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

    @MainActor private static func register() async throws -> String {
        try await register(mint: { try await mintToken() }, save: { Keychain.write(installAccount, $0, replacing: false) },
                           stored: { Keychain.lookup(installAccount) })
    }

    /// A token that didn't reach the Keychain is never used: a sign-in made with it would be gone at the next launch.
    /// The save only creates the item, never overwrites one: if another writer saved a sign-in while this one was minted,
    /// that saved sign-in is this Mac's and the new token is dropped.
    @MainActor static func register(mint: @MainActor () async throws -> String, save: @MainActor (String) -> Bool,
                                    stored: @MainActor () -> Keychain.Lookup) async throws -> String {
        let token = try await mint()
        if save(token) { return token }
        if case .found(let saved) = stored() { return saved }
        throw VoiceError("Remy couldn't save its sign-in to the Keychain. It'll try again.")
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
    static var pairedNodeToken: String? { isEvalBundle ? nil : Keychain.read("node-token") }
}
