import Foundation

public struct GitHubAccount: Codable, Sendable, Equatable {
    public enum State: String, Codable, Sendable { case connected, signedOut, unavailable }
    public let state: State
    public let login: String?
    public let detail: String?

    public init(state: State, login: String? = nil, detail: String? = nil) {
        self.state = state
        self.login = login
        self.detail = detail
    }
}

/// What the helper asks for: a token for one repository (`owner/name`).
public struct GitHubTokenRequest: Decodable, Sendable, Equatable {
    public enum Reason: String, Decodable, Sendable { case missing, expiring, refused }
    /// What widens this one token.
    public enum Need: String, Decodable, Sendable { case workflows, rerun }
    public let host: String
    public let repository: String
    public let reason: Reason
    public let needs: [Need]?
}

/// A short-lived token on its way to the helper. It is never saved, and
/// printing or dumping one shows nothing of it.
public struct GitHubToken: Sendable, CustomStringConvertible, CustomDebugStringConvertible, CustomReflectable {
    let host: String
    let repository: String
    let token: String
    let expiresAt: String?
    let login: String?

    public init(host: String, repository: String, token: String, expiresAt: String?, login: String?) {
        self.host = host
        self.repository = repository
        self.token = token
        self.expiresAt = expiresAt
        self.login = login
    }

    public var description: String { "GitHubToken(\(repository))" }
    public var debugDescription: String { description }
    public var customMirror: Mirror { Mirror(self, children: ["repository": repository]) }
}

/// Why there is no token: a stable word, and a sentence fit to show the person.
public struct GitHubTokenRefusal: Error, Sendable, Equatable {
    public let error: String
    public let detail: String?

    public init(error: String, detail: String?) {
        self.error = error
        self.detail = detail
    }
}

public enum GitHubUpdate: Sendable, Equatable {
    case account(GitHubAccount)
    /// Something about a repository's pull requests changed.
    case changed(repository: String, number: Int?, head: String?)
    /// The connection came back, so changes may have been missed.
    case reconnected
}

/// The person's one GitHub connection. The app implements it with the Brain.
public protocol GitHubTokens: Sendable {
    var updates: AsyncStream<GitHubUpdate> { get }
    func status() async -> GitHubAccount
    /// The page to open in the person's browser.
    func connect() async throws -> URL
    /// Throws `GitHubTokenRefusal` when there is none to give.
    func token(for request: GitHubTokenRequest) async throws -> GitHubToken
}
