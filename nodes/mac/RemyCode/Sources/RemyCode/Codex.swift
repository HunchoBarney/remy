import Foundation

public protocol CodexRunning: Sendable {
    func start(_ request: CodexRequest) async -> AsyncStream<CodexEvent>
    func answer(id: String, allow: Bool) async -> Bool
    func stop() async -> Bool
}

public enum CodexMode: String, Sendable {
    case readOnly, workspaceWrite
}

public struct CodexRequest: Sendable, Equatable {
    public let cwd: URL
    public let prompt: String
    public let threadID: String?
    public let mode: CodexMode

    public init(cwd: URL, prompt: String, threadID: String? = nil, mode: CodexMode = .readOnly) {
        self.cwd = cwd
        self.prompt = prompt
        self.threadID = threadID
        self.mode = mode
    }
}

public enum CodexEvent: Sendable, Equatable {
    case thread(String)
    case delta(String)
    case step(String)
    case output(String)
    case approval(CodexApproval)
    case resolved(String)
    case diff(String)
    case finished(CodexOutcome)
}

public struct CodexApproval: Sendable, Equatable {
    public let id: String
    public let command: String?
    public let changes: String?
    public let cwd: String
    public let reason: String?

    public var scope: String {
        command == nil
            ? "Allow this patch once. Codex may write outside its sandbox."
            : "Allow this command once. It may run outside the sandbox with your file and network access."
    }

    public init(id: String, command: String?, changes: String?, cwd: String, reason: String?) {
        self.id = id
        self.command = command
        self.changes = changes
        self.cwd = cwd
        self.reason = reason
    }
}

public enum CodexOutcome: String, Sendable {
    case completed, stopped, failed, authenticationRequired, limitReached, crashed, unsupported, stopUnconfirmed
}
