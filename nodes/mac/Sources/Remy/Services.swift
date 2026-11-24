import Foundation

/// Where Remy's cloud lives: the brain (the agent, one per home) and the
/// jarvis-keys Worker, which mints Live voice sessions with its OpenAI key.
enum Services {
    static let brain = URL(string: "https://remy-brain.gokayakusa.workers.dev")!
    static let keys = URL(string: "https://jarvis-keys.gokayakusa.workers.dev")!

    /// This Mac's jarvis-keys install token, registered on first use.
    static func installToken() async throws -> String {
        if let token = Keychain.read("install-token") { return token }
        var request = URLRequest(url: keys.appending(path: "v1/installs"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = Data("{}".utf8)
        let (data, response) = try await URLSession.shared.data(for: request)
        guard (response as? HTTPURLResponse)?.statusCode == 201,
              let token = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["token"] as? String else {
            throw VoiceError("Remy's voice service didn't register this Mac.")
        }
        Keychain.write("install-token", token)
        return token
    }

    /// The node token from the pairing before installs had their own homes.
    /// The brain uses it once, to keep this Mac in the home it already had.
    static var pairedNodeToken: String? { Keychain.read("node-token") }
}
