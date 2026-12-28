import Foundation
import Testing
@testable import RemyCode

@Test func everythingComesBackAfterAnAppRestart() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let first = try trial.sessions()
    let folder = try await trial.ready(first)
    let done = try await trial.start(first, folder, "Fix the synthetic cart")
    trial.world.say(done.thread, "assistant", "Fixed it")
    trial.world.helper.finish(done.thread)
    try await first.until { $0.thread(done.id)?.status == .completed }
    let cut = try await trial.start(first, folder, "Synthetic refactor")
    trial.world.interruptAll()
    #expect(await first.close())

    let saved = try String(contentsOf: trial.directory.appending(path: trial.account.uuidString).appending(path: "harness.json"), encoding: .utf8)
    #expect(!saved.lowercased().contains("synthetic"), "titles and prompts stay with the helper")
    let again = try trial.sessions()
    let before = await again.snapshot
    #expect(before.folders.map(\.id) == [folder] && Set(before.threads.map(\.id)) == [done.id, cut.id])
    #expect(before.thread(cut.id)?.status == .starting, "what became of it isn’t known yet")
    #expect(before.working.isEmpty, "nothing is claimed to run before the helper says so")
    try await again.run(["type": "wake"])
    let state = await again.snapshot
    #expect(state.codex == .ready && state.codexAccount == "Plus" && state.models?.first?.id == "gpt-5.5" && state.github.login == "sam")
    #expect(state.threads.map(\.id) == [done.id, cut.id], "the same tasks under the same ids, once each")
    #expect(state.threads.map(\.title) == ["Fix the synthetic cart", "Synthetic refactor"])
    #expect(state.threads.map(\.status) == [.completed, .interrupted])
    try await again.run(["type": "open", "threadId": done.id])
    #expect(await again.snapshot.thread(done.id)?.steps.map(\.text) == ["Fix the synthetic cart", "Fixed it"])
    try await again.run(["type": "send", "folderId": folder, "threadId": done.id, "text": "And docs"])
    try await again.until { $0.thread(done.id)?.status == .running }
    let resumed = try #require(trial.world.calls("turn.start").last)
    #expect(resumed["threadId"] as? String == done.thread && resumed["workspace"] == nil)
    #expect(await again.close())
}

@Test func aHelperThatDiesMidTaskComesBackWithoutLosingOrDoublingATask() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let sessions = try trial.sessions()
    let folder = try await trial.ready(sessions)
    let cut = try await trial.start(sessions, folder, "Fix the cart")
    let kept = try await trial.start(sessions, folder, "Add a test")
    trial.world.say(cut.thread, "assistant", "Halfway")
    trial.world.helper.crash()
    // T3 picked one of them up again on its own.
    trial.world.record(kept.thread, ["status": "running", "turnId": "resumed"])
    try await sessions.until { $0.thread(cut.id)?.status == .interrupted && $0.thread(kept.id)?.turnId == "resumed" }
    #expect(await sessions.snapshot.threads.map(\.id) == [cut.id, kept.id])
    #expect(await sessions.snapshot.thread(cut.id)?.error?.contains("Send a message to continue") == true)
    try await sessions.until { $0.thread(cut.id)?.steps.last?.text == "Halfway" }
    trial.world.helper.event("turn.delta", ["turnId": "resumed", "text": "Going on"])
    try await sessions.until { $0.thread(kept.id)?.steps.last?.text == "Going on" }
    #expect(trial.world.spawned.count == 2 && trial.world.calls("turn.start").count == 2, "no task was started again")
    #expect(await sessions.close())
}

@Test(arguments: [true, false])
func aStartWhoseReplyWasLostIsRepeatedOnceUnderTheSameCommand(happened: Bool) async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let sessions = try trial.sessions()
    let folder = try await trial.ready(sessions)
    trial.world.helper.on("turn.start") { [world = trial.world] helper, _, params in
        if happened {
            let reply: Fields = ["turnId": "turn-x", "threadId": "t3-x"]
            world.record("t3-x", ["status": "running", "turnId": "turn-x", "title": "Fix the cart"])
            world.remember(params["commandId"] as! String, reply)
        }
        helper.crash()
    }
    let id = try #require(try await sessions.run(["type": "send", "folderId": folder, "text": "Fix the cart"]).threads.first?.id)
    try await eventually { trial.world.calls("turn.start").count == 2 }
    let commands = trial.world.calls("turn.start").compactMap { $0["commandId"] as? String }
    #expect(commands[0] == commands[1])
    try await sessions.until { $0.threads.count == 1 && $0.threads[0].id == id && $0.threads[0].status != .starting }
    try await Task.sleep(for: .milliseconds(100))
    #expect(await sessions.snapshot.threads.map(\.id) == [id], "one task, under the id the page already has")
    #expect(await sessions.lives[id]?.thread != nil)
    #expect(await sessions.close())
}

@Test func aStartThatNeverAnswersEndsUnconfirmedAndLeavesOthersAlone() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let sessions = try trial.sessions(callLimit: .milliseconds(200))
    let folder = try await trial.ready(sessions)
    let other = try await trial.start(sessions, folder, "Add a test")
    trial.world.helper.on("turn.start") { _, _, _ in }
    let id = try #require(try await sessions.run(["type": "send", "folderId": folder, "text": "Silent"]).threads.last?.id)
    try await sessions.until { $0.thread(id)?.status == .failed }
    #expect(await sessions.snapshot.thread(id)?.error == CodeError.unconfirmed.localizedDescription)
    #expect(await sessions.snapshot.thread(other.id)?.status == .running)
    #expect(await sessions.close())
}

@Test func anIdleExitKeepsEverythingAndTheNextNeedStartsAHelper() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let sessions = try trial.sessions()
    let folder = try await trial.ready(sessions)
    let task = try await trial.start(sessions, folder, "Fix the cart")
    trial.world.helper.finish(task.thread)
    try await sessions.until { $0.thread(task.id)?.status == .completed }
    trial.world.helper.exitIdle()
    try await Task.sleep(for: .milliseconds(100))
    #expect(trial.world.spawned.count == 1, "nothing restarts an idle helper by itself")
    #expect(await sessions.snapshot.thread(task.id)?.status == .completed)
    try await sessions.run(["type": "changes", "threadId": task.id])
    #expect(trial.world.spawned.count == 2)
    #expect(trial.world.calls("project.open").count == 2, "each new helper is told the saved projects")
    #expect(await sessions.close())
}

@Test func aHelperThatKeepsDyingStopsBeingRestarted() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let broken = Broken()
    let sessions = try trial.sessions { helper in
        if broken.on { helper.on("thread.list") { helper, _, _ in helper.crash() } }
    }
    let folder = try await trial.ready(sessions)
    let task = try await trial.start(sessions, folder, "Fix the cart")
    broken.on = true
    trial.world.helper.crash()
    try await sessions.until { $0.thread(task.id)?.status == .interrupted }
    try await Task.sleep(for: .milliseconds(200))
    #expect(trial.world.spawned.count <= 4)
    #expect(await sessions.snapshot.threads.map(\.id) == [task.id])
    #expect(await sessions.close())
}

private final class Broken: @unchecked Sendable {
    private let lock = NSLock()
    private var value = false
    var on: Bool {
        get { lock.withLock { value } }
        set { lock.withLock { value = newValue } }
    }
}

@Test func aHelperWithoutTheHarnessSaysSo() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let sessions = try trial.sessions { $0.features = [] }
    await #expect(throws: CodeRefusal.self) { try await trial.ready(sessions) }
    #expect(trial.world.calls("project.open").isEmpty)
    #expect(await sessions.close())
}

// MARK: projects

@Test func aProjectIsItsRepositoryWhateverBranchOrFolderItWasChosenBy() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let inside = try trial.folder("shop/src")
    trial.world.add(project: inside.path, id: "p1", root: trial.project.path)
    let sessions = try trial.sessions()
    let folder = try await trial.ready(sessions)
    trial.world.add(project: trial.project.path, id: "p1", branch: "feature")
    try await sessions.run(["type": "wake"])
    #expect(await sessions.snapshot.folders.map(\.branch) == ["feature"])
    #expect(try await trial.ready(sessions) == folder)
    #expect(await sessions.snapshot.folders.count == 1)
    #expect(await sessions.close())
    let other = try trial.sessions(pick: inside)
    #expect(try await other.run(["type": "chooseFolder"]).folders.map(\.id) == [folder], "a folder inside it is the same project")
    trial.world.add(project: trial.project.path, id: "p1", branch: nil)
    try await other.run(["type": "wake"])
    #expect(await other.snapshot.folders.first?.branch == "abcdef01", "a detached checkout still opens")
    #expect(await other.close())
}

@Test func aFolderThatCannotOpenStaysWithItsReasonAndOffersWhatItHolds() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let holder = try trial.folder("code")
    trial.world.refuse(holder.path, ["reason": "notRepository", "detail": "This folder isn’t a Git project.", "repositories": [trial.project.path]])
    let sessions = try trial.sessions(pick: holder)
    let refused = try #require(try await sessions.run(["type": "chooseFolder"]).folders.first)
    #expect(refused.problem == .init(reason: "notRepository", detail: "This folder isn’t a Git project.", repositories: [trial.project.path]))
    await #expect(throws: CodeRefusal("This folder isn’t a Git project.")) { try await sessions.run(["type": "send", "folderId": refused.id, "text": "x"]) }
    await #expect(throws: CodeError.stale) { try await sessions.run(["type": "openRepository", "folderId": refused.id, "path": "/etc"]) }
    #expect(trial.world.calls("project.open").allSatisfy { $0["path"] as? String == holder.path }, "a path the helper didn't name is never opened")
    try await sessions.run(["type": "openRepository", "folderId": refused.id, "path": trial.project.path])
    #expect(await sessions.snapshot.folders.map(\.name) == ["shop"])
    #expect(await sessions.close())
}

@Test func setupCommandsBranchesAndTakingAProjectOffTheListAndBack() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let sessions = try trial.sessions()
    let folder = try await trial.ready(sessions)
    #expect(await sessions.snapshot.folders.first?.setup?.suggestedTest == "npm test")
    try await sessions.run(["type": "saveSetup", "folderId": folder, "install": "npm ci", "test": "npm test"])
    try await sessions.run(["type": "saveSetup", "folderId": folder, "install": "npm ci"])
    let sent = trial.world.calls("project.setup.set")
    #expect(sent[1]["install"] as? String == "npm ci" && sent[1]["test"] is NSNull, "a command taken out of the form is cleared, so it can't run again")
    try await sessions.run(["type": "branches", "folderId": folder])
    #expect(await sessions.snapshot.folders.first?.branches?.map(\.name) == ["main"])
    let task = try await trial.start(sessions, folder, "Task")
    await #expect(throws: CodeRefusal.self) { try await sessions.run(["type": "removeFolder", "folderId": folder]) }
    trial.world.helper.finish(task.thread)
    try await sessions.until { $0.thread(task.id)?.status == .completed }
    // Its tests would go on with nothing left to show or stop them.
    try await sessions.run(["type": "test", "threadId": task.id, "scope": "all"])
    await #expect(throws: CodeRefusal.self) { try await sessions.run(["type": "removeFolder", "folderId": folder]) }
    await #expect(throws: CodeError.stale) { try await sessions.run(["type": "forget", "threadId": task.id]) }
    #expect(await sessions.snapshot.working == ["Task"] && trial.world.calls("thread.forget").isEmpty)
    #expect(await sessions.stopAll())
    try await sessions.run(["type": "removeFolder", "folderId": folder])
    #expect(await sessions.snapshot.folders.isEmpty)
    #expect(await sessions.snapshot.threads.isEmpty)
    #expect(try await trial.ready(sessions) == folder)
    #expect(await sessions.snapshot.threads.map(\.id) == [task.id])
    #expect(await sessions.close())
}

private func git(_ directory: URL, _ arguments: [String]) throws {
    let git = Process()
    git.executableURL = URL(fileURLWithPath: "/usr/bin/git")
    git.environment = ["HOME": "/dev/null", "GIT_CONFIG_NOSYSTEM": "1", "PATH": "/usr/bin:/bin"]
    git.arguments = ["-C", directory.path, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid"] + arguments
    git.standardOutput = FileHandle.nullDevice
    git.standardError = FileHandle.nullDevice
    try git.run()
    git.waitUntilExit()
    try #require(git.terminationStatus == 0)
}

@Test func oldProjectsAndPrivateCopiesMoveOverReadOnlyAndUntouched() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    try git(trial.project, ["init", "--template=", "-b", "main"])
    try git(trial.project, ["commit", "--allow-empty", "-m", "Baseline"])
    var old = try SessionStore(directory: trial.directory, account: trial.account)
    let main = try ProjectFolder.pick(trial.project)
    let copy = try Workspace.create(for: main, in: old.copies)
    try old.add(main)
    let folder = try #require(old.folders.first?.id)
    try old.save(.init(id: "old-task", folderId: folder, workspace: copy, providerId: "old-thread", status: .completed, turnId: "t"))
    try git(trial.project, ["checkout", "-b", "feature"])
    // Before, the same project on another branch was saved a second time.
    try old.add(try ProjectFolder.pick(trial.project))
    #expect(old.folders.count == 2)
    try git(trial.project, ["checkout", "main"])
    let index = old.copies.deletingLastPathComponent().appending(path: "sessions.json")
    let untouched = try Data(contentsOf: index)
    try Data("change\n".utf8).write(to: copy.root.appending(path: "cart.txt"))
    trial.world.say("old-thread", "user", "Old question")

    let sessions = try trial.sessions()
    #expect(await sessions.snapshot.folders.map(\.id) == [folder], "one repository, one project")
    try await sessions.run(["type": "wake"])
    let task = try #require(await sessions.snapshot.thread("old-task"))
    #expect(task.folderId == folder && task.readOnly == true)
    try await sessions.run(["type": "open", "threadId": "old-task"])
    #expect(await sessions.snapshot.thread("old-task")?.steps.map(\.text) == ["Old question"])
    try await sessions.run(["type": "review", "threadId": "old-task"])
    #expect(await sessions.snapshot.thread("old-task")?.diff?.contains("+change") == true)
    for command: Fields in [["type": "send", "folderId": folder, "threadId": "old-task", "text": "More"], ["type": "forget", "threadId": "old-task"],
                            ["type": "message", "threadId": "old-task", "text": "More", "delivery": "queue"], ["type": "removeWorkspace", "threadId": "old-task", "discard": true]] {
        let refused = try request(command, revision: 0, turnId: "t")
        await #expect(throws: CodeRefusal.self) { try await sessions.perform(refused) }
    }
    #expect(try Data(contentsOf: index) == untouched)
    #expect(FileManager.default.fileExists(atPath: copy.root.path))
    #expect(await sessions.close())
}

// MARK: GitHub

@Test func theGitHubTokenOnlyPassesThrough() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let sessions = try trial.sessions()
    let folder = try await trial.ready(sessions)
    let task = try await trial.start(sessions, folder, "Task")
    for _ in 0..<5 { trial.world.helper.event("github.needed", ["host": "github.com", "repository": "acme/shop", "reason": "expiring", "needs": ["workflows"]]) }
    try await eventually { !trial.world.calls("github.token").isEmpty }
    try await Task.sleep(for: .milliseconds(80))
    #expect(trial.github.requests.count == 1 && trial.github.requests[0].needs == [.workflows], "askers meanwhile share one fetch")
    #expect(trial.world.calls("github.token").first?["token"] as? String == FakeGitHub.secret)
    let shown = String(decoding: try await sessions.snapshot.payload(since: nil), as: UTF8.self)
    let token = try trial.github.result.get()
    #expect(!shown.contains(FakeGitHub.secret) && !"\(token) \(String(reflecting: token))".contains(FakeGitHub.secret))
    var dumped = ""
    dump(token, to: &dumped)
    #expect(!dumped.contains(FakeGitHub.secret))
    let files = FileManager.default.enumerator(at: trial.directory, includingPropertiesForKeys: nil)?.allObjects as? [URL] ?? []
    #expect(files.contains { $0.lastPathComponent == "harness.json" })
    for file in files { #expect((try? String(contentsOf: file, encoding: .utf8))?.contains(FakeGitHub.secret) != true) }

    trial.github.sink.yield(.changed(repository: "acme/shop", number: 7, head: "abc"))
    try await eventually { trial.world.calls("github.changed").last?["number"] as? Int == 7 }
    trial.github.sink.yield(.reconnected)
    try await eventually { trial.world.calls("github.changed").count == 3 }
    #expect(trial.world.calls("github.changed").last?["number"] == nil)
    trial.github.sink.yield(.account(GitHubAccount(state: .signedOut)))
    try await eventually { trial.world.calls("github.token").last?["token"] is NSNull }
    #expect(await sessions.snapshot.github.state == .signedOut)
    #expect(await sessions.snapshot.thread(task.id)?.status == .running)
    #expect(await sessions.close())
}

@Test func aTokenForAnotherPlaceOrNoneIsRefusedInPlainWords() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let sessions = try trial.sessions()
    let folder = try await trial.ready(sessions)
    let task = try await trial.start(sessions, folder, "Task")
    trial.world.helper.event("github.needed", ["host": "github.example", "repository": "acme/shop", "reason": "missing"])
    try await eventually { trial.world.calls("github.token").count == 1 }
    #expect(trial.world.calls("github.token")[0]["token"] is NSNull, "a token for github.com never goes to another host")
    trial.github.result = .failure(GitHubTokenRefusal(error: "notInstalled", detail: "Remy can’t reach acme/shop on GitHub yet."))
    await #expect(throws: CodeRefusal("Remy can’t reach acme/shop on GitHub yet.")) { try await sessions.run(["type": "push", "threadId": task.id]) }
    #expect(trial.world.calls("github.token").last?["error"] as? String == "notInstalled")
    #expect(await sessions.snapshot.thread(task.id)?.busy == nil)
    #expect(await sessions.close())
}

@Test func aTokenAskedForBeforeSigningOutNeverStaysAfterIt() async throws {
    for late in [false, true] {
        let trial = try HarnessTrial()
        defer { trial.remove() }
        let sessions = try trial.sessions()
        _ = try await trial.ready(sessions)
        let helper = trial.world.helper
        trial.github.delay = .milliseconds(late ? 0 : 200)
        // Signed out while the Brain is asked, or while the helper is taking the token.
        if late {
            helper.on("github.token") { helper, id, params in
                helper.answer(id, "github.token", params, after: params["token"] is String ? 0.2 : 0)
            }
        }
        helper.event("github.needed", ["host": "github.com", "repository": "acme/shop", "reason": "missing"])
        try await eventually { late ? helper.calls("github.token").count == 1 : trial.github.requests.count == 1 }
        trial.github.sink.yield(.account(GitHubAccount(state: .signedOut)))
        try await eventually { helper.calls("github.token").last?["token"] is NSNull }
        try await Task.sleep(for: .milliseconds(100))
        #expect(helper.calls("github.token").last?["token"] is NSNull, "the helper's last word on it is that there is none")
        if !late { #expect(helper.calls("github.token").allSatisfy { $0["token"] is NSNull }, "it never even sees the token") }
        #expect(await sessions.close())
    }
}

@Test func noMessageStartsATurnWhileChatGPTIsBeingDisconnected() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let sessions = try trial.sessions()
    let folder = try await trial.ready(sessions)
    let task = try await trial.start(sessions, folder, "Task")
    trial.world.helper.finish(task.thread)
    try await sessions.until { $0.thread(task.id)?.status == .completed }
    trial.world.helper.on("auth.disconnect") { _, _, _ in }
    let leaving = Task { _ = try? await sessions.run(["type": "disconnect"]) }
    try await eventually { trial.world.calls("auth.disconnect").count == 1 }
    await #expect(throws: CodeRefusal.self) { try await sessions.run(["type": "message", "threadId": task.id, "text": "More", "delivery": "queue"]) }
    #expect(trial.world.calls("turn.message").isEmpty)
    #expect(await sessions.close())
    leaving.cancel()
}

@Test func olderMessagesLandInTheirOwnTaskWhenAnotherGoesAwayMeanwhile() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let sessions = try trial.sessions()
    let folder = try await trial.ready(sessions)
    let gone = try await trial.start(sessions, folder, "Going away")
    trial.world.helper.finish(gone.thread)
    let task = try await trial.start(sessions, folder, "Long one")
    for n in 0..<150 { trial.world.say(task.thread, "step", "line \(n)") }
    trial.world.helper.finish(task.thread)
    try await sessions.until { $0.threads.allSatisfy { $0.status == .completed } }
    trial.world.helper.on("thread.read") { helper, id, params in helper.answer(id, "thread.read", params, after: 0.1) }
    let reading = Task { try await sessions.run(["type": "older", "threadId": task.id]) }
    try await eventually { trial.world.calls("thread.read").count == 1 }
    try await sessions.run(["type": "forget", "threadId": gone.id])
    let state = try await reading.value
    #expect(state.threads.map(\.id) == [task.id])
    #expect(state.thread(task.id)?.steps.first?.text == "Long one" && state.thread(task.id)?.steps.last?.text == "line 149")
    #expect(await sessions.close())
}

// MARK: turns that overlap

@Test func openingARunningTaskKeepsItsPastAndWhatIsStreaming() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let sessions = try trial.sessions()
    let folder = try await trial.ready(sessions)
    let task = try await trial.start(sessions, folder, "First")
    trial.world.say(task.thread, "assistant", "First done")
    trial.world.helper.finish(task.thread)
    try await sessions.until { $0.thread(task.id)?.status == .completed }
    trial.world.helper.exitIdle()
    let again = try trial.sessions()
    try await again.run(["type": "wake"])
    try await again.run(["type": "open", "threadId": task.id])
    let turn = await again.snapshot.thread(task.id)?.turnId
    try await again.run(["type": "send", "folderId": folder, "threadId": task.id, "text": "Second"], turnId: turn)
    try await again.until { $0.thread(task.id)?.status == .running }
    trial.world.helper.event("turn.delta", ["turnId": trial.world.list[0]["turnId"]!, "text": "Second is going"])
    try await again.until { $0.thread(task.id)?.steps.last?.text == "Second is going" }
    try await again.run(["type": "open", "threadId": task.id])
    #expect(await again.snapshot.thread(task.id)?.steps.map(\.text) == ["First", "First done", "Second", "Second is going"])
    #expect(await again.close())
    #expect(await sessions.close())
}

@Test func aConversationReadBeforeATurnEndedIsReadAgainAfterIt() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let sessions = try trial.sessions()
    let folder = try await trial.ready(sessions)
    let first = try await trial.start(sessions, folder, "Fix the cart")
    #expect(await sessions.close())
    let again = try trial.sessions()
    try await again.run(["type": "wake"])
    let task = try #require(await again.snapshot.thread(first.id))
    #expect(task.status == .running && !task.loaded)
    // What it had said when it was asked arrives after the turn ended.
    let helper = trial.world.helper, read = Held()
    read.hold(helper, "thread.read")
    let opening = Task { try await again.run(["type": "open", "threadId": first.id]) }
    try await eventually { read.ids.count == 1 }
    let early = trial.world.conversation(first.thread)
    trial.world.say(first.thread, "assistant", "The cart is fixed")
    helper.finish(first.thread)
    try await again.until { $0.thread(first.id)?.status == .completed }
    helper.on("thread.read", nil)
    helper.reply(read.ids[0], ["items": early, "more": false])
    _ = try await opening.value
    #expect(await again.snapshot.thread(first.id)?.steps.map(\.text) == ["Fix the cart", "The cart is fixed"])
    #expect(await again.close())
}

@Test func aLateWordFromAnEndedTurnRevivesNothingAndANewTurnTakesOver() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let sessions = try trial.sessions()
    let folder = try await trial.ready(sessions)
    let task = try await trial.start(sessions, folder, "Task")
    let helper = trial.world.helper
    let first = try #require(trial.world.list[0]["turnId"] as? String)
    helper.finish(task.thread)
    helper.event("turn.thread", ["turnId": first, "threadId": task.thread])
    helper.event("turn.delta", ["turnId": first, "text": "late"])
    helper.event("changes.updated", ["threadId": task.thread, "files": 1, "additions": 1, "deletions": 0])
    try await sessions.until { $0.thread(task.id)?.size != nil }
    #expect(await sessions.snapshot.thread(task.id)?.status == .completed)
    #expect(await sessions.snapshot.thread(task.id)?.steps.map(\.text) == ["Task"])
    // The end of a turn went missing: the next one's work says it is over.
    for turn in ["a", "b"] {
        helper.event("turn.thread", ["turnId": turn, "threadId": task.thread])
        helper.event("turn.step", ["turnId": turn, "text": "Work \(turn)"])
    }
    try await sessions.until { $0.thread(task.id)?.steps.last?.text == "Work b" }
    helper.event("turn.finished", ["turnId": "b", "outcome": "completed"])
    try await sessions.until { $0.thread(task.id)?.status == .completed }
    #expect(await sessions.close())
}

@Test func aHelperThatDiesEachTimeATaskResumesIsNotStartedForever() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let broken = Broken()
    let sessions = try trial.sessions { helper in
        guard broken.on else { return }
        helper.on("thread.list") { [world = trial.world] helper, id, params in
            for record in world.list { world.record(record["threadId"] as! String, ["status": "running"]) }
            helper.answer(id, "thread.list", params)
        }
        helper.on("github.changed") { helper, _, _ in helper.crash() }
    }
    let folder = try await trial.ready(sessions)
    let task = try await trial.start(sessions, folder, "Task")
    broken.on = true
    trial.world.helper.crash()
    try await sessions.until { $0.thread(task.id)?.status == .interrupted }
    try await Task.sleep(for: .milliseconds(300))
    #expect(trial.world.spawned.count == 4, "three tries after the first helper, then it waits for the person")
    #expect(await sessions.close())
}

@Test func interruptedOpeningStaysOutOfDeliveryAfterAListOrAnEvent() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let held: Fields = ["turnId": "q1", "text": "Fix the cart", "uncertain": true]
    trial.world.record("a", ["status": "stopped", "turnId": NSNull(), "queue": [held]])
    let sessions = try trial.sessions()
    _ = try await trial.ready(sessions)
    try await sessions.until { $0.thread("a")?.queue?.first?.uncertain == true }
    trial.world.helper.event("turn.waits", held.merging(["threadId": "a"]) { $1 })
    trial.world.helper.event("turn.waits", ["turnId": "q2", "threadId": "a", "text": "Then docs", "uncertain": true])
    try await sessions.until { $0.thread("a")?.queue?.count == 2 }
    await #expect(throws: CodeRefusal.self) { try await sessions.run(["type": "message", "threadId": "a", "text": "Next", "delivery": "steer"]) }
    try await sessions.run(["type": "unqueue", "threadId": "a", "turnId": "q1"])
    #expect(await sessions.snapshot.thread("a")?.queue?.first?.uncertain == true)
    try await sessions.run(["type": "unqueue", "threadId": "a", "turnId": "q2"])
    #expect(await sessions.snapshot.thread("a")?.queue == nil)
    #expect(trial.world.calls("turn.start").isEmpty && trial.world.calls("turn.message").isEmpty)
    #expect(await sessions.close())
}

@Test func messagesThatWaitedAreThereAfterARestartAndGoOn() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    trial.world.record("a", ["status": "queued", "turnId": "q1", "queue": [["turnId": "q1", "text": "Fix the cart"], ["turnId": "q2", "text": "Then docs"]]])
    trial.world.record("b", ["status": "stopped", "turnId": NSNull(), "queue": [["turnId": "q3", "text": "Later"]]])
    let sessions = try trial.sessions()
    _ = try await trial.ready(sessions)
    try await sessions.until { $0.threads.count == 2 }
    try await sessions.run(["type": "open", "threadId": "a"])
    #expect(await sessions.snapshot.thread("a")?.status == .starting)
    #expect(await sessions.snapshot.thread("a")?.queue?.map(\.text) == ["Fix the cart", "Then docs"])
    #expect(await sessions.snapshot.thread("b")?.status == .interrupted)
    #expect(await sessions.snapshot.thread("b")?.queue?.map(\.text) == ["Later"], "held, and nothing says it runs")

    trial.world.helper.event("turn.thread", ["turnId": "q1", "threadId": "a"])
    try await sessions.until { $0.thread("a")?.status == .running }
    #expect(await sessions.snapshot.thread("a")?.steps.map(\.text) == ["Fix the cart"])
    #expect(await sessions.snapshot.thread("a")?.queue?.map(\.text) == ["Then docs"])
    try await sessions.run(["type": "unqueue", "threadId": "b", "turnId": "q3"])
    #expect(trial.world.calls("turn.unqueue").first?["turnId"] as? String == "q3")
    #expect(await sessions.snapshot.thread("b")?.queue == nil)
    #expect(await sessions.close())
}

@Test func aTaskStillWaitingAfterARestartCanBeStopped() async throws {
    for ending in ["reply", "event"] {
        let trial = try HarnessTrial()
        defer { trial.remove() }
        trial.world.record("a", ["status": "queued", "turnId": "q1", "queue": [["turnId": "q1", "text": "Fix the cart"], ["turnId": "q2", "text": "Then docs"]]])
        let sessions = try trial.sessions()
        _ = try await trial.ready(sessions)
        try await sessions.until { $0.threads.first?.status == .starting }
        if ending == "reply" {
            trial.world.helper.on("turn.stop") { helper, id, _ in helper.reply(id, ["stopped": true]) }
            try await sessions.run(["type": "stop", "threadId": "a"], turnId: "q1")
            #expect(trial.world.calls("turn.stop").first?["turnId"] as? String == "q1")
        } else {
            trial.world.helper.event("turn.finished", ["turnId": "q1", "outcome": "failed"])
            try await sessions.until { $0.threads.first?.status == .failed }
        }
        #expect(await sessions.snapshot.thread("a")?.status == (ending == "reply" ? .interrupted : .failed))
        #expect(await sessions.snapshot.thread("a")?.queue?.map(\.text) == ["Then docs"])
        #expect(await sessions.close())
    }
}

@Test func aQueuedMessageWhoseReplyWasLostIsShownOnce() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let sessions = try trial.sessions()
    let folder = try await trial.ready(sessions)
    let task = try await trial.start(sessions, folder, "Fix the cart")
    // It was taken, and the helper died before saying so.
    trial.world.helper.on("turn.message") { helper, _, params in
        trial.world.remember(params["commandId"] as! String, ["turnId": "q9", "threadId": task.thread])
        trial.world.record(task.thread, ["queue": [["turnId": "q9", "text": "Then docs"]]])
        helper.crash()
    }
    try await sessions.run(["type": "message", "threadId": task.id, "text": "Then docs", "delivery": "queue"])
    #expect(trial.world.spawned.count == 2)
    #expect(await sessions.snapshot.thread(task.id)?.queue?.map(\.text) == ["Then docs"])
    #expect(await sessions.lives[task.id]?.messages.map(\.turn) == ["q9"])
    #expect(await sessions.close())
}

@Test func aTurnThatWaitedWhenItsHelperEndedBeginsAgainUnderTheSameId() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let sessions = try trial.sessions()
    let folder = try await trial.ready(sessions)
    let task = try await trial.start(sessions, folder, "Fix the cart")
    let turn = trial.world.list[0]["turnId"] as! String
    trial.world.helper.event("turn.queued", ["turnId": turn, "position": 1, "why": "memory"])
    try await sessions.until { $0.thread(task.id)?.waitingFor != nil }
    trial.world.helper.event("turn.finished", ["turnId": turn, "outcome": "stopped"])
    try await sessions.until { $0.thread(task.id)?.status == .interrupted }
    trial.world.record(task.thread, ["status": "queued", "queue": [["turnId": turn, "text": "Fix the cart"]]])
    trial.world.helper.exitIdle()
    try await sessions.until { _ in trial.world.helper.calls("hello").count == 1 }
    try await sessions.run(["type": "wake"])
    try await sessions.until { $0.thread(task.id)?.status == .starting }
    trial.world.helper.event("turn.thread", ["turnId": turn, "threadId": task.thread])
    trial.world.helper.event("turn.delta", ["turnId": turn, "text": "On it"])
    try await sessions.until { $0.thread(task.id)?.status == .running && $0.thread(task.id)?.steps.last?.text == "On it" }
    #expect(await sessions.snapshot.thread(task.id)?.queue == nil)
    #expect(await sessions.snapshot.thread(task.id)?.steps.map(\.text) == ["Fix the cart", "On it"], "his message shows once")
    #expect(await sessions.close())
}

@Test func aTaskTheHelperNoLongerHasIsNotShownAfterARestart() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let sessions = try trial.sessions()
    let folder = try await trial.ready(sessions)
    let kept = try await trial.start(sessions, folder, "Fix the cart")
    // It waited for a place, was stopped, and left nothing behind.
    trial.world.helper.on("turn.start") { helper, id, _ in helper.reply(id, ["turnId": "never", "threadId": "gone"]) }
    let state = try await sessions.run(["type": "send", "folderId": folder, "text": "Never"])
    let never = try #require(state.threads.first { $0.id != kept.id }?.id)
    try await eventually { trial.world.calls("turn.start").count == 2 }
    trial.world.helper.event("turn.queued", ["turnId": "never", "position": 1, "why": "limit"])
    try await sessions.until { $0.thread(never)?.waitingFor != nil }
    trial.world.helper.event("turn.finished", ["turnId": "never", "outcome": "stopped"])
    try await sessions.until { $0.thread(never)?.status == .interrupted }
    let made = try #require(await sessions.snapshot.thread(never)?.createdAt)
    #expect((try? Date(made, strategy: Date.ISO8601FormatStyle(includingFractionalSeconds: true))).map { abs($0.timeIntervalSinceNow) < 60 } == true)
    trial.world.helper.on("turn.message") { helper, id, _ in helper.error(id, "stale") }
    try await sessions.run(["type": "message", "threadId": never, "text": "After all", "delivery": "steer"])
    try await sessions.until { $0.thread(never)?.status == .failed }
    #expect(await sessions.snapshot.thread(never)?.error == "This task can’t go on. Start a new one.")
    #expect(await sessions.close())

    let again = try trial.sessions()
    #expect(await again.snapshot.threads.count == 2, "until the helper has told, both may be there")
    try await again.run(["type": "wake"])
    #expect(await again.snapshot.threads.map(\.id) == [kept.id])
    #expect(await again.close())
    #expect(try await trial.sessions().snapshot.threads.map(\.id) == [kept.id], "and it is not saved any more")
}

@Test func aListThatWasCutOffSaysNothingAboutWhatIsNotInIt() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let docs = try trial.folder("docs")
    trial.world.add(project: docs.path, id: "p2")
    let sessions = try trial.sessions()
    let folder = try await trial.ready(sessions)
    let other = try trial.sessions(pick: docs)
    #expect(await sessions.close())
    let second = try #require(try await other.run(["type": "chooseFolder"]).folders.last?.id)
    let oldest = try await trial.start(other, folder, "Oldest"), old = try await trial.start(other, folder, "Old"), recent = try await trial.start(other, folder, "Recent")
    let small = try await trial.start(other, second, "Small")
    trial.world.helper.on("turn.start") { helper, id, _ in helper.reply(id, ["turnId": "never", "threadId": "gone"]) }
    let state = try await other.run(["type": "send", "folderId": second, "text": "Never"])
    let never = try #require(state.threads.last?.id)
    try await eventually { trial.world.calls("turn.start").count == 5 }
    try await other.until { $0.threads.allSatisfy { $0.id == never || $0.status == .running } }

    // The first project has more than one list holds, the second hasn't.
    trial.world.listed = 2
    trial.world.helper.crash()
    try await other.until { $0.thread(small.id)?.status == .interrupted && $0.thread(recent.id)?.status == .interrupted }
    #expect(trial.world.helper.calls("thread.list").compactMap { $0["projectId"] as? String } == ["p1", "p2"])
    #expect(await other.snapshot.thread(old.id)?.status == .interrupted, "its project was asked for its own")
    #expect(await other.snapshot.thread(never)?.status == .interrupted, "its project told of every task it has")
    #expect(await other.snapshot.thread(oldest.id)?.status == .running, "nobody said it stopped")
    #expect(await other.snapshot.working == ["Oldest"])
    try await other.run(["type": "stop", "threadId": oldest.id], turnId: await other.snapshot.thread(oldest.id)?.turnId)
    #expect(await other.snapshot.working.isEmpty)
    #expect(trial.world.helper.calls("turn.stop").isEmpty, "this helper never heard of its turn")
    #expect(trial.world.helper.calls("thread.stop").map { $0["threadId"] as? String } == [oldest.thread])
    #expect(await other.close())

    let again = try trial.sessions()
    try await again.run(["type": "wake"])
    #expect(Set(await again.snapshot.threads.map(\.id)) == [oldest.id, old.id, recent.id, small.id], "only the one that is gone for certain is forgotten")
    #expect(await again.close())
}

@Test func whatANewHelperSaysRightAfterItsListIsNeverLost() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let sessions = try trial.sessions()
    let folder = try await trial.ready(sessions)
    let asks = try await trial.start(sessions, folder, "Publish it"), waits = try await trial.start(sessions, folder, "Second")
    let turn = trial.world.list[0]["turnId"] as! String, queued = trial.world.list[1]["turnId"] as! String
    trial.world.helper.event("turn.finished", ["turnId": queued, "outcome": "stopped"])
    try await sessions.until { $0.thread(waits.id)?.status == .interrupted }
    /// The news overtakes the reply on its way to the tasks.
    @Sendable func overtaking(_ helper: FakeHarness) {
        helper.on("thread.list") { [world = trial.world] helper, id, params in
            helper.event("turn.approval", ["turnId": turn, "approvalId": "c\(world.spawned.count)", "kind": "command", "command": "npm publish", "cwd": "/w"])
            helper.event("turn.thread", ["turnId": queued, "threadId": waits.thread])
            helper.event("turn.delta", ["turnId": queued, "text": "On it"])
            DispatchQueue.global().asyncAfter(deadline: .now() + 0.2) {
                helper.reply(id, ["threads": Array(world.list.reversed()), "more": false])
            }
        }
    }
    func listed() {
        trial.world.record(asks.thread, ["status": "waiting", "turnId": turn])
        trial.world.record(waits.thread, ["status": "queued", "turnId": queued, "queue": [["turnId": queued, "text": "Second"]]])
    }
    #expect(await sessions.close())

    // After the app restarts, and again after the helper dies under it.
    listed()
    let again = try trial.sessions(prepare: overtaking)
    try await again.run(["type": "wake"])
    for helper in 2...3 {
        try await again.until { $0.thread(asks.id)?.approval?.id == "c\(helper)" && $0.thread(waits.id)?.status == .running }
        #expect(await again.snapshot.thread(asks.id)?.status == .waiting)
        guard helper == 2 else { break }
        trial.world.helper.crash()
        listed()
    }
    #expect(await again.close())
}

@Test func anAnswerTheHelperDoesNotTakeLeavesTheQuestionToAnswerAgain() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let sessions = try trial.sessions()
    let folder = try await trial.ready(sessions)
    let task = try await trial.start(sessions, folder, "Fix the cart")
    let turn = trial.world.list[0]["turnId"]!
    let question: Fields = ["id": "name", "header": "Name", "question": "Which?", "options": [Any](), "multiple": false, "freeText": true]
    trial.world.helper.event("turn.approval", ["turnId": turn, "approvalId": "q", "kind": "question", "cwd": "/w", "questions": [question]])
    trial.world.helper.event("turn.approval", ["turnId": turn, "approvalId": "c", "kind": "command", "command": "npm publish", "cwd": "/w"])
    try await sessions.until { $0.thread(task.id)?.questions != nil }
    let shown = try #require(await sessions.snapshot.thread(task.id)?.turnId)
    for id in ["q", "c"] {
        func answer() async throws {
            let command: Fields = id == "q" ? ["type": "answerQuestion", "threadId": task.id, "approvalId": id, "answers": ["name": ["cart"]]]
                : ["type": "answer", "threadId": task.id, "approvalId": id, "allow": true]
            try await sessions.run(command, turnId: shown)
        }
        trial.world.helper.on("turn.answer") { helper, id, _ in helper.reply(id, ["accepted": false]) }
        await #expect(throws: CodeError.self) { try await answer() }
        #expect(await sessions.snapshot.thread(task.id)?.approval?.id == id, "it is still there")
        #expect(await sessions.snapshot.thread(task.id)?.status == .waiting)
        trial.world.helper.on("turn.answer", nil)
        try await answer()
        #expect(await sessions.snapshot.thread(task.id)?.approval?.id != id)
    }
    #expect(await sessions.snapshot.thread(task.id)?.status == .running)
    #expect(await sessions.close())
}
