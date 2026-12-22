import Foundation

public enum Permission: String, Codable, Sendable {
    case ask, edit, auto
}

public enum EngineState: String, Codable, Sendable {
    case missing, signedOut, ready, limit, unavailable, starting
}

public struct CodeSnapshot: Encodable, Sendable {
    public internal(set) var revision = 0
    public internal(set) var folders: [CodeFolder] = []
    public internal(set) var threads: [CodeThread] = []
    public internal(set) var codex: EngineState
    /// The connected ChatGPT account's display label, never a token.
    public internal(set) var codexAccount: String?
    public internal(set) var claude: EngineState
    public let modes: [Permission]
    public internal(set) var offline = false
}

public struct CodeFolder: Encodable, Sendable {
    public let id: String
    public let name: String
    public let path: String
    public let branch: String
    public internal(set) var mode: Permission
}

public struct CodeThread: Encodable, Sendable {
    public enum Status: String, Codable, Sendable {
        case starting, running, waiting, stopping, interrupted, completed, failed

        public var active: Bool {
            switch self {
            case .starting, .running, .waiting, .stopping: true
            default: false
            }
        }
    }

    public struct Step: Encodable, Sendable {
        public enum Kind: String, Encodable, Sendable { case user, assistant, tool, notice }
        public let kind: Kind
        public internal(set) var text: String
        /// The helper's message this text belongs to. The page doesn't need it.
        var item: String?

        private enum CodingKeys: CodingKey { case kind, text }
    }

    public struct Approval: Encodable, Sendable {
        /// `question` can only be declined.
        public enum Kind: String, Encodable, Sendable { case command, file, question }
        public let id: String
        public let kind: Kind
        public let detail: String
    }

    public let id: String
    public let folderId: String
    public let title: String
    public internal(set) var branch: String
    public internal(set) var turnId: String
    public internal(set) var status: Status
    public internal(set) var steps: [Step] = []
    public internal(set) var approval: Approval?
    public internal(set) var diff: String?
    public internal(set) var baseline: String?
    public internal(set) var context: String?
    public internal(set) var error: String?

    mutating func ingest(_ event: CodexEvent) {
        guard status.active else { return }
        if case let .finished(outcome) = event {
            approval = nil
            context = nil
            if outcome == .stopUnconfirmed {
                status = .stopping
                error = "Stop not confirmed."
            } else if status == .stopping || outcome == .stopped || outcome == .crashed {
                status = .interrupted
                error = outcome == .crashed ? "Codex disconnected. Check the working copy." : nil
            } else {
                status = outcome == .completed ? .completed : .failed
                switch outcome {
                case .limitReached: error = "Usage limit reached."
                case .authenticationRequired: error = "Sign in again."
                case .unsupported: error = "Unsupported Codex version or request."
                case .failed: error = "Codex failed. Check the working copy."
                default: break
                }
            }
            return
        }
        guard status != .stopping else { return }
        switch event {
        case .thread:
            if status == .starting { status = .running }
        case .delta(let text, let item): say(text, item: item)
        case .correction(let item, let text): correct(item, text)
        case .step(let text): append(.tool, text)
        case .output(let text): append(.tool, text, continuing: true)
        case .approval(let request):
            status = .waiting
            approval = Approval(
                id: request.id, kind: !request.allowable ? .question : request.command == nil ? .file : .command,
                detail: [request.scope, request.cwd, request.command, request.changes, request.reason]
                    .compactMap { $0 }.joined(separator: "\n")
            )
        case .resolved(let id):
            if approval?.id == id {
                approval = nil
                status = .running
            }
        case .diff(let patch):
            if patch.utf8.count > 512_000 {
                diff = nil
                append(.notice, "Diff too large. Review the working copy.")
            } else {
                diff = patch
            }
        case .finished: break
        }
    }

    /// Adds to the message this text belongs to, even when something came after it.
    private mutating func say(_ text: String, item: String?) {
        guard let item else { return append(.assistant, text, continuing: true) }
        if let i = steps.lastIndex(where: { $0.item == item }) {
            steps[i].text.append(text)
            shorten(i)
        } else {
            append(.assistant, text)
            steps[steps.count - 1].item = item
        }
    }

    private mutating func correct(_ item: String, _ text: String) {
        guard let i = steps.lastIndex(where: { $0.item == item }) else { return }
        guard !text.isEmpty else { return _ = steps.remove(at: i) }
        steps[i].text = text
        shorten(i)
    }

    private mutating func shorten(_ i: Int) {
        guard steps[i].text.utf8.count > 32_768 else { return }
        steps[i].text = "…" + String(decoding: steps[i].text.utf8.suffix(24_576), as: UTF8.self)
    }

    mutating func append(_ kind: Step.Kind, _ text: String, continuing: Bool = false) {
        if continuing, steps.last?.kind == kind {
            steps[steps.count - 1].text.append(text)
        } else {
            steps.append(.init(kind: kind, text: text))
        }
        shorten(steps.count - 1)
        if steps.count > 100 { steps.removeFirst() }
    }
}

public protocol ClaudeTerminal: Sendable {
    @MainActor var state: EngineState { get }
    /// The working copy whose Claude process hasn't been reaped yet, if any.
    @MainActor var workspace: URL? { get }
    @MainActor func presentOfficialCLI(in workspace: URL) throws
    @MainActor func stop() async -> Bool
}

/// The terminal declined to open, with a message fit to show the person.
public struct TerminalRefusal: Error, Sendable, Equatable {
    public let message: String
    public init(_ message: String) { self.message = message }
}
