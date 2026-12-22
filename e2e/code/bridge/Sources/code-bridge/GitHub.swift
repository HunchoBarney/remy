import Foundation
import RemyCode

/// The person's GitHub connection without a Brain or GitHub: always connected, and one invented
/// token for every repository. Only the rig's own Git server takes it.
struct RigGitHub: GitHubTokens {
    let token: String
    private let login = "rig-person"

    func updates() -> AsyncStream<GitHubUpdate> { AsyncStream { _ in } }
    func status() async -> GitHubAccount { GitHubAccount(state: .connected, login: login) }
    func connect() async throws -> URL { throw GitHubTokenRefusal(error: "connected", detail: nil) }
    func removed(_ unconfirmedId: String) async throws -> GitHubAccount { await status() }
    func token(for request: GitHubTokenRequest) async throws -> GitHubToken {
        GitHubToken(host: request.host, repository: request.repository, token: token,
                    expiresAt: ISO8601DateFormatter().string(from: .now + 3600), login: login)
    }
}
