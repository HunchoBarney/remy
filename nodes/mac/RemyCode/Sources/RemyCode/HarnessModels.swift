import Foundation

// The coding harness's objects, as nodes/mac/CodeServer/HARNESS.md names them.
// Unknown fields are ignored; a missing or mistyped one fails the whole reply.

/// Where the harness keeps tasks' worktrees, and the person's real home,
/// which the helper reads only for tools and Git's name, email and LFS setup.
public struct HarnessPlace: Sendable {
    let worktrees: URL
    let userHome: URL

    public init(worktrees: URL, userHome: URL) {
        self.worktrees = worktrees
        self.userHome = userHome
    }

    func arguments() throws -> [String] {
        try FileManager.default.createDirectory(at: worktrees, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        return ["--worktrees", try CanonicalPath.resolve(worktrees).path, "--user-home", try CanonicalPath.resolve(userHome).path]
    }
}

struct HarnessSetup: Codable, Equatable, Sendable {
    var install, test, suggestedInstall, suggestedTest: String?
}

struct HarnessProject: Codable, Equatable, Sendable {
    struct Remote: Codable, Equatable, Sendable { let host, owner, name, url: String }
    struct Dirty: Codable, Equatable, Sendable { let staged, unstaged, untracked: Int }
    struct Warning: Codable, Equatable, Sendable { let reason, detail: String }
    enum LFS: String, Codable, Sendable { case none, ready, missingTool }

    let projectId, root, name: String
    let branch, head, defaultBranch: String?
    let remote: Remote?
    let linkedWorktree: Bool
    let dirty: Dirty
    let submodules: Int
    let lfs: LFS
    let hooks: [String]
    var setup: HarnessSetup?
    let warnings: [Warning]
}

struct HarnessBranch: Codable, Equatable, Sendable {
    let name: String
    let remote, current, `default`: Bool
}

struct HarnessModel: Codable, Equatable, Sendable {
    let id, name: String
    let efforts: [String]
    let defaultEffort: String?
}

struct HarnessWatch: Codable, Equatable, Sendable { let autoFix: Bool }

/// One of the helper's threads, from `thread.list`.
struct HarnessRecord: Decodable, Equatable, Sendable {
    enum Status: String, Decodable, Sendable {
        case idle, queued, running, waiting, completed, failed, stopped

        var page: CodeThread.Status {
            switch self {
            case .queued: .starting
            case .running: .running
            case .waiting: .waiting
            case .idle, .completed: .completed
            case .failed: .failed
            case .stopped: .interrupted
            }
        }
    }

    let threadId, projectId, title: String
    let status: Status
    let branch, base, path, parentThreadId, model, effort, mode: String?
    let createdAt, updatedAt: String
    let workspaceMissing: Bool
    let turnId: String?
    let watching: HarnessWatch?
    /// The command that made it.
    var commandId: String?
    /// Messages waiting to run. A turn waiting for its place is the first.
    var queue: [HarnessQueued]?
    /// The Brain's conversation it is in, when the Brain began it.
    var core: String?
}

struct HarnessItem: Decodable, Equatable, Sendable {
    enum Kind: String, Decodable, Sendable {
        case user, assistant, step, output, notice

        var page: CodeThread.Step.Kind {
            switch self {
            case .user: .user
            case .assistant: .assistant
            case .step, .output: .tool
            case .notice: .notice
            }
        }
    }

    let id: String
    let at: String?
    let kind: Kind
    let text: String
    var reportedModel: String?
}

struct HarnessQuestion: Codable, Equatable, Sendable {
    struct Option: Codable, Equatable, Sendable { let label, description: String }
    let id, header, question: String
    let options: [Option]
    let multiple, freeText: Bool

    /// The answers are ones this question takes.
    func accepts(_ answers: [String]) -> Bool {
        (multiple || answers.count == 1) && !answers.isEmpty
            && (freeText || answers.allSatisfy { answer in options.contains { $0.label == answer } })
    }
}

struct HarnessChanges: Codable, Equatable, Sendable {
    struct File: Codable, Equatable, Sendable {
        enum Status: String, Codable, Sendable { case added, modified, deleted, renamed }
        let path: String
        let oldPath: String?
        let status: Status
        let additions, deletions: Int?
        let binary: Bool
    }

    let branch, base, head: String
    let ahead: Int
    let pushed: Bool
    let uncommitted: Int
    let files: [File]
    let more: Bool
}

struct HarnessDiff: Codable, Equatable, Sendable {
    var diff: String
    var next: Int?
}

struct HarnessPullRequest: Codable, Equatable, Sendable {
    enum State: String, Codable, Sendable { case open, draft, merged, closed }
    enum Mergeable: String, Codable, Sendable { case yes, conflicts, blocked, unknown }
    enum Review: String, Codable, Sendable { case none, approved, changesRequested, pending }
    struct Checks: Codable, Equatable, Sendable {
        enum State: String, Codable, Sendable { case none, pending, passing, failing }
        struct Item: Codable, Equatable, Sendable { let name, state: String; let url: String? }
        let state: State
        /// How many still run, also when one has failed.
        let pending: Int?
        let items: [Item]
    }

    let number: Int
    let url, title: String
    let state: State
    let head, headCommit, base: String
    let mergeable: Mergeable
    let checks: Checks
    let review: Review
    let unresolved: Int
    /// Moves on with anything new on GitHub.
    let updatedAt: String?
}

struct HarnessComment: Codable, Equatable, Sendable {
    let id, author, body: String
    let path: String?
    let line: Int?
    let url: String
    let resolved: Bool
    let at: String
}

struct HarnessWait: Codable, Equatable, Sendable {
    enum Why: String, Codable, Sendable { case memory, limit }
    let position: Int
    let why: Why
}

struct HarnessStage: Codable, Equatable, Sendable {
    enum Stage: String, Codable, Sendable { case worktree, uncommitted, install }
    enum Status: String, Codable, Sendable { case running, done, skipped, failed }
    let stage: Stage
    let status: Status
    let detail: String?
}

struct HarnessWorkspace: Decodable, Equatable, Sendable {
    let threadId, path, branch: String
    let base: String?
    let baseCommit: String
}

struct HarnessChild: Decodable, Equatable, Sendable {
    let threadId, parentThreadId, title: String
    let status: HarnessRecord.Status
}

struct HarnessSize: Codable, Equatable, Sendable { let files, additions, deletions: Int }

struct HarnessKept: Codable, Equatable, Sendable {
    enum Reason: String, Codable, Sendable { case uncommitted, unmerged, running }
    let reason: Reason
    let detail: String
}

enum HarnessScope: String, Codable, Sendable { case affected, all }

struct HarnessCheck: Decodable, Equatable, Sendable {
    enum Outcome: String, Codable, Sendable { case running, passed, failed, stopped, noCommand }
    let runId, threadId: String
    let outcome: Outcome
    let command: String?
    let ms: Int?
    let scopeUsed: HarnessScope?
    let why: String?
}
