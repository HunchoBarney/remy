import Foundation

/// The Mac's half of the Brain's GitHub connection (`github.v1`): questions go
/// out with an id and their answers carry it back. The app moves the frames;
/// nothing here saves or logs one, and none may reach the page, since an
/// answer can hold a token.
@MainActor
public final class GitHubRelay: GitHubTokens {
    public nonisolated static let capability = "github.v1"
    /// What the Brain lists when it has a GitHub connection to offer.
    public nonisolated static let feature = "github.app"

    nonisolated let news = GitHubNews()
    private let send: ([String: Any]) -> Void
    private let limit: Duration
    private var waiting: [String: CheckedContinuation<JSON, any Error>] = [:]
    private var offered = false

    public init(limit: Duration = .seconds(20), send: @escaping ([String: Any]) -> Void) {
        self.limit = limit
        self.send = send
    }

    public nonisolated func updates() -> AsyncStream<GitHubUpdate> { news.listen() }

    /// A connection said what it offers. What changed while there was none was never sent, so everything is looked at again.
    public func connected(features: [String]) {
        offered = features.contains(Self.feature)
        guard offered else {
            news.yield(.account(GitHubAccount(state: .unavailable)))
            return
        }
        Task {
            news.yield(.account(await status()))
            news.yield(.reconnected)
        }
    }

    public func disconnected() {
        offered = false
        for id in Array(waiting.keys) { settle(id, .failure(Self.unreachable)) }
    }

    /// Takes a frame about GitHub, or an error that answers one of its questions. False for any other.
    public func receive(_ frame: Data) -> Bool {
        guard let message = try? JSONDecoder().decode(JSON.self, from: frame), let type = message["type"]?.string else { return false }
        let id = message["id"]?.string
        guard type == "github" || type.hasPrefix("github.") else {
            guard type == "error", let id, waiting[id] != nil else { return false }
            settle(id, .failure(Self.refusal(message)))
            return true
        }
        if let id {
            settle(id, .success(message))
        } else if type == "github", let account = Self.account(message) {
            news.yield(.account(account))
        } else if type == "github.changed", let repository = message["repository"]?.string {
            news.yield(.changed(repository: repository, number: message["pull_request"]?.int, head: message["head"]?.string))
        }
        return true
    }

    public func status() async -> GitHubAccount {
        guard let answer = try? await ask("github.status"), let account = Self.account(answer) else { return GitHubAccount(state: .unavailable) }
        return account
    }

    public func connect() async throws -> URL {
        let answer = try await ask("github.connect")
        guard let url = answer["url"]?.string.flatMap(URL.init(string:)) else { throw Self.refusal(answer) }
        return url
    }

    public func removed(_ unconfirmedId: String) async throws -> GitHubAccount {
        let answer = try await ask("github.disconnect", ["removed": true, "unconfirmed_id": unconfirmedId])
        guard let account = Self.account(answer) else { throw Self.refusal(answer) }
        return account
    }

    public func token(for request: GitHubTokenRequest) async throws -> GitHubToken {
        var fields: [String: Any] = ["repository": request.repository, "host": request.host]
        if let needs = request.needs, !needs.isEmpty { fields["needs"] = needs.map(\.rawValue) }
        // Otherwise the Brain may hand out the same token again.
        if request.reason == .refused { fields["refused"] = true }
        let answer = try await ask("github.token", fields)
        guard let token = answer["token"]?.string, !token.isEmpty, let host = answer["host"]?.string, let repository = answer["repository"]?.string
        else { throw Self.refusal(answer) }
        return GitHubToken(host: host, repository: repository, token: token, expiresAt: answer["expires_at"]?.string, login: answer["login"]?.string)
    }

    private nonisolated static let unreachable = GitHubTokenRefusal(error: "unavailable", detail: "Remy couldn’t reach GitHub. Try again.")

    private static func refusal(_ answer: JSON) -> GitHubTokenRefusal {
        let error = answer["error"]?.string ?? "unavailable"
        if error == "device_key_required" { return GitHubTokenRefusal(error: error, detail: "Sign in to Remy again on this Mac to use GitHub.") }
        // The Brain's general errors are a sentence to show, not one of GitHub's words.
        if error.contains(" ") { return GitHubTokenRefusal(error: "unavailable", detail: String(error.prefix(500))) }
        return GitHubTokenRefusal(error: error, detail: answer["detail"]?.string.map { String($0.prefix(500)) } ?? unreachable.detail)
    }

    private static func account(_ message: JSON) -> GitHubAccount? {
        guard let state = message["state"]?.string else { return nil }
        let shown: GitHubAccount.State = state == "connected" ? .connected : state == "unavailable" ? .unavailable : .signedOut
        return GitHubAccount(state: shown, login: message["login"]?.string, detail: message["detail"]?.string.map { String($0.prefix(500)) },
                             unconfirmedId: message["unconfirmed"]?.bool == true ? message["unconfirmed_id"]?.string : nil)
    }

    private func ask(_ type: String, _ fields: [String: Any] = [:]) async throws -> JSON {
        guard offered else { throw Self.unreachable }
        let id = UUID().uuidString
        let expiry = Task { [weak self, limit] in
            guard (try? await Task.sleep(for: limit)) != nil else { return }
            self?.settle(id, .failure(Self.unreachable))
        }
        defer { expiry.cancel() }
        return try await withCheckedThrowingContinuation {
            waiting[id] = $0
            send(fields.merging(["type": type, "id": id]) { $1 })
        }
    }

    private func settle(_ id: String, _ result: Result<JSON, any Error>) {
        waiting.removeValue(forKey: id)?.resume(with: result)
    }
}
