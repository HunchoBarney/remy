import Foundation
import Testing
@testable import RemyCode

/// An in-memory helper link that plays the Code server's side of CONTRACT.md.
private final class FakeHelper: HelperChannel, @unchecked Sendable {
    let lines: AsyncThrowingStream<Data, Error>
    private let sink: AsyncThrowingStream<Data, Error>.Continuation
    private let lock = NSLock()
    private var log: [(method: String, params: [String: Any])] = []
    private var turns = 0
    var protocolVersion = 1
    var auth: [String: Any] = ["state": "connected", "account": "Test plan"]
    var stopConfirms = true
    var shutdownConfirms = true
    var exitsAfterShutdown = true
    var terminates = true
    /// terminate() waits until this is cleared.
    var holdTerminate: Bool {
        get { lock.withLock { heldTerminate } }
        set { lock.withLock { heldTerminate = newValue } }
    }
    private var heldTerminate = false
    var startError: String?
    /// turn.start goes unanswered until `answerStart()`.
    var holdStart = false
    /// The helper decides to exit idle just as a turn.start arrives.
    var idleOnStart = false
    /// thread.forget goes unanswered until `answerForget()`.
    var holdForget = false
    /// hello goes unanswered until `answerHello()`.
    var holdHello = false
    var helloError: String?
    private var heldHello: Int?
    private var heldForget: Int?
    private var heldStart: Int?
    var signInURL = "https://auth.openai.com/oauth/authorize?client_id=remy"
    /// auth.disconnect goes unanswered until `answerDisconnect()`.
    var holdDisconnect = false
    private var heldDisconnect: Int?
    /// auth.connect goes unanswered until `answerConnect()`.
    var holdConnect = false
    var connectError: String?
    private var heldConnect: Int?
    private var exitedFlag = false
    private(set) var terminations = 0

    init() { (lines, sink) = AsyncThrowingStream.makeStream() }

    func calls(_ method: String) -> [[String: Any]] {
        lock.withLock { log.filter { $0.method == method }.map(\.params) }
    }

    func send(_ line: Data) throws {
        let message = try #require(try JSONSerialization.jsonObject(with: line) as? [String: Any])
        let id = try #require(message["id"] as? Int)
        let method = try #require(message["method"] as? String)
        let params = message["params"] as? [String: Any] ?? [:]
        lock.withLock { log.append((method, params)) }
        switch method {
        case "hello":
            if let helloError { return error(id, helloError) }
            if holdHello { return lock.withLock { heldHello = id } }
            reply(id, ["protocol": protocolVersion, "version": "0.1.0", "upstream": "t3code v0.1.17 7d83e0c", "auth": auth])
        case "turn.start":
            if let startError { return error(id, startError) }
            if holdStart { return lock.withLock { heldStart = id } }
            if idleOnStart {
                event("idle.exit", [:])
                return error(id, "unavailable")
            }
            begin(id, params)
        case "turn.answer": reply(id, ["accepted": true])
        case "turn.stop":
            if stopConfirms { event("turn.finished", ["turnId": params["turnId"]!, "outcome": "stopped"]) }
            reply(id, ["stopped": stopConfirms])
        case "thread.forget":
            if holdForget { return lock.withLock { heldForget = id } }
            reply(id, ["forgotten": true])
        case "auth.connect":
            if let connectError { return error(id, connectError) }
            if holdConnect { return lock.withLock { heldConnect = id } }
            reply(id, ["url": signInURL])
        case "auth.disconnect":
            if holdDisconnect { return lock.withLock { heldDisconnect = id } }
            event("auth", ["state": "signedOut"])
            reply(id, ["state": "signedOut"])
        case "shutdown":
            reply(id, ["stopped": shutdownConfirms])
            if shutdownConfirms, exitsAfterShutdown { lock.withLock { exitedFlag = true } }
        default: error(id, "unsupported")
        }
    }

    func answerConnect() {
        guard let id = lock.withLock({ heldConnect }) else { return }
        reply(id, ["url": signInURL])
    }

    func answerDisconnect() {
        guard let id = lock.withLock({ heldDisconnect }) else { return }
        event("auth", ["state": "signedOut"])
        reply(id, ["state": "signedOut"])
    }

    func answerHello() {
        guard let id = lock.withLock({ heldHello }) else { return }
        reply(id, ["protocol": protocolVersion, "version": "0.1.0", "upstream": "t3code v0.1.17 7d83e0c", "auth": auth])
    }

    /// The helper process exits; its output isn't read to the end yet.
    func exit() { lock.withLock { exitedFlag = true } }

    func answerForget() {
        guard let id = lock.withLock({ heldForget }) else { return }
        reply(id, ["forgotten": true])
    }

    func answerStart() {
        guard let id = lock.withLock({ heldStart }) else { return }
        begin(id, [:])
    }

    private func begin(_ id: Int, _ params: [String: Any]) {
        let turn = lock.withLock { turns += 1; return "turn-\(turns)" }
        event("turn.thread", ["turnId": turn, "threadId": params["threadId"] as? String ?? "t3-thread-\(turn)"])
        reply(id, ["turnId": turn])
    }

    func reply(_ id: Int, _ result: [String: Any]) { emit(["id": id, "result": result]) }
    func error(_ id: Int, _ code: String) { emit(["id": id, "error": ["code": code, "message": code]]) }
    func event(_ name: String, _ params: [String: Any]) { emit(["event": name, "params": params]) }
    func emit(_ message: [String: Any]) { sink.yield(try! JSONSerialization.data(withJSONObject: message)) }
    func hangUp() { sink.finish() }

    /// Says `idle.exit`, exits with code 0 and closes the link.
    func exitIdle() {
        event("idle.exit", [:])
        lock.withLock { exitedFlag = true }
        hangUp()
    }

    func exited(within limit: Duration) async -> Bool { lock.withLock { exitedFlag } }

    func terminate() async -> Bool {
        lock.withLock { terminations += 1 }
        while holdTerminate { try? await Task.sleep(for: .milliseconds(5)) }
        return terminates
    }
}

private struct Trial {
    let directory = try! CanonicalPath.resolve(FileManager.default.temporaryDirectory)
        .appendingPathComponent(UUID().uuidString, isDirectory: true)
    let account = UUID()
    let project: URL

    init() throws {
        project = directory.appendingPathComponent("shop", isDirectory: true)
        try FileManager.default.createDirectory(at: project, withIntermediateDirectories: true)
        for args in [["init", "--template=", "-b", "main"], ["commit", "--allow-empty", "-m", "Baseline"]] {
            let git = Process()
            git.executableURL = URL(fileURLWithPath: "/usr/bin/git")
            git.environment = ["HOME": "/dev/null", "GIT_CONFIG_NOSYSTEM": "1", "PATH": "/usr/bin:/bin"]
            git.arguments = ["-C", project.path, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid"] + args
            git.standardOutput = FileHandle.nullDevice
            try git.run()
            git.waitUntilExit()
            try #require(git.terminationStatus == 0)
        }
    }

    func sessions(_ fake: FakeHelper, confirmed: Bool = true) async throws -> (CodeSessions, CodeHelper) {
        let helper = CodeHelper(channel: fake)
        let hello = try await helper.start()
        let sessions = try CodeSessions(directory: directory, account: account, helper: helper, hello: hello,
                                        pick: { project }, confirm: { _ in confirmed })
        return (sessions, helper)
    }
}

private func until(_ sessions: CodeSessions, _ check: @escaping @Sendable (CodeSnapshot) -> Bool) async throws -> CodeSnapshot {
    let deadline = ContinuousClock.now + .seconds(8)
    while ContinuousClock.now < deadline {
        let state = await sessions.snapshot
        if check(state) { return state }
        try await Task.sleep(for: .milliseconds(10))
    }
    let state = await sessions.snapshot
    Issue.record("Timed out at \(String(describing: state.threads.first?.status)) \(state.threads.first?.error ?? "")")
    throw CodeError.unconfirmed
}

@discardableResult
private func perform(_ sessions: CodeSessions, _ command: [String: Any], turnId: String? = nil) async throws -> CodeSnapshot {
    try await sessions.perform(request(command, revision: await sessions.snapshot.revision, turnId: turnId))
}

@Test func helperOfAnotherProtocolIsRefusedAndEnded() async throws {
    let fake = FakeHelper()
    fake.protocolVersion = 2
    let helper = CodeHelper(channel: fake)
    await #expect(throws: HelperFailure.protocolError) { _ = try await helper.start() }
    #expect(fake.terminations == 1)
}

@Test func aTurnRunsOnTheHelperWithNativeApprovalForgetAndConfirmedClose() async throws {
    let trial = try Trial()
    defer { try? FileManager.default.removeItem(at: trial.directory) }
    let fake = FakeHelper()
    let (sessions, _) = try await trial.sessions(fake)
    #expect(await sessions.snapshot.codex == .ready)
    let picked = try await perform(sessions, ["type": "chooseFolder"])
    let folder = try #require(picked.folders.first?.id)
    try await perform(sessions, ["type": "send", "folderId": folder, "text": "Fix the cart"])
    let running = try await until(sessions) { $0.threads.first?.status == .running }
    let start = try #require(fake.calls("turn.start").first)
    let copies = try CodeSessions.copies(in: trial.directory, account: trial.account)
    let cwd = try #require(start["cwd"] as? String)
    #expect(cwd.hasPrefix(copies.path + "/"))
    #expect(start["mode"] as? String == "readOnly")
    #expect(start["prompt"] as? String == "Fix the cart")
    #expect(start["threadId"] == nil)
    let task = try #require(running.threads.first)
    fake.event("turn.approval", ["turnId": "turn-1", "approvalId": "a1", "kind": "command", "command": "make test", "cwd": cwd])
    let waiting = try await until(sessions) { $0.threads.first?.status == .waiting }
    #expect(waiting.threads.first?.approval?.detail.contains("make test") == true)
    #expect(fake.calls("turn.answer").isEmpty, "nothing is answered before the person decides")
    try await perform(sessions, ["type": "answer", "threadId": task.id, "approvalId": "a1", "allow": true], turnId: task.turnId)
    let answer = try #require(fake.calls("turn.answer").first)
    #expect(answer["approvalId"] as? String == "a1" && answer["allow"] as? Bool == true && answer["turnId"] as? String == "turn-1")
    fake.event("turn.diff", ["turnId": "turn-1", "diff": "diff --git a/cart b/cart", "truncated": true])
    fake.event("turn.finished", ["turnId": "turn-1", "outcome": "completed"])
    let done = try await until(sessions) { $0.threads.first?.status == .completed }
    #expect(done.threads.first?.diff?.hasSuffix("diff cut at 512 KiB") == true)
    try await perform(sessions, ["type": "send", "folderId": folder, "threadId": task.id, "text": "And the tests"])
    _ = try await until(sessions) { $0.threads.first?.status == .running }
    #expect(fake.calls("turn.start").last?["threadId"] as? String == "t3-thread-turn-1", "a follow-up resumes the helper's thread")
    fake.event("turn.finished", ["turnId": "turn-2", "outcome": "completed"])
    _ = try await until(sessions) { $0.threads.first?.status == .completed }
    try await perform(sessions, ["type": "forget", "threadId": task.id])
    #expect(fake.calls("thread.forget").map { $0["threadId"] as? String } == ["t3-thread-turn-1"])
    #expect(await sessions.snapshot.threads.isEmpty)
    #expect(await sessions.close())
    #expect(fake.calls("shutdown").count == 1)
}

@Test func questionsAndUnknownRequestsCanOnlyBeDeclined() async throws {
    let trial = try Trial()
    defer { try? FileManager.default.removeItem(at: trial.directory) }
    let fake = FakeHelper()
    let (sessions, _) = try await trial.sessions(fake)
    let picked = try await perform(sessions, ["type": "chooseFolder"])
    try await perform(sessions, ["type": "send", "folderId": try #require(picked.folders.first?.id), "text": "Task"])
    let task = try #require(try await until(sessions) { $0.threads.first?.status == .running }.threads.first)
    fake.event("turn.approval", ["turnId": "turn-1", "approvalId": "q1", "kind": "question", "cwd": "/", "reason": "Which file?"])
    _ = try await until(sessions) { $0.threads.first?.status == .waiting }
    await #expect(throws: CodeError.invalid) {
        try await perform(sessions, ["type": "answer", "threadId": task.id, "approvalId": "q1", "allow": true], turnId: task.turnId)
    }
    try await perform(sessions, ["type": "answer", "threadId": task.id, "approvalId": "q1", "allow": false], turnId: task.turnId)
    #expect(fake.calls("turn.answer").map { $0["allow"] as? Bool } == [false])
    #expect(await sessions.close())
}

@Test func stopAndCloseNeedTheHelpersConfirmation() async throws {
    let trial = try Trial()
    defer { try? FileManager.default.removeItem(at: trial.directory) }
    let fake = FakeHelper()
    fake.stopConfirms = false
    let (sessions, helper) = try await trial.sessions(fake)
    let picked = try await perform(sessions, ["type": "chooseFolder"])
    try await perform(sessions, ["type": "send", "folderId": try #require(picked.folders.first?.id), "text": "Task"])
    let task = try #require(try await until(sessions) { $0.threads.first?.status == .running }.threads.first)
    await #expect(throws: CodeError.unconfirmed) {
        try await perform(sessions, ["type": "stop", "threadId": task.id], turnId: task.turnId)
    }
    #expect(await !sessions.close())
    fake.stopConfirms = true
    fake.shutdownConfirms = false
    #expect(await !sessions.close(), "the helper must confirm its own shutdown")
    fake.shutdownConfirms = true
    fake.exitsAfterShutdown = false
    #expect(await !sessions.close(), "and its process must be seen to exit")
    fake.exitsAfterShutdown = true
    #expect(await sessions.close())
    #expect(await helper.shutdown())
}

@Test func signInOpensOnlyOpenAIAndCodeFollowsTheHelpersAccount() async throws {
    let trial = try Trial()
    defer { try? FileManager.default.removeItem(at: trial.directory) }
    let fake = FakeHelper()
    fake.auth = ["state": "signedOut"]
    let (sessions, helper) = try await trial.sessions(fake)
    #expect(await sessions.snapshot.codex == .signedOut)
    for url in ["https://auth.openai.com.example/x", "http://auth.openai.com/x", "https://user@auth.openai.com/x",
                "https://auth.openai.com:8443/x", "remy://auth.openai.com/x"] {
        fake.signInURL = url
        await #expect(throws: HelperFailure.protocolError) { _ = try await helper.connect() }
    }
    fake.signInURL = "https://auth.openai.com/oauth/authorize?client_id=remy"
    #expect(try await helper.connect().host == "auth.openai.com")
    fake.event("auth", ["state": "connected", "account": "Plus"])
    _ = try await until(sessions) { $0.codex == .ready }
    #expect(try await helper.disconnect() == HelperAuth(state: .signedOut))
    _ = try await until(sessions) { $0.codex == .signedOut }
    #expect(await sessions.close())
}

@Test func helperRefusalsBecomeTurnOutcomes() async throws {
    let trial = try Trial()
    defer { try? FileManager.default.removeItem(at: trial.directory) }
    let fake = FakeHelper()
    fake.startError = "authRequired"
    let (sessions, _) = try await trial.sessions(fake)
    let picked = try await perform(sessions, ["type": "chooseFolder"])
    try await perform(sessions, ["type": "send", "folderId": try #require(picked.folders.first?.id), "text": "Task"])
    _ = try await until(sessions) { $0.codex == .signedOut }
    #expect(await sessions.close())
}

@Test func aHelperThatHangsUpEndsItsTurnsCrashedOnlyOnceItIsGone() async throws {
    for gone in [true, false] {
        let fake = FakeHelper()
        fake.terminates = gone
        let helper = CodeHelper(channel: fake)
        _ = try await helper.start()
        let events = await helper.runner().start(CodexRequest(cwd: URL(fileURLWithPath: "/tmp"), prompt: "Task"))
        fake.hangUp()
        var seen: [CodexEvent] = []
        for await event in events { seen.append(event) }
        #expect(seen == [.thread("t3-thread-turn-1"), .finished(gone ? .crashed : .stopUnconfirmed)])
        #expect(await helper.shutdown() == gone)
    }
}

private func pending(_ fake: FakeHelper) async throws {
    let deadline = ContinuousClock.now + .seconds(8)
    while fake.calls("turn.start").isEmpty, ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(5)) }
    try #require(!fake.calls("turn.start").isEmpty)
}

@Test func aStopSentWhileTheStartIsPendingStopsTheTurnOnceItHasAnId() async throws {
    let fake = FakeHelper()
    fake.holdStart = true
    let helper = CodeHelper(channel: fake)
    _ = try await helper.start()
    let runner = helper.runner()
    let started = Task { await runner.start(CodexRequest(cwd: URL(fileURLWithPath: "/tmp"), prompt: "Task")) }
    try await pending(fake)
    let stopping = Task { await runner.stop() }
    try await Task.sleep(for: .milliseconds(50))
    #expect(fake.calls("turn.stop").isEmpty)
    fake.answerStart()
    #expect(await stopping.value)
    #expect(fake.calls("turn.stop").map { $0["turnId"] as? String } == ["turn-1"])
    var seen: [CodexEvent] = []
    for await event in await started.value { seen.append(event) }
    #expect(seen == [.thread("t3-thread-turn-1"), .finished(.stopped)])
    #expect(await helper.shutdown())
}

@Test(arguments: [true, false]) func aStartWithAnUnknownOutcomeEndsTheHelperAndStaysUnconfirmedUntilItIsGone(gone: Bool) async throws {
    for hangUp in [false, true] {
        let fake = FakeHelper()
        fake.holdStart = true
        fake.terminates = gone
        let helper = CodeHelper(channel: fake, callLimit: hangUp ? .seconds(60) : .milliseconds(100))
        _ = try await helper.start()
        let runner = helper.runner()
        let started = Task { await runner.start(CodexRequest(cwd: URL(fileURLWithPath: "/tmp"), prompt: "Task")) }
        try await pending(fake)
        let stopping = Task { await runner.stop() }
        if hangUp { fake.hangUp() }
        var seen: [CodexEvent] = []
        for await event in await started.value { seen.append(event) }
        #expect(seen == [.finished(gone ? .crashed : .stopUnconfirmed)])
        #expect(await stopping.value == gone, "Stop is confirmed only by the helper's exit")
        #expect(fake.terminations >= 1)
        #expect(fake.calls("turn.stop").isEmpty)
        fake.answerStart()
        await #expect(throws: HelperError(code: "unavailable")) { try await helper.forget(threadId: "t") }
        fake.terminates = true
        #expect(await runner.stop(), "a later Stop asks again and confirms once the group is gone")
    }
}

@Test func aTurnStoppedBeforeItStartsNeverStarts() async throws {
    let fake = FakeHelper()
    let helper = CodeHelper(channel: fake)
    _ = try await helper.start()
    let runner = helper.runner()
    #expect(await runner.stop())
    var seen: [CodexEvent] = []
    for await event in await runner.start(CodexRequest(cwd: URL(fileURLWithPath: "/tmp"), prompt: "Task")) { seen.append(event) }
    #expect(seen == [.finished(.stopped)])
    #expect(fake.calls("turn.start").isEmpty)
    #expect(await helper.shutdown())
}

@Test func eventsBeforeTheStartReplyAreKeptInOrder() async throws {
    let fake = FakeHelper()
    let helper = CodeHelper(channel: fake)
    _ = try await helper.start()
    fake.event("turn.delta", ["turnId": "turn-1", "text": "early"])
    let events = await helper.runner().start(CodexRequest(cwd: URL(fileURLWithPath: "/tmp"), prompt: "Task"))
    fake.event("turn.finished", ["turnId": "turn-1", "outcome": "stopUnconfirmed"])
    var seen: [CodexEvent] = []
    for await event in events { seen.append(event) }
    #expect(seen == [.delta("early"), .thread("t3-thread-turn-1"), .finished(.crashed)])
    #expect(await helper.shutdown())
}

@Test func theRealHelperProcessGetsOnlyItsDirectoriesAndMustExit() async throws {
    let base = try CanonicalPath.resolve(FileManager.default.temporaryDirectory).appendingPathComponent(UUID().uuidString)
    let roots = base.appendingPathComponent("copies")
    try FileManager.default.createDirectory(at: roots, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: base) }
    let script = base.appendingPathComponent("remy-code-server")
    try """
    #!/bin/sh
    printf '%s\\n' "$@" "HOME=$HOME" > "$2/launch"
    read line
    printf '%s\\n' '{"id":1,"result":{"protocol":1,"version":"0.1.0","upstream":"t3code v0.1.17 7d83e0c","auth":{"state":"signedOut"}}}'
    read line
    printf '%s\\n' '{"id":2,"result":{"stopped":true}}'
    exit 0
    """.write(to: script, atomically: true, encoding: .utf8)
    try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: script.path)
    let helper = try CodeHelper(executable: script, baseDirectory: base, allowedRoots: [roots])
    let hello = try await helper.start()
    #expect(hello.auth == HelperAuth(state: .signedOut))
    #expect(await helper.shutdown())
    let launch = try String(contentsOf: base.appendingPathComponent("launch"), encoding: .utf8)
    #expect(launch == "--base-dir\n\(base.path)\n--allowed-root\n\(roots.path)\nHOME=\(base.path)\n")

    let flood = base.appendingPathComponent("flood")
    try "#!/bin/sh\nread line\nhead -c 1100000 /dev/zero | tr '\\\\0' a\necho\nsleep 30\n".write(to: flood, atomically: true, encoding: .utf8)
    try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: flood.path)
    let flooding = try CodeHelper(executable: flood, baseDirectory: base, allowedRoots: [roots])
    await #expect(throws: (any Error).self) { _ = try await flooding.start() }
    #expect(await flooding.shutdown(), "an oversized line ends the helper, confirmed")
}

private actor Opened {
    var urls: [URL] = []
    func add(_ url: URL) { urls.append(url) }
}

@Test func connectOpensTheSignInPageAndDisconnectClearsTheAccount() async throws {
    let trial = try Trial()
    defer { try? FileManager.default.removeItem(at: trial.directory) }
    let fake = FakeHelper()
    fake.auth = ["state": "signedOut"]
    let helper = CodeHelper(channel: fake)
    let hello = try await helper.start()
    let opened = Opened()
    let sessions = try CodeSessions(directory: trial.directory, account: trial.account, helper: helper, hello: hello,
                                    pick: { trial.project }, confirm: { _ in true }, open: { await opened.add($0) })
    #expect(await sessions.snapshot.codexAccount == nil)
    try await perform(sessions, ["type": "connect"])
    #expect(await opened.urls.map(\.host) == ["auth.openai.com"])
    fake.event("auth", ["state": "connected", "account": "ChatGPT Plus"])
    let connected = try await until(sessions) { $0.codex == .ready }
    #expect(connected.codexAccount == "ChatGPT Plus")
    try await perform(sessions, ["type": "disconnect"])
    #expect(fake.calls("auth.disconnect").count == 1)
    let signedOut = try await until(sessions) { $0.codex == .signedOut }
    #expect(signedOut.codexAccount == nil)
    fake.signInURL = "https://example.com/phish"
    await #expect(throws: CodeError.unavailable) { try await perform(sessions, ["type": "connect"]) }
    #expect(await opened.urls.count == 1)
    #expect(await sessions.close())
}

@Test func aQuestionShowsAsDeclineOnly() async throws {
    let trial = try Trial()
    defer { try? FileManager.default.removeItem(at: trial.directory) }
    let fake = FakeHelper()
    let (sessions, _) = try await trial.sessions(fake)
    let picked = try await perform(sessions, ["type": "chooseFolder"])
    try await perform(sessions, ["type": "send", "folderId": try #require(picked.folders.first?.id), "text": "Task"])
    _ = try await until(sessions) { $0.threads.first?.status == .running }
    fake.event("turn.approval", ["turnId": "turn-1", "approvalId": "q1", "kind": "question", "cwd": "/", "reason": "Which file?"])
    let waiting = try await until(sessions) { $0.threads.first?.status == .waiting }
    #expect(waiting.threads.first?.approval?.kind == .question)
    #expect(await sessions.close())
}

@Test func connectAndDisconnectRefuseTheWrongStateARunningTurnAndAStaleRevision() async throws {
    let trial = try Trial()
    defer { try? FileManager.default.removeItem(at: trial.directory) }
    let fake = FakeHelper()
    let (sessions, _) = try await trial.sessions(fake)
    await #expect(throws: CodeError.stale) { try await perform(sessions, ["type": "connect"]) }
    #expect(fake.calls("auth.connect").isEmpty)
    let picked = try await perform(sessions, ["type": "chooseFolder"])
    try await perform(sessions, ["type": "send", "folderId": try #require(picked.folders.first?.id), "text": "Task"])
    _ = try await until(sessions) { $0.threads.first?.status == .running }
    await #expect(throws: CodeError.stale) { try await perform(sessions, ["type": "disconnect"]) }
    let stale = await sessions.snapshot.revision - 1
    await #expect(throws: CodeError.stale) {
        try await sessions.perform(request(["type": "disconnect"], revision: stale))
    }
    #expect(fake.calls("auth.disconnect").isEmpty)
    #expect(await sessions.close())
}

private actor OpenCopy {
    var copy: URL?
    func set(_ copy: URL?) { self.copy = copy }
}

@Test func aThreadOpenInClaudeIsNotForgottenOnTheHelper() async throws {
    let trial = try Trial()
    defer { try? FileManager.default.removeItem(at: trial.directory) }
    let fake = FakeHelper()
    let helper = CodeHelper(channel: fake)
    let hello = try await helper.start()
    let open = OpenCopy()
    let sessions = try CodeSessions(directory: trial.directory, account: trial.account, helper: helper, hello: hello,
                                    claude: .ready, openInClaude: true, pick: { trial.project }, confirm: { _ in true },
                                    present: { await open.set($0) }, terminal: { (.ready, await open.copy) })
    let picked = try await perform(sessions, ["type": "chooseFolder"])
    try await perform(sessions, ["type": "send", "folderId": try #require(picked.folders.first?.id), "text": "Task"])
    let task = try #require(try await until(sessions) { $0.threads.first?.status == .running }.threads.first)
    fake.event("turn.finished", ["turnId": "turn-1", "outcome": "completed"])
    _ = try await until(sessions) { $0.threads.first?.status == .completed }
    try await perform(sessions, ["type": "openTerminal", "threadId": task.id])
    await #expect(throws: TerminalRefusal("Quit Claude Code on this thread first.")) {
        try await perform(sessions, ["type": "forget", "threadId": task.id])
    }
    #expect(fake.calls("thread.forget").isEmpty, "the helper keeps the thread while Claude has its copy")
    await open.set(nil)
    try await perform(sessions, ["type": "forget", "threadId": task.id])
    #expect(fake.calls("thread.forget").count == 1)
    #expect(await sessions.close())
}

@Test func whileSignOutIsWithTheHelperNoTurnStartsAndNoOtherAuthChangeBegins() async throws {
    let trial = try Trial()
    defer { try? FileManager.default.removeItem(at: trial.directory) }
    let fake = FakeHelper()
    fake.holdDisconnect = true
    let (sessions, _) = try await trial.sessions(fake)
    let picked = try await perform(sessions, ["type": "chooseFolder"])
    let folder = try #require(picked.folders.first?.id)
    let revision = await sessions.snapshot.revision
    let signingOut = Task { try await sessions.perform(request(["type": "disconnect"], revision: revision)) }
    let deadline = ContinuousClock.now + .seconds(8)
    while fake.calls("auth.disconnect").isEmpty, ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(5)) }
    await #expect(throws: CodeError.unavailable) {
        try await sessions.perform(request(["type": "send", "folderId": folder, "text": "Task"], revision: revision))
    }
    await #expect(throws: CodeError.stale) {
        try await sessions.perform(request(["type": "disconnect"], revision: revision))
    }
    fake.answerDisconnect()
    _ = try await signingOut.value
    #expect(fake.calls("turn.start").isEmpty)
    #expect(fake.calls("auth.disconnect").count == 1)
    _ = try await until(sessions) { $0.codex == .signedOut }
    #expect(await sessions.close())
}

@Test func forgetAndOpenTerminalNeverOverlapOnOneThread() async throws {
    let trial = try Trial()
    defer { try? FileManager.default.removeItem(at: trial.directory) }
    let fake = FakeHelper()
    let helper = CodeHelper(channel: fake)
    let hello = try await helper.start()
    let gate = AsyncStream<Void>.makeStream()
    let presenting = AsyncStream<Void>.makeStream()
    let open = OpenCopy()
    let sessions = try CodeSessions(directory: trial.directory, account: trial.account, helper: helper, hello: hello,
                                    claude: .ready, openInClaude: true, pick: { trial.project }, confirm: { _ in true },
                                    present: { copy in
        presenting.continuation.yield()
        for await _ in gate.stream { break }
        await open.set(copy)
    }, terminal: { (.ready, await open.copy) })
    let picked = try await perform(sessions, ["type": "chooseFolder"])
    try await perform(sessions, ["type": "send", "folderId": try #require(picked.folders.first?.id), "text": "Task"])
    let task = try #require(try await until(sessions) { $0.threads.first?.status == .running }.threads.first)
    fake.event("turn.finished", ["turnId": "turn-1", "outcome": "completed"])
    let idle = try await until(sessions) { $0.threads.first?.status == .completed }
    let opening = Task { try await sessions.perform(request(["type": "openTerminal", "threadId": task.id], revision: idle.revision)) }
    for await _ in presenting.stream { break }
    await #expect(throws: CodeError.stale) {
        try await sessions.perform(request(["type": "forget", "threadId": task.id], revision: idle.revision))
    }
    gate.continuation.yield()
    _ = try await opening.value
    #expect(fake.calls("thread.forget").isEmpty)
    await open.set(nil)
    fake.holdForget = true
    let revision = await sessions.snapshot.revision
    let forgetting = Task { try await sessions.perform(request(["type": "forget", "threadId": task.id], revision: revision)) }
    let deadline = ContinuousClock.now + .seconds(8)
    while fake.calls("thread.forget").isEmpty, ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(5)) }
    await #expect(throws: CodeError.stale) {
        try await sessions.perform(request(["type": "openTerminal", "threadId": task.id], revision: revision))
    }
    fake.answerForget()
    _ = try await forgetting.value
    #expect(await sessions.snapshot.threads.isEmpty)
    #expect(await open.copy == nil)
    #expect(await sessions.close())
}

private final class Spawned: @unchecked Sendable {
    private let lock = NSLock()
    private var all: [FakeHelper] = []
    private var helpers: [Weak] = []
    var configure: (FakeHelper) -> Void = { _ in }
    var released: Int { lock.withLock { helpers.filter { $0.helper == nil }.count } }
    var count: Int { lock.withLock { all.count } }
    subscript(index: Int) -> FakeHelper { lock.withLock { all[index] } }
    func make() -> CodeHelper {
        let fake = FakeHelper()
        configure(fake)
        let helper = CodeHelper(channel: fake)
        lock.withLock {
            all.append(fake)
            helpers.append(Weak(helper: helper))
        }
        return helper
    }

    private struct Weak { weak var helper: CodeHelper? }
}

private func linked(_ trial: Trial, _ spawned: Spawned) throws -> CodeSessions {
    try CodeSessions(directory: trial.directory, account: trial.account, link: HelperLink { spawned.make() },
                     pick: { trial.project }, confirm: { _ in true })
}

@Test func noHelperRunsUntilCodeWakesItAndOneThatExitsIdleIsReplacedOnNextUse() async throws {
    let trial = try Trial()
    defer { try? FileManager.default.removeItem(at: trial.directory) }
    let spawned = Spawned()
    let sessions = try linked(trial, spawned)
    let picked = try await perform(sessions, ["type": "chooseFolder"])
    let folder = try #require(picked.folders.first?.id)
    try await perform(sessions, ["type": "refresh"])
    #expect(spawned.count == 0, "loading Home and refreshing never start a helper")
    #expect(await sessions.snapshot.codex == .unavailable)
    try await perform(sessions, ["type": "wake"])
    _ = try await until(sessions) { $0.codex == .ready }
    #expect(spawned.count == 1)
    try await perform(sessions, ["type": "wake"])
    #expect(spawned.count == 1, "a running helper is reused")
    try await perform(sessions, ["type": "send", "folderId": folder, "text": "Task"])
    let task = try #require(try await until(sessions) { $0.threads.first?.status == .running }.threads.first)
    spawned[0].event("turn.finished", ["turnId": "turn-1", "outcome": "completed"])
    _ = try await until(sessions) { $0.threads.first?.status == .completed }
    spawned[0].exitIdle()
    try await Task.sleep(for: .milliseconds(200))
    #expect(await sessions.snapshot.codex == .ready, "an idle exit is not an error")
    #expect(spawned[0].terminations == 0, "an idle exit is never signalled")
    #expect(spawned.count == 1, "nothing respawns until it is needed")
    try await perform(sessions, ["type": "send", "folderId": folder, "threadId": task.id, "text": "Continue"])
    _ = try await until(sessions) { $0.threads.first?.status == .running }
    #expect(spawned.count == 2)
    #expect(spawned[1].calls("turn.start").first?["threadId"] as? String == "t3-thread-turn-1")
    spawned[1].event("turn.finished", ["turnId": "turn-1", "outcome": "completed"])
    _ = try await until(sessions) { $0.threads.first?.status == .completed }
    #expect(await sessions.close())
    #expect(spawned[0].calls("shutdown").isEmpty)
    #expect(spawned[1].calls("shutdown").count == 1)
}

@Test func aStartTurnedAwayByAnIdleExitRunsOnTheNextHelper() async throws {
    let trial = try Trial()
    defer { try? FileManager.default.removeItem(at: trial.directory) }
    let spawned = Spawned()
    let sessions = try linked(trial, spawned)
    try await perform(sessions, ["type": "wake"])
    _ = try await until(sessions) { $0.codex == .ready }
    spawned[0].idleOnStart = true
    let picked = try await perform(sessions, ["type": "chooseFolder"])
    try await perform(sessions, ["type": "send", "folderId": try #require(picked.folders.first?.id), "text": "Task"])
    _ = try await until(sessions) { $0.threads.first?.status == .running }
    #expect(spawned[0].calls("turn.start").count == 1)
    #expect(spawned.count == 2)
    #expect(spawned[1].calls("turn.start").count == 1)
    spawned[0].event("auth", ["state": "signedOut"])
    spawned[0].exitIdle()
    spawned[1].event("turn.finished", ["turnId": "turn-1", "outcome": "completed"])
    _ = try await until(sessions) { $0.threads.first?.status == .completed }
    #expect(await sessions.snapshot.codex == .ready, "a replaced helper no longer speaks for the sign-in")
    #expect(await sessions.close())
}

@Test func signInRefusesAPageThatCarriesAnIdentityHint() async throws {
    let fake = FakeHelper()
    let helper = CodeHelper(channel: fake)
    _ = try await helper.start()
    for hint in ["id_token_hint=eyJ", "login_hint=someone%40example.com", "ID_TOKEN_HINT=eyJ"] {
        fake.signInURL = "https://auth.openai.com/oauth/authorize?client_id=remy&\(hint)"
        await #expect(throws: HelperFailure.protocolError) { _ = try await helper.connect() }
    }
    fake.signInURL = "https://auth.openai.com/oauth/authorize?client_id=remy&state=abc"
    #expect(try await helper.connect().host == "auth.openai.com")
    #expect(await helper.shutdown())
}

@Test func oneStaleStartKeepsTheThreadForTheNextResume() async throws {
    let trial = try Trial()
    defer { try? FileManager.default.removeItem(at: trial.directory) }
    let fake = FakeHelper()
    let (sessions, _) = try await trial.sessions(fake)
    let picked = try await perform(sessions, ["type": "chooseFolder"])
    let folder = try #require(picked.folders.first?.id)
    try await perform(sessions, ["type": "send", "folderId": folder, "text": "Task"])
    let task = try #require(try await until(sessions) { $0.threads.first?.status == .running }.threads.first)
    fake.event("turn.finished", ["turnId": "turn-1", "outcome": "completed"])
    _ = try await until(sessions) { $0.threads.first?.status == .completed }
    fake.startError = "stale"
    try await perform(sessions, ["type": "send", "folderId": folder, "threadId": task.id, "text": "Again"])
    _ = try await until(sessions) { $0.threads.first?.status == .failed }
    fake.startError = nil
    try await perform(sessions, ["type": "send", "folderId": folder, "threadId": task.id, "text": "Again"])
    _ = try await until(sessions) { $0.threads.first?.status == .running }
    #expect(fake.calls("turn.start").map { $0["threadId"] as? String } == [nil, "t3-thread-turn-1", "t3-thread-turn-1"])
    fake.event("turn.finished", ["turnId": "turn-2", "outcome": "completed"])
    _ = try await until(sessions) { $0.threads.first?.status == .completed }
    #expect(await sessions.close())
}

@Test func aCloseDuringAHelperStartShutsThatHelperDown() async throws {
    let trial = try Trial()
    defer { try? FileManager.default.removeItem(at: trial.directory) }
    let spawned = Spawned()
    spawned.configure = { $0.holdHello = true }
    let sessions = try linked(trial, spawned)
    let waking = Task { try await perform(sessions, ["type": "wake"]) }
    while spawned.count == 0 || spawned[0].calls("hello").isEmpty { try await Task.sleep(for: .milliseconds(10)) }
    let closing = Task { await sessions.close() }
    try await Task.sleep(for: .milliseconds(100))
    spawned[0].answerHello()
    #expect(await closing.value)
    #expect(spawned[0].calls("shutdown").count == 1, "a confirmed close leaves no helper running")
    _ = try? await waking.value
}

@Test func aHelperWhoseEndIsUnconfirmedIsNeverRunAlongsideAnother() async throws {
    let trial = try Trial()
    defer { try? FileManager.default.removeItem(at: trial.directory) }
    let spawned = Spawned()
    let sessions = try linked(trial, spawned)
    try await perform(sessions, ["type": "wake"])
    _ = try await until(sessions) { $0.codex == .ready }
    spawned[0].terminates = false
    spawned[0].hangUp()
    _ = try await until(sessions) { $0.codex == .unavailable }
    try await perform(sessions, ["type": "wake"])
    #expect(spawned.count == 1, "one helper per account: a second never starts while the first may still run")
    #expect(await sessions.close() == false, "close stays unconfirmed while that helper may still run")
    spawned[0].terminates = true
    #expect(await sessions.close())
    #expect(spawned.count == 1)
}

@Test func aNewHelperStartsOnlyOnceTheIdleOneHasExited() async throws {
    let trial = try Trial()
    defer { try? FileManager.default.removeItem(at: trial.directory) }
    let spawned = Spawned()
    let sessions = try linked(trial, spawned)
    try await perform(sessions, ["type": "wake"])
    _ = try await until(sessions) { $0.codex == .ready }
    spawned[0].event("idle.exit", [:])
    try await Task.sleep(for: .milliseconds(100))
    spawned[0].exit()
    try await perform(sessions, ["type": "wake"])
    #expect(spawned.count == 2)
    #expect(spawned[0].terminations == 0, "an idle exit is never signalled")
    #expect(await sessions.snapshot.codex == .ready)
    #expect(await sessions.close())
}

@Test func aCloseWhileTheHelperExitsIdleIsConfirmedWithoutASignal() async throws {
    let trial = try Trial()
    defer { try? FileManager.default.removeItem(at: trial.directory) }
    let spawned = Spawned()
    let sessions = try linked(trial, spawned)
    try await perform(sessions, ["type": "wake"])
    _ = try await until(sessions) { $0.codex == .ready }
    spawned[0].event("idle.exit", [:])
    try await Task.sleep(for: .milliseconds(100))
    spawned[0].exit()
    #expect(await sessions.close(), "an idle exit in progress is not an unconfirmed close")
    #expect(spawned[0].terminations == 0)
    #expect(spawned[0].calls("shutdown").isEmpty)
}

@Test func aHelperThatExitedIdleIsReleasedOnceReplaced() async throws {
    let trial = try Trial()
    defer { try? FileManager.default.removeItem(at: trial.directory) }
    let spawned = Spawned()
    let sessions = try linked(trial, spawned)
    for round in 1...3 {
        try await perform(sessions, ["type": "wake"])
        _ = try await until(sessions) { $0.codex == .ready }
        #expect(spawned.count == round)
        spawned[round - 1].exitIdle()
        try await Task.sleep(for: .milliseconds(100))
    }
    try await perform(sessions, ["type": "wake"])
    try await Task.sleep(for: .milliseconds(100))
    #expect(spawned.released == 3, "a replaced helper, its process handle and its descriptors are freed")
    #expect(await sessions.close())
}

@Test func aStartTurnedAwayTwiceFailsInsteadOfWaiting() async throws {
    let trial = try Trial()
    defer { try? FileManager.default.removeItem(at: trial.directory) }
    let spawned = Spawned()
    spawned.configure = { $0.idleOnStart = true }
    let sessions = try linked(trial, spawned)
    try await perform(sessions, ["type": "wake"])
    _ = try await until(sessions) { $0.codex == .ready }
    let picked = try await perform(sessions, ["type": "chooseFolder"])
    try await perform(sessions, ["type": "send", "folderId": try #require(picked.folders.first?.id), "text": "Task"])
    _ = try await until(sessions) { $0.threads.first?.status == .failed }
    #expect(spawned.count == 2, "a start turned away by an idle exit is retried once, not more")
    #expect(spawned[1].calls("turn.start").count == 1)
    #expect(await sessions.close())
}

@Test func aHelperWhoseHelloFailsIsEndedAndKeptUntilItsExitIsConfirmed() async throws {
    let trial = try Trial()
    defer { try? FileManager.default.removeItem(at: trial.directory) }
    let spawned = Spawned()
    spawned.configure = {
        $0.helloError = "invalid"
        $0.terminates = false
    }
    let sessions = try linked(trial, spawned)
    try await perform(sessions, ["type": "wake"])
    #expect(spawned.count == 1)
    #expect(spawned[0].terminations > 0, "a helper whose hello fails is ended")
    try await perform(sessions, ["type": "wake"])
    #expect(spawned.count == 1, "no second helper while the first may still run")
    #expect(await sessions.close() == false)
    spawned[0].terminates = true
    #expect(await sessions.close())
    #expect(await sessions.snapshot.codex == .unavailable)
}

@Test func twoConnectsNeverOverlapAndALaterOneAsksTheHelperAgain() async throws {
    let trial = try Trial()
    defer { try? FileManager.default.removeItem(at: trial.directory) }
    let fake = FakeHelper()
    fake.auth = ["state": "signedOut"]
    fake.holdConnect = true
    let helper = CodeHelper(channel: fake)
    let hello = try await helper.start()
    let opened = Opened()
    let sessions = try CodeSessions(directory: trial.directory, account: trial.account, helper: helper, hello: hello,
                                    pick: { trial.project }, confirm: { _ in true }, open: { await opened.add($0) })
    let revision = await sessions.snapshot.revision
    let first = Task { try await sessions.perform(request(["type": "connect"], revision: revision)) }
    let deadline = ContinuousClock.now + .seconds(8)
    while fake.calls("auth.connect").isEmpty, ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(5)) }
    await #expect(throws: CodeError.stale) {
        try await sessions.perform(request(["type": "connect"], revision: revision))
    }
    #expect(fake.calls("auth.connect").count == 1, "no second sign-in starts while one is on its way")
    fake.answerConnect()
    _ = try await first.value
    fake.holdConnect = false
    fake.signInURL = "https://auth.openai.com/oauth/authorize?client_id=remy&state=second"
    try await perform(sessions, ["type": "connect"])
    #expect(fake.calls("auth.connect").count == 2, "the helper decides: it joins a live flow or starts a fresh one")
    #expect(await opened.urls.map(\.query) == ["client_id=remy", "client_id=remy&state=second"])
    #expect(await sessions.close())
}

@Test func connectingAgainAfterFinishingInTheBrowserOpensNothingAndIsNoError() async throws {
    let trial = try Trial()
    defer { try? FileManager.default.removeItem(at: trial.directory) }
    let fake = FakeHelper()
    fake.auth = ["state": "signedOut"]
    let helper = CodeHelper(channel: fake)
    let hello = try await helper.start()
    let opened = Opened()
    let sessions = try CodeSessions(directory: trial.directory, account: trial.account, helper: helper, hello: hello,
                                    pick: { trial.project }, confirm: { _ in true }, open: { await opened.add($0) })
    fake.connectError = "stale"
    try await perform(sessions, ["type": "connect"])
    fake.connectError = "unavailable"
    await #expect(throws: CodeError.unavailable) { try await perform(sessions, ["type": "connect"]) }

    fake.connectError = nil
    fake.holdConnect = true
    let revision = await sessions.snapshot.revision
    let late = Task { try await sessions.perform(request(["type": "connect"], revision: revision)) }
    let deadline = ContinuousClock.now + .seconds(8)
    while fake.calls("auth.connect").count < 3, ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(5)) }
    fake.event("auth", ["state": "connected"])
    while await sessions.snapshot.codex != .ready, ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(5)) }
    fake.answerConnect()
    #expect(try await late.value.codex == .ready)
    #expect(await opened.urls.isEmpty, "he is already signed in, so the late page stays closed")
    #expect(await sessions.close())
}

@Test func codexReadsStartingWhileItsHelperStartsAndUnavailableIfTheStartFails() async throws {
    let trial = try Trial()
    defer { try? FileManager.default.removeItem(at: trial.directory) }
    let spawned = Spawned()
    spawned.configure = { $0.holdHello = true }
    let sessions = try linked(trial, spawned)
    let waking = Task { try await perform(sessions, ["type": "wake"]) }
    while spawned.count == 0 || spawned[0].calls("hello").isEmpty { try await Task.sleep(for: .milliseconds(10)) }
    #expect(await sessions.snapshot.codex == .starting, "the helper is on its way")
    spawned[0].answerHello()
    _ = try await waking.value
    _ = try await until(sessions) { $0.codex == .ready }
    #expect(await sessions.close())

    let failing = try Trial()
    defer { try? FileManager.default.removeItem(at: failing.directory) }
    let refused = Spawned()
    refused.configure = { $0.helloError = "invalid" }
    let broken = try linked(failing, refused)
    let after = try await perform(broken, ["type": "wake"])
    #expect(after.codex == .unavailable, "a start that fails never leaves Codex starting")

    let unbundled = try CodeSessions(directory: failing.directory, account: UUID(), codex: .unavailable,
                                     pick: { failing.project }, confirm: { _ in true },
                                     makeRunner: { throw CodeError.unavailable }, createWorkspace: { _, _ in throw CodeError.unavailable })
    let revision = await unbundled.snapshot.revision
    #expect(try await perform(unbundled, ["type": "wake"]).codex == .unavailable)
    #expect(await unbundled.snapshot.revision == revision, "with no helper to start, nothing reads starting")
}

@Test func aWakeOnAnOpenHelperThatReadsUnavailableNeverLeavesCodexStarting() async throws {
    let trial = try Trial()
    defer { try? FileManager.default.removeItem(at: trial.directory) }
    let spawned = Spawned()
    spawned.configure = { $0.auth = ["state": "unavailable"] }
    let sessions = try linked(trial, spawned)
    try await perform(sessions, ["type": "wake"])
    _ = try await until(sessions) { $0.codex == .unavailable && spawned.count == 1 }
    try await perform(sessions, ["type": "wake"])
    #expect(spawned.count == 1, "the open helper is reused")
    #expect(try await until(sessions) { $0.codex != .starting }.codex == .unavailable,
            "the helper already said Codex is unavailable")
    #expect(await sessions.close())

    let turned = try Trial()
    defer { try? FileManager.default.removeItem(at: turned.directory) }
    let unsupported = Spawned()
    let refused = try linked(turned, unsupported)
    try await perform(refused, ["type": "wake"])
    _ = try await until(refused) { $0.codex == .ready }
    unsupported[0].startError = "unsupported"
    let picked = try await perform(refused, ["type": "chooseFolder"])
    try await perform(refused, ["type": "send", "folderId": try #require(picked.folders.first?.id), "text": "Task"])
    _ = try await until(refused) { $0.codex == .unavailable }
    try await perform(refused, ["type": "wake"])
    #expect(unsupported.count == 1)
    #expect(try await until(refused) { $0.codex != .starting }.codex == .ready,
            "a wake on the open helper reads the sign-in it last reported")
    #expect(await refused.close())
}

@Test func aConfirmedCloseSealsTheLinkSoNoLaterWorkStartsAHelper() async throws {
    let spawned = Spawned()
    let link = HelperLink { spawned.make() }
    _ = try await link.helper()
    #expect(await link.shutdown())
    #expect(spawned[0].calls("shutdown").count == 1, "the running helper confirmed its own shutdown")
    await #expect(throws: HelperFailure.transport) { _ = try await link.helper() }
    #expect(spawned.count == 1, "a confirmed close permits no later launch")

    let idled = Spawned()
    let idle = HelperLink { idled.make() }
    _ = try await idle.helper()
    idled[0].exitIdle()
    try await Task.sleep(for: .milliseconds(100))
    #expect(await idle.shutdown())
    await #expect(throws: HelperFailure.transport) { _ = try await idle.helper() }
    #expect(idled.count == 1, "work that wanted the idle helper back gets no replacement after close")
}

@Test(arguments: [true, false])
func workWaitingOnTheOldHelpersEndStartsNoHelperOnceCloseBegins(gone: Bool) async throws {
    let spawned = Spawned()
    let link = HelperLink { spawned.make() }
    _ = try await link.helper()
    spawned[0].holdTerminate = true
    spawned[0].terminates = gone
    spawned[0].hangUp()
    while spawned[0].terminations == 0 { try await Task.sleep(for: .milliseconds(5)) }
    let work = Task { try await link.helper() }
    try await Task.sleep(for: .milliseconds(50))
    let closing = Task { await link.shutdown() }
    try await Task.sleep(for: .milliseconds(50))
    spawned[0].holdTerminate = false
    await #expect(throws: HelperFailure.transport) { _ = try await work.value }
    #expect(await closing.value == gone, "close confirms only the old helper's own exit")
    #expect(spawned.count == 1, "work that waited on the old helper's end starts no replacement after close")
    spawned[0].terminates = true
    #expect(await link.shutdown())
    await #expect(throws: HelperFailure.transport) { _ = try await link.helper() }
    #expect(spawned.count == 1)
}

private final class Noted: @unchecked Sendable {
    private let lock = NSLock()
    private var all: [CodeEvent] = []
    var events: [CodeEvent] { lock.withLock { all } }
    var lines: [String] { events.map(\.line) }
    func add(_ event: CodeEvent) { lock.withLock { all.append(event) } }
}

@Test func codeNotesItsHelperSignInRefusalsAndTasksWithoutPrivateDetails() async throws {
    let trial = try Trial()
    defer { try? FileManager.default.removeItem(at: trial.directory) }
    let noted = Noted()
    let fakes = [FakeHelper(), FakeHelper()]
    fakes[0].auth = ["state": "signedOut"]
    let next = Counter()
    let link = HelperLink(log: noted.add) {
        guard next.value < fakes.count else { throw HelperFailure.transport }
        return CodeHelper(channel: fakes[next.take()], log: noted.add)
    }
    let sessions = try CodeSessions(
        directory: trial.directory, account: trial.account, codex: .unavailable, pick: { trial.project }, confirm: { _ in true },
        makeRunner: { HelperTurn { try await link.helper() } }, createWorkspace: { try Workspace.create(for: $0, in: $1) },
        finish: { await link.shutdown() }, signIn: { try await link.helper().connect() },
        auth: link.authUpdates, wake: { try? await link.helper().auth }, log: noted.add)
    try await perform(sessions, ["type": "wake"])
    _ = try await until(sessions) { $0.codex == .signedOut }
    await #expect(throws: CodeError.unavailable) { try await perform(sessions, ["type": "send", "folderId": "none", "text": "private words"]) }
    fakes[0].signInURL = "https://example.com/phish"
    await #expect(throws: CodeError.unavailable) { try await perform(sessions, ["type": "connect"]) }
    fakes[0].signInURL = "https://auth.openai.com/oauth/authorize?client_id=remy"
    try await perform(sessions, ["type": "connect"])
    fakes[0].event("auth", ["state": "connected", "account": "person@example.invalid"])
    _ = try await until(sessions) { $0.codex == .ready }
    var signedIn = sessions.signedIn.makeAsyncIterator()
    #expect(await signedIn.next() != nil, "a sign-in started here is told apart, so Remy can come forward")
    let picked = try await perform(sessions, ["type": "chooseFolder"])
    try await perform(sessions, ["type": "send", "folderId": try #require(picked.folders.first?.id), "text": "private words"])
    _ = try await until(sessions) { $0.threads.first?.status == .running }
    fakes[0].event("turn.finished", ["turnId": "turn-1", "outcome": "limitReached"])
    _ = try await until(sessions) { $0.threads.first?.status == .failed }
    fakes[0].exitIdle()
    for _ in 0..<400 where !noted.lines.contains(where: { $0.hasPrefix("helper exited") }) { try await Task.sleep(for: .milliseconds(10)) }
    _ = try await link.helper()
    fakes[1].hangUp()
    for _ in 0..<400 where noted.lines.filter({ $0.hasPrefix("helper exited") }).count < 2 { try await Task.sleep(for: .milliseconds(10)) }
    await #expect(throws: HelperFailure.transport) { _ = try await link.helper() }
    #expect(await sessions.close())
    let plain = noted.lines.map { $0.replacing(/after [0-9]+\.[0-9] s/, with: "after N s") }
    for line in ["helper started: version 0.1.0, sign-in signedOut, after N s", "sign-in is signedOut", "refused send: unavailable",
                 "sign-in did not start: protocolError", "sign-in page opened", "sign-in is connected", "task ended: limitReached",
                 "helper exited: idle, status unknown, confirmed, after N s",
                 "helper exited: unexpected, status unknown, confirmed, after N s", "helper did not start: spawn"] {
        #expect(plain.contains(line), "no “\(line)” in \(plain)")
    }
    for secret in ["private words", "example", "openai", trial.directory.path, "/"] {
        #expect(!noted.lines.contains { $0.contains(secret) }, "\(secret) was noted")
    }
}

@Test func aHelperCodeThatIsNoCodeIsNotNoted() {
    #expect(CodeEvent.helperFailed(reason: "at shop/cart.ts").line == "helper did not start: other")
    #expect(CodeEvent.refused(command: "send", reason: "authRequired").line == "refused send: authRequired")
}

private final class Counter: @unchecked Sendable {
    private let lock = NSLock()
    private var count = 0
    var value: Int { lock.withLock { count } }
    func take() -> Int {
        lock.withLock {
            count += 1
            return count - 1
        }
    }
}
