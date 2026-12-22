import Foundation

public struct CodeRequest: Decodable, Sendable {
    public enum Command: Sendable {
        case refresh, chooseFolder
        /// The Code surface opened: start the helper if it isn't running.
        case wake
        case mode(folderId: String, mode: Permission)
        case send(folderId: String, threadId: String?, text: String, context: String?)
        case stop(threadId: String)
        /// Every coding task, whatever the page last saw.
        case stopAll
        case answer(threadId: String, approvalId: String, allow: Bool)
        case review(threadId: String)
        case forget(threadId: String)
        case openTerminal(threadId: String)
        case connect, disconnect
        case harness(HarnessCommand)

        public var stops: Bool {
            switch self {
            case .stop, .stopAll: true
            default: false
            }
        }

        /// Its name on the bridge.
        var name: String {
            switch self {
            case .refresh: "refresh"
            case .chooseFolder: "chooseFolder"
            case .wake: "wake"
            case .mode: "mode"
            case .send: "send"
            case .stop: "stop"
            case .stopAll: "stopAll"
            case .answer: "answer"
            case .review: "review"
            case .forget: "forget"
            case .openTerminal: "openTerminal"
            case .connect: "connect"
            case .disconnect: "disconnect"
            case .harness: "harness"
            }
        }
    }

    public let command: Command
    public let revision: Int
    public let turnId: String?
    /// The page's own word for the command.
    let name: String
    /// What a new task adds with the harness on.
    let options: SendOptions?

    private enum Keys: CodingKey { case command, revision, turnId }
    private enum Fields: CodingKey { case type, folderId, mode, threadId, text, context, approvalId, allow }

    public init(from decoder: Decoder) throws {
        let envelope = try decoder.container(keyedBy: Keys.self)
        revision = try envelope.decode(Int.self, forKey: .revision)
        turnId = try envelope.decodeIfPresent(String.self, forKey: .turnId)
        let fields = try envelope.nestedContainer(keyedBy: Fields.self, forKey: .command)
        func required(_ key: Fields) throws -> String {
            let value = try fields.decode(String.self, forKey: key)
            guard !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { throw CodeError.invalid }
            return value
        }
        let type = try required(.type)
        name = type
        options = type == "send" ? try envelope.decode(SendOptions.self, forKey: .command) : nil
        switch type {
        case "refresh": command = .refresh
        case "wake": command = .wake
        case "chooseFolder": command = .chooseFolder
        case "mode":
            command = .mode(folderId: try required(.folderId), mode: try fields.decode(Permission.self, forKey: .mode))
        case "send":
            let text = try required(.text)
            let context = try fields.decodeIfPresent(String.self, forKey: .context)
            guard text.utf8.count <= 32_768, (context?.utf8.count ?? 0) <= 16_384 else { throw CodeError.invalid }
            command = .send(
                folderId: try required(.folderId), threadId: try fields.decodeIfPresent(String.self, forKey: .threadId),
                text: text, context: context
            )
        case "stop": command = .stop(threadId: try required(.threadId))
        case "stopAll": command = .stopAll
        case "answer":
            command = .answer(
                threadId: try required(.threadId), approvalId: try required(.approvalId),
                allow: try fields.decode(Bool.self, forKey: .allow)
            )
        case "review": command = .review(threadId: try required(.threadId))
        case "forget": command = .forget(threadId: try required(.threadId))
        case "openTerminal": command = .openTerminal(threadId: try required(.threadId))
        case "connect": command = .connect
        case "disconnect": command = .disconnect
        default: command = .harness(try envelope.decode(HarnessCommand.self, forKey: .command))
        }
    }
}

public enum CodeError: String, Error, LocalizedError {
    case invalid, stale, unavailable, folder, storage, unconfirmed, cancelled

    public var errorDescription: String? {
        switch self {
        case .invalid: "Invalid coding request."
        case .stale: "This task changed. Review it again."
        case .unavailable: "Code is unavailable."
        case .folder: "Remy can’t use this task’s copy of the project. Start a new task."
        case .storage: "Can’t save coding history."
        case .unconfirmed: "Action not confirmed. Check Code."
        case .cancelled: "Cancelled."
        }
    }
}

/// One turn on the Code server helper. `CodeSessions` makes one per turn.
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
    case delta(String, item: String? = nil)
    /// What a message says in the end, when it isn't what was streamed. Empty takes it away.
    case correction(item: String, text: String)
    case step(String)
    case output(String)
    case approval(CodexApproval)
    case resolved(String)
    case diff(String)
    case finished(CodexOutcome)
}

public struct CodexApproval: Sendable, Equatable {
    public enum Kind: String, Sendable {
        case command, fileRead, fileChange, permission, mcpElicitation, question, other
    }

    public let id: String
    public let kind: Kind
    public let command: String?
    public let changes: String?
    public let cwd: String
    public let reason: String?

    /// Questions and request kinds Remy doesn't know yet can only be declined.
    public var allowable: Bool { kind != .question && kind != .other }

    public var scope: String {
        switch kind {
        case .command: "Allow this command once. It will run outside the sandbox, with your files and network access."
        case .fileChange: "Allow this patch once. It will write outside the sandbox."
        case .fileRead: "Allow Codex to read these files once."
        case .permission: "Allow this extra permission once."
        case .mcpElicitation: "Allow this tool request once."
        case .question, .other: "Remy can only decline this request for now."
        }
    }

    public init(id: String, kind: Kind? = nil, command: String?, changes: String?, cwd: String, reason: String?) {
        self.id = id
        self.kind = kind ?? (command == nil ? .fileChange : .command)
        self.command = command
        self.changes = changes
        self.cwd = cwd
        self.reason = reason
    }
}

public enum CodexOutcome: String, Sendable {
    case completed, stopped, failed, authenticationRequired, limitReached, crashed, unsupported, stopUnconfirmed
}
