import Foundation
import Testing
@testable import RemyCode

private actor FixtureRunner: CodexRunning {
    let channel = AsyncStream<CodexEvent>.makeStream()
    var starts: [CodexRequest] = []
    var answers: [String] = []
    var stops = 0

    func start(_ request: CodexRequest) -> AsyncStream<CodexEvent> {
        starts.append(request)
        channel.continuation.yield(.thread(request.threadID ?? "test-provider-id"))
        return channel.stream
    }

    func emit(_ event: CodexEvent) { channel.continuation.yield(event) }

    func answer(id: String, allow: Bool) -> Bool {
        answers.append("\(id):\(allow)")
        return true
    }

    func stop() -> Bool {
        stops += 1
        channel.continuation.finish()
        return true
    }
}

private struct Fixture {
    let directory = try! CanonicalPath.resolve(FileManager.default.temporaryDirectory)
        .appendingPathComponent(UUID().uuidString, isDirectory: true)
    let account = UUID()
    let project: URL

    init() throws {
        project = directory.appendingPathComponent("shop", isDirectory: true)
        try FileManager.default.createDirectory(at: project, withIntermediateDirectories: true)
        try git("init", "--template=", "-b", "main")
        try git("commit", "--allow-empty", "-m", "Baseline")
    }

    func git(_ arguments: String...) throws {
        let git = Process()
        git.executableURL = URL(fileURLWithPath: "/usr/bin/git")
        git.environment = ["HOME": "/dev/null", "GIT_CONFIG_NOSYSTEM": "1", "PATH": "/usr/bin:/bin"]
        git.arguments = ["-C", project.path, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid"] + arguments
        git.standardOutput = FileHandle.nullDevice
        try git.run()
        git.waitUntilExit()
        try #require(git.terminationStatus == 0)
    }

    func make(_ runner: FixtureRunner, owner: UUID? = nil, confirmed: Bool = true) throws -> CodeSessions {
        try CodeSessions(directory: directory, account: owner ?? account, codex: .ready, editingEnabled: true, openInClaude: true,
                         pick: { project }, confirm: { _ in confirmed }, makeRunner: { runner })
    }
}

private func waitFor(_ status: CodeThread.Status, in sessions: CodeSessions) async throws -> CodeSnapshot {
    let deadline = ContinuousClock.now + .seconds(8)
    while ContinuousClock.now < deadline {
        let state = await sessions.snapshot
        if state.threads.first?.status == status { return state }
        if state.threads.first?.status == .failed { break }
        try await Task.sleep(for: .milliseconds(10))
    }
    let state = await sessions.snapshot
    Issue.record("Expected \(status); got \(String(describing: state.threads.first?.status)) \(state.threads.first?.error ?? "")")
    throw CodeError.unconfirmed
}

@Test func oneTurnAtATimeWithScopedDecisionsAndPrivateRecovery() async throws {
    let trial = try Fixture()
    defer { try? FileManager.default.removeItem(at: trial.directory) }
    let runner = FixtureRunner()
    let sessions = try trial.make(runner)
    let picked = try await sessions.perform(request(["type": "chooseFolder"], revision: 0))
    let folder = try #require(picked.folders.first)
    #expect(folder.mode == .ask)
    await #expect(throws: CodeError.unavailable) {
        try await sessions.perform(request(["type": "mode", "folderId": folder.id, "mode": "auto"], revision: picked.revision))
    }
    let command = try request(["type": "send", "text": "Synthetic cart", "folderId": folder.id,
                               "context": "synthetic excerpt"], revision: picked.revision)
    try await sessions.perform(command)
    await #expect(throws: CodeError.stale) { try await sessions.perform(command) }
    let running = try await waitFor(.running, in: sessions)
    let task = try #require(running.threads.first)
    let starts = await runner.starts
    #expect(starts.count == 1)
    #expect(starts.first?.mode == .readOnly)
    #expect(starts.first?.cwd != trial.project)
    #expect(starts.first?.prompt == "Synthetic cart\n\nSelected context:\nsynthetic excerpt")
    for id in ["first", "second"] {
        await runner.emit(.approval(.init(id: id, command: "test", changes: nil, cwd: "/copy", reason: nil)))
    }
    let pending = try await waitFor(.waiting, in: sessions)
    let answer: [String: Any] = ["type": "answer", "threadId": task.id, "approvalId": "first", "allow": false]
    await #expect(throws: CodeError.stale) {
        try await sessions.perform(request(answer, revision: pending.revision, turnId: "another"))
    }
    let deny = try request(answer, revision: pending.revision, turnId: task.turnId)
    try await sessions.perform(deny)
    await #expect(throws: CodeError.stale) { try await sessions.perform(deny) }
    let next = try await waitFor(.waiting, in: sessions)
    #expect(next.threads.first?.approval?.id == "second")
    try await sessions.perform(request(["type": "answer", "threadId": task.id, "approvalId": "second", "allow": true],
                                       revision: next.revision, turnId: task.turnId))
    #expect(await runner.answers == ["first:false", "second:true"])
    await runner.emit(.diff("synthetic patch"))
    await runner.emit(.finished(.crashed))
    let interrupted = try await waitFor(.interrupted, in: sessions)
    #expect(interrupted.threads.first?.diff == "synthetic patch")
    #expect(interrupted.threads.first?.context == nil)
    #expect(await sessions.close())
    let index = trial.directory.appending(path: trial.account.uuidString).appending(path: "sessions.json")
    let saved = try String(contentsOf: index, encoding: .utf8)
    #expect(!saved.lowercased().contains("synthetic"))
    let resumed = FixtureRunner()
    let other = try trial.make(resumed, owner: UUID())
    #expect(await other.snapshot.threads.isEmpty)
    let reopened = try trial.make(resumed)
    #expect(await reopened.snapshot.threads.first?.status == .interrupted)
    #expect(await resumed.starts.isEmpty)
    let copy = try #require(starts.first?.cwd)
    try Data("change\n".utf8).write(to: copy.appending(path: "cart.txt"))
    let reviewed = try await reopened.perform(request(["type": "review", "threadId": task.id], revision: 0))
    #expect(reviewed.threads.first?.diff?.contains("+change") == true)
    #expect(await resumed.starts.isEmpty)
    try await reopened.perform(request(["type": "send", "threadId": task.id, "folderId": folder.id, "text": "Continue"], revision: reviewed.revision))
    let state = try await waitFor(.running, in: reopened)
    #expect(await resumed.starts.first?.cwd == starts.first?.cwd)
    #expect(await resumed.starts.first?.threadID == "test-provider-id")
    #expect(await resumed.starts.first?.prompt == "Continue")
    await #expect(throws: CodeError.stale) {
        try await reopened.perform(request(["type": "stop", "threadId": task.id], revision: state.revision, turnId: task.turnId))
    }
    let stopped = try await reopened.perform(request(["type": "stop", "threadId": task.id],
                                                     revision: state.revision, turnId: state.threads.first?.turnId))
    #expect(stopped.threads.first?.status == .interrupted)
    #expect(await resumed.stops == 1)
    let forgotten = try await reopened.perform(request(["type": "forget", "threadId": task.id], revision: stopped.revision))
    #expect(forgotten.threads.isEmpty)
    #expect(FileManager.default.fileExists(atPath: try #require(starts.first).cwd.path))
}

@Test(.timeLimit(.minutes(1)), arguments: [false, true]) func stopJoinsNewCopyPreparation(close: Bool) async throws {
    let trial = try Fixture()
    defer { try? FileManager.default.removeItem(at: trial.directory) }
    let runner = FixtureRunner()
    let prepared = AsyncStream<CheckedContinuation<Void, Never>>.makeStream()
    let sessions = try CodeSessions(directory: trial.directory, account: trial.account, codex: .ready,
                                    pick: { trial.project }, confirm: { _ in false }, makeRunner: { runner },
                                    createWorkspace: { folder, copies in
        let copy = try Workspace.create(for: folder, in: copies)
        await withCheckedContinuation { prepared.continuation.yield($0) }
        return copy
    })
    let picked = try await sessions.perform(request(["type": "chooseFolder"], revision: 0))
    let id = try #require(picked.folders.first?.id)
    let copies = trial.directory.appending(path: trial.account.uuidString).appending(path: "workspaces")
    let starting = try await sessions.perform(request(["type": "send", "folderId": id, "text": "Test"],
                                                     revision: picked.revision))
    let task = try #require(starting.threads.first)
    let gate = try #require(await prepared.stream.first(where: { _ in true }))
    let stop = Task {
        if close { return await sessions.close() }
        try await sessions.perform(request(["type": "stop", "threadId": task.id],
                                           revision: starting.revision, turnId: task.turnId))
        return true
    }
    let state = await sessions.updates.first { $0.threads.first?.status != .starting }
    #expect(state?.threads.first?.status == .stopping)
    gate.resume()
    #expect(try await stop.value)
    #expect(await sessions.snapshot.threads.first?.status == .interrupted)
    #expect(try FileManager.default.contentsOfDirectory(atPath: copies.path).isEmpty)
    #expect(await runner.starts.isEmpty)
}

@Test(.timeLimit(.minutes(1))) func closeJoinsReviewAndBlocksReuse() async throws {
    let trial = try Fixture()
    defer { try? FileManager.default.removeItem(at: trial.directory) }
    let runner = FixtureRunner()
    let reviewing = AsyncStream<CheckedContinuation<Void, Never>>.makeStream()
    let order = AsyncStream<String>.makeStream()
    let sessions = try CodeSessions(directory: trial.directory, account: trial.account, codex: .ready,
                                   pick: { trial.project }, confirm: { _ in false }, makeRunner: { runner },
                                   createWorkspace: { try Workspace.create(for: $0, in: $1) },
                                   compare: { _ in
        await withCheckedContinuation { reviewing.continuation.yield($0) }
        order.continuation.yield("review finished")
        return "late patch"
    })
    let picked = try await sessions.perform(request(["type": "chooseFolder"], revision: 0))
    let folder = try #require(picked.folders.first?.id)
    try await sessions.perform(request(["type": "send", "folderId": folder, "text": "Review"], revision: picked.revision))
    _ = try await waitFor(.running, in: sessions)
    await runner.emit(.finished(.completed))
    let done = try await waitFor(.completed, in: sessions)
    let id = try #require(done.threads.first?.id)
    let review = Task { try await sessions.perform(request(["type": "review", "threadId": id], revision: done.revision)) }
    let gate = try #require(await reviewing.stream.first(where: { _ in true }))
    await #expect(throws: CodeError.stale) {
        try await sessions.perform(request(["type": "send", "folderId": folder, "threadId": id, "text": "Overlap"],
                                           revision: done.revision))
    }
    let close = Task {
        let stopped = await sessions.close()
        order.continuation.yield("closed")
        return stopped
    }
    while (try? await sessions.perform(request(["type": "refresh"], revision: 0))) != nil { await Task.yield() }
    gate.resume()
    #expect(await close.value)
    await #expect(throws: (any Error).self) { try await review.value }
    #expect(await order.stream.first(where: { _ in true }) == "review finished")
    #expect(await sessions.snapshot.threads.first?.diff == nil)
}

@Test func ambiguousIndexWriteKeepsOwnershipUntilRetry() async throws {
    let trial = try Fixture()
    defer { try? FileManager.default.removeItem(at: trial.directory) }
    let runner = FixtureRunner()
    let sessions = try trial.make(runner)
    let picked = try await sessions.perform(request(["type": "chooseFolder"], revision: 0))
    let folder = try #require(picked.folders.first?.id)
    let storage = trial.directory.appending(path: trial.account.uuidString)
    let index = storage.appending(path: "sessions.json")
    let moved = storage.appending(path: "paused.json")
    try FileManager.default.moveItem(at: index, to: moved)
    try FileManager.default.createDirectory(at: index, withIntermediateDirectories: false)
    try await sessions.perform(request(["type": "send", "folderId": folder, "text": "No index"], revision: picked.revision))
    let failed = await sessions.updates.first(where: { $0.threads.first?.error != nil })
    #expect(failed?.threads.first?.status == .stopping)
    #expect(await runner.starts.isEmpty)
    #expect(await !sessions.close())
    let copies = storage.appending(path: "workspaces")
    #expect(try FileManager.default.contentsOfDirectory(atPath: copies.path).count == 1)
    try FileManager.default.removeItem(at: index)
    try FileManager.default.moveItem(at: moved, to: index)
    #expect(await sessions.close())
    let reopened = try trial.make(runner)
    #expect(await reopened.snapshot.threads.first?.status == .interrupted)
    #expect(try FileManager.default.contentsOfDirectory(atPath: copies.path).count == 1)
}

@Test func unadoptedCopyCleanupRejectsDirectoryReplacement() throws {
    let trial = try Fixture()
    defer { try? FileManager.default.removeItem(at: trial.directory) }
    let copy = try Workspace.create(for: ProjectFolder.pick(trial.project), in: trial.directory)
    let moved = copy.root.appendingPathExtension("moved")
    try FileManager.default.moveItem(at: copy.root, to: moved)
    try FileManager.default.copyItem(at: moved, to: copy.root)
    #expect(throws: (any Error).self) { try copy.discardUnadopted(in: trial.directory) }
    #expect(FileManager.default.fileExists(atPath: copy.root.path))
}

@Test func failedResumeDoesNotStrandLocalReview() async throws {
    let trial = try Fixture()
    defer { try? FileManager.default.removeItem(at: trial.directory) }
    let runner = FixtureRunner()
    let sessions = try trial.make(runner)
    let picked = try await sessions.perform(request(["type": "chooseFolder"], revision: 0))
    let id = try #require(picked.folders.first?.id)
    try await sessions.perform(request(["type": "send", "folderId": id, "text": "Test"], revision: picked.revision))
    let running = try await waitFor(.running, in: sessions)
    let task = try #require(running.threads.first)
    let copy = try #require(await runner.starts.first?.cwd)
    try Data("change\n".utf8).write(to: copy.appending(path: "cart.txt"))
    await runner.emit(.finished(.completed))
    let completed = try await waitFor(.completed, in: sessions)
    let moved = trial.project.appendingPathExtension("moved")
    try FileManager.default.moveItem(at: trial.project, to: moved)
    try await sessions.perform(request(["type": "send", "folderId": id, "threadId": task.id, "text": "Continue"],
                                       revision: completed.revision))
    let failed = try await waitFor(.failed, in: sessions)
    try FileManager.default.moveItem(at: moved, to: trial.project)
    let reviewed = try await sessions.perform(request(["type": "review", "threadId": task.id], revision: failed.revision))
    #expect(reviewed.threads.first?.diff?.contains("+change") == true)
    #expect(await runner.starts.count == 1)
    #expect(await sessions.close())
}

@Test(arguments: [false, true]) func unresolvedOwnershipSurvivesReopen(stopUnconfirmed: Bool) async throws {
    let trial = try Fixture()
    defer { try? FileManager.default.removeItem(at: trial.directory) }
    let runner = FixtureRunner()
    let original = try trial.make(runner)
    let picked = try await original.perform(request(["type": "chooseFolder"], revision: 0))
    let folder = try #require(picked.folders.first)
    try await original.perform(request(["type": "send", "folderId": folder.id, "text": "Test"], revision: picked.revision))
    let running = try await waitFor(.running, in: original)
    let task = try #require(running.threads.first)
    if stopUnconfirmed {
        await runner.emit(.finished(.stopUnconfirmed))
        _ = try await waitFor(.stopping, in: original)
    }
    let next = FixtureRunner()
    let reopened = try trial.make(next)
    let recovered = try #require(await reopened.snapshot.threads.first)
    #expect(recovered.status == .interrupted)
    #expect(recovered.error != nil)
    await #expect(throws: CodeError.unconfirmed) {
        try await reopened.perform(request(["type": "send", "threadId": task.id, "folderId": folder.id,
                                            "text": "Continue"], revision: 0))
    }
    await #expect(throws: CodeError.unconfirmed) {
        try await reopened.perform(request(["type": "openTerminal", "threadId": task.id], revision: 0))
    }
    #expect(await next.starts.isEmpty)
    #expect(await reopened.close())
    #expect(await original.close())
}

@Test(.timeLimit(.minutes(1))) func signOutWhileConfirmingCannotAuthorizeAnotherTurn() async throws {
    let trial = try Fixture()
    defer { try? FileManager.default.removeItem(at: trial.directory) }
    let other = try Fixture()
    defer { try? FileManager.default.removeItem(at: other.directory) }
    let confirmation = AsyncStream<Void>.makeStream()
    let release = AsyncStream<Bool>.makeStream()
    let folders = AsyncStream<URL>.makeStream()
    folders.continuation.yield(trial.project)
    folders.continuation.yield(other.project)
    folders.continuation.finish()
    let runners = AsyncStream<FixtureRunner>.makeStream()
    var launched = runners.stream.makeAsyncIterator()
    let sessions = try CodeSessions(directory: trial.directory, account: trial.account, codex: .ready, pick: {
        await folders.stream.first(where: { _ in true })
    }, confirm: { _ in
        confirmation.continuation.yield()
        return await release.stream.first(where: { _ in true }) ?? false
    }, makeRunner: {
        let runner = FixtureRunner()
        runners.continuation.yield(runner)
        return runner
    })
    let first = try await sessions.perform(request(["type": "chooseFolder"], revision: 0))
    let picked = try await sessions.perform(request(["type": "chooseFolder"], revision: first.revision))
    let id = try #require(picked.folders.first?.id)
    let otherId = try #require(picked.folders.last?.id)
    try await sessions.perform(request(["type": "send", "folderId": id, "text": "Test"], revision: picked.revision))
    let runner = try #require(await launched.next())
    let running = try await waitFor(.running, in: sessions)
    let task = try #require(running.threads.first)
    await runner.emit(.approval(.init(id: "request", command: "test", changes: nil, cwd: "/copy", reason: nil)))
    let waiting = try await waitFor(.waiting, in: sessions)
    let answer = try request(["type": "answer", "threadId": task.id, "approvalId": "request", "allow": true],
                             revision: waiting.revision, turnId: task.turnId)
    let response = Task { try await sessions.perform(answer) }
    _ = await confirmation.stream.first(where: { _ in true })
    try await sessions.perform(request(["type": "send", "folderId": otherId, "text": "Second"], revision: waiting.revision))
    let second = try #require(await launched.next())
    await second.emit(.finished(.authenticationRequired))
    _ = await sessions.updates.first(where: { $0.codex == .signedOut })
    release.continuation.yield(true)
    release.continuation.finish()
    await #expect(throws: CodeError.stale) { try await response.value }
    await #expect(throws: CodeError.stale) { try await sessions.perform(answer) }
    #expect(await runner.answers.isEmpty)
    #expect(await sessions.close())
}

@Test func cancelledNativeConsentNeverElevatesOrAnswers() async throws {
    let trial = try Fixture()
    defer { try? FileManager.default.removeItem(at: trial.directory) }
    let runner = FixtureRunner()
    let sessions = try trial.make(runner, confirmed: false)
    let picked = try await sessions.perform(request(["type": "chooseFolder"], revision: 0))
    let id = try #require(picked.folders.first?.id)
    await #expect(throws: CodeError.cancelled) {
        try await sessions.perform(request(["type": "mode", "folderId": id, "mode": "edit"], revision: picked.revision))
    }
    try await sessions.perform(request(["type": "send", "folderId": id, "text": "Test"], revision: picked.revision))
    let running = try await waitFor(.running, in: sessions)
    let task = try #require(running.threads.first)
    await runner.emit(.approval(.init(id: "request", command: "test", changes: nil, cwd: "/copy", reason: nil)))
    let pending = try await waitFor(.waiting, in: sessions)
    await #expect(throws: CodeError.cancelled) {
        try await sessions.perform(request(["type": "answer", "threadId": task.id, "approvalId": "request", "allow": true],
                                           revision: pending.revision, turnId: task.turnId))
    }
    #expect(await runner.answers.isEmpty)
    #expect(await sessions.close())
    #expect(await runner.stops == 1)
    #expect(await sessions.snapshot.threads.first?.approval == nil)
    await #expect(throws: CodeError.unavailable) {
        try await sessions.perform(request(["type": "refresh"], revision: 0))
    }
}

private actor HeldRunner: CodexRunning {
    let channel = AsyncStream<CodexEvent>.makeStream()
    var confirms: [Bool]
    init(confirms: [Bool]) { self.confirms = confirms }

    func start(_ request: CodexRequest) -> AsyncStream<CodexEvent> {
        channel.continuation.yield(.thread("held"))
        return channel.stream
    }

    func answer(id: String, allow: Bool) -> Bool { true }

    func stop() -> Bool {
        let confirmed = confirms.isEmpty || confirms.removeFirst()
        if confirmed { channel.continuation.finish() }
        return confirmed
    }
}

@Test func unconfirmedCloseLeavesStopRetryable() async throws {
    let trial = try Fixture()
    defer { try? FileManager.default.removeItem(at: trial.directory) }
    let runner = HeldRunner(confirms: [false])
    let sessions = try CodeSessions(directory: trial.directory, account: trial.account, codex: .ready,
                                    pick: { trial.project }, confirm: { _ in true }, makeRunner: { runner })
    let picked = try await sessions.perform(request(["type": "chooseFolder"], revision: 0))
    let folder = try #require(picked.folders.first?.id)
    try await sessions.perform(request(["type": "send", "folderId": folder, "text": "Held"], revision: picked.revision))
    let running = try await waitFor(.running, in: sessions)
    let task = try #require(running.threads.first)
    #expect(await !sessions.close())
    let retried = try await sessions.perform(request(["type": "stop", "threadId": task.id], revision: 0, turnId: task.turnId))
    #expect(retried.threads.first?.status == .interrupted)
    #expect(await sessions.close())
}

@Test func unconfirmedCloseKeepsOnlyRefreshAndStop() async throws {
    let trial = try Fixture()
    defer { try? FileManager.default.removeItem(at: trial.directory) }
    let runner = HeldRunner(confirms: [false])
    let sessions = try CodeSessions(directory: trial.directory, account: trial.account, codex: .ready,
                                    pick: { trial.project }, confirm: { _ in true }, makeRunner: { runner })
    let picked = try await sessions.perform(request(["type": "chooseFolder"], revision: 0))
    let folder = try #require(picked.folders.first?.id)
    try await sessions.perform(request(["type": "send", "folderId": folder, "text": "Held"], revision: picked.revision))
    let task = try #require(try await waitFor(.running, in: sessions).threads.first)
    #expect(await !sessions.close())
    let kept = try await sessions.perform(request(["type": "refresh"], revision: 0))
    for command: [String: Any] in [["type": "chooseFolder"], ["type": "send", "folderId": folder, "text": "Again"],
                                   ["type": "mode", "folderId": folder, "mode": "auto"], ["type": "forget", "threadId": task.id]] {
        await #expect(throws: CodeError.unavailable) { try await sessions.perform(request(command, revision: kept.revision)) }
    }
    let stopped = try await sessions.perform(request(["type": "stop", "threadId": task.id], revision: 0, turnId: task.turnId))
    #expect(stopped.threads.first?.status == .interrupted)
    #expect(await sessions.close())
}

private actor Presented {
    var copies: [URL] = []
    func add(_ copy: URL) { copies.append(copy) }
}

@Test func claudeTerminalStaysClosedUnlessOpenInClaudeIsOn() async throws {
    let trial = try Fixture()
    defer { try? FileManager.default.removeItem(at: trial.directory) }
    let runner = FixtureRunner()
    let presented = Presented()
    let sessions = try CodeSessions(directory: trial.directory, account: trial.account, codex: .ready, claude: .ready,
                                    pick: { trial.project }, confirm: { _ in true }, makeRunner: { runner },
                                    present: { await presented.add($0) })
    let picked = try await sessions.perform(request(["type": "chooseFolder"], revision: 0))
    let folder = try #require(picked.folders.first?.id)
    try await sessions.perform(request(["type": "send", "folderId": folder, "text": "Task"], revision: picked.revision))
    let id = try #require(try await waitFor(.running, in: sessions).threads.first?.id)
    await runner.emit(.finished(.completed))
    _ = try await waitFor(.completed, in: sessions)
    await #expect(throws: CodeError.unavailable) {
        try await sessions.perform(request(["type": "openTerminal", "threadId": id], revision: await sessions.snapshot.revision))
    }
    #expect(await presented.copies.isEmpty)
    #expect(await sessions.close())
}

@Test func claudeTerminalOpensOnlyAnIdleVerifiedCopy() async throws {
    let trial = try Fixture()
    defer { try? FileManager.default.removeItem(at: trial.directory) }
    let runner = FixtureRunner()
    let presented = Presented()
    let refuse = Presented()
    let sessions = try CodeSessions(directory: trial.directory, account: trial.account, codex: .ready, claude: .ready,
                                    openInClaude: true, pick: { trial.project }, confirm: { _ in true }, makeRunner: { runner },
                                    present: { copy in
        if await !refuse.copies.isEmpty { throw TerminalRefusal("Stop Claude Code first.") }
        await presented.add(copy)
    })
    #expect(await sessions.snapshot.claude == .ready)
    let picked = try await sessions.perform(request(["type": "chooseFolder"], revision: 0))
    let folder = try #require(picked.folders.first?.id)
    try await sessions.perform(request(["type": "send", "folderId": folder, "text": "Task"], revision: picked.revision))
    let running = try await waitFor(.running, in: sessions)
    let id = try #require(running.threads.first?.id)
    func open(_ thread: String) async throws {
        try await sessions.perform(request(["type": "openTerminal", "threadId": thread], revision: await sessions.snapshot.revision))
    }
    await #expect(throws: CodeError.stale) { try await open(id) }
    await #expect(throws: CodeError.stale) { try await open("missing") }
    await runner.emit(.finished(.completed))
    _ = try await waitFor(.completed, in: sessions)
    try await open(id)
    let copy = try #require(await runner.starts.first?.cwd)
    #expect(await presented.copies == [copy])
    #expect(copy.standardizedFileURL.path != trial.project.standardizedFileURL.path)
    await refuse.add(copy)
    do {
        try await open(id)
        Issue.record("expected a refusal")
    } catch let refusal as TerminalRefusal {
        #expect(refusal.message == "Stop Claude Code first.")
    }
    try FileManager.default.removeItem(at: copy.appending(path: ".git/shallow"))
    await #expect(throws: CodeError.folder) { try await open(id) }
    #expect(await presented.copies == [copy])
    #expect(await sessions.close())
}

private actor TerminalNow {
    var state: EngineState = .ready
    var workspace: URL?
    func set(_ state: EngineState, _ workspace: URL?) {
        self.state = state
        self.workspace = workspace
    }
}

@Test func aThreadOpenInClaudeIsNeitherResumedNorForgottenAndRefreshRereadsTheTerminal() async throws {
    let trial = try Fixture()
    defer { try? FileManager.default.removeItem(at: trial.directory) }
    let runner = FixtureRunner()
    let now = TerminalNow()
    let sessions = try CodeSessions(directory: trial.directory, account: trial.account, codex: .ready, claude: .ready,
                                    openInClaude: true, pick: { trial.project }, confirm: { _ in true }, makeRunner: { runner },
                                    present: { copy in await now.set(.ready, copy) },
                                    terminal: { (await now.state, await now.workspace) })
    let picked = try await sessions.perform(request(["type": "chooseFolder"], revision: 0))
    let folder = try #require(picked.folders.first?.id)
    try await sessions.perform(request(["type": "send", "folderId": folder, "text": "Task"], revision: picked.revision))
    let id = try #require(try await waitFor(.running, in: sessions).threads.first?.id)
    await runner.emit(.finished(.completed))
    _ = try await waitFor(.completed, in: sessions)
    try await sessions.perform(request(["type": "openTerminal", "threadId": id], revision: await sessions.snapshot.revision))
    for command: [String: Any] in [["type": "forget", "threadId": id],
                                   ["type": "send", "folderId": folder, "threadId": id, "text": "Continue"]] {
        do {
            try await sessions.perform(request(command, revision: await sessions.snapshot.revision))
            Issue.record("expected a refusal")
        } catch let refusal as TerminalRefusal {
            #expect(refusal.message == "Quit Claude Code on this thread first.")
        }
    }
    #expect(await runner.starts.count == 1)
    await now.set(.missing, nil)
    let refreshed = try await sessions.perform(request(["type": "refresh"], revision: 0))
    #expect(refreshed.claude == .missing)
    try await sessions.perform(request(["type": "forget", "threadId": id], revision: refreshed.revision))
    #expect(await sessions.snapshot.threads.isEmpty)
    #expect(await sessions.close())
}

@Test func aRefusedFolderOrTaskReachesThePersonWithItsReason() async throws {
    let trial = try Fixture()
    defer { try? FileManager.default.removeItem(at: trial.directory) }
    let sessions = try CodeSessions(directory: trial.directory, account: trial.account, codex: .ready,
                                    pick: { trial.project }, confirm: { _ in true }, makeRunner: { FixtureRunner() })
    try trial.git("switch", "-q", "--detach")
    do {
        try await sessions.perform(request(["type": "chooseFolder"], revision: 0))
        Issue.record("expected a refusal")
    } catch let refusal as FolderRefusal {
        #expect(refusal.reason == .detachedHead)
        #expect(refusal.message.contains("“shop” isn’t on a branch"))
    }
    #expect(await sessions.snapshot.folders.isEmpty)
    try trial.git("switch", "-q", "main")
    let picked = try await sessions.perform(request(["type": "chooseFolder"], revision: 0))
    let folder = try #require(picked.folders.first?.id)
    try trial.git("switch", "-q", "-c", "feature")
    try await sessions.perform(request(["type": "send", "folderId": folder, "text": "Task"], revision: picked.revision))
    let failed = try await waitFor(.failed, in: sessions)
    #expect(failed.threads.first?.error == "“shop” is now on the branch “feature”. Switch it back to “main”, or choose the folder again and start a new task.")
    #expect(await sessions.close())
}

@Test func stopAllStopsEveryTaskWhateverThePageLastSaw() async throws {
    let trial = try Fixture()
    defer { try? FileManager.default.removeItem(at: trial.directory) }
    let runners = [HeldRunner(confirms: []), HeldRunner(confirms: [false])]
    let next = HeldRunners(runners)
    let sessions = try CodeSessions(directory: trial.directory, account: trial.account, codex: .ready,
                                    pick: { trial.project }, confirm: { _ in true }, makeRunner: { next.take() })
    try await sessions.perform(request(["type": "stopAll"], revision: 0))
    let picked = try await sessions.perform(request(["type": "chooseFolder"], revision: 0))
    let folder = try #require(picked.folders.first?.id)
    for text in ["First", "Second"] {
        try await sessions.perform(request(["type": "send", "folderId": folder, "text": text], revision: await sessions.snapshot.revision))
        for _ in 0..<800 where await sessions.snapshot.threads.last?.status != .running { try await Task.sleep(for: .milliseconds(10)) }
    }
    #expect(await sessions.snapshot.threads.map(\.status) == [.running, .running])
    await #expect(throws: CodeError.unconfirmed) { try await sessions.perform(request(["type": "stopAll"], revision: 0)) }
    #expect(await sessions.snapshot.threads.map(\.status) == [.interrupted, .stopping])
    #expect(await sessions.snapshot.threads.last?.error == "Stop not confirmed.")
    let stopped = try await sessions.perform(request(["type": "stopAll"], revision: 0))
    #expect(stopped.threads.map(\.status) == [.interrupted, .interrupted])
    #expect(await sessions.close())
}

private final class HeldRunners: @unchecked Sendable {
    private let lock = NSLock()
    private var runners: [HeldRunner]
    init(_ runners: [HeldRunner]) { self.runners = runners }
    func take() -> HeldRunner { lock.withLock { runners.removeFirst() } }
}
