import Foundation

/// Where Remy's cloud lives: the brain (the agent, one per home) and the
/// jarvis-keys Worker, which mints Live voice sessions with its OpenAI key.
enum Services {
    static let brain = URL(string: "https://remy-brain.gokayakusa.workers.dev")!
    static let keys = URL(string: "https://jarvis-keys.gokayakusa.workers.dev")!

    /// This Mac's jarvis-keys install token, registered on first use.
    static func installToken() async throws -> String {
        if let token = Keychain.read("keys-install-token") { return token }
        var request = URLRequest(url: keys.appending(path: "v1/installs"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = Data("{}".utf8)
        let (data, response) = try await URLSession.shared.data(for: request)
        guard (response as? HTTPURLResponse)?.statusCode == 201,
              let token = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["token"] as? String else {
            throw VoiceError("Remy's voice service didn't register this Mac.")
        }
        Keychain.write("keys-install-token", token)
        return token
    }

    /// This Mac's node token for the brain. The first launch trades the
    /// one-time pairing code (REMY_PAIR_CODE in the launch environment) for it.
    static func nodeToken() async throws -> String {
        if let token = Keychain.read("brain-node-token") { return token }
        guard let code = ProcessInfo.processInfo.environment["REMY_PAIR_CODE"], !code.isEmpty else {
            throw VoiceError("This Mac isn't paired with Remy's brain yet.")
        }
        var request = URLRequest(url: brain.appending(path: "v1/pair"))
        request.httpMethod = "POST"
        request.httpBody = try JSONSerialization.data(withJSONObject: ["code": code])
        let (data, response) = try await URLSession.shared.data(for: request)
        guard (response as? HTTPURLResponse)?.statusCode == 200,
              let token = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["token"] as? String else {
            throw VoiceError("The pairing code was refused.")
        }
        Keychain.write("brain-node-token", token)
        return token
    }
}
