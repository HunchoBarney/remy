import Foundation
import Testing
@testable import RemyCode

typealias Fields = [String: Any]

/// What the helper keeps on disk: it outlives any one helper process.
final class HarnessWorld: @unchecked Sendable {
    private let lock = NSRecursiveLock()
    private var projects: [String: Fields] = [:]
    private var refusals: [String: Fields] = [:]
    private var records: [Fields] = []
    private var items: [String: [Fields]] = [:]
    private var replies: [String: Fields] = [:]
    private var count = 0
    /// How many tasks one list holds.
    var listed = 1000
    /// Runs on each new helper before it is used.
    var prepare: ((FakeHarness) -> Void)?
    private(set) var spawned: [FakeHarness] = []

    func sync<T>(_ body: () throws -> T) rethrows -> T { try lock.withLock(body) }
    func next(_ prefix: String) -> String { sync { count += 1; return "\(prefix)-\(count)" } }

    func add(project path: String, id: String, root: String? = nil, branch: String? = "main", remote: Bool = true) {
        var project: Fields = [
            "projectId": id, "root": root ?? path, "name": URL(fileURLWithPath: root ?? path).lastPathComponent, "head": "abcdef0123",
            "defaultBranch": "main", "linkedWorktree": false, "dirty": ["staged": 0, "unstaged": 1, "untracked": 0], "submodules": 0,
            "lfs": "none", "hooks": ["pre-commit"], "setup": ["suggestedTest": "npm test"], "warnings": [Any](), "future": ["x": 1],
        ]
        project["branch"] = branch
        if remote { project["remote"] = ["host": "github.com", "owner": "acme", "name": "shop", "url": "https://github.com/acme/shop"] }
        sync {
            projects[path] = project
            refusals[path] = nil
        }
    }

    func refuse(_ path: String, _ error: Fields) { sync { refusals[path] = error } }
    func project(_ path: String) -> Fields? { sync { projects[path] } }
    func refusal(_ path: String) -> Fields? { sync { refusals[path] } }

    func record(_ id: String, _ change: Fields) {
        sync {
            if let i = records.firstIndex(where: { $0["threadId"] as? String == id }) {
                records[i].merge(change) { $1 }
            } else {
                let base: Fields = ["threadId": id, "projectId": "p1", "title": "Task", "status": "running", "branch": "remy/task-abcd", "base": "main",
                                    "model": "gpt-5.5", "mode": "workspaceWrite", "createdAt": "2026-12-21T10:00:0\(records.count % 10).000Z",
                                    "updatedAt": "2026-12-21T10:00:00.000Z", "workspaceMissing": false]
                records.append(base.merging(change) { $1 })
            }
        }
    }

    /// The helper has it no more.
    func forget(_ id: String) { sync { records.removeAll { $0["threadId"] as? String == id } } }

    func say(_ thread: String, _ kind: String, _ text: String) {
        sync { items[thread, default: []].append(["id": "i\(next("n"))", "at": HarnessSessions.now(), "kind": kind, "text": text]) }
    }

    var list: [Fields] { sync { records } }
    func conversation(_ thread: String) -> [Fields] { sync { items[thread] ?? [] } }
    func remembered(_ command: String) -> Fields? { sync { replies[command] } }
    func remember(_ command: String, _ reply: Fields) { sync { replies[command] = reply } }

    /// A helper died with these running.
    func interruptAll() {
        sync { for i in records.indices where ["running", "waiting", "queued"].contains(records[i]["status"] as? String) { records[i]["status"] = "stopped" } }
    }

    func spawn(_ prepare: (FakeHarness) -> Void = { _ in }) -> FakeHarness {
        sync {
            let helper = FakeHarness(self)
            prepare(helper)
            self.prepare?(helper)
            spawned.append(helper)
            return helper
        }
    }

    var helper: FakeHarness { sync { spawned.last! } }
    func calls(_ method: String) -> [Fields] { sync { spawned.flatMap { $0.calls(method) } } }
}

/// An in-memory helper that plays HARNESS.md.
final class FakeHarness: HelperChannel, @unchecked Sendable {
    let lines: AsyncThrowingStream<Data, Error>
    private let sink: AsyncThrowingStream<Data, Error>.Continuation
    private let world: HarnessWorld
    private let lock = NSRecursiveLock()
    private var log: [(method: String, params: Fields)] = []
    private var overrides: [String: (FakeHarness, Int, Fields) -> Void] = [:]
    private var gone = false
    private var tokens: Set<String> = []
    var features = ["harness"]

    init(_ world: HarnessWorld) {
        self.world = world
        (lines, sink) = AsyncThrowingStream.makeStream()
    }

    func calls(_ method: String) -> [Fields] { lock.withLock { log.filter { $0.method == method }.map(\.params) } }
    /// Everything it was asked, in order.
    var methods: [String] { lock.withLock { log.map(\.method) } }

    /// Answers a method in this test's own way, or not at all.
    func on(_ method: String, _ body: ((FakeHarness, Int, Fields) -> Void)?) { lock.withLock { overrides[method] = body } }

    func send(_ line: Data) throws {
        let message = try #require(try JSONSerialization.jsonObject(with: line) as? Fields)
        let id = try #require(message["id"] as? Int)
        let method = try #require(message["method"] as? String)
        let params = message["params"] as? Fields ?? [:]
        let override = lock.withLock {
            log.append((method, params))
            return overrides[method]
        }
        if let override { override(self, id, params) } else { answer(id, method, params) }
    }

    func answer(_ id: Int, _ method: String, _ params: Fields) {
        let thread = params["threadId"] as? String ?? ""
        let command = params["commandId"] as? String
        if let command, let first = world.remembered(command) {
            return first["revoked"] == nil ? reply(id, first) : error(id, "stale", ["reason": "revoked", "detail": "This was stopped before it began."])
        }
        func done(_ result: Fields) {
            if let command { world.remember(command, result) }
            reply(id, result)
        }
        switch method {
        case "hello":
            reply(id, ["protocol": 1, "version": "0.2.0", "upstream": "t3code", "auth": ["state": "connected", "account": "Plus"], "features": features])
        case "project.open":
            let path = params["path"] as! String
            if let refusal = world.refusal(path) { return error(id, "invalid", refusal) }
            if let project = world.project(path) { reply(id, project) } else { error(id, "invalid", ["reason": "notFound", "detail": "This folder isn’t there any more."]) }
        case "models.list":
            reply(id, ["models": [["id": "gpt-5.5", "name": "GPT-5.5", "efforts": ["low", "high"], "defaultEffort": "high"]], "defaultModel": "gpt-5.5"])
        case "thread.list":
            let all = world.list.reversed().filter { params["projectId"] == nil || $0["projectId"] as? String == params["projectId"] as? String }
            reply(id, ["threads": Array(all.prefix(world.listed)), "more": all.count > world.listed])
        case "turn.start":
            let turn = world.next("turn")
            let key = thread.isEmpty ? world.next("t3") : thread
            world.record(key, ["status": "running", "turnId": turn, "title": params["title"] as? String ?? "Task", "path": "/worktrees/\(key)",
                               "projectId": (params["workspace"] as? Fields)?["projectId"] ?? "p1"].merging(thread.isEmpty ? ["commandId": command as Any] : [:]) { $1 })
            world.say(key, "user", params["prompt"] as! String)
            done(["turnId": turn, "threadId": key])
            event("turn.thread", ["turnId": turn, "threadId": key])
            if thread.isEmpty { event("turn.workspace", ["turnId": turn, "threadId": key, "path": "/worktrees/\(key)", "branch": "remy/task-abcd", "base": "main", "baseCommit": "abcdef0123"]) }
        case "turn.message":
            let running = world.list.first { $0["threadId"] as? String == thread }
            if params["delivery"] as? String == "steer", running?["status"] as? String == "running" {
                world.say(thread, "user", params["text"] as! String)
                return done(["turnId": running!["turnId"]!, "threadId": thread])
            }
            done(["turnId": world.next("turn"), "threadId": thread])
        case "turn.revoke":
            for command in params["commandIds"] as! [String] {
                guard let first = world.remembered(command) else {
                    world.remember(command, ["revoked": true])
                    continue
                }
                guard let turn = first["turnId"] as? String, let thread = first["threadId"] as? String,
                      let record = world.list.first(where: { $0["threadId"] as? String == thread }) else { continue }
                let queue = (record["queue"] as? [Fields] ?? []).filter { $0["turnId"] as? String != turn }
                world.record(thread, ["queue": queue].merging(record["turnId"] as? String == turn && ["running", "queued", "waiting"].contains(record["status"] as? String) ? ["status": "stopped"] : [:]) { $1 })
                event("turn.finished", ["turnId": turn, "outcome": "stopped"])
            }
            reply(id, ["stopped": true])
        case "turn.unqueue": reply(id, ["removed": true])
        case "turn.answer": reply(id, ["accepted": true])
        case "turn.stop":
            guard let record = world.list.first(where: { $0["turnId"] as? String == params["turnId"] as? String }) else { return reply(id, ["stopped": false]) }
            world.record(record["threadId"] as! String, ["status": "stopped"])
            event("turn.finished", ["turnId": params["turnId"]!, "outcome": "stopped"])
            reply(id, ["stopped": true])
        case "thread.stop":
            for record in world.list where record["threadId"] as? String == thread || record["parentThreadId"] as? String == thread {
                let key = record["threadId"] as! String
                world.record(key, ["status": "stopped"])
                if let turn = record["turnId"] { event("turn.finished", ["turnId": turn, "outcome": "stopped"]) }
            }
            reply(id, ["stopped": true, "unconfirmed": [String]()])
        case "thread.read":
            let all = world.conversation(thread)
            let end = (params["before"] as? String).flatMap { key in all.firstIndex { $0["id"] as? String == key } } ?? all.count
            let start = max(0, end - (params["limit"] as? Int ?? 100))
            reply(id, ["items": Array(all[start..<end]), "more": start > 0])
        case "thread.forget": reply(id, ["forgotten": true])
        case "changes.status":
            reply(id, ["branch": "remy/task-abcd", "base": "main", "head": "abc", "ahead": 1, "pushed": false, "uncommitted": 2, "more": false,
                       "files": [["path": "cart.ts", "status": "modified", "additions": 3, "deletions": 1, "binary": false]]])
        case "changes.diff": reply(id, (params["offset"] as? Int ?? 0) == 0 ? ["diff": "first ", "next": 6] : ["diff": "second"])
        case "changes.commit": done(["commit": "abc", "files": 1, "skippedHooks": ["pre-commit"]])
        case "changes.push":
            guard signed(id) else { return }
            done(["branch": "remy/task-abcd", "commit": "abc"])
        case "pr.open", "pr.get":
            guard signed(id) else { return }
            if method == "pr.open" { done(Self.pull()) } else { reply(id, ["pullRequest": Self.pull(state: "merged")]) }
        case "pr.comments": reply(id, ["comments": [["id": "c1", "author": "sam", "body": "Why?", "url": "https://github.com/x", "resolved": false, "at": "now"]]])
        case "pr.watch": reply(id, ["watching": true])
        case "pr.merge": done(["merged": true, "commit": "def"])
        case "github.token":
            lock.withLock { if params["token"] is String { tokens.insert(params["repository"] as! String) } else { tokens.remove(params["repository"] as! String) } }
            reply(id, [:])
        case "project.setup.set": reply(id, params.filter { $0.key != "projectId" })
        case "project.branches": reply(id, ["branches": [["name": "main", "remote": false, "current": true, "default": true]]])
        case "checks.run": done(["runId": world.next("run")])
        case "checks.stop": reply(id, ["stopped": true])
        case "workspace.remove":
            if params["discard"] as? Bool == true { return reply(id, ["removed": true, "branchDeleted": false]) }
            reply(id, ["removed": false, "branchDeleted": false, "kept": ["reason": "unmerged", "detail": "Its commits aren’t merged yet."]])
        case "workspace.restore": reply(id, ["path": "/worktrees/task", "branch": "remy/task-abcd"])
        case "terminal.open": reply(id, ["terminalId": params["terminalId"] ?? "term-1", "history": "$ ", "running": true])
        case "shutdown":
            reply(id, ["stopped": true])
            lock.withLock { gone = true }
        case "runner.stop":
            if params["threadId"] != nil { world.record(thread, ["status": "stopped"]) }
            reply(id, ["stopped": true])
        case "runner.connect": reply(id, ["folders": params["folders"]!])
        case "runner.disconnect", "runner.receive", "github.changed", "terminal.write", "terminal.resize", "terminal.close": reply(id, [:])
        default: error(id, "unsupported")
        }
    }

    /// Answers as usual, but late.
    func answer(_ id: Int, _ method: String, _ params: Fields, after delay: Double) {
        nonisolated(unsafe) let params = params
        DispatchQueue.global().asyncAfter(deadline: .now() + delay) { self.answer(id, method, params) }
    }

    private func signed(_ id: Int) -> Bool {
        if lock.withLock({ tokens.contains("acme/shop") }) { return true }
        event("github.needed", ["host": "github.com", "repository": "acme/shop", "reason": "missing"])
        error(id, "authRequired", ["reason": "github"])
        return false
    }

    static func pull(state: String = "open", head: String = "abc") -> Fields {
        ["number": 7, "url": "https://github.com/acme/shop/pull/7", "title": "Cart", "state": state, "head": "remy/task-abcd", "headCommit": head,
         "base": "main", "mergeable": "yes", "checks": ["state": "passing", "items": [["name": "ci", "state": "success"]]], "review": "none", "unresolved": 0]
    }

    func finish(_ thread: String, _ outcome: String = "completed") {
        let turn = world.list.first { $0["threadId"] as? String == thread }?["turnId"] as? String
        world.record(thread, ["status": outcome])
        event("turn.finished", ["turnId": turn ?? "", "outcome": outcome])
    }

    func reply(_ id: Int, _ result: Fields) { emit(["id": id, "result": result]) }
    func error(_ id: Int, _ code: String, _ more: Fields = [:]) { emit(["id": id, "error": ["code": code, "message": code].merging(more) { $1 }]) }
    func event(_ name: String, _ params: Fields) { emit(["event": name, "params": params]) }
    func emit(_ message: Fields) { sink.yield(try! JSONSerialization.data(withJSONObject: message)) }

    /// The helper process dies.
    func crash() {
        world.interruptAll()
        lock.withLock { gone = true }
        sink.finish()
    }

    func exitIdle() {
        event("idle.exit", [:])
        lock.withLock { gone = true }
        sink.finish()
    }

    func exited(within limit: Duration) async -> Bool { lock.withLock { gone } }
    func terminate() async -> Bool { true }
}

/// Requests a test answers when it wants to.
final class Held: @unchecked Sendable {
    private let lock = NSLock()
    private var asked: [Int] = []
    var ids: [Int] { lock.withLock { asked } }
    func hold(_ helper: FakeHarness, _ method: String) { helper.on(method) { [self] _, id, _ in lock.withLock { asked.append(id) } } }
}

/// GitHub as the app would reach it through the Brain.
final class FakeGitHub: GitHubTokens, @unchecked Sendable {
    static let secret = "ghs_not-a-real-token"
    let sink = GitHubNews()
    private let lock = NSLock()
    private var asked: [GitHubTokenRequest] = []
    var delay: Duration = .milliseconds(30)
    var result: Result<GitHubToken, GitHubTokenRefusal> =
        .success(GitHubToken(host: "github.com", repository: "acme/shop", token: FakeGitHub.secret, expiresAt: "2026-12-21T11:00:00Z", login: "sam"))

    func updates() -> AsyncStream<GitHubUpdate> { sink.listen() }
    var requests: [GitHubTokenRequest] { lock.withLock { asked } }
    func status() async -> GitHubAccount { GitHubAccount(state: .connected, login: "sam") }
    func connect() async throws -> URL { URL(string: "https://github.com/login")! }
    private var removed: [String] = []
    var removals: [String] { lock.withLock { removed } }
    /// The warning the Brain has now.
    var owed: String?
    func removed(_ unconfirmedId: String) async throws -> GitHubAccount {
        lock.withLock {
            removed.append(unconfirmedId)
            if unconfirmedId == owed { owed = nil }
            return GitHubAccount(state: .signedOut, unconfirmedId: owed)
        }
    }
    func token(for request: GitHubTokenRequest) async throws -> GitHubToken {
        lock.withLock { asked.append(request) }
        try await Task.sleep(for: delay)
        return try result.get()
    }
}

/// What was noted in the Mac's log.
final class HarnessNotes: @unchecked Sendable {
    private let lock = NSLock()
    private var all: [CodeEvent] = []
    var events: [CodeEvent] { lock.withLock { all } }
    var add: CodeLog { { [self] event in lock.withLock { all.append(event) } } }
}

struct HarnessTrial {
    let directory = try! CanonicalPath.resolve(FileManager.default.temporaryDirectory).appendingPathComponent(UUID().uuidString, isDirectory: true)
    let account = UUID()
    let world = HarnessWorld()
    let github = FakeGitHub()
    let project: URL

    init() throws {
        project = directory.appendingPathComponent("shop", isDirectory: true)
        try FileManager.default.createDirectory(at: project, withIntermediateDirectories: true)
        world.add(project: project.path, id: "p1")
    }

    func folder(_ name: String) throws -> URL {
        let url = directory.appendingPathComponent(name, isDirectory: true)
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        return url
    }

    func sessions(pick: URL? = nil, brain: BrainRunner? = nil, callLimit: Duration = .seconds(60),
                  prepare: @escaping @Sendable (FakeHarness) -> Void = { _ in }) throws -> HarnessSessions {
        let link = HelperLink { [world] in CodeHelper(channel: world.spawn(prepare), callLimit: callLimit) }
        return try HarnessSessions(directory: directory, account: account, link: link, github: github, brain: brain,
                                   pick: { pick ?? project })
    }

    /// Sessions with the project added.
    func ready(_ sessions: HarnessSessions) async throws -> String {
        try #require(try await sessions.run(["type": "chooseFolder"]).folders.first?.id)
    }

    /// Starts a task and waits until it runs: its id here and the helper's.
    func start(_ sessions: HarnessSessions, _ folder: String, _ text: String) async throws -> (id: String, thread: String) {
        let before = Set(await sessions.snapshot.threads.map(\.id))
        let id = try #require(try await sessions.run(["type": "send", "folderId": folder, "text": text]).threads.first { !before.contains($0.id) }?.id)
        try await sessions.until { $0.thread(id)?.status == .running && $0.thread(id)?.path != nil }
        return (id, try #require(await sessions.lives[id]?.thread))
    }

    func remove() { try? FileManager.default.removeItem(at: directory) }
}

extension HarnessSnapshot {
    func thread(_ id: String) -> HarnessThread? { threads.first { $0.id == id } }
}

extension HarnessSessions {
    /// A page's command, always from a stale revision: only its own task may make it stale.
    @discardableResult
    func run(_ command: Fields, turnId: String? = nil) async throws -> HarnessSnapshot {
        try await perform(try request(command, revision: 0, turnId: turnId))
    }

    func until(_ what: String = #function, line: Int = #line, seconds: Int = 8, _ check: @Sendable (HarnessSnapshot) -> Bool) async throws {
        let deadline = ContinuousClock.now + .seconds(seconds)
        while ContinuousClock.now < deadline {
            if check(snapshot) { return }
            try await Task.sleep(for: .milliseconds(5))
        }
        let states = snapshot.threads.map { "\($0.title) \($0.status) \($0.error ?? "")" }
        Issue.record("Timed out at line \(line): \(states)")
        throw CodeError.unconfirmed
    }
}

func eventually(_ line: Int = #line, isolation: isolated (any Actor)? = #isolation, _ check: () -> Bool) async throws {
    // With every test running at once, a machine with few cores can keep one waiting this long.
    let deadline = ContinuousClock.now + .seconds(30)
    while !check() {
        guard ContinuousClock.now < deadline else {
            Issue.record("Timed out at line \(line)")
            throw CodeError.unconfirmed
        }
        try await Task.sleep(for: .milliseconds(5))
    }
}
