import Foundation

/// What the app hosts for the Code page: today's sessions, or the coding
/// harness's when its switch is on.
public protocol CodeServing: Actor {
    associatedtype State: CodePayload
    var snapshot: State { get }
    nonisolated var updates: AsyncStream<State> { get }
    /// A ChatGPT sign-in started here just finished in the browser.
    nonisolated var signedIn: AsyncStream<Void> { get }
    @discardableResult func perform(_ request: CodeRequest) async throws -> State
    /// Stops every task and stays open; true once none is left running.
    func stopAll() async -> Bool
    func close() async -> Bool
}

public protocol CodePayload: Encodable, Sendable {
    var revision: Int { get }
    /// The titles of the tasks at work now.
    var working: [String] { get }
    /// The JSON for a page that already has `old`: only what changed when the
    /// page takes updates, else everything.
    func payload(since old: (any CodePayload)?) throws -> Data
}

extension CodePayload {
    public func payload(since old: (any CodePayload)?) throws -> Data { try JSONEncoder().encode(self) }
}

extension CodeSnapshot: CodePayload {
    public var working: [String] { threads.filter(\.status.active).map(\.title) }
}
extension CodeSessions: CodeServing {}

/// A refusal in words fit to show the person.
public struct CodeRefusal: Error, Sendable, Equatable {
    public let message: String

    public init(_ message: String) { self.message = message }

    /// What the page shows for a command that failed.
    public static func message(for error: any Error) -> String {
        (error as? CodeRefusal)?.message ?? (error as? TerminalRefusal)?.message ?? (error as? FolderRefusal)?.message
            ?? (error as? CodeError ?? .unavailable).localizedDescription
    }
}
