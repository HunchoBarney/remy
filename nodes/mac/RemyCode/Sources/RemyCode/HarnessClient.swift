import Foundation

extension JSON: Encodable {
    func encode(to encoder: Encoder) throws {
        var value = encoder.singleValueContainer()
        switch self {
        case .string(let text): try value.encode(text)
        case .number(let number): try value.encode(number)
        case .bool(let bool): try value.encode(bool)
        case .null: try value.encodeNil()
        case .array(let items): try value.encode(items)
        case .object(let fields): try value.encode(fields)
        }
    }

    /// For JSONSerialization, which writes the requests.
    var foundation: Any {
        switch self {
        case .string(let text): text
        case .number(let number): int ?? number
        case .bool(let bool): bool
        case .null: NSNull()
        case .array(let items): items.map(\.foundation)
        case .object(let fields): fields.mapValues(\.foundation)
        }
    }

    init?(_ text: String?) {
        guard let text else { return nil }
        self = .string(text)
    }

    func decoded<T: Decodable>(_ type: T.Type) throws -> T {
        try JSONDecoder().decode(type, from: JSONEncoder().encode(self))
    }
}

extension HelperError {
    init(_ error: JSON) {
        code = error["code"]?.string ?? "unavailable"
        reason = error["reason"]?.string
        detail = error["detail"]?.string.map { String($0.prefix(500)) }
        if case .array(let paths) = error["repositories"] { repositories = Array(paths.compactMap(\.string).prefix(50)) }
    }
}

/// Everything the harness tells Swift on its own.
enum HarnessEvent: Sendable, Equatable {
    case turn(String, CodexEvent)
    /// A step and what its command printed, with the helper's item when it names one.
    case step(String, String?, String)
    case output(String, String?, String)
    case question(String, CodexApproval, [HarnessQuestion])
    /// Waiting for a place, or nil once it has one.
    case queued(String, HarnessWait?)
    /// A message of the thread that went back to its queue, first there, and the turn it has now.
    case waits(String, thread: String, text: String, model: String?, uncertain: Bool = false)
    case workspace(String, HarnessWorkspace)
    case setup(String, HarnessStage)
    case child(HarnessChild)
    case size(String, HarnessSize)
    case checkOutput(String, String)
    case checkFinished(HarnessCheck)
    case terminalHistory(String, String)
    case terminalOutput(String, String)
    case terminalExited(String, Int?)
    case tokenNeeded(GitHubTokenRequest)
    case pullRequest(String, HarnessPullRequest)
    case fixing(String, String, String)
    /// A task the Brain began.
    case started(HarnessRecord)
    /// A frame for the Brain, and the link it is for.
    case runner(String, link: String)

    /// The turn an event belongs to, for the events of one turn.
    var turn: String? {
        switch self {
        case .turn(let turn, _), .step(let turn, _, _), .output(let turn, _, _), .question(let turn, _, _), .queued(let turn, _), .workspace(let turn, _), .setup(let turn, _), .waits(let turn, _, _, _, _): turn
        default: nil
        }
    }

    /// A reply that has to keep its place among the events: what a terminal
    /// prints after this history must follow it.
    init?(reply: JSON) {
        guard let id = reply["terminalId"]?.string, let history = reply["history"]?.string else { return nil }
        self = .terminalHistory(id, history)
    }

    /// Nil for an unknown event and for one that is malformed.
    init?(_ name: String, _ params: JSON) {
        func field(_ key: String) -> String? { params[key]?.string.flatMap { $0.isEmpty ? nil : $0 } }
        switch name {
        case "turn.queued":
            guard let turn = field("turnId") else { return nil }
            if params["position"]?.int == 0 {
                self = .queued(turn, nil)
            } else {
                guard let wait = try? params.decoded(HarnessWait.self) else { return nil }
                self = .queued(turn, wait)
            }
        case "turn.waits":
            guard let turn = field("turnId"), let thread = field("threadId"), let text = params["text"]?.string else { return nil }
            let uncertain: Bool
            if case .bool(true) = params["uncertain"] { uncertain = true } else { uncertain = false }
            self = .waits(turn, thread: thread, text: text, model: field("model"), uncertain: uncertain)
        case "turn.step", "turn.output":
            guard let turn = field("turnId"), let text = params["text"]?.string else { return nil }
            self = name == "turn.step" ? .step(turn, field("id"), text) : .output(turn, field("id"), text)
        case "turn.workspace":
            guard let turn = field("turnId"), let place = try? params.decoded(HarnessWorkspace.self) else { return nil }
            self = .workspace(turn, place)
        case "turn.setup":
            guard let turn = field("turnId"), let stage = try? params.decoded(HarnessStage.self) else { return nil }
            self = .setup(turn, stage)
        case "turn.child":
            guard let child = try? params.decoded(HarnessChild.self) else { return nil }
            self = .child(child)
        case "changes.updated":
            guard let thread = field("threadId"), let size = try? params.decoded(HarnessSize.self) else { return nil }
            self = .size(thread, size)
        case "checks.output":
            guard let run = field("runId"), let text = params["text"]?.string else { return nil }
            self = .checkOutput(run, text)
        case "checks.finished":
            guard let check = try? params.decoded(HarnessCheck.self), check.outcome != .running else { return nil }
            self = .checkFinished(check)
        case "terminal.output":
            guard let id = field("terminalId"), let data = params["data"]?.string else { return nil }
            self = .terminalOutput(id, data)
        case "terminal.exited":
            guard let id = field("terminalId") else { return nil }
            self = .terminalExited(id, params["exitCode"]?.int)
        case "github.needed":
            guard let request = try? params.decoded(GitHubTokenRequest.self) else { return nil }
            self = .tokenNeeded(request)
        case "pr.updated":
            guard let thread = field("threadId"), let pull = try? params["pullRequest"]?.decoded(HarnessPullRequest.self) else { return nil }
            self = .pullRequest(thread, pull)
        case "thread.started":
            guard let record = try? params.decoded(HarnessRecord.self) else { return nil }
            self = .started(record)
        case "runner.send":
            guard let text = field("text"), let link = field("link") else { return nil }
            self = .runner(text, link: link)
        case "pr.fixing":
            guard let thread = field("threadId"), let turn = field("turnId") else { return nil }
            self = .fixing(thread, turn, params["reason"]?.string ?? "")
        default:
            guard name.hasPrefix("turn."), let turn = field("turnId"), let event = CodeHelper.event(name, params) else { return nil }
            if case .approval(let approval) = event, approval.kind == .question {
                // Questions that can't be read leave a request that can only be declined.
                self = .question(turn, approval, (try? params["questions"]?.decoded([HarnessQuestion].self)) ?? [])
            } else {
                self = .turn(turn, event)
            }
        }
    }
}

/// What starts or continues a task.
struct HarnessStart: Codable, Sendable {
    var prompt: String
    var mode: Permission
    var threadId: String?
    var projectId: String?
    var title: String?
    var base: String?
    var startFromOrigin: Bool?
    var includeUncommitted: Bool?
    var model: String?
    var effort: String?
}

/// The harness's requests (HARNESS.md), on the same link as protocol 1.
extension CodeHelper {
    struct Started: Decodable, Sendable { let turnId: String; let threadId: String? }
    struct Branches: Decodable, Sendable { let branches: [HarnessBranch] }
    struct Models: Decodable, Sendable { let models: [HarnessModel]; let defaultModel: String? }
    struct Threads: Decodable, Sendable { let threads: [HarnessRecord]; let more: Bool }
    struct Items: Decodable, Sendable { let items: [HarnessItem]; let more: Bool }
    struct Stopped: Decodable, Sendable { let stopped: Bool; let unconfirmed: [String] }
    struct Commit: Decodable, Sendable { let commit: String; let files: Int; let skippedHooks: [String] }
    struct Pushed: Decodable, Sendable { let branch, commit: String }
    struct Removal: Decodable, Sendable { let removed, branchDeleted: Bool; let kept: HarnessKept? }
    struct Restored: Decodable, Sendable { let path, branch: String; let detail: String? }
    struct Terminal: Decodable, Sendable { let terminalId, history: String; let running: Bool }
    struct Tools: Decodable, Sendable {
        struct Tool: Decodable, Equatable, Sendable { let name: String; let path: String? }
        let tools: [Tool]
    }
    struct Merged: Decodable, Sendable { let merged: Bool; let commit: String? }
    struct Nothing: Decodable, Sendable {}
    private struct Run: Decodable, Sendable { let runId: String }
    private struct Answered: Decodable, Sendable { let accepted: Bool }
    private struct Removed: Decodable, Sendable { let removed: Bool }
    private struct Watching: Decodable, Sendable { let watching: Bool }
    private struct Halted: Decodable, Sendable { let stopped: Bool }
    private struct Pull: Decodable, Sendable { let pullRequest: HarnessPullRequest? }
    private struct Comments: Decodable, Sendable { let comments: [HarnessComment] }

    /// Work that copies, sends or waits on a network gets longer than a plain question.
    private static let long: Duration = .seconds(600)

    func ask<T: Decodable & Sendable>(_ method: String, _ params: [String: JSON?] = [:], limit: Duration? = nil) async throws -> T {
        let reply = try await call(method, params.compactMapValues { $0?.foundation }, limit: limit)
        do { return try reply.decoded(T.self) } catch { throw HelperFailure.protocolError }
    }

    func openProject(_ path: String) async throws -> HarnessProject { try await ask("project.open", ["path": .string(path)]) }

    func branches(project: String, query: String?) async throws -> [HarnessBranch] {
        let reply: Branches = try await ask("project.branches", ["projectId": .string(project), "query": JSON(query)])
        return Array(reply.branches.prefix(200))
    }

    func saveSetup(project: String, install: String?, test: String?) async throws -> HarnessSetup {
        try await ask("project.setup.set", ["projectId": .string(project), "install": JSON(install) ?? .null, "test": JSON(test) ?? .null])
    }

    func tools() async throws -> [Tools.Tool] { (try await ask("tools.list") as Tools).tools }
    func models() async throws -> Models { try await ask("models.list") }

    func begin(_ start: HarnessStart, commandId: String) async throws -> Started {
        var workspace: [String: JSON]?
        if let project = start.projectId {
            workspace = ["projectId": .string(project)]
            workspace?["base"] = JSON(start.base)
            workspace?["startFromOrigin"] = start.startFromOrigin.map(JSON.bool)
            workspace?["includeUncommitted"] = start.includeUncommitted.map(JSON.bool)
        }
        return try await ask("turn.start", [
            "prompt": .string(start.prompt), "mode": .string(start.mode == .edit ? "workspaceWrite" : "readOnly"),
            "threadId": JSON(start.threadId), "workspace": workspace.map(JSON.object), "title": JSON(start.title),
            "model": JSON(start.model), "effort": JSON(start.effort), "commandId": .string(commandId),
        ])
    }

    func message(thread: String, text: String, steer: Bool, commandId: String, receiptOnly: Bool = false) async throws -> Started {
        try await ask("turn.message", ["threadId": .string(thread), "text": .string(text),
                                       "delivery": .string(steer ? "steer" : "queue"), "commandId": .string(commandId),
                                       "receiptOnly": receiptOnly ? .bool(true) : nil])
    }

    func revoke(_ commands: some Sequence<String>) async throws -> Bool {
        (try await ask("turn.revoke", ["commandIds": .array(commands.sorted().map(JSON.string))]) as Halted).stopped
    }

    func unqueue(turn: String) async throws -> Bool { (try await ask("turn.unqueue", ["turnId": .string(turn)]) as Removed).removed }

    func answer(turn: String, approval: String, answers: [String: [String]]) async throws -> Bool {
        let answers = JSON.object(answers.mapValues { .array($0.map(JSON.string)) })
        let reply: Answered = try await ask("turn.answer", ["turnId": .string(turn), "approvalId": .string(approval), "answers": answers])
        return reply.accepted
    }

    func threads(project: String? = nil) async throws -> Threads { try await ask("thread.list", ["projectId": JSON(project)]) }

    func read(thread: String, before: String?, limit: Int) async throws -> Items {
        try await ask("thread.read", ["threadId": .string(thread), "before": JSON(before), "limit": .number(Double(limit))])
    }

    /// Ends one turn. What waits behind it is held.
    func halt(turn: String) async throws -> Bool { (try await ask("turn.stop", ["turnId": .string(turn)]) as Halted).stopped }

    /// Ends everything on a task: its turn, what waits behind it and its children.
    func stop(thread: String) async throws -> Stopped { try await ask("thread.stop", ["threadId": .string(thread)]) }

    /// Ends the Brain's work on a task, or on all of them, also what this helper hasn't gone on with yet.
    func stopWork(thread: String?) async throws -> Bool { (try await ask("runner.stop", thread.map { ["threadId": .string($0)] } ?? [:]) as Halted).stopped }

    func changes(thread: String) async throws -> HarnessChanges { try await ask("changes.status", ["threadId": .string(thread)]) }

    func diff(thread: String, path: String?, offset: Int?) async throws -> HarnessDiff {
        try await ask("changes.diff", ["threadId": .string(thread), "path": JSON(path), "offset": offset.map { .number(Double($0)) }])
    }

    func commit(thread: String, message: String, paths: [String]?, commandId: String) async throws -> Commit {
        try await ask("changes.commit", ["threadId": .string(thread), "message": .string(message),
                                         "paths": paths.map { .array($0.map(JSON.string)) }, "commandId": .string(commandId)], limit: Self.long)
    }

    func push(thread: String, commandId: String) async throws -> Pushed {
        try await ask("changes.push", ["threadId": .string(thread), "commandId": .string(commandId)], limit: Self.long)
    }

    func removeWorkspace(thread: String, discard: Bool) async throws -> Removal {
        try await ask("workspace.remove", ["threadId": .string(thread), "discard": .bool(discard)], limit: Self.long)
    }

    func restoreWorkspace(thread: String) async throws -> Restored {
        try await ask("workspace.restore", ["threadId": .string(thread)], limit: Self.long)
    }

    func runChecks(thread: String, scope: HarnessScope, commandId: String) async throws -> String {
        let run: Run = try await ask("checks.run", ["threadId": .string(thread), "scope": .string(scope.rawValue), "commandId": .string(commandId)])
        return run.runId
    }

    func stopChecks(run: String) async throws -> Bool { (try await ask("checks.stop", ["runId": .string(run)]) as Halted).stopped }

    func openTerminal(thread: String, cols: Int, rows: Int, terminal: String?) async throws -> Terminal {
        try await ask("terminal.open", ["threadId": .string(thread), "cols": .number(Double(cols)), "rows": .number(Double(rows)),
                                        "terminalId": JSON(terminal)])
    }

    func writeTerminal(_ id: String, _ data: String) async throws {
        let _: Nothing = try await ask("terminal.write", ["terminalId": .string(id), "data": .string(data)])
    }

    func resizeTerminal(_ id: String, cols: Int, rows: Int) async throws {
        let _: Nothing = try await ask("terminal.resize", ["terminalId": .string(id), "cols": .number(Double(cols)), "rows": .number(Double(rows))])
    }

    func closeTerminal(_ id: String) async throws {
        let _: Nothing = try await ask("terminal.close", ["terminalId": .string(id)])
    }

    /// Hands over a token, or says why there is none.
    func give(_ token: Result<GitHubToken, GitHubTokenRefusal>, host: String, repository: String) async throws {
        var params: [String: JSON?] = ["host": .string(host), "repository": .string(repository), "token": .null]
        switch token {
        case .success(let token):
            params["token"] = .string(token.token)
            params["expiresAt"] = JSON(token.expiresAt)
            params["login"] = JSON(token.login)
        case .failure(let refusal):
            params["error"] = .string(refusal.error)
            params["detail"] = JSON(refusal.detail)
        }
        let _: Nothing = try await ask("github.token", params)
    }

    func forgetToken(host: String, repository: String) async throws {
        let _: Nothing = try await ask("github.token", ["host": .string(host), "repository": .string(repository), "token": .null])
    }

    func githubChanged(host: String, repository: String, number: Int?, head: String?) async throws {
        let _: Nothing = try await ask("github.changed", ["host": .string(host), "repository": .string(repository),
                                                          "number": number.map { .number(Double($0)) }, "head": JSON(head)])
    }

    func openPullRequest(thread: String, title: String, body: String, draft: Bool?, commandId: String) async throws -> HarnessPullRequest {
        try await ask("pr.open", ["threadId": .string(thread), "title": .string(title), "body": .string(body),
                                  "draft": draft.map(JSON.bool), "commandId": .string(commandId)], limit: Self.long)
    }

    func pullRequest(thread: String) async throws -> HarnessPullRequest? {
        (try await ask("pr.get", ["threadId": .string(thread)]) as Pull).pullRequest
    }

    func comments(thread: String, number: Int?) async throws -> [HarnessComment] {
        (try await ask("pr.comments", ["threadId": .string(thread), "number": number.map { .number(Double($0)) }]) as Comments).comments
    }

    func watch(thread: String, autoFix: Bool) async throws -> Bool {
        (try await ask("pr.watch", ["threadId": .string(thread), "autoFix": .bool(autoFix)]) as Watching).watching
    }

    func merge(thread: String, number: Int, url: String, base: String, expectedHead: String, method: String?, commandId: String) async throws -> Merged {
        try await ask("pr.merge", ["threadId": .string(thread), "number": .number(Double(number)), "url": .string(url), "base": .string(base),
                                   "expectedHead": .string(expectedHead), "method": JSON(method), "commandId": .string(commandId)], limit: Self.long)
    }
}
