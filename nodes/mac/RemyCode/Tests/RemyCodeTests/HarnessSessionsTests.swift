import Foundation
import Testing
@testable import RemyCode

@Test func manyTasksRunAtOnceAndOnlyATasksOwnChangeMakesACommandStale() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let sessions = try trial.sessions()
    let folder = try await trial.ready(sessions)
    let first = try await trial.start(sessions, folder, "Fix the cart")
    let second = try await trial.start(sessions, folder, "Add a test")
    let starts = trial.world.calls("turn.start")
    #expect(starts.count == 2 && starts.allSatisfy { $0["cwd"] == nil && ($0["workspace"] as? Fields)?["projectId"] as? String == "p1" })
    #expect(Set(starts.compactMap { $0["commandId"] as? String }).count == 2)
    #expect(starts.first?["mode"] as? String == "workspaceWrite")

    let turn = try #require(await sessions.snapshot.thread(first.id)?.turnId)
    for i in 0..<20 { trial.world.helper.event("turn.delta", ["turnId": trial.world.list[1]["turnId"]!, "text": "\(i) "]) }
    try await sessions.until { $0.thread(second.id)?.steps.last?.text.hasSuffix("19 ") == true }
    await #expect(throws: CodeError.stale) { try await sessions.run(["type": "stop", "threadId": first.id], turnId: "another") }
    try await sessions.run(["type": "stop", "threadId": first.id], turnId: turn)
    let state = await sessions.snapshot
    #expect(state.thread(first.id)?.status == .interrupted)
    #expect(state.thread(second.id)?.status == .running, "stopping one task leaves the others alone")
    #expect(trial.world.calls("thread.stop").map { $0["threadId"] as? String } == [first.thread])
    #expect(await sessions.close())
}

@Test func messagesQueueAndSteerAndAQueuedOneCanBeTakenBack() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let sessions = try trial.sessions()
    let folder = try await trial.ready(sessions)
    let task = try await trial.start(sessions, folder, "Fix the cart")
    try await sessions.run(["type": "message", "threadId": task.id, "text": "Use cents", "delivery": "steer"])
    #expect(await sessions.snapshot.thread(task.id)?.steps.map(\.text) == ["Fix the cart", "Use cents"])
    #expect(await sessions.snapshot.thread(task.id)?.queue == nil)

    try await sessions.run(["type": "message", "threadId": task.id, "text": "Then docs", "delivery": "queue"])
    try await sessions.run(["type": "message", "threadId": task.id, "text": "Then lint", "delivery": "queue"])
    let queue = try #require(await sessions.snapshot.thread(task.id)?.queue)
    #expect(queue.map(\.text) == ["Then docs", "Then lint"])
    try await sessions.run(["type": "unqueue", "threadId": task.id, "turnId": queue[1].turnId])
    #expect(await sessions.snapshot.thread(task.id)?.queue?.map(\.text) == ["Then docs"])
    let next = try #require(await sessions.lives[task.id]?.messages.first?.turn)
    trial.world.helper.event("turn.thread", ["turnId": next, "threadId": task.thread])
    trial.world.helper.finish(task.thread)
    trial.world.helper.event("turn.delta", ["turnId": next, "id": "draft", "text": "Docs"])
    trial.world.helper.event("turn.delta", ["turnId": next, "id": "answer", "text": "Docs"])
    trial.world.helper.event("turn.correction", ["turnId": next, "id": "draft", "text": ""])
    trial.world.helper.event("turn.delta", ["turnId": next, "id": "answer", "text": " done"])
    try await sessions.until { $0.thread(task.id)?.steps.last?.text == "Docs done" }
    let thread = try #require(await sessions.snapshot.thread(task.id))
    #expect(thread.steps.map(\.text) == ["Fix the cart", "Use cents", "Then docs", "Docs done"])
    #expect(thread.queue == nil && thread.status == .running && thread.turnId == queue[0].turnId)
    #expect(await sessions.close())
}

@Test func childrenShowUnderTheirParentStreamAndStopWithIt() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let sessions = try trial.sessions()
    let folder = try await trial.ready(sessions)
    let task = try await trial.start(sessions, folder, "Fix the cart")
    let helper = trial.world.helper
    trial.world.record("child", ["parentThreadId": task.thread, "turnId": "child-turn", "title": "Look around"])
    // The child's first event overtakes the news that there is a child.
    helper.event("turn.thread", ["turnId": "child-turn", "threadId": "child"])
    helper.event("turn.child", ["turnId": "x", "threadId": "child", "parentThreadId": task.thread, "title": "Look around", "status": "queued"])
    try await sessions.until { $0.thread("child")?.status == .running }
    let child = try #require(await sessions.snapshot.thread("child"))
    #expect(child.parentId == task.id && child.folderId == folder && child.title == "Look around" && !child.loaded)
    trial.world.say("child", "user", "Look around")
    try await sessions.run(["type": "open", "threadId": "child"])
    helper.event("turn.delta", ["turnId": "child-turn", "text": "Looking"])
    try await sessions.until { $0.thread("child")?.steps.map(\.text) == ["Look around", "Looking"] }
    try await sessions.run(["type": "stop", "threadId": task.id], turnId: await sessions.snapshot.thread(task.id)?.turnId)
    #expect(await sessions.snapshot.threads.map(\.status) == [.interrupted, .interrupted])
    #expect(await sessions.close())
}

@Test func aStopTheHelperCannotConfirmIsNeverShownAsStopped() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let sessions = try trial.sessions()
    let folder = try await trial.ready(sessions)
    let task = try await trial.start(sessions, folder, "Fix the cart")
    trial.world.helper.on("thread.stop") { helper, id, _ in helper.reply(id, ["stopped": false, "unconfirmed": [task.thread]]) }
    let turn = await sessions.snapshot.thread(task.id)?.turnId
    await #expect(throws: CodeError.unconfirmed) { try await sessions.run(["type": "stop", "threadId": task.id], turnId: turn) }
    #expect(await sessions.snapshot.thread(task.id)?.status == .stopping)
    #expect(await sessions.snapshot.thread(task.id)?.error == "Stop not confirmed.")
    trial.world.helper.on("thread.stop", nil)
    try await sessions.run(["type": "stop", "threadId": task.id], turnId: turn)
    #expect(await sessions.snapshot.thread(task.id)?.status == .interrupted)
    #expect(await sessions.close())
}

@Test func stopDuringASlowStartWaitsForTheTaskAndStopsIt() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let sessions = try trial.sessions { helper in
        helper.on("turn.start") { helper, id, params in helper.answer(id, "turn.start", params, after: 0.3) }
    }
    let folder = try await trial.ready(sessions)
    let state = try await sessions.run(["type": "send", "folderId": folder, "text": "Task"])
    let task = try #require(state.threads.first)
    #expect(task.status == .starting)
    try await sessions.run(["type": "stop", "threadId": task.id], turnId: task.turnId)
    #expect(await sessions.snapshot.threads.map(\.status) == [.interrupted])
    #expect(trial.world.calls("thread.stop").count == 1)
    #expect(await sessions.close())
}

@Test func questionsAreAnsweredAndCommandsLeavingTheSandboxStillNeedTheNativeYes() async throws {
    for allow in [true, false] {
        let trial = try HarnessTrial()
        defer { trial.remove() }
        let sessions = try trial.sessions(allow: allow)
        let folder = try await trial.ready(sessions)
        let task = try await trial.start(sessions, folder, "Fix the cart")
        let turn = trial.world.list[0]["turnId"]!
        let options = [["label": "Euro", "description": ""], ["label": "Dollar", "description": ""]]
        trial.world.helper.event("turn.approval", [
            "turnId": turn, "approvalId": "q", "kind": "question", "cwd": "/w",
            "questions": [["id": "currency", "header": "Currency", "question": "Which?", "options": options, "multiple": false, "freeText": false]],
        ])
        trial.world.helper.event("turn.approval", ["turnId": turn, "approvalId": "c", "kind": "command", "command": "npm publish", "cwd": "/w"])
        try await sessions.until { $0.thread(task.id)?.questions?.count == 1 }
        for answers: [String: [String]] in [["currency": ["Pound"]], ["currency": ["Euro", "Dollar"]], ["other": ["Euro"]]] {
            await #expect(throws: CodeRefusal.self) {
                try await sessions.run(["type": "answerQuestion", "threadId": task.id, "approvalId": "q", "answers": answers])
            }
        }
        #expect(trial.world.calls("turn.answer").isEmpty)
        try await sessions.run(["type": "answerQuestion", "threadId": task.id, "approvalId": "q", "answers": ["currency": ["Euro"]]])
        #expect((trial.world.calls("turn.answer").first?["answers"] as? Fields)?["currency"] as? [String] == ["Euro"])
        let waiting = try #require(await sessions.snapshot.thread(task.id))
        #expect(waiting.status == .waiting && waiting.questions == nil && waiting.approval?.detail.contains("npm publish") == true)
        func answer() async throws { try await sessions.run(["type": "answer", "threadId": task.id, "approvalId": "c", "allow": true], turnId: waiting.turnId) }
        if allow {
            try await answer()
            #expect(trial.world.calls("turn.answer").last?["allow"] as? Bool == true)
            #expect(await sessions.snapshot.thread(task.id)?.status == .running)
        } else {
            await #expect(throws: CodeError.cancelled) { try await answer() }
            #expect(trial.world.calls("turn.answer").count == 1, "without the native yes nothing is sent")
        }
        #expect(await sessions.close())
    }
}

@Test func aQuestionThatCannotBeReadCanOnlyBeDeclined() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let sessions = try trial.sessions()
    let folder = try await trial.ready(sessions)
    let task = try await trial.start(sessions, folder, "Task")
    trial.world.helper.event("turn.approval", ["turnId": trial.world.list[0]["turnId"]!, "approvalId": "q", "kind": "question", "cwd": "/w", "questions": [["id": 3]]])
    try await sessions.until { $0.thread(task.id)?.status == .waiting }
    let turn = await sessions.snapshot.thread(task.id)?.turnId
    await #expect(throws: CodeRefusal.self) { try await sessions.run(["type": "answerQuestion", "threadId": task.id, "approvalId": "q", "answers": ["3": ["x"]]]) }
    await #expect(throws: CodeError.invalid) { try await sessions.run(["type": "answer", "threadId": task.id, "approvalId": "q", "allow": true], turnId: turn) }
    try await sessions.run(["type": "answer", "threadId": task.id, "approvalId": "q", "allow": false], turnId: turn)
    #expect(trial.world.calls("turn.answer").map { $0["allow"] as? Bool } == [false])
    #expect(await sessions.close())
}

@Test func changesDiffsCommitPushPullRequestAndMerge() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let sessions = try trial.sessions()
    let folder = try await trial.ready(sessions)
    let task = try await trial.start(sessions, folder, "Fix the cart")
    trial.world.helper.finish(task.thread)
    try await sessions.until { $0.thread(task.id)?.status == .completed }
    try await sessions.run(["type": "changes", "threadId": task.id])
    #expect(await sessions.snapshot.thread(task.id)?.changes?.files.map(\.path) == ["cart.ts"])
    try await sessions.run(["type": "diff", "threadId": task.id, "path": "cart.ts"])
    try await sessions.run(["type": "diff", "threadId": task.id, "path": "cart.ts", "offset": 6])
    #expect(await sessions.snapshot.thread(task.id)?.diffs?["cart.ts"] == HarnessDiff(diff: "first second", next: nil))
    try await sessions.run(["type": "commit", "threadId": task.id, "message": "Fix cart"])
    #expect(await sessions.snapshot.thread(task.id)?.steps.last?.text.contains("pre-commit") == true)

    try await sessions.run(["type": "push", "threadId": task.id])
    #expect(trial.github.requests.count == 1, "one fetch answers both the helper's request and the refused push")
    let pushes = trial.world.calls("changes.push").compactMap { $0["commandId"] as? String }
    #expect(pushes.count == 2 && pushes[0] != pushes[1], "the refused push did nothing, so the next one is a new command")
    try await sessions.run(["type": "openPullRequest", "threadId": task.id, "title": "Cart", "body": "Fixes it"])
    #expect(await sessions.snapshot.thread(task.id)?.pullRequest?.number == 7)
    await #expect(throws: CodeError.stale) { try await sessions.run(["type": "merge", "threadId": task.id, "expectedHead": "old"]) }
    #expect(trial.world.calls("pr.merge").isEmpty)
    try await sessions.run(["type": "watch", "threadId": task.id, "autoFix": true])
    #expect(await sessions.snapshot.thread(task.id)?.watching == HarnessWatch(autoFix: true))
    trial.world.helper.event("pr.fixing", ["threadId": task.thread, "turnId": "fix-1", "reason": "ci failed"])
    trial.world.helper.event("turn.thread", ["turnId": "fix-1", "threadId": task.thread])
    try await sessions.until { $0.thread(task.id)?.status == .running && $0.thread(task.id)?.fixing?.turnId == "fix-1" }
    trial.world.helper.event("turn.finished", ["turnId": "fix-1", "outcome": "completed"])
    try await sessions.until { $0.thread(task.id)?.status == .completed && $0.thread(task.id)?.fixing == nil }
    try await sessions.run(["type": "merge", "threadId": task.id, "method": "squash", "expectedHead": "abc"])
    let merged = try #require(await sessions.snapshot.thread(task.id))
    #expect(merged.pullRequest?.state == .merged && merged.watching == nil && merged.busy == nil)
    #expect(await sessions.close())
}

@Test func removingATasksFolderKeepsUnmergedWorkUntilDiscarded() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let sessions = try trial.sessions()
    let folder = try await trial.ready(sessions)
    let task = try await trial.start(sessions, folder, "Fix the cart")
    trial.world.helper.finish(task.thread)
    try await sessions.until { $0.thread(task.id)?.status == .completed }
    try await sessions.run(["type": "removeWorkspace", "threadId": task.id])
    #expect(await sessions.snapshot.thread(task.id)?.kept?.reason == .unmerged)
    #expect(await sessions.snapshot.thread(task.id)?.workspaceMissing == nil)
    trial.world.helper.on("thread.forget") { helper, id, _ in helper.error(id, "busy", ["reason": "workspaceKept", "detail": "Remove its folder first."]) }
    await #expect(throws: CodeRefusal("Remove its folder first.")) { try await sessions.run(["type": "forget", "threadId": task.id]) }
    #expect(await sessions.snapshot.thread(task.id) != nil)
    trial.world.helper.on("thread.forget", nil)
    try await sessions.run(["type": "removeWorkspace", "threadId": task.id, "discard": true])
    #expect(await sessions.snapshot.thread(task.id)?.kept == nil)
    #expect(await sessions.snapshot.thread(task.id)?.workspaceMissing == true)
    try await sessions.run(["type": "restoreWorkspace", "threadId": task.id])
    #expect(await sessions.snapshot.thread(task.id)?.workspaceMissing == nil)
    try await sessions.run(["type": "forget", "threadId": task.id])
    #expect(await sessions.snapshot.threads.isEmpty)
    #expect(await sessions.close())
}

@Test func testsStreamTheirOutputEvenBeforeTheirReply() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let sessions = try trial.sessions()
    let folder = try await trial.ready(sessions)
    let task = try await trial.start(sessions, folder, "Fix the cart")
    trial.world.helper.on("checks.run") { helper, id, _ in
        helper.event("checks.output", ["runId": "r1", "text": "1 passed\n"])
        helper.reply(id, ["runId": "r1"])
        helper.event("checks.output", ["runId": "r1", "text": "2 passed\n"])
    }
    try await sessions.run(["type": "test", "threadId": task.id, "scope": "affected"])
    try await sessions.until { $0.thread(task.id)?.tests?.output == "1 passed\n2 passed\n" }
    trial.world.helper.event("checks.finished", ["runId": "r1", "threadId": task.thread, "outcome": "passed", "exitCode": 0, "command": "npm test",
                                                  "ms": 900, "scopeUsed": "all", "why": "No affected tests found."])
    try await sessions.until { $0.thread(task.id)?.tests?.state == .passed }
    #expect(await sessions.snapshot.thread(task.id)?.tests?.why == "No affected tests found.")
    await #expect(throws: CodeError.stale) { try await sessions.run(["type": "stopTest", "threadId": task.id]) }
    #expect(await sessions.close())
}

@Test func terminalOutputStaysOutOfSnapshotsAndFollowsItsHistory() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let sessions = try trial.sessions()
    let folder = try await trial.ready(sessions)
    let task = try await trial.start(sessions, folder, "Fix the cart")
    trial.world.helper.on("terminal.open") { helper, id, _ in
        helper.event("terminal.output", ["terminalId": "t", "data": "hello"])
        helper.reply(id, ["terminalId": "t", "history": "hello", "running": true])
        helper.event("terminal.output", ["terminalId": "t", "data": " world"])
        helper.event("terminal.exited", ["terminalId": "t", "exitCode": 1])
    }
    try await sessions.run(["type": "terminalOpen", "threadId": task.id, "cols": 80, "rows": 24])
    try await sessions.until { $0.thread(task.id)?.terminals == [HarnessTerminal(id: "t", running: true)] || $0.thread(task.id)?.terminals?.first?.running == false }
    try await Task.sleep(for: .milliseconds(50))
    #expect(await sessions.drainTerminals() == [CodeTerminalOutput(terminalId: "t", data: "\u{1b}chello world", exited: true, exitCode: 1)])
    #expect(await sessions.drainTerminals().isEmpty)
    #expect(!String(decoding: try await sessions.snapshot.payload(since: nil), as: UTF8.self).contains("world"))
    try await sessions.run(["type": "terminalWrite", "terminalId": "t", "data": "ls\n"])
    #expect(trial.world.calls("terminal.write").first?["data"] as? String == "ls\n")
    await #expect(throws: CodeError.stale) { try await sessions.run(["type": "terminalWrite", "terminalId": "other", "data": "ls\n"]) }
    #expect(await sessions.close())
}

@Test func onlyRecentlyOpenedConversationsStayInMemoryAndComeBackWhenOpened() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let sessions = try trial.sessions()
    _ = try await trial.ready(sessions)
    for i in 0..<12 {
        trial.world.record("t\(i)", ["status": "completed", "title": "Task \(i)"])
        for n in 0..<150 { trial.world.say("t\(i)", n % 2 == 0 ? "user" : "assistant", "line \(n)") }
    }
    trial.world.helper.exitIdle()
    try await eventually { trial.world.spawned.count == 1 }
    try await sessions.run(["type": "wake"])
    try await sessions.until { $0.threads.count == 12 }
    #expect(await sessions.snapshot.threads.allSatisfy { !$0.loaded && $0.steps.isEmpty })
    for i in 0..<12 { try await sessions.run(["type": "open", "threadId": "t\(i)"]) }
    #expect(Set(await sessions.snapshot.threads.filter(\.loaded).map(\.id)) == Set((4..<12).map { "t\($0)" }))
    try await sessions.run(["type": "older", "threadId": "t11"])
    let thread = try #require(await sessions.snapshot.thread("t11"))
    #expect(thread.steps.map(\.text) == (0..<150).map { "line \($0)" } && !thread.more)
    try await sessions.run(["type": "open", "threadId": "t0"])
    #expect(await sessions.snapshot.thread("t0")?.steps.count == 100)
    #expect(await sessions.close())
}

@Test func stopEverythingEndsEveryTaskAndSaysSoOnlyWhenEachIsConfirmed() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let sessions = try trial.sessions()
    #expect(await sessions.stopAll())
    #expect(trial.world.spawned.isEmpty, "with nothing running no helper is started")
    let folder = try await trial.ready(sessions)
    let first = try await trial.start(sessions, folder, "One"), second = try await trial.start(sessions, folder, "Two")
    #expect(await sessions.snapshot.working == ["One", "Two"])
    trial.world.helper.on("thread.stop") { helper, id, params in
        if params["threadId"] as? String == second.thread { return helper.reply(id, ["stopped": false, "unconfirmed": [second.thread]]) }
        helper.answer(id, "thread.stop", params)
    }
    await #expect(throws: CodeError.unconfirmed) { try await sessions.run(["type": "stopAll"]) }
    #expect(await sessions.snapshot.thread(first.id)?.status == .interrupted)
    #expect(await sessions.snapshot.working == ["Two"])
    trial.world.helper.on("thread.stop", nil)
    try await sessions.run(["type": "stopAll"])
    #expect(await sessions.snapshot.working.isEmpty)
    #expect(await sessions.close())
}

@Test func aSignInFinishedInTheBrowserIsToldOnceAndNoted() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let noted = HarnessNotes()
    let link = HelperLink(log: noted.add) { [world = trial.world] in CodeHelper(channel: world.spawn(), log: noted.add) }
    let sessions = try HarnessSessions(directory: trial.directory, account: trial.account, link: link, pick: { trial.project }, confirm: { _ in true }, log: noted.add)
    let told = Told()
    let listening = Task { for await _ in sessions.signedIn { await told.add() } }
    _ = try await trial.ready(sessions)
    trial.world.helper.event("auth", ["state": "signedOut"])
    try await sessions.until { $0.codex == .signedOut }
    trial.world.helper.event("auth", ["state": "connected", "account": "Plus"])
    try await sessions.until { $0.codex == .ready }
    #expect(await told.count == 0, "nobody was signing in here")
    trial.world.helper.event("auth", ["state": "signedOut"])
    try await sessions.until { $0.codex == .signedOut }
    trial.world.helper.on("auth.connect") { helper, id, _ in helper.reply(id, ["url": "https://auth.openai.com/x"]) }
    try await sessions.run(["type": "connect"])
    trial.world.helper.event("auth", ["state": "connected", "account": "Plus"])
    try await sessions.until { $0.codex == .ready }
    for _ in 0..<400 where await told.count == 0 { try await Task.sleep(for: .milliseconds(5)) }
    #expect(await told.count == 1)
    await #expect(throws: CodeError.stale) { try await sessions.run(["type": "open", "threadId": "none"]) }
    #expect(noted.events.contains(.signInOpened) && noted.events.contains(.refused(command: "open", reason: "stale")))
    #expect(await sessions.close())
    await listening.value
}

private actor Told {
    var count = 0
    func add() { count += 1 }
}
