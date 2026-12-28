import Foundation

struct HarnessFolder: Sendable, Equatable, Encodable {
    struct Problem: Sendable, Equatable, Encodable {
        let reason, detail: String
        var repositories: [String]?
    }

    let id: String
    var name, path: String
    var branch = ""
    var mode: Permission
    var project: HarnessProject?
    var setup: HarnessSetup?
    var problem: Problem?
    var branches: [HarnessBranch]?
}

struct HarnessStep: Sendable, Equatable, Encodable {
    /// The helper's item, once the conversation was read back.
    var id: String?
    let kind: CodeThread.Step.Kind
    var text: String
    /// The helper's item while it streams. The page doesn't need it.
    var item: String?
    /// When it was said, or for words of his that no conversation has yet, a time no earlier turn reaches.
    var at: String?

    var reportedModel: String?

    private enum CodingKeys: CodingKey { case id, kind, text, reportedModel }
}

struct HarnessApproval: Sendable, Equatable, Encodable {
    let id: String
    let kind: CodeThread.Approval.Kind
    let detail: String

    init(_ request: CodexApproval) {
        id = request.id
        kind = !request.allowable ? .question : request.command == nil ? .file : .command
        detail = [request.kind == .question ? nil : request.scope, request.kind == .question ? nil : request.cwd,
                  request.command, request.changes, request.reason].compactMap { $0 }.joined(separator: "\n")
    }
}

struct HarnessTests: Sendable, Equatable, Encodable {
    var runId: String
    var state: HarnessCheck.Outcome = .running
    var command: String?
    var output: String?
    var ms: Int?
    var scopeUsed: HarnessScope?
    var why: String?
}

struct HarnessQueued: Sendable, Equatable, Codable {
    let turnId, text: String
    var reviewTurn: String?
}
struct HarnessFixing: Sendable, Equatable, Encodable { let turnId, reason: String }
struct HarnessTerminal: Sendable, Equatable, Encodable { let id: String; var running: Bool }

/// One task as the page sees it.
struct HarnessThread: Sendable {
    static let stepLimit = 32_768
    static let diffLimit = 4 << 20

    let id: String
    var folderId: String
    var title: String
    var branch = ""
    var turnId = ""
    var status: CodeThread.Status
    var steps: [HarnessStep] = []
    var approval: HarnessApproval?
    var diff, baseline, context, error: String?
    var parentId, createdAt, updatedAt, model, effort, base, path: String?
    var mode: Permission?
    var readOnly: Bool?
    var loaded = false
    var more = false
    var waitingFor: HarnessWait?
    var queue: [HarnessQueued]?
    var setup: [HarnessStage]?
    var questions: [HarnessQuestion]?
    var changes: HarnessChanges?
    var size: HarnessSize?
    var diffs: [String: HarnessDiff]?
    var pullRequest: HarnessPullRequest?
    var comments: [HarnessComment]?
    var watching: HarnessWatch?
    var fixing: HarnessFixing?
    var tests: HarnessTests?
    var terminals: [HarnessTerminal]?
    var workspaceMissing: Bool?
    /// The new app's conversation it is in, when the Brain began it.
    var core: String?
    var kept: HarnessKept?
    var busy: String?
    /// The number of what it does now, or did last.
    var work = 0
    var stop = HarnessStop()
    /// It was at work, or was to be, when Remy closed. What became of it is known once a helper lists it.
    var restored = false
    /// How many steps stay in memory. Reading older ones makes room for them.
    var room = 400

    mutating func append(_ kind: CodeThread.Step.Kind, _ text: String, id: String? = nil, at: String? = nil, continuing: Bool = false, reportedModel: String? = nil) {
        if continuing, steps.last?.kind == kind {
            steps[steps.count - 1].text.append(text)
        } else {
            steps.append(HarnessStep(id: id, kind: kind, text: text, at: at, reportedModel: reportedModel))
        }
        shorten(steps.count - 1)
        if steps.count > room {
            steps.removeFirst(room / 4)
            more = true
        }
    }

    /// What a command printed, under the command: the page shows the first line and folds the rest.
    /// The answer may have gone on while the command ran.
    mutating func append(output: String, id: String? = nil) {
        let command = id.map { $0.hasSuffix(":output") ? String($0.dropLast(7)) : $0 }
        guard let i = command.flatMap({ command in steps.lastIndex { $0.id == command || $0.item == command } })
                ?? steps.lastIndex(where: { $0.kind == .tool }) else { return append(.tool, output, id: id) }
        steps[i].text.append("\n" + output)
        shorten(i)
    }

    mutating func append(step: String, item: String?) {
        append(.tool, step)
        steps[steps.count - 1].item = item
    }

    /// Keeps the end of a long text, and the command it belongs to.
    private mutating func shorten(_ i: Int) {
        let text = steps[i].text
        guard text.utf8.count > Self.stepLimit else { return }
        let title = steps[i].kind == .tool ? text.prefix { $0 != "\n" } : ""
        steps[i].text = (title.isEmpty || title.utf8.count > 1024 ? "" : title + "\n")
            + "…" + String(decoding: text.utf8.suffix(Self.stepLimit * 3 / 4), as: UTF8.self)
    }

    /// Adds to the message this text belongs to, even when something came after it.
    mutating func say(_ text: String, item: String?) {
        guard let item else { return append(.assistant, text, continuing: true) }
        if let i = message(item) {
            steps[i].text.append(text)
            shorten(i)
        } else {
            append(.assistant, text)
            steps[steps.count - 1].item = item
        }
    }

    /// What a message says in the end. An empty one was written anew under another id.
    mutating func correct(_ item: String, _ text: String) {
        guard let i = message(item) else { return }
        guard !text.isEmpty else { return _ = steps.remove(at: i) }
        steps[i].text = text
        shorten(i)
    }

    /// A message is known by the same id while it streams and once it was read back.
    private func message(_ item: String) -> Int? {
        steps.lastIndex { $0.kind == .assistant && ($0.item == item || $0.id == item) }
    }

    /// The helper's items as steps, command output joined to its command as it streams live.
    static func steps(_ items: [HarnessItem]) -> [HarnessStep] {
        var thread = HarnessThread(id: "", folderId: "", title: "", status: .completed, room: .max)
        for item in items {
            if item.kind == .output {
                thread.append(output: item.text, id: item.id)
            } else {
                thread.append(item.kind.page, item.text, id: item.id, at: item.at, reportedModel: item.reportedModel)
            }
        }
        return thread.steps
    }

    mutating func finish(_ outcome: CodexOutcome) {
        approval = nil
        questions = nil
        context = nil
        waitingFor = nil
        fixing = nil
        let stopping = status == .stopping
        switch outcome {
        case .completed: (status, error) = (.completed, nil)
        case .stopped: (status, error) = (.interrupted, nil)
        case .crashed: (status, error) = (.interrupted, "Code stopped while this task was running. Send a message to continue it.")
        case .stopUnconfirmed: (status, error) = (.stopping, "Stop not confirmed.")
        case .limitReached: (status, error) = (.failed, "Usage limit reached.")
        case .authenticationRequired: (status, error) = (.failed, "Sign in again.")
        case .unsupported: (status, error) = (.failed, "This version of Code can’t do that.")
        case .failed: (status, error) = (.failed, "Codex failed. Check the changes.")
        }
        if stopping, outcome != .stopUnconfirmed { (status, error) = (.interrupted, nil) }
    }

    /// Adds a part of a diff, dropping other files' parts once they are too much to keep.
    mutating func read(_ part: HarnessDiff, path: String, offset: Int?) {
        var all = diffs ?? [:]
        let current: HarnessDiff
        if let offset, offset > 0, let had = all[path], had.next == offset {
            current = HarnessDiff(diff: had.diff + part.diff, next: part.next)
        } else {
            current = part
        }
        all[path] = current
        if all.values.reduce(0, { $0 + $1.diff.utf8.count }) > Self.diffLimit { all = [path: current] }
        diffs = all
    }
}

extension HarnessThread {
    /// Codex or a test run is at work, or may still be.
    var working: Bool { (status.active && !restored) || tests?.state == .running || stop.state != .settled }
}

public struct HarnessSnapshot: CodePayload {
    /// The titles of the tasks that are at work now.
    public var working: [String] { threads.filter(\.working).map(\.title) }

    public internal(set) var revision = 0
    var folders: [HarnessFolder] = []
    var threads: [HarnessThread] = []
    var codex: EngineState = .unavailable
    var codexAccount: String?
    var disconnectRequired: Bool?
    var planUnavailable: Bool?
    var github: GitHubAccount
    var models: [HarnessModel]?
    var defaultModel: String?

    public func encode(to encoder: Encoder) throws {
        try HarnessUpdate(old: nil, new: self).encode(to: encoder)
    }

    public func payload(since old: (any CodePayload)?) throws -> Data {
        try JSONEncoder().encode(HarnessUpdate(old: old as? HarnessSnapshot, new: self))
    }
}

/// A whole snapshot, or what changed since the one the page has: threads that
/// changed, each with only its changed fields and the steps after the last
/// unchanged one. Null clears a field.
struct HarnessUpdate: Encodable {
    let old: HarnessSnapshot?
    let new: HarnessSnapshot

    func encode(to encoder: Encoder) throws {
        var out = Fields(old: old, new: new, box: encoder.container(keyedBy: Name.self))
        try out.always("revision", new.revision)
        try out.put("folders", \.folders)
        try out.put("codex", \.codex)
        try out.put("codexAccount", \.codexAccount)
        try out.put("disconnectRequired", \.disconnectRequired)
        try out.put("planUnavailable", \.planUnavailable)
        try out.put("github", \.github)
        try out.put("models", \.models)
        try out.put("defaultModel", \.defaultModel)
        guard let old else {
            try out.always("harness", true)
            try out.always("claude", EngineState.unavailable)
            try out.always("modes", [Permission.ask, .edit])
            try out.always("offline", false)
            return try out.always("threads", new.threads.map { ThreadUpdate(old: nil, new: $0) })
        }
        try out.always("since", old.revision)
        let had = Dictionary(old.threads.map { ($0.id, $0) }, uniquingKeysWith: { $1 })
        let changed = new.threads.compactMap { thread -> ThreadUpdate? in
            let update = ThreadUpdate(old: had[thread.id], new: thread)
            return update.empty ? nil : update
        }
        if !changed.isEmpty { try out.always("threads", changed) }
        let left = Set(new.threads.map(\.id))
        let removed = old.threads.map(\.id).filter { !left.contains($0) }
        if !removed.isEmpty { try out.always("removed", removed) }
    }

    struct Name: CodingKey, ExpressibleByStringLiteral {
        let stringValue: String
        let intValue: Int? = nil
        init(stringLiteral value: String) { stringValue = value }
        init?(stringValue: String) { self.stringValue = stringValue }
        init?(intValue: Int) { nil }
    }

    /// Writes the fields that differ from `old`, or all of them without one.
    struct Fields<Root> {
        let old: Root?
        let new: Root
        var box: KeyedEncodingContainer<Name>?
        var changed = false

        mutating func always(_ name: Name, _ value: some Encodable) throws {
            changed = true
            try box?.encode(value, forKey: name)
        }

        mutating func put<Value: Encodable & Equatable>(_ name: Name, _ path: KeyPath<Root, Value>) throws {
            if let old, old[keyPath: path] == new[keyPath: path] { return }
            try always(name, new[keyPath: path])
        }

        mutating func put<Value: Encodable & Equatable>(_ name: Name, _ path: KeyPath<Root, Value?>) throws {
            if let old, old[keyPath: path] == new[keyPath: path] { return }
            if let value = new[keyPath: path] {
                try always(name, value)
            } else if old != nil {
                changed = true
                try box?.encodeNil(forKey: name)
            }
        }
    }

    struct ThreadUpdate: Encodable {
        let old: HarnessThread?
        let new: HarnessThread

        var empty: Bool {
            var out = Fields(old: old, new: new, box: nil)
            try? Self.fields(&out)
            return !out.changed
        }

        func encode(to encoder: Encoder) throws {
            var out = Fields(old: old, new: new, box: encoder.container(keyedBy: Name.self))
            try out.always("id", new.id)
            try Self.fields(&out)
        }

        private static func fields(_ out: inout Fields<HarnessThread>) throws {
            try out.put("folderId", \.folderId)
            try out.put("title", \.title)
            try out.put("branch", \.branch)
            try out.put("turnId", \.turnId)
            try out.put("status", \.status)
            try out.put("approval", \.approval)
            try out.put("diff", \.diff)
            try out.put("baseline", \.baseline)
            try out.put("context", \.context)
            try out.put("error", \.error)
            try out.put("parentId", \.parentId)
            try out.put("createdAt", \.createdAt)
            try out.put("updatedAt", \.updatedAt)
            try out.put("model", \.model)
            try out.put("effort", \.effort)
            try out.put("base", \.base)
            try out.put("path", \.path)
            try out.put("mode", \.mode)
            try out.put("readOnly", \.readOnly)
            try out.put("loaded", \.loaded)
            try out.put("more", \.more)
            try out.put("waitingFor", \.waitingFor)
            try out.put("queue", \.queue)
            try out.put("setup", \.setup)
            try out.put("questions", \.questions)
            try out.put("changes", \.changes)
            try out.put("size", \.size)
            try out.put("diffs", \.diffs)
            try out.put("pullRequest", \.pullRequest)
            try out.put("comments", \.comments)
            try out.put("watching", \.watching)
            try out.put("fixing", \.fixing)
            try out.put("tests", \.tests)
            try out.put("terminals", \.terminals)
            try out.put("workspaceMissing", \.workspaceMissing)
            try out.put("core", \.core)
            try out.put("kept", \.kept)
            try out.put("busy", \.busy)
            guard let old = out.old else { return try out.always("steps", out.new.steps) }
            guard old.steps != out.new.steps else { return }
            let same = zip(old.steps, out.new.steps).prefix { $0 == $1 }.count
            try out.always("stepsFrom", same)
            try out.always("steps", Array(out.new.steps[same...]))
        }
    }
}
