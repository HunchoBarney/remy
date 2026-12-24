import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import Testing
@testable import RemyCode

/// The real helper, real T3 and a stand-in for Codex, as `Tests/real-helper.mjs`
/// prepares them. Without `REMY_REAL_HELPER` there is none to run.
private struct RealHelper: Decodable {
    let server, root, base, home, copies, repo, executable: String
    let arguments: [String]
    let environment: [String: String]

    static var prepared: String? { ProcessInfo.processInfo.environment["REMY_REAL_HELPER"] }

    func sessions(_ account: UUID, _ more: [String] = [], repo: String? = nil, github: (any GitHubTokens)? = nil,
                  through: @escaping @Sendable (HelperProcess) -> any HelperChannel = { $0 }) throws -> HarnessSessions {
        let place = HarnessPlace(worktrees: URL(fileURLWithPath: root + "/worktrees"), userHome: URL(fileURLWithPath: home))
        let link = HelperLink {
            CodeHelper(channel: through(try HelperProcess(
                executable: URL(fileURLWithPath: executable),
                arguments: arguments + CodeHelper.arguments(base: URL(fileURLWithPath: base), roots: [URL(fileURLWithPath: copies)], harness: place) + more,
                environment: environment, directory: URL(fileURLWithPath: root))))
        }
        return try HarnessSessions(directory: URL(fileURLWithPath: root), account: account, link: link, github: github,
                                   pick: { [repo = repo ?? self.repo] in URL(fileURLWithPath: repo) })
    }
}

private let write = "[replay:tool_call_read_only_on_request] Create .codex-probe-write-action.txt."

@Test(.enabled(if: RealHelper.prepared != nil))
func tasksOnTheRealHelperRunAndComeBackAfterARestart() async throws {
    let real = try JSONDecoder().decode(RealHelper.self, from: Data(try #require(RealHelper.prepared).utf8))
    let account = UUID()
    let sessions = try real.sessions(account)
    let state = try await sessions.run(["type": "chooseFolder"])
    let folder = try #require(state.folders.first)
    #expect(folder.problem == nil && folder.branch == "main" && state.codex == .ready && state.models != nil)
    for text in [write, write] { try await sessions.run(["type": "send", "folderId": folder.id, "text": text]) }
    try await sessions.until(seconds: 60) { $0.threads.count == 2 && $0.threads.allSatisfy { $0.status == .waiting } }
    let waiting = await sessions.snapshot.threads
    #expect(Set(waiting.compactMap(\.path)).count == 2 && waiting.allSatisfy { $0.branch.hasPrefix("remy/") })
    for task in waiting {
        try await sessions.run(["type": "answer", "threadId": task.id, "approvalId": try #require(task.approval?.id), "allow": true], turnId: task.turnId)
    }
    try await sessions.until(seconds: 60) { $0.threads.allSatisfy { $0.status == .completed } }
    #expect(await sessions.close())

    let again = try real.sessions(account)
    try await again.run(["type": "wake"])
    let back = await again.snapshot
    #expect(back.folders.map(\.id) == [folder.id])
    #expect(Set(back.threads.map(\.id)) == Set(waiting.map(\.id)) && back.threads.allSatisfy { $0.status == .completed && $0.workspaceMissing == nil })
    let task = try #require(back.threads.first)
    #expect(!task.title.hasPrefix("Task · "))
    try await again.run(["type": "open", "threadId": task.id])
    let kinds = await again.snapshot.thread(task.id)?.steps.map(\.kind)
    #expect(kinds == [.user, .assistant, .tool, .assistant])
    #expect(await again.snapshot.thread(task.id)?.steps.first?.text == write)

    try await again.run(["type": "changes", "threadId": task.id])
    let file = try #require(await again.snapshot.thread(task.id)?.changes?.files.first?.path)
    try await again.run(["type": "diff", "threadId": task.id, "path": file])
    #expect(await again.snapshot.thread(task.id)?.diffs?[file]?.diff.contains("+") == true)
    try await again.run(["type": "removeWorkspace", "threadId": task.id])
    #expect(await again.snapshot.thread(task.id)?.kept?.reason == .uncommitted)
    try await again.run(["type": "commit", "threadId": task.id, "message": "Add the probe"])
    #expect(await again.snapshot.thread(task.id)?.changes.map { $0.uncommitted == 0 && $0.ahead == 1 && !$0.pushed } == true)
    try await again.run(["type": "push", "threadId": task.id])
    #expect(await again.snapshot.thread(task.id)?.changes?.pushed == true)
    try FileManager.default.removeItem(atPath: try #require(task.path))
    await #expect(throws: CodeRefusal.self) { try await again.run(["type": "changes", "threadId": task.id]) }
    #expect(await again.snapshot.thread(task.id)?.workspaceMissing == true)
    try await again.run(["type": "restoreWorkspace", "threadId": task.id])
    try await again.run(["type": "changes", "threadId": task.id])
    #expect(await again.snapshot.thread(task.id)?.changes?.files.map(\.path) == [file])
    try await again.run(["type": "removeWorkspace", "threadId": task.id])
    #expect(await again.snapshot.thread(task.id)?.workspaceMissing == true && FileManager.default.fileExists(atPath: task.path ?? "") == false)
    #expect(await again.close())
}

@Test(.enabled(if: RealHelper.prepared != nil))
func aKilledRealHelperLeavesOneTaskThatSaysWhatHappened() async throws {
    let real = try JSONDecoder().decode(RealHelper.self, from: Data(try #require(RealHelper.prepared).utf8))
    let sessions = try real.sessions(UUID())
    let folder = try #require(try await sessions.run(["type": "chooseFolder"]).folders.first?.id)
    let known = Set(await sessions.snapshot.threads.map(\.id))
    let id = try #require(try await sessions.run(["type": "send", "folderId": folder, "text": write]).threads.first { !known.contains($0.id) }?.id)
    try await sessions.until(seconds: 60) { $0.thread(id)?.status == .waiting }
    _ = await sessions.current?.ended()
    try await sessions.until(seconds: 60) { $0.thread(id)?.status == .interrupted }
    let after = await sessions.snapshot.threads.filter { !known.contains($0.id) }
    #expect(after.map(\.id) == [id])
    #expect(await sessions.close())
}

@Test(.enabled(if: RealHelper.prepared != nil))
func stopOnTheRealHelperEndsATaskThatWaitsForAnAnswer() async throws {
    let real = try JSONDecoder().decode(RealHelper.self, from: Data(try #require(RealHelper.prepared).utf8))
    let sessions = try real.sessions(UUID())
    let folder = try #require(try await sessions.run(["type": "chooseFolder"]).folders.first?.id)
    let known = Set(await sessions.snapshot.threads.map(\.id))
    let id = try #require(try await sessions.run(["type": "send", "folderId": folder, "text": write]).threads.first { !known.contains($0.id) }?.id)
    try await sessions.until(seconds: 60) { $0.thread(id)?.status == .waiting }
    try await sessions.run(["type": "stop", "threadId": id], turnId: await sessions.snapshot.thread(id)?.turnId)
    #expect(await sessions.snapshot.thread(id)?.status == .interrupted)
    #expect(await sessions.snapshot.working.isEmpty)
    #expect(await sessions.close())
}

private let runsOn = "[replay:turn_interrupt] Run sleep 30, then answer."

/// Sessions on the real helper with the project added, for a test about its own tasks only.
private struct RealTrial {
    let real: RealHelper
    let account = UUID()
    let sessions: HarnessSessions
    let folder: String

    init(_ more: [String] = []) async throws {
        real = try JSONDecoder().decode(RealHelper.self, from: Data(try #require(RealHelper.prepared).utf8))
        sessions = try real.sessions(account, more)
        folder = try #require(try await sessions.run(["type": "chooseFolder"]).folders.first?.id)
    }

    func start(_ text: String, mode: String = "edit") async throws -> String {
        let known = Set(await sessions.snapshot.threads.map(\.id))
        let state = try await sessions.run(["type": "send", "folderId": folder, "text": text, "mode": mode])
        return try #require(state.threads.first { !known.contains($0.id) }?.id)
    }

    /// How often Codex itself was given a message with these words.
    func times(_ text: String) -> Int {
        let log = URL(fileURLWithPath: real.root + "/codex.ndjson")
        let frames = ((try? String(contentsOf: log, encoding: .utf8)) ?? "").split(separator: "\n")
        return frames.count { $0.contains("turn/start") && $0.contains(text) && $0.contains("\"in\"") }
    }

    /// Waits until Codex itself was given a message starting with these words, this many times.
    func reached(_ text: String, _ times: Int = 1) async throws {
        for _ in 0..<1200 {
            if self.times(text) >= times { return }
            try await Task.sleep(for: .milliseconds(50))
        }
        Issue.record("Codex never got \(text)")
    }

    func said(_ id: String) async throws -> [String] {
        try await sessions.run(["type": "open", "threadId": id])
        return await sessions.snapshot.thread(id)?.steps.filter { $0.kind == .user }.map(\.text) ?? []
    }
}

@Test(.enabled(if: RealHelper.prepared != nil))
func aQuestionOnTheRealHelperIsAnsweredPartByPart() async throws {
    let trial = try await RealTrial(), sessions = trial.sessions
    let id = try await trial.start("[replay:plan_questions] Ask me.", mode: "ask")
    try await sessions.until(seconds: 60) { $0.thread(id)?.status == .waiting }
    let task = try #require(await sessions.snapshot.thread(id)), questions = try #require(task.questions)
    #expect(!questions.isEmpty && questions.allSatisfy { !$0.options.isEmpty })
    await #expect(throws: CodeRefusal.self) {
        try await sessions.run(["type": "answerQuestion", "threadId": id, "approvalId": try #require(task.approval?.id), "answers": ["other": ["x"]]])
    }
    let answers = Dictionary(uniqueKeysWithValues: questions.map { ($0.id, [$0.options[0].label]) })
    try await sessions.run(["type": "answerQuestion", "threadId": id, "approvalId": try #require(task.approval?.id), "answers": answers])
    try await sessions.until(seconds: 60) { $0.thread(id)?.status == .completed }
    #expect(await sessions.close())
}

@Test(.enabled(if: RealHelper.prepared != nil))
func messagesToARealTaskAreAddedQueuedTakenBackAndHeldByStop() async throws {
    let trial = try await RealTrial(), sessions = trial.sessions
    let steered = try await trial.start("[replay:message_steering] Begin.")
    try await trial.reached("message_steering")
    try await sessions.run(["type": "message", "threadId": steered, "text": "Say this instead.", "delivery": "steer"])
    #expect(await sessions.snapshot.thread(steered)?.queue == nil)
    try await sessions.until(seconds: 60) { $0.thread(steered)?.status == .completed }
    #expect(try await trial.said(steered) == ["[replay:message_steering] Begin.", "Say this instead."])

    let id = try await trial.start(write)
    try await sessions.until(seconds: 60) { $0.thread(id)?.status == .waiting }
    let first = try #require(await sessions.snapshot.thread(id))
    try await sessions.run(["type": "open", "threadId": id])
    for text in [runsOn, "Third.", "Fourth."] { try await sessions.run(["type": "message", "threadId": id, "text": text, "delivery": "queue"]) }
    let third = try #require(await sessions.snapshot.thread(id)?.queue?.first { $0.text == "Third." })
    try await sessions.run(["type": "unqueue", "threadId": id, "turnId": third.turnId])
    #expect(await sessions.snapshot.thread(id)?.queue?.map(\.text) == [runsOn, "Fourth."])
    try await sessions.run(["type": "answer", "threadId": id, "approvalId": try #require(first.approval?.id), "allow": true], turnId: first.turnId)
    try await sessions.until(seconds: 60) { $0.thread(id)?.queue?.map(\.text) == ["Fourth."] && $0.thread(id)?.status == .running }
    try await trial.reached("sleep 30")
    try await sessions.run(["type": "stop", "threadId": id], turnId: await sessions.snapshot.thread(id)?.turnId)
    try await Task.sleep(for: .seconds(1))
    let held = try #require(await sessions.snapshot.thread(id))
    #expect(held.status == .interrupted && held.queue?.map(\.text) == ["Fourth."])
    try await sessions.run(["type": "message", "threadId": id, "text": "Do this first.", "delivery": "steer"])
    try await sessions.until(seconds: 60) { $0.thread(id)?.status == .completed && $0.thread(id)?.queue == nil }
    #expect(await sessions.snapshot.thread(id)?.steps.filter { $0.kind == .user }.map(\.text) == [write, runsOn, "Do this first.", "Fourth."])
    #expect(try await trial.said(id) == [write, runsOn, "Do this first.", "Fourth."], "and the helper tells it the same way")
    #expect(await sessions.close())
}

@Test(.enabled(if: RealHelper.prepared != nil))
func oneMoreRealTaskWaitsItsTurnAndGoesOnAfterRemyQuits() async throws {
    let trial = try await RealTrial(["--max-running", "1"]), sessions = trial.sessions
    let before = trial.times("Run sleep 30"), one = try await trial.start(runsOn)
    try await sessions.until(seconds: 60) { $0.thread(one)?.status == .running }
    // One that Codex never got would run after all.
    try await trial.reached("Run sleep 30", before + 1)
    // Two sent at the same moment may wait in either order.
    let two = try await trial.start("Second.")
    try await sessions.until(seconds: 60) { $0.thread(two)?.waitingFor?.position == 1 }
    let three = try await trial.start("Never.")
    try await sessions.until(seconds: 60) { $0.thread(two)?.waitingFor?.position == 1 && $0.thread(three)?.waitingFor?.position == 2 }
    #expect(await sessions.snapshot.thread(two)?.waitingFor?.why == .limit)
    try await sessions.run(["type": "stop", "threadId": three], turnId: await sessions.snapshot.thread(three)?.turnId)
    #expect(await sessions.snapshot.thread(three)?.status.active != true)
    try await sessions.run(["type": "message", "threadId": three, "text": "After all.", "delivery": "steer"])
    try await sessions.until(seconds: 60) { $0.thread(three)?.error == "This task can’t go on. Start a new one." }
    try await sessions.run(["type": "message", "threadId": one, "text": "Held.", "delivery": "queue"])
    #expect(await sessions.close())

    let again = try trial.real.sessions(trial.account, ["--max-running", "1"])
    try await again.run(["type": "wake"])
    try await again.until(seconds: 60) { $0.thread(two)?.status == .completed }
    let back = await again.snapshot
    #expect(back.thread(one)?.status == .interrupted && back.thread(one)?.queue?.map(\.text) == ["Held."])
    #expect(back.thread(three) == nil, "a task nothing ran in leaves nothing")
    try await again.run(["type": "open", "threadId": two])
    #expect(await again.snapshot.thread(two)?.steps.filter { $0.kind == .user }.map(\.text) == ["Second."])
    #expect(await again.stopAll())
    #expect(await again.snapshot.thread(one)?.queue == nil)
    #expect(await again.close())
}

@Test(.enabled(if: RealHelper.prepared != nil))
func stopEverythingReachesTheAgentARealTaskStarted() async throws {
    let trial = try await RealTrial(), sessions = trial.sessions
    let id = try await trial.start("[replay:subagent_v2_approval] Start one that asks.")
    try await sessions.until(seconds: 60) { $0.thread(id)?.status == .waiting && $0.threads.contains { $0.parentId == id } }
    let child = try #require(await sessions.snapshot.threads.first { $0.parentId == id })
    #expect(child.status.active && !child.title.isEmpty)
    await #expect(throws: CodeRefusal.self) { try await sessions.run(["type": "message", "threadId": child.id, "text": "x", "delivery": "steer"]) }
    #expect(await sessions.stopAll())
    #expect(await sessions.snapshot.thread(id)?.status == .interrupted)
    #expect(await sessions.snapshot.thread(child.id)?.status == .interrupted)

    let done = try await trial.start("[replay:subagent_v2] Start one.")
    try await sessions.until(seconds: 60) { $0.thread(done)?.status == .completed }
    let agent = try #require(await sessions.snapshot.threads.first { $0.parentId == done })
    try await sessions.run(["type": "open", "threadId": agent.id])
    #expect(await sessions.snapshot.thread(agent.id)?.steps.contains { $0.kind == .assistant } == true)
    #expect(await sessions.close())
}

@Test(.enabled(if: RealHelper.prepared != nil))
func hisOwnTestCommandRunsOnTheRealHelperAndEndsWithIt() async throws {
    let trial = try await RealTrial(), sessions = trial.sessions
    let id = try await trial.start("Begin.")
    try await sessions.until(seconds: 60) { $0.thread(id)?.status == .completed }
    try await sessions.run(["type": "saveSetup", "folderId": trial.folder, "test": "echo all good"])
    try await sessions.run(["type": "test", "threadId": id, "scope": "affected"])
    try await sessions.until(seconds: 60) { $0.thread(id)?.tests?.state == .passed }
    let passed = try #require(await sessions.snapshot.thread(id)?.tests)
    #expect(passed.output?.contains("all good") == true && passed.command == "echo all good" && passed.why?.isEmpty == false)

    try await sessions.run(["type": "saveSetup", "folderId": trial.folder, "test": "echo begun; sleep 60"])
    try await sessions.run(["type": "test", "threadId": id, "scope": "all"])
    try await sessions.until(seconds: 60) { $0.thread(id)?.tests?.output?.contains("begun") == true }
    _ = await sessions.current?.ended()
    try await sessions.until(seconds: 60) { $0.thread(id)?.tests?.state == .stopped }
    try await sessions.run(["type": "wake"])
    try await sessions.until(seconds: 60) { $0.thread(id)?.tests?.why?.isEmpty == false }
    #expect(await sessions.snapshot.thread(id)?.tests?.state == .stopped)
    try await sessions.run(["type": "saveSetup", "folderId": trial.folder])
    #expect(await sessions.close())
}

/// `Tests/github-stand-in.mjs`, while a test holds it.
private final class GitHubStandIn {
    struct Place: Decodable { let host, repo: String }
    static let token = "not-a-real-token"
    let place: Place
    private let process = Process()
    private let input = Pipe()

    init(_ real: RealHelper) throws {
        let output = Pipe()
        process.executableURL = URL(fileURLWithPath: real.executable)
        process.arguments = [URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("github-stand-in.mjs").path,
                             real.server, real.root]
        process.standardInput = input
        process.standardOutput = output
        try process.run()
        var line = Data()
        while let more = try output.fileHandleForReading.read(upToCount: 1), more != Data("\n".utf8), !more.isEmpty { line += more }
        place = try JSONDecoder().decode(Place.self, from: line)
    }

    deinit {
        try? input.fileHandleForWriting.close()
        process.waitUntilExit()
    }

    @discardableResult
    func call(_ path: String, _ body: [String: String] = [:]) async throws -> Data {
        var request = URLRequest(url: try #require(URL(string: "http://\(place.host)/api/test/\(path)")))
        request.httpMethod = "POST"
        request.setValue("Bearer \(Self.token)", forHTTPHeaderField: "authorization")
        request.httpBody = try JSONEncoder().encode(body)
        return try await URLSession.shared.data(for: request).0
    }
}

@Test(.enabled(if: RealHelper.prepared != nil))
func aRealTasksPullRequestIsFollowedAndMergedOnlyAsHeSawIt() async throws {
    let real = try JSONDecoder().decode(RealHelper.self, from: Data(try #require(RealHelper.prepared).utf8))
    let hub = try GitHubStandIn(real), tokens = FakeGitHub()
    tokens.result = .success(GitHubToken(host: hub.place.host, repository: "someone/thing", token: GitHubStandIn.token, expiresAt: nil, login: "sam"))
    let sessions = try real.sessions(UUID(), repo: hub.place.repo, github: tokens)
    let folder = try #require(try await sessions.run(["type": "chooseFolder"]).folders.first?.id)
    let known = Set(await sessions.snapshot.threads.map(\.id))
    let id = try #require(try await sessions.run(["type": "send", "folderId": folder, "text": write]).threads.first { !known.contains($0.id) }?.id)
    try await sessions.until(seconds: 60) { $0.thread(id)?.status == .waiting }
    let task = try #require(await sessions.snapshot.thread(id))
    try await sessions.run(["type": "answer", "threadId": id, "approvalId": try #require(task.approval?.id), "allow": true], turnId: task.turnId)
    try await sessions.until(seconds: 60) { $0.thread(id)?.status == .completed }

    try await sessions.run(["type": "commit", "threadId": id, "message": "Add the probe"])
    try await sessions.run(["type": "push", "threadId": id])
    try await sessions.run(["type": "openPullRequest", "threadId": id, "title": "Probe", "body": "Why"])
    let seen = try #require(await sessions.snapshot.thread(id)?.pullRequest)
    #expect(seen.number == 1 && seen.base == "main" && seen.state == .open)
    try await hub.call("comment", ["id": "c", "body": "Why?", "url": "https://github.test/c", "createdAt": "2026-01-01T00:01:00Z"])
    try await sessions.run(["type": "comments", "threadId": id])
    #expect(await sessions.snapshot.thread(id)?.comments?.map(\.body) == ["Why?"])

    try await sessions.run(["type": "watch", "threadId": id, "autoFix": false])
    try await hub.call("change", ["title": "Probe, renamed"])
    tokens.sink.yield(.changed(repository: "someone/thing", number: 1, head: nil))
    try await sessions.until(seconds: 20) { $0.thread(id)?.pullRequest?.title == "Probe, renamed" }

    func merge() async throws {
        try await sessions.run(["type": "merge", "threadId": id, "number": seen.number, "url": seen.url, "base": seen.base, "expectedHead": seen.headCommit])
    }
    for (field, value, was) in [("baseRefName", "release", seen.base), ("headRefOid", String(repeating: "1", count: 40), seen.headCommit),
                                ("url", "https://github.test/someone/other/pull/1", seen.url)] {
        try await hub.call("change", [field: value])
        await #expect(throws: CodeRefusal.self) { try await merge() }
        let now = await sessions.snapshot.thread(id)?.pullRequest
        let shows = [now?.base, now?.headCommit, now?.url].contains(value)
        #expect(shows, "he sees what it is now")
        try await hub.call("change", [field: was])
        try await sessions.run(["type": "pullRequest", "threadId": id])
    }
    #expect(try JSONDecoder().decode([String].self, from: await hub.call("merges")).isEmpty)
    try await merge()
    let after = await sessions.snapshot.thread(id)
    #expect(after?.pullRequest?.state == .merged && after?.watching == nil)
    #expect(try JSONDecoder().decode([String].self, from: await hub.call("merges")) == [seen.headCommit])
    #expect(await sessions.close())
}

/// Remy closing right after it sent something: from then on nothing reaches it, and its helper loses its other end.
private final class Closing: HelperChannel, @unchecked Sendable {
    let lines: AsyncThrowingStream<Data, Error>
    private let process: HelperProcess
    private let lock = NSLock()
    private var plan: (method: String, after: Duration?)?
    /// What the helper has to say before it is closed.
    private var told: String?
    private var cut = false
    /// Its input is closed, or about to be: writing to it then would end the whole run.
    private var gone = false
    private var starts = 0
    /// How often it was asked to start something.
    var started: Int { lock.withLock { starts } }
    private var ended: Task<Bool, Never>?

    init(_ process: HelperProcess) {
        self.process = process
        let (lines, sink) = AsyncThrowingStream<Data, Error>.makeStream()
        self.lines = lines
        Task { [weak self] in
            do {
                for try await line in process.lines {
                    if self?.isCut != true { sink.yield(line) } else { self?.heard(line) }
                }
            } catch {}
            if self?.isCut != true { sink.finish() }
        }
    }

    private var isCut: Bool { lock.withLock { cut } }
    /// Closes with the next request of this kind: before the helper gets it, or this long after.
    func close(at method: String, after: Duration?) { lock.withLock { plan = (method, after) } }
    /// Closes with the next request of this kind, as soon as the helper has said this about it.
    func close(at method: String, once words: String) { lock.withLock { (plan, told) = ((method, .zero), words) } }

    private func heard(_ line: Data) {
        let text = String(decoding: line, as: UTF8.self)
        lock.withLock {
            guard let words = told, text.contains(words) else { return }
            told = nil
            ended = Task { await terminate() }
        }
    }

    func send(_ line: Data) throws {
        let text = String(decoding: line, as: UTF8.self)
        let listens = lock.withLock { told != nil }
        let after: Duration?? = lock.withLock {
            if text.contains("\"turn.start\"") { starts += 1 }
            guard let plan, text.contains("\"\(plan.method)\"") else { return nil }
            cut = true
            return .some(plan.after)
        }
        guard let after else { return try pass(line) }
        if after != nil { try pass(line) }
        // Its end is what the helper says.
        if listens { return }
        let ended = Task {
            if let after { try? await Task.sleep(for: after) }
            return await terminate()
        }
        lock.withLock { self.ended = ended }
    }

    private func pass(_ line: Data) throws { try lock.withLock { if !gone { try process.send(line) } } }

    /// True once the helper is gone.
    func closed() async -> Bool {
        while lock.withLock({ ended }) == nil { try? await Task.sleep(for: .milliseconds(5)) }
        return await lock.withLock { ended }!.value
    }

    func exited(within limit: Duration) async -> Bool { await process.exited(within: limit) }
    func terminate() async -> Bool {
        lock.withLock { gone = true }
        return await process.terminate()
    }
}

private final class Closings: @unchecked Sendable {
    private let lock = NSLock()
    private var all: [Closing] = []
    var last: Closing { lock.withLock { all.last! } }
    func add(_ process: HelperProcess) -> Closing {
        let one = Closing(process)
        lock.withLock { all.append(one) }
        return one
    }
}

@Test(.enabled(if: RealHelper.prepared != nil))
func whatHeSentToTheRealHelperRunsOnceHoweverRemyClosed() async throws {
    let trial = try await RealTrial(), helpers = Closings()
    #expect(await trial.sessions.close())
    var sessions = try trial.real.sessions(trial.account, through: helpers.add)
    try await sessions.run(["type": "wake"])
    /// Remy closed, and is opened again.
    func reopen() async throws {
        #expect(await helpers.last.closed())
        sessions = try trial.real.sessions(trial.account, through: helpers.add)
    }
    func users(_ id: String) async throws -> [String] {
        try await sessions.run(["type": "open", "threadId": id])
        return await sessions.snapshot.thread(id)?.steps.filter { $0.kind == .user }.map(\.text) ?? []
    }

    var last = ""
    for (i, after) in [nil, .zero, .milliseconds(15), .milliseconds(60), .milliseconds(200)].enumerated() as EnumeratedSequence<[Duration?]> {
        let comment: Comment = "\(after.map { "\($0) after" } ?? "before") it was sent", text = "Pear number \(i) please."
        let known = Set(await sessions.snapshot.threads.map(\.id))
        helpers.last.close(at: "turn.start", after: after)
        let id = try #require(try await sessions.run(["type": "send", "folderId": trial.folder, "text": text]).threads.first { !known.contains($0.id) }?.id)
        try await reopen()
        #expect(await sessions.snapshot.thread(id)?.steps.map(\.text) == [text], comment)
        try await sessions.run(["type": "wake"])
        #expect(await sessions.snapshot.threads.filter { !known.contains($0.id) }.map(\.id) == [id], comment)
        // One the engine had begun with is over, as with any other end. None is lost, and none runs twice.
        try await sessions.until(seconds: 60) { $0.thread(id).map { [.completed, .interrupted].contains($0.status) } == true }
        #expect(await sessions.snapshot.threads.filter { !known.contains($0.id) }.map(\.id) == [id], comment)
        #expect(trial.times(text) <= 1, comment)
        #expect(helpers.last.started <= 1, comment)
        if after == nil || after == .zero { #expect(await sessions.snapshot.thread(id)?.status == .completed, comment) }
        #expect(try await users(id) == [text], comment)
        last = id
    }

    // A message, never sent and already answered. What happens between is the helper's to keep (HARNESS.md).
    let id = last
    for (i, after) in [nil, .seconds(1)].enumerated() as EnumeratedSequence<[Duration?]> {
        let text = "Plum number \(i) please.", before = try await users(id)
        helpers.last.close(at: "turn.message", after: after)
        try await sessions.run(["type": "message", "threadId": id, "text": text, "delivery": "steer"])
        try await reopen()
        try await sessions.run(["type": "wake"])
        try await trial.reached(text)
        try await sessions.until(seconds: 60) { $0.thread(id).map { [.completed, .interrupted].contains($0.status) } == true }
        #expect(trial.times(text) == 1)
        #expect(try await users(id) == before + [text])
    }
    #expect(await sessions.close())
}

@Test(.enabled(if: RealHelper.prepared != nil))
func whatHeSentRunsOnceWhenHeQuitsRemyRightAfter() async throws {
    let trial = try await RealTrial(), helpers = Closings()
    #expect(await trial.sessions.close())
    var sessions = try trial.real.sessions(trial.account, through: helpers.add)
    try await sessions.run(["type": "wake"])
    for (i, after) in [Duration.zero, .milliseconds(15), .milliseconds(60), .milliseconds(200)].enumerated() {
        let comment: Comment = "\(after) after it was sent", text = "Fig number \(i) please."
        let known = Set(await sessions.snapshot.threads.map(\.id))
        let id = try #require(try await sessions.run(["type": "send", "folderId": trial.folder, "text": text]).threads.first { !known.contains($0.id) }?.id)
        try await Task.sleep(for: after)
        #expect(await sessions.close(), comment)
        sessions = try trial.real.sessions(trial.account, through: helpers.add)
        try await sessions.run(["type": "wake"])
        try await sessions.until(seconds: 60) { $0.thread(id).map { [.completed, .interrupted].contains($0.status) } == true }
        #expect(await sessions.snapshot.threads.filter { !known.contains($0.id) }.map(\.id) == [id], comment)
        #expect(trial.times(text) <= 1 && helpers.last.started <= 1, comment)
        try await sessions.run(["type": "open", "threadId": id])
        #expect(await sessions.snapshot.thread(id)?.steps.filter { $0.kind == .user }.map(\.text) == [text], comment)
    }
    #expect(await sessions.close())
}

/// Keeps back the helper's answers to one kind of request.
private final class Losing: HelperChannel, @unchecked Sendable {
    let lines: AsyncThrowingStream<Data, Error>
    private struct Line: Decodable { let id: Int?, method: String? }
    private let process: HelperProcess, method: String
    private let lock = NSLock()
    private var asked: [Int] = [], lost: [Int] = []
    var sent: [Int] { lock.withLock { asked } }
    /// Those the helper did answer.
    var answered: [Int] { lock.withLock { lost } }

    init(_ process: HelperProcess, _ method: String) {
        (self.process, self.method) = (process, method)
        let (lines, sink) = AsyncThrowingStream<Data, Error>.makeStream()
        self.lines = lines
        Task { [self] in
            do {
                for try await line in process.lines where !keeps(line) { sink.yield(line) }
            } catch {}
            sink.finish()
        }
    }

    private func keeps(_ line: Data) -> Bool {
        guard let id = (try? JSONDecoder().decode(Line.self, from: line))?.id else { return false }
        return lock.withLock {
            guard asked.contains(id) else { return false }
            lost.append(id)
            return true
        }
    }

    func send(_ line: Data) throws {
        let request = try JSONDecoder().decode(Line.self, from: line)
        if request.method == method, let id = request.id { lock.withLock { asked.append(id) } }
        try process.send(line)
    }

    func exited(within limit: Duration) async -> Bool { await process.exited(within: limit) }
    func terminate() async -> Bool { await process.terminate() }
}

private final class Losings: @unchecked Sendable {
    private let lock = NSLock(), method: String
    private var all: [Losing] = []
    init(_ method: String) { self.method = method }
    var sent: Int { lock.withLock { all }.map(\.sent.count).reduce(0, +) }
    var last: Losing { lock.withLock { all.last! } }
    func add(_ process: HelperProcess) -> Losing {
        let one = Losing(process, method)
        lock.withLock { all.append(one) }
        return one
    }
}

@Test(.enabled(if: RealHelper.prepared != nil))
func aDeleteTheRealHelperDidIsDoneAndOneItRefusedNeverTakesWhatCameAfter() async throws {
    enum Lost: CaseIterable { case time, helper }
    let trial = try await RealTrial(), first = trial.sessions
    try await first.run(["type": "saveSetup", "folderId": trial.folder, "test": "echo begun; sleep 3; echo new > generated.txt"])
    var ids: [String] = []
    for text in ["Quince one.", "Quince two."] {
        let id = try await trial.start(text)
        try await first.until(seconds: 60) { $0.thread(id)?.status == .completed }
        ids.append(id)
    }
    #expect(await first.close())

    for (lost, id) in zip(Lost.allCases, ids) {
        let comment: Comment = "\(lost)", helpers = Losings("workspace.remove")
        let sessions = try trial.real.sessions(trial.account, through: helpers.add)
        try await sessions.run(["type": "wake"])
        let path = try #require(await sessions.snapshot.thread(id)?.path), made = path + "/generated.txt"
        func discard() async throws -> Result<Void, any Error> {
            let before = helpers.sent, helper = helpers.last
            let pressed = Task { _ = try await sessions.run(["type": "removeWorkspace", "threadId": id, "discard": true]) }
            try await eventually { helper.answered.count == helper.sent.count && helpers.sent == before + 1 }
            if before == 0 { try await sessions.until(seconds: 60) { $0.thread(id)?.tests?.state == .passed } }
            if lost == .time { await sessions.current?.expire(helper.answered.last!) } else { _ = await sessions.current?.ended() }
            let result = await pressed.result
            #expect(helpers.sent == before + 1, comment)
            return result
        }
        // It said no because the tests ran, and they then made a file.
        try await sessions.run(["type": "test", "threadId": id, "scope": "all"])
        try await sessions.until(seconds: 60) { $0.thread(id)?.tests?.output?.contains("begun") == true }
        let refused = try await discard()
        #expect(throws: CodeError.unconfirmed, comment) { try refused.get() }
        #expect(FileManager.default.fileExists(atPath: made), comment)
        #expect(await sessions.snapshot.thread(id)?.workspaceMissing == nil, comment)

        // It did this one, and only its answer is lost.
        _ = try await discard().get()
        #expect(await sessions.snapshot.thread(id)?.workspaceMissing == true, comment)
        #expect(!FileManager.default.fileExists(atPath: path), comment)
        if id == ids.last { try await sessions.run(["type": "saveSetup", "folderId": trial.folder]) }
        #expect(await sessions.close(), comment)
    }
}

@Test(.enabled(if: RealHelper.prepared != nil))
func aNewTaskAndTheMessageBehindItShowOnceEachWhenRemyIsKilled() async throws {
    let trial = try await RealTrial(), helpers = Closings()
    #expect(await trial.sessions.close())
    var sessions = try trial.real.sessions(trial.account, through: helpers.add)
    try await sessions.run(["type": "wake"])
    for (i, after) in [nil, .zero, .milliseconds(10), .milliseconds(40)].enumerated() as EnumeratedSequence<[Duration?]> {
        let comment: Comment = "\(after.map { "\($0) after" } ?? "before") the message was sent"
        let task = "Lime number \(i) please.", behind = "Mint number \(i) please.", known = Set(await sessions.snapshot.threads.map(\.id))
        helpers.last.close(at: "turn.message", after: after)
        let id = try #require(try await sessions.run(["type": "send", "folderId": trial.folder, "text": task]).threads.first { !known.contains($0.id) }?.id)
        let sending = Task { [sessions] in try await sessions.run(["type": "message", "threadId": id, "text": behind, "delivery": "queue"]) }
        #expect(await helpers.last.closed())
        sessions = try trial.real.sessions(trial.account, through: helpers.add)
        try await sessions.run(["type": "wake"])
        func shown() async -> [String] {
            let thread = await sessions.snapshot.thread(id)
            return (thread?.steps.filter { $0.kind == .user }.map(\.text) ?? []) + (thread?.queue?.map(\.text) ?? [])
        }
        let end = ContinuousClock.now + .seconds(60)
        while ContinuousClock.now < end {
            let now = await shown()
            #expect(now.count == Set(now).count, comment)
            let active = await sessions.snapshot.thread(id)?.status.active == true
            // A task that was cut off holds what waits behind it.
            if !active, now == [task, behind] { break }
            try await Task.sleep(for: .milliseconds(5))
        }
        try await sessions.until(seconds: 60) { $0.thread(id).map { $0.status == .interrupted || ($0.status == .completed && $0.queue == nil) } == true }
        try await sessions.run(["type": "open", "threadId": id])
        #expect(await shown() == [task, behind], comment)
        #expect(trial.times(task) <= 1 && trial.times(behind) <= 1, comment)
        sending.cancel()
    }
    #expect(await sessions.close())
}

/// Remy is killed right after the helper got a new task and before Codex did. He stops it before a helper is there again.
@Test(.enabled(if: RealHelper.prepared != nil))
func whatHeStopsBeforeTheRealHelperIsBackNeverReachesCodex() async throws {
    let trial = try await RealTrial(["--max-running", "1"]), helpers = Closings()
    #expect(await trial.sessions.close())
    var sessions = try trial.real.sessions(trial.account, ["--max-running", "1"], through: helpers.add)
    try await sessions.run(["type": "wake"])
    let cuts: [(once: String?, behind: Bool, forgets: Bool)] = [
        (nil, false, false), ("turn.thread", false, false), ("turn.setup", false, false), ("turn.workspace", false, false),
        ("turn.queued", true, false), ("turn.queued", true, true),
    ]
    for (i, cut) in cuts.enumerated() {
        let comment: Comment = "\(i)", text = "Damson number \(i) please."
        if cut.behind {
            let before = trial.times("Run sleep 30")
            let blocker = try #require(try await sessions.run(["type": "send", "folderId": trial.folder, "text": runsOn]).threads.last?.id)
            try await sessions.until(seconds: 60) { $0.thread(blocker)?.status == .running }
            try await trial.reached("Run sleep 30", before + 1)
        }
        let known = Set(await sessions.snapshot.threads.map(\.id))
        if let words = cut.once { helpers.last.close(at: "turn.start", once: "\"\(words)\"") } else { helpers.last.close(at: "turn.start", after: nil) }
        let id = try #require(try await sessions.run(["type": "send", "folderId": trial.folder, "text": text]).threads.first { !known.contains($0.id) }?.id)
        #expect(await helpers.last.closed())
        // Once its folder is there Codex may have the words before the helper is gone. Then he stopped it too late for that, but not again.
        let had = trial.times(text)
        #expect(had == 0 || (cut.once == "turn.workspace" && had == 1), comment)

        sessions = try trial.real.sessions(trial.account, ["--max-running", "1"], through: helpers.add)
        if cut.behind { try await sessions.run(["type": "stop", "threadId": id], turnId: "") } else { #expect(await sessions.stopAll(), comment) }
        // One that Codex had may have been over before.
        let ends: Set<CodeThread.Status?> = had == 0 ? [.interrupted] : [.interrupted, .completed]
        #expect(ends.contains(await sessions.snapshot.thread(id)?.status), comment)
        if cut.forgets { try await sessions.run(["type": "forget", "threadId": id]) }
        try await sessions.run(["type": "wake"])
        try await Task.sleep(for: .seconds(3))
        let new = await sessions.snapshot.threads.filter { !known.contains($0.id) }
        #expect(new.map(\.id) == (cut.forgets ? [] : [id]) && new.allSatisfy { ends.contains($0.status) }, comment)
        #expect(await sessions.snapshot.working.isEmpty, comment)
        #expect(trial.times(text) == had && helpers.last.started == 0, comment)
    }
    // The next one runs as always.
    let known = Set(await sessions.snapshot.threads.map(\.id))
    let id = try #require(try await sessions.run(["type": "send", "folderId": trial.folder, "text": "Damson at last."]).threads.first { !known.contains($0.id) }?.id)
    try await sessions.until(seconds: 60) { $0.thread(id)?.status == .completed }
    #expect(await sessions.close())
}

/// The folder he chose moves away and another project takes its place, before or after the helper got the task.
@Test(.enabled(if: RealHelper.prepared != nil))
func aTaskNeverStartsInAnotherProjectThatTookItsFolder() async throws {
    func git(_ arguments: String...) throws {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/env")
        process.arguments = ["git", "-c", "user.name=Sam", "-c", "user.email=sam@example.com"] + arguments
        try process.run()
        process.waitUntilExit()
        #expect(process.terminationStatus == 0)
    }
    let trial = try await RealTrial()
    #expect(await trial.sessions.close())
    for (i, after) in [nil, .milliseconds(250)].enumerated() as EnumeratedSequence<[Duration?]> {
        let comment: Comment = "\(after.map { "\($0) after" } ?? "before") it was sent", text = "Medlar number \(i) please."
        let place = trial.real.root + "/chosen-\(i)", helpers = Closings(), account = UUID()
        try git("-C", trial.real.repo, "worktree", "add", "-q", "-b", "chosen-\(i)", place)
        try "his".write(toFile: place + "/original.txt", atomically: true, encoding: .utf8)
        var sessions = try trial.real.sessions(account, repo: place, through: helpers.add)
        let folder = try #require(try await sessions.run(["type": "chooseFolder"]).folders.first?.id), known = Set(await sessions.snapshot.threads.map(\.id))
        helpers.last.close(at: "turn.start", after: after)
        let id = try #require(try await sessions.run(["type": "send", "folderId": folder, "text": text, "includeUncommitted": true]).threads.first { !known.contains($0.id) }?.id)
        #expect(await helpers.last.closed())
        try git("-C", trial.real.repo, "worktree", "move", place, place + "-moved")
        try git("clone", "-q", trial.real.repo, place)
        try "another".write(toFile: place + "/replacement.txt", atomically: true, encoding: .utf8)

        sessions = try trial.real.sessions(account, repo: place, through: helpers.add)
        try await sessions.run(["type": "wake"])
        try await sessions.until(seconds: 60) { $0.thread(id).map { [.completed, .interrupted, .failed].contains($0.status) } == true }
        let task = try #require(await sessions.snapshot.thread(id))
        if after == nil {
            #expect(task.error == "This folder is another project now. Start this task again." && task.steps.map(\.text) == [text], comment)
            #expect(trial.times(text) == 0, comment)
        } else if let path = task.path {
            #expect(!FileManager.default.fileExists(atPath: path + "/replacement.txt"), comment)
            #expect(trial.times(text) <= 1, comment)
        }
        #expect(await sessions.snapshot.threads.filter { !known.contains($0.id) }.map(\.id) == [id], comment)
        #expect(await sessions.snapshot.working.isEmpty, comment)
        #expect(await sessions.close(), comment)
    }
}

/// Nothing can be written once the start is saved, so the file still has it after he stopped the task and Remy closed.
@Test(.enabled(if: RealHelper.prepared != nil))
func aStopTheFileMissedIsNotConfirmedAndTheRealHelperStillRunsNothing() async throws {
    let trial = try await RealTrial(["--max-running", "1"]), blocker = trial.times("Run sleep 30")
    let first = trial.sessions, file = URL(fileURLWithPath: trial.real.root + "/\(trial.account.uuidString)/harness.json"), text = "Quillaja please."
    let one = try await trial.start(runsOn)
    try await first.until(seconds: 60) { $0.thread(one)?.status == .running }
    try await trial.reached("Run sleep 30", blocker + 1)
    let known = Set(await first.snapshot.threads.map(\.id))
    // Until the disk fails, the folder isn't made yet and the file has the start.
    let id = try await trial.start(text)
    let saved = try Data(contentsOf: file)
    #expect(String(decoding: saved, as: UTF8.self).contains("Quillaja"))
    try FileManager.default.removeItem(at: file)
    try FileManager.default.createDirectory(at: file.appending(path: "in the way"), withIntermediateDirectories: true)
    try await first.until(seconds: 60) { $0.thread(id)?.path != nil || $0.thread(id)?.waitingFor != nil }
    await #expect(throws: CodeError.unconfirmed) { try await first.run(["type": "stop", "threadId": id], turnId: await first.snapshot.thread(id)?.turnId) }
    #expect(await first.stopAll() == false)
    #expect(await first.close())
    try FileManager.default.removeItem(at: file)
    try saved.write(to: file)

    let again = try trial.real.sessions(trial.account, ["--max-running", "1"])
    try await again.run(["type": "wake"])
    try await again.until(seconds: 60) { $0.thread(id).map { !$0.status.active } == true }
    try await Task.sleep(for: .seconds(3))
    #expect(await again.snapshot.threads.filter { !known.contains($0.id) }.map(\.id) == [id])
    #expect(await again.snapshot.working.isEmpty)
    #expect(trial.times(text) == 0)
    #expect(await again.close())
}

/// The only place is taken, and a message waits behind a task that hasn't begun. He stops the task, and only that.
@Test(.enabled(if: RealHelper.prepared != nil), arguments: [false, true])
func whatWaitsBehindARealTaskHeStoppedBeforeItBeganStays(_ forgets: Bool) async throws {
    enum Stops: CaseIterable { case afterClosing, atOnce, withItsFolder }
    let trial = try await RealTrial(["--max-running", "1"])
    var sessions = trial.sessions
    func reopen() async throws {
        #expect(await sessions.close())
        sessions = try trial.real.sessions(trial.account, ["--max-running", "1"])
    }
    for (i, stops) in Stops.allCases.enumerated() {
        let comment: Comment = "\(stops)", key = forgets ? "Rowan" : "Hazel", text = "\(key) number \(i) please.", behind = "\(key) answer \(i)."
        let taken = trial.times("Run sleep 30")
        func send(_ text: String) async throws -> String {
            let known = Set(await sessions.snapshot.threads.map(\.id))
            let state = try await sessions.run(["type": "send", "folderId": trial.folder, "text": text])
            guard let new = state.threads.first(where: { !known.contains($0.id) }) else { throw CodeError.stale }
            return new.id
        }
        let blocker = try await send(runsOn)
        try await sessions.until(seconds: 60) { $0.thread(blocker)?.status == .running }
        try await trial.reached("Run sleep 30", taken + 1)
        let known = Set(await sessions.snapshot.threads.map(\.id)), id = try await send(text)
        try await sessions.run(["type": "message", "threadId": id, "text": behind, "delivery": "queue"])
        if stops == .withItsFolder { try await sessions.until(seconds: 60) { $0.thread(id)?.path != nil } }
        if stops == .afterClosing { try await reopen() }
        try await sessions.run(["type": "stop", "threadId": id], turnId: stops == .afterClosing ? "" : await sessions.snapshot.thread(id)?.turnId)
        if stops != .afterClosing { try await sessions.run(["type": "stop", "threadId": blocker], turnId: await sessions.snapshot.thread(blocker)?.turnId) }

        for round in 0..<3 {
            if round > 0 { try await reopen() }
            try await sessions.run(["type": "wake"])
            try await Task.sleep(for: .seconds(1))
            for _ in 0..<2 {
                let task = await sessions.snapshot.thread(id)
                #expect(await sessions.snapshot.threads.filter { !known.contains($0.id) }.map(\.id) == [id], comment)
                #expect(task?.status == .interrupted && task?.queue?.map(\.text) == [behind], comment)
                try await sessions.run(["type": "open", "threadId": id])
                #expect(await sessions.snapshot.thread(id)?.steps.filter { $0.kind == .user }.map(\.text) == [text], comment)
            }
            #expect(await sessions.snapshot.working.isEmpty, comment)
        }
        #expect(trial.times(text) == 0 && trial.times(behind) == 0, comment)
        if forgets {
            try await sessions.run(["type": "removeWorkspace", "threadId": id])
            try await sessions.run(["type": "forget", "threadId": id])
            for _ in 0..<2 {
                #expect(await sessions.snapshot.thread(id) == nil, comment)
                try await reopen()
                try await sessions.run(["type": "wake"])
                try await Task.sleep(for: .seconds(1))
            }
            #expect(await sessions.snapshot.threads.allSatisfy { known.contains($0.id) }, comment)
            #expect(trial.times(behind) == 0, comment)
        } else {
            try await sessions.run(["type": "message", "threadId": id, "text": "Go on \(i).", "delivery": "steer"])
            try await sessions.until(seconds: 60) { $0.thread(id)?.status == .completed && $0.thread(id)?.queue == nil }
            #expect(trial.times(text) == 0 && trial.times("Go on \(i).") == 1 && trial.times(behind) == 1, comment)
            try await reopen()
            try await sessions.run(["type": "wake"])
            try await sessions.run(["type": "open", "threadId": id])
            #expect(await sessions.snapshot.thread(id)?.status == .completed, comment)
            #expect(await sessions.snapshot.thread(id)?.steps.filter { $0.kind == .user }.map(\.text).suffix(2) == ["Go on \(i).", behind], comment)
        }
    }
    #expect(await sessions.close())
}

/// What waits behind a task that never began, when he stops everything, takes it back or forgets the task, each on a launch
/// that hasn't asked the helper anything yet or over the ones after it.
@Test(.enabled(if: RealHelper.prepared != nil))
func whatWaitsBehindARealTaskGoesWhenHeSaysSoAndHisWordsStay() async throws {
    enum Ends: CaseIterable { case everythingCutOff, everythingStopped, takenBack, forgotten }
    let trial = try await RealTrial(["--max-running", "1"])
    var sessions = trial.sessions
    func reopen(_ wake: Bool = true) async throws {
        #expect(await sessions.close())
        sessions = try trial.real.sessions(trial.account, ["--max-running", "1"])
        guard wake else { return }
        try await sessions.run(["type": "wake"])
        try await Task.sleep(for: .seconds(1))
    }
    for (i, ends) in Ends.allCases.enumerated() {
        let comment: Comment = "\(ends)", text = "Willow number \(i) please.", behind = "Willow answer \(i).", taken = trial.times("Run sleep 30")
        func send(_ text: String) async throws -> String {
            let known = Set(await sessions.snapshot.threads.map(\.id))
            let state = try await sessions.run(["type": "send", "folderId": trial.folder, "text": text])
            guard let new = state.threads.first(where: { !known.contains($0.id) }) else { throw CodeError.stale }
            return new.id
        }
        func shows(_ id: String, _ words: [String]) async throws {
            let task = await sessions.snapshot.thread(id)
            #expect(task?.status == .interrupted && task?.queue == nil, comment)
            try await sessions.run(["type": "open", "threadId": id])
            #expect(await sessions.snapshot.thread(id)?.steps.filter { $0.kind == .user }.map(\.text) == words, comment)
        }
        let blocker = try await send(runsOn)
        try await sessions.until(seconds: 60) { $0.thread(blocker)?.status == .running }
        try await trial.reached("Run sleep 30", taken + 1)
        let id = try await send(text)
        try await sessions.run(["type": "message", "threadId": id, "text": behind, "delivery": "queue"])
        if ends == .everythingStopped || ends == .takenBack {
            try await sessions.run(["type": "stop", "threadId": id], turnId: await sessions.snapshot.thread(id)?.turnId)
            try await sessions.run(["type": "stop", "threadId": blocker], turnId: await sessions.snapshot.thread(blocker)?.turnId)
        }
        switch ends {
        case .everythingCutOff, .everythingStopped:
            try await reopen(false)
            #expect(await sessions.stopAll(), comment)
            #expect(await sessions.snapshot.thread(id)?.queue == nil, comment)
        case .takenBack:
            let waiting = try #require(await sessions.snapshot.thread(id)?.queue?.first)
            try await sessions.run(["type": "unqueue", "threadId": id, "turnId": waiting.turnId])
        case .forgotten:
            try await reopen(false)
            try await sessions.run(["type": "stop", "threadId": id], turnId: await sessions.snapshot.thread(id)?.turnId)
            for command in ["removeWorkspace", "forget"] { try await sessions.run(["type": command, "threadId": id]) }
            #expect(await sessions.snapshot.thread(id) == nil, comment)
        }
        if ends != .forgotten {
            for _ in 0..<2 {
                try await reopen()
                try await shows(id, [text])
            }
            try await sessions.run(["type": "message", "threadId": id, "text": "Go on \(i).", "delivery": "steer"])
            try await sessions.until(seconds: 60) { $0.thread(id)?.error == "This task can’t go on. Start a new one." }
            try await reopen()
            try await shows(id, [text])
            for command in ["removeWorkspace", "forget"] { try await sessions.run(["type": command, "threadId": id]) }
        }
        for _ in 0..<2 {
            try await reopen()
            #expect(await sessions.snapshot.threads.allSatisfy { $0.id != id && $0.title != text && $0.title != behind }, comment)
        }
        #expect(trial.times(text) == 0 && trial.times(behind) == 0, comment)
    }
    #expect(await sessions.close())
}
