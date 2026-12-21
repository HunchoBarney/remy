import Foundation

/// What the app hosts for the Code page: today's sessions, or the coding
/// harness's when its switch is on.
public protocol CodeServing: Actor {
    associatedtype State: CodePayload
    var snapshot: State { get }
    nonisolated var updates: AsyncStream<State> { get }
    @discardableResult func perform(_ request: CodeRequest) async throws -> State
    func close() async -> Bool
}

public protocol CodePayload: Encodable, Sendable {
    var revision: Int { get }
    /// The JSON for a page that already has `old`: only what changed when the
    /// page takes updates, else everything.
    func payload(since old: (any CodePayload)?) throws -> Data
}

extension CodePayload {
    public func payload(since old: (any CodePayload)?) throws -> Data { try JSONEncoder().encode(self) }
}

extension CodeSnapshot: CodePayload {}
extension CodeSessions: CodeServing {}

/// A refusal in words fit to show the person.
public struct CodeRefusal: Error, Sendable, Equatable {
    public let message: String

    public init(_ message: String) { self.message = message }

    /// What the page shows for a command that failed.
    public static func message(for error: any Error) -> String {
        (error as? CodeRefusal)?.message ?? (error as? TerminalRefusal)?.message
            ?? (error as? CodeError ?? .unavailable).localizedDescription
    }
}
