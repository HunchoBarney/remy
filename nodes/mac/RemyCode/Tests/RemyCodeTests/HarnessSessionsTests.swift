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
    #expect(trial.world.calls("turn.stop").map { $0["turnId"] as? String } == [trial.world.list[0]["turnId"] as? String])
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
    #expect(await sessions.snapshot.threads.map(\.status) == [.interrupted, .running], "only what the helper said ended has ended")
    // This one outlived the turn that started it. It has no Stop and takes no messages of its own.
    let turn = await sessions.snapshot.thread("child")?.turnId
    await #expect(throws: CodeRefusal.self) { try await sessions.run(["type": "stop", "threadId": "child"], turnId: turn) }
    await #expect(throws: CodeRefusal.self) { try await sessions.run(["type": "message", "threadId": "child", "text": "Hi", "delivery": "steer"]) }
    await #expect(throws: CodeRefusal.self) { try await sessions.run(["type": "send", "folderId": folder, "threadId": "child", "text": "Hi"], turnId: turn) }
    #expect(await sessions.snapshot.thread("child")?.status == .running)
    #expect(trial.world.calls("turn.message").isEmpty && trial.world.calls("turn.stop").count == 1)
    #expect(await sessions.stopAll())
    #expect(await sessions.snapshot.threads.map(\.status) == [.interrupted, .interrupted])
    #expect(trial.world.calls("thread.stop").map { $0["threadId"] as? String } == [task.thread], "the helper ends the children with it")
    #expect(await sessions.close())
}

@Test func aStopTheHelperCannotConfirmIsNeverShownAsStopped() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let sessions = try trial.sessions()
    let folder = try await trial.ready(sessions)
    let task = try await trial.start(sessions, folder, "Fix the cart")
    trial.world.helper.on("turn.stop") { helper, id, _ in helper.reply(id, ["stopped": false]) }
    trial.world.helper.on("thread.stop") { helper, id, _ in helper.reply(id, ["stopped": false, "unconfirmed": [task.thread]]) }
    let turn = await sessions.snapshot.thread(task.id)?.turnId
    await #expect(throws: CodeError.unconfirmed) { try await sessions.run(["type": "stop", "threadId": task.id], turnId: turn) }
    #expect(await sessions.snapshot.thread(task.id)?.status == .stopping)
    #expect(await sessions.snapshot.thread(task.id)?.error == "Stop not confirmed.")
    await #expect(throws: CodeError.unconfirmed) { try await sessions.run(["type": "stopAll"]) }
    #expect(await sessions.snapshot.thread(task.id)?.status == .stopping)
    trial.world.helper.on("thread.stop", nil)
    trial.world.helper.on("turn.stop", nil)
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
    try await eventually { trial.world.calls("turn.start").count == 1 }
    try await sessions.run(["type": "stop", "threadId": task.id], turnId: task.turnId)
    #expect(await sessions.snapshot.threads.map(\.status) == [.interrupted])
    #expect(trial.world.calls("turn.stop").count == 1)
    #expect(await sessions.close())
}

@Test func questionsAreAnsweredAndACommandLeavingTheSandboxTakesOneYesInThePage() async throws {
    for allow in [true, false] {
        let trial = try HarnessTrial()
        defer { trial.remove() }
        let sessions = try trial.sessions()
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
        #expect(trial.world.calls("turn.answer").count == 1, "the command waits for its own yes")
        try await sessions.run(["type": "answer", "threadId": task.id, "approvalId": "c", "allow": allow], turnId: waiting.turnId)
        #expect(trial.world.calls("turn.answer").count == 2)
        #expect(trial.world.calls("turn.answer").last?["approvalId"] as? String == "c" && trial.world.calls("turn.answer").last?["allow"] as? Bool == allow)
        #expect(await sessions.snapshot.thread(task.id)?.status == .running)
        await #expect(throws: CodeError.stale) {
            try await sessions.run(["type": "answer", "threadId": task.id, "approvalId": "c", "allow": true], turnId: waiting.turnId)
        }
        #expect(trial.world.calls("turn.answer").count == 2, "one press is one answer")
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
    let url = "https://github.com/acme/shop/pull/7"
    let quiet = try await trial.start(sessions, folder, "No pull request")
    await #expect(throws: CodeError.stale) {
        try await sessions.run(["type": "merge", "threadId": quiet.id, "number": 7, "url": url, "base": "main", "expectedHead": "abc"])
    }
    for (number, url, base, head) in [(7, url, "main", "old"), (7, url, "next", "abc"), (6, url, "main", "abc"), (7, "https://github.com/acme/fork/pull/7", "main", "abc")] {
        await #expect(throws: CodeError.stale) {
            try await sessions.run(["type": "merge", "threadId": task.id, "number": number, "url": url, "base": base, "expectedHead": head])
        }
    }
    #expect(trial.world.calls("pr.merge").isEmpty)
    try await sessions.run(["type": "watch", "threadId": task.id, "autoFix": true])
    #expect(await sessions.snapshot.thread(task.id)?.watching == HarnessWatch(autoFix: true))
    trial.world.helper.event("pr.fixing", ["threadId": task.thread, "turnId": "fix-1", "reason": "ci failed"])
    trial.world.helper.event("turn.thread", ["turnId": "fix-1", "threadId": task.thread])
    try await sessions.until { $0.thread(task.id)?.status == .running && $0.thread(task.id)?.fixing?.turnId == "fix-1" }
    trial.world.helper.event("turn.finished", ["turnId": "fix-1", "outcome": "completed"])
    try await sessions.until { $0.thread(task.id)?.status == .completed && $0.thread(task.id)?.fixing == nil }
    try await sessions.run(["type": "merge", "threadId": task.id, "number": 7, "url": url, "base": "main", "expectedHead": "abc", "method": "squash"])
    let sent = try #require(trial.world.calls("pr.merge").first)
    #expect(sent["number"] as? Int == 7 && sent["url"] as? String == url && sent["base"] as? String == "main" && sent["expectedHead"] as? String == "abc" && sent["method"] as? String == "squash")
    let merged = try #require(await sessions.snapshot.thread(task.id))
    #expect(merged.pullRequest?.state == .merged && merged.watching == nil && merged.busy == nil)
    #expect(await sessions.close())
}

@Test(arguments: [("stale", "headMoved"), ("stale", "baseChanged"), ("invalid", "noPullRequest")])
func aPullRequestThatChangedIsShownAgainInsteadOfMerged(_ code: String, _ reason: String) async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let sessions = try trial.sessions()
    let folder = try await trial.ready(sessions)
    let task = try await trial.start(sessions, folder, "Fix the cart")
    trial.world.helper.on("pr.get") { helper, id, _ in helper.reply(id, ["pullRequest": FakeHarness.pull()]) }
    try await sessions.run(["type": "pullRequest", "threadId": task.id])
    trial.world.helper.on("pr.merge") { helper, id, _ in helper.error(id, code, ["reason": reason, "detail": "The pull request changed."]) }
    trial.world.helper.on("pr.get") { helper, id, _ in helper.reply(id, ["pullRequest": FakeHarness.pull(head: "new")]) }
    await #expect(throws: CodeRefusal("The pull request changed.")) {
        try await sessions.run(["type": "merge", "threadId": task.id, "number": 7, "url": "https://github.com/acme/shop/pull/7", "base": "main", "expectedHead": "abc"])
    }
    #expect(await sessions.snapshot.thread(task.id)?.pullRequest?.headCommit == "new", "what he is asked about next is what it is now")
    #expect(trial.world.calls("pr.merge").count == 1 && trial.world.calls("pr.merge").first?["method"] == nil)
    #expect(await sessions.close())
}

@Test func aNewPullRequestIsWatchedInPlaceOfTheOneBefore() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let sessions = try trial.sessions()
    let folder = try await trial.ready(sessions)
    let task = try await trial.start(sessions, folder, "Fix the cart")
    try await sessions.run(["type": "openPullRequest", "threadId": task.id, "title": "Cart", "body": ""])
    #expect(trial.world.calls("pr.watch").isEmpty, "he didn't ask for it")
    try await sessions.run(["type": "watch", "threadId": task.id, "autoFix": false])
    trial.world.helper.on("pr.open") { helper, id, _ in
        var next = FakeHarness.pull()
        next["number"] = 8
        next["updatedAt"] = "2026-12-22T01:00:00Z"
        next["checks"] = ["state": "failing", "pending": 2, "items": [Any]()]
        helper.reply(id, next)
    }
    try await sessions.run(["type": "openPullRequest", "threadId": task.id, "title": "Cart", "body": ""])
    #expect(trial.world.calls("pr.watch").map { $0["autoFix"] as? Bool } == [false, false])
    let page = try #require(try JSONSerialization.jsonObject(with: await sessions.snapshot.payload(since: nil)) as? Fields)
    let pull = try #require((page["threads"] as? [Fields])?.first?["pullRequest"] as? Fields)
    #expect((pull["checks"] as? Fields)?["pending"] as? Int == 2 && pull["updatedAt"] as? String == "2026-12-22T01:00:00Z")
    try await sessions.run(["type": "comments", "threadId": task.id])
    #expect(trial.world.calls("pr.comments").last?["number"] as? Int == 8)
    #expect(await sessions.close())
}

@Test func commentsBelongToThePullRequestTheyWereReadFor() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let sessions = try trial.sessions()
    let folder = try await trial.ready(sessions)
    let task = try await trial.start(sessions, folder, "Fix the cart")
    let helper = trial.world.helper
    @Sendable func pull(_ number: Int, _ updated: String) -> Fields {
        FakeHarness.pull().merging(["number": number, "url": "https://github.com/acme/shop/pull/\(number)", "updatedAt": updated]) { $1 }
    }
    func comment(_ body: String) -> Fields {
        ["comments": [["id": "c1", "author": "sam", "body": body, "url": "https://github.com/x", "resolved": false, "at": "now"]]]
    }
    func shown() async -> [String]? { await sessions.snapshot.thread(task.id)?.comments?.map(\.body) }
    func updated(_ number: Int, _ at: String) { helper.event("pr.updated", ["threadId": task.thread, "pullRequest": pull(number, at)]) }
    let asked = Held()
    asked.hold(helper, "pr.comments")

    updated(7, "1")
    try await sessions.until { $0.thread(task.id)?.pullRequest?.updatedAt == "1" }
    #expect(asked.ids.isEmpty, "nobody opened them")
    let opening = Task { try await sessions.run(["type": "comments", "threadId": task.id]) }
    try await eventually { asked.ids.count == 1 }
    // Something new while they are on their way: the first reply is old, whenever it comes.
    updated(7, "2")
    try await eventually { asked.ids.count == 2 }
    helper.reply(asked.ids[1], comment("Newer"))
    try await sessions.until { $0.thread(task.id)?.comments?.first?.body == "Newer" }
    helper.reply(asked.ids[0], comment("Older"))
    _ = try await opening.value
    #expect(await shown() == ["Newer"])

    updated(7, "2")
    updated(7, "3")
    try await eventually { asked.ids.count == 3 }
    #expect(await shown() == ["Newer"], "they stay while newer ones are read")

    // Another pull request: the ones before go at once, and a late reply doesn't bring them back.
    updated(8, "4")
    try await eventually { asked.ids.count == 4 }
    #expect(await sessions.snapshot.thread(task.id)?.pullRequest?.number == 8)
    #expect(await shown() == nil)
    helper.reply(asked.ids[2], comment("Of the one before"))
    helper.event("changes.updated", ["threadId": task.thread, "files": 1, "additions": 1, "deletions": 0])
    try await sessions.until { $0.thread(task.id)?.size != nil }
    try await sessions.run(["type": "changes", "threadId": task.id])
    #expect(await shown() == nil)
    helper.reply(asked.ids[3], comment("Its own"))
    try await sessions.until { $0.thread(task.id)?.comments != nil }
    #expect(await shown() == ["Its own"])
    #expect(helper.calls("pr.comments").map { $0["number"] as? Int } == [7, 7, 7, 8])
    #expect(await sessions.close())
}

@Test func aTestRunIsToldItsResultOnceHoweverOftenItComes() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let sessions = try trial.sessions()
    let folder = try await trial.ready(sessions)
    let task = try await trial.start(sessions, folder, "Fix the cart")
    func finished(_ outcome: String, _ why: String) -> Fields {
        ["runId": "r1", "threadId": task.thread, "outcome": outcome, "command": "vitest related cart.ts", "ms": 900, "scopeUsed": "affected", "why": why]
    }
    trial.world.helper.on("checks.run") { helper, id, _ in helper.reply(id, ["runId": "r1"]) }
    try await sessions.run(["type": "test", "threadId": task.id, "scope": "affected"])
    // The helper dies in the run, and the next one says how it ended.
    trial.world.helper.crash()
    try await sessions.until { $0.thread(task.id)?.tests?.state == .stopped }
    try await eventually { trial.world.spawned.count == 2 && trial.world.helper.calls("thread.list").count == 1 }
    trial.world.helper.event("checks.finished", finished("stopped", "Code stopped while the tests ran."))
    try await sessions.until { $0.thread(task.id)?.tests?.why == "Code stopped while the tests ran." }
    trial.world.helper.event("checks.finished", finished("passed", "Again."))
    trial.world.helper.event("turn.child", ["threadId": "c", "parentThreadId": task.thread, "title": "After it", "status": "running"])
    try await sessions.until { $0.threads.contains { $0.title == "After it" } }
    let tests = await sessions.snapshot.thread(task.id)?.tests
    #expect(tests?.state == .stopped && tests?.why == "Code stopped while the tests ran." && tests?.scopeUsed == .affected)
    #expect(await sessions.close())
}

@Test func onlyHisWordEndsASignOutThatGitHubNeverConfirmed() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let sessions = try trial.sessions()
    _ = try await trial.ready(sessions)
    func warn(_ id: String) async throws {
        trial.github.owed = id
        trial.github.sink.yield(.account(GitHubAccount(state: .signedOut, detail: "Remove \(id) in GitHub’s settings.", unconfirmedId: id)))
        try await sessions.until { $0.github.unconfirmedId == id }
    }
    await #expect(throws: CodeRefusal.self) { try await sessions.run(["type": "gitHubRemoved", "unconfirmedId": "first"]) }
    #expect(trial.github.removals.isEmpty, "nothing is owed")
    try await warn("first")
    let page = try #require(try JSONSerialization.jsonObject(with: await sessions.snapshot.payload(since: nil)) as? Fields)
    let shown = try #require(page["github"] as? Fields)
    #expect(shown["unconfirmed"] as? Bool == true && shown["unconfirmedId"] as? String == "first")
    #expect(trial.github.removals.isEmpty)
    await #expect(throws: (any Error).self) { try await sessions.run(["type": "gitHubRemoved"]) }

    // Another app's warning takes its place between his look and his press.
    try await warn("second")
    try await sessions.run(["type": "gitHubRemoved", "unconfirmedId": try #require(shown["unconfirmedId"] as? String)])
    #expect(trial.github.removals == ["first"], "what he pressed goes on, not what came after it")
    #expect(await sessions.snapshot.github.unconfirmedId == "second", "the new warning stays")
    try await sessions.run(["type": "gitHubRemoved", "unconfirmedId": "second"])
    #expect(await sessions.snapshot.github == GitHubAccount(state: .signedOut))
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

@Test func aTaskWhoseFolderWasDeletedByHandCanBePutBack() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let sessions = try trial.sessions()
    let folder = try await trial.ready(sessions)
    let task = try await trial.start(sessions, folder, "Fix the cart")
    trial.world.helper.finish(task.thread)
    try await sessions.until { $0.thread(task.id)?.status == .completed }
    let gone = "This task's folder is gone. Restore it to go on."
    func deleted() {
        trial.world.record(task.thread, ["workspaceMissing": true])
        for method in ["changes.status", "turn.message"] {
            trial.world.helper.on(method) { helper, id, _ in helper.error(id, "stale", ["reason": "workspaceMissing", "detail": gone]) }
        }
    }
    deleted()
    await #expect(throws: CodeRefusal(gone)) { try await sessions.run(["type": "changes", "threadId": task.id]) }
    #expect(await sessions.snapshot.thread(task.id)?.workspaceMissing == true)
    trial.world.helper.on("workspace.restore") { helper, id, _ in
        trial.world.record(task.thread, ["workspaceMissing": false])
        helper.reply(id, ["path": "/worktrees/task", "branch": "remy/task-abcd", "detail": "Large files weren’t brought back."])
    }
    try await sessions.run(["type": "restoreWorkspace", "threadId": task.id])
    #expect(await sessions.snapshot.thread(task.id)?.workspaceMissing == nil)
    #expect(await sessions.snapshot.thread(task.id)?.steps.last?.text == "Large files weren’t brought back.")
    deleted()
    try await sessions.run(["type": "message", "threadId": task.id, "text": "Go on", "delivery": "queue"])
    try await sessions.until { $0.thread(task.id)?.workspaceMissing == true && $0.thread(task.id)?.error == gone }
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

@Test func aModelReportStaysWithItsReadBackReplyInTheMacSnapshot() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let sessions = try trial.sessions()
    let folder = try await trial.ready(sessions)
    let task = try await trial.start(sessions, folder, "Fix the cart")
    let turn = try #require(await sessions.snapshot.thread(task.id)?.turnId)
    try await sessions.run(["type": "open", "threadId": task.id])
    trial.world.helper.on("thread.read") { helper, id, _ in
        let items: [Fields] = [
            ["id": "old", "kind": "assistant", "text": "Old reply."],
            ["id": "verified", "kind": "assistant", "text": "Verified reply.", "reportedModel": "reported-c"]
        ]
        helper.reply(id, ["items": items, "more": false])
    }
    trial.world.record(task.thread, ["status": "completed"])
    trial.world.helper.event("turn.finished", ["turnId": turn, "outcome": "completed"])
    try await sessions.until { $0.thread(task.id)?.steps.last?.reportedModel == "reported-c" }
    let page = try #require(try JSONSerialization.jsonObject(with: await sessions.snapshot.payload(since: nil)) as? Fields)
    let shown = try #require((page["threads"] as? [Fields])?.first { $0["id"] as? String == task.id })
    let steps = try #require(shown["steps"] as? [Fields])
    let reports = steps.compactMap { step -> String? in
        guard let id = step["id"] as? String, let model = step["reportedModel"] as? String else { return nil }
        return "\(id):\(model)"
    }
    #expect(reports == ["verified:reported-c"])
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

@Test func theAnswerAndWhatCommandsPrintReachThePageWhileTheTaskRuns() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let sessions = try trial.sessions()
    let folder = try await trial.ready(sessions)
    let task = try await trial.start(sessions, folder, "Test the cart")
    let turn = trial.world.list[0]["turnId"]!
    /// What one event sends to a page that is up to date.
    func sent(_ event: String, _ text: String, until shown: @escaping @Sendable ([String]) -> Bool) async throws -> (from: Int?, steps: [String]) {
        let old = await sessions.snapshot
        trial.world.helper.event(event, ["turnId": turn, "text": text])
        try await sessions.until { shown($0.thread(task.id)?.steps.map(\.text) ?? []) }
        let update = try #require(try JSONSerialization.jsonObject(with: await sessions.snapshot.payload(since: old)) as? Fields)
        let thread = try #require((update["threads"] as? [Fields])?.first)
        #expect(await sessions.snapshot.thread(task.id)?.status == .running)
        return (thread["stepsFrom"] as? Int, (thread["steps"] as? [Fields] ?? []).compactMap { $0["text"] as? String })
    }
    var said = ""
    for word in ["I’ll ", "run ", "the tests."] {
        said += word
        let now = said
        let update = try await sent("turn.delta", word) { $0.last == now }
        #expect(update.from == 1 && update.steps == [now], "each piece shows when it comes, not at the end")
    }
    _ = try await sent("turn.step", "Running npm test") { $0.last == "Running npm test" }
    let printed = try await sent("turn.output", "ok 1\nok 2\n") { $0.last?.contains("ok 2") == true }
    #expect(printed.from == 2 && printed.steps == ["Running npm test\nok 1\nok 2\n"], "the command keeps the first line for itself")

    // The answer goes on while a second command still runs.
    _ = try await sent("turn.step", "Running npm run lint") { $0.count == 4 }
    _ = try await sent("turn.delta", "Linting too.") { $0.count == 5 }
    let long = String(repeating: "warning\n", count: 8000) + "the end"
    let late = try await sent("turn.output", long) { $0[3].hasSuffix("the end") }
    #expect(late.from == 3 && late.steps.count == 2 && late.steps[1] == "Linting too.")
    #expect(late.steps[0].hasPrefix("Running npm run lint\n…") && late.steps[0].utf8.count <= HarnessThread.stepLimit)
    #expect(await sessions.close())
}

@Test func whatACommandPrintedReadsTheSameAfterARestart() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    trial.world.record("old", ["status": "completed"])
    for (kind, text) in [("user", "Test the cart"), ("step", "Running npm test"), ("output", "ok 1\nok 2"), ("assistant", "Both pass.")] { trial.world.say("old", kind, text) }
    let sessions = try trial.sessions()
    _ = try await trial.ready(sessions)
    try await sessions.until { $0.thread("old") != nil }
    try await sessions.run(["type": "open", "threadId": "old"])
    #expect(await sessions.snapshot.thread("old")?.steps.map(\.text) == ["Test the cart", "Running npm test\nok 1\nok 2", "Both pass."])
    #expect(await sessions.close())
}

@Test func aTaskThatOnlyReadsCanAskAndGoesOnWithTheAnswer() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let sessions = try trial.sessions()
    let folder = try await trial.ready(sessions)
    try await sessions.run(["type": "send", "folderId": folder, "text": "Plan the search", "mode": "ask"])
    try await sessions.until { $0.threads.first?.status == .running }
    #expect(trial.world.calls("turn.start").first?["mode"] as? String == "readOnly")
    let id = try #require(await sessions.snapshot.threads.first?.id), turn = trial.world.list[0]["turnId"]!
    func question(_ id: String, multiple: Bool, freeText: Bool) -> Fields {
        ["id": id, "header": id, "question": "Which \(id)?", "options": [["label": "One", "description": "First"], ["label": "Two", "description": ""]],
         "multiple": multiple, "freeText": freeText]
    }
    trial.world.helper.event("turn.approval", ["turnId": turn, "approvalId": "q", "kind": "question", "cwd": "/w", "reason": "Which?",
                                               "questions": [question("routes", multiple: true, freeText: false), question("name", multiple: false, freeText: true)]])
    try await sessions.until { $0.thread(id)?.status == .waiting }
    let page = try #require(try JSONSerialization.jsonObject(with: await sessions.snapshot.payload(since: nil)) as? Fields)
    let shown = try #require((page["threads"] as? [Fields])?.first?["questions"] as? [Fields])
    #expect(shown.map { $0["question"] as? String } == ["Which routes?", "Which name?"])
    #expect((shown[0]["options"] as? [Fields])?.map { $0["label"] as? String } == ["One", "Two"])
    try await sessions.run(["type": "answerQuestion", "threadId": id, "approvalId": "q", "answers": ["routes": ["One", "Two"], "name": ["findNotes"]]])
    let answers = trial.world.calls("turn.answer").first?["answers"] as? [String: [String]]
    #expect(answers == ["routes": ["One", "Two"], "name": ["findNotes"]], "each answer goes under its own question, without a second yes")
    #expect(await sessions.snapshot.thread(id)?.status == .running)
    #expect(await sessions.snapshot.thread(id)?.questions == nil)
    #expect(await sessions.close())
}

@Test func aTaskPastTheLimitSaysItWaitsAndStartsByItself() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let sessions = try trial.sessions { helper in
        helper.on("turn.start") { helper, id, params in
            helper.answer(id, "turn.start", params)
            guard let last = trial.world.list.last, trial.world.list.count == 3 else { return }
            helper.event("turn.queued", ["turnId": last["turnId"]!, "position": 1, "why": "limit"])
        }
    }
    let folder = try await trial.ready(sessions)
    let running = [try await trial.start(sessions, folder, "One"), try await trial.start(sessions, folder, "Two")]
    try await sessions.run(["type": "send", "folderId": folder, "text": "Three"])
    try await sessions.until { $0.threads.last?.waitingFor?.position == 1 }
    let third = try #require(await sessions.snapshot.threads.last)
    #expect(third.status == .starting && third.waitingFor?.why == .limit)
    #expect(await sessions.snapshot.threads.prefix(2).map(\.status) == [.running, .running])
    trial.world.helper.finish(running[0].thread)
    trial.world.helper.event("turn.queued", ["turnId": trial.world.list[2]["turnId"]!, "position": 0])
    try await sessions.until { $0.thread(third.id)?.status == .running && $0.thread(third.id)?.waitingFor == nil }
    trial.world.helper.event("turn.delta", ["turnId": trial.world.list[2]["turnId"]!, "text": "On it"])
    try await sessions.until { $0.thread(third.id)?.steps.last?.text == "On it" }
    #expect(await sessions.snapshot.thread(third.id)?.waitingFor == nil)
    #expect(await sessions.snapshot.threads.map(\.status) == [.completed, .running, .running])
    #expect(await sessions.close())
}

@Test func whatTwoCommandsPrintGoesUnderEachOfThem() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let sessions = try trial.sessions()
    let folder = try await trial.ready(sessions)
    let task = try await trial.start(sessions, folder, "Test the cart")
    let turn = trial.world.list[0]["turnId"]!, helper = trial.world.helper
    helper.event("turn.step", ["turnId": turn, "id": "a", "text": "Running npm test"])
    helper.event("turn.step", ["turnId": turn, "id": "b", "text": "Running npm run lint"])
    helper.event("turn.output", ["turnId": turn, "id": "a:output", "text": "ok 1"])
    helper.event("turn.output", ["turnId": turn, "id": "b:output", "text": "clean"])
    try await sessions.until { $0.thread(task.id)?.steps.last?.text.hasSuffix("clean") == true }
    #expect(await sessions.snapshot.thread(task.id)?.steps.dropFirst().map(\.text) == ["Running npm test\nok 1", "Running npm run lint\nclean"])
    let page = try #require(String(data: await sessions.snapshot.payload(since: nil), encoding: .utf8))
    #expect(!page.contains("\"item\""))
    #expect(await sessions.close())
}

@Test func stopHoldsWhatIsQueuedUntilHeSendsSomething() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let sessions = try trial.sessions()
    let folder = try await trial.ready(sessions)
    let task = try await trial.start(sessions, folder, "Fix the cart")
    try await sessions.run(["type": "message", "threadId": task.id, "text": "Then docs", "delivery": "queue"])
    let docs = try #require(await sessions.lives[task.id]?.messages.first?.turn)
    try await sessions.run(["type": "stop", "threadId": task.id], turnId: await sessions.snapshot.thread(task.id)?.turnId)
    #expect(await sessions.snapshot.thread(task.id)?.status == .interrupted)
    #expect(await sessions.snapshot.thread(task.id)?.queue?.map(\.text) == ["Then docs"])
    #expect(trial.world.calls("thread.stop").isEmpty)

    // One more joins the end of the queue, and the held one goes first.
    try await sessions.run(["type": "message", "threadId": task.id, "text": "Then lint", "delivery": "queue"])
    #expect(await sessions.snapshot.thread(task.id)?.queue?.map(\.text) == ["Then docs", "Then lint"])
    trial.world.helper.event("turn.thread", ["turnId": docs, "threadId": task.thread])
    try await sessions.until { $0.thread(task.id)?.status == .running }
    #expect(await sessions.snapshot.thread(task.id)?.steps.map(\.text) == ["Fix the cart", "Then docs"])
    #expect(await sessions.snapshot.thread(task.id)?.queue?.map(\.text) == ["Then lint"])

    // One sent now runs before what is held.
    trial.world.record(task.thread, ["turnId": docs, "status": "running"])
    try await sessions.run(["type": "stop", "threadId": task.id], turnId: await sessions.snapshot.thread(task.id)?.turnId)
    try await sessions.run(["type": "message", "threadId": task.id, "text": "First this", "delivery": "steer"])
    try await sessions.until { $0.thread(task.id)?.steps.last?.text == "First this" }
    #expect(await sessions.snapshot.thread(task.id)?.status.active == true)
    #expect(await sessions.snapshot.thread(task.id)?.queue?.map(\.text) == ["Then lint"])

    // Stop everything lets nothing go on.
    #expect(await sessions.stopAll())
    #expect(await sessions.snapshot.thread(task.id)?.queue == nil)
    #expect(await sessions.snapshot.thread(task.id)?.status == .interrupted)
    #expect(trial.world.calls("thread.stop").count == 1)
    #expect(await sessions.close())
}

/// Its folder couldn't be made, or T3 crashed on it: the helper keeps the message, and he sees that without opening Remy again.
@Test func aMessageTheHelperPutBackIsListedAtOnceAndNotInTheConversation() async throws {
    enum How: CaseIterable { case beforeTheReply, failed, joined, crashed }
    for how in How.allCases {
        let comment: Comment = "\(how)", trial = try HarnessTrial()
        defer { trial.remove() }
        let sessions = try trial.sessions()
        let folder = try await trial.ready(sessions), task = try await trial.start(sessions, folder, "Fix the cart")
        let helper = trial.world.helper, key = task.thread, text = how == .joined ? "Then docs\n\nAnd lint" : "Then docs"
        helper.finish(key)
        try await sessions.until { $0.thread(task.id)?.status == .completed }
        func waits() { helper.event("turn.waits", ["turnId": "again", "threadId": key, "text": text]) }
        func fails() {
            helper.event("turn.setup", ["turnId": "docs", "stage": "worktree", "status": "failed", "detail": "Your message waits, and goes after your next one."])
            waits()
            helper.event("turn.finished", ["turnId": "docs", "outcome": "failed"])
        }
        helper.on("turn.start") { helper, id, _ in
            helper.event("turn.thread", ["turnId": "docs", "threadId": key])
            if how == .beforeTheReply { fails() }
            helper.reply(id, ["turnId": "docs", "threadId": key])
        }
        helper.on("turn.message") { helper, id, _ in helper.reply(id, ["turnId": "docs", "threadId": key]) }
        try await sessions.run(["type": "send", "folderId": folder, "threadId": task.id, "text": "Then docs"], turnId: await sessions.snapshot.thread(task.id)?.turnId)
        if how != .beforeTheReply { try await sessions.until("\(how)") { $0.thread(task.id)?.status == .running } }
        if how == .joined { try await sessions.run(["type": "message", "threadId": task.id, "text": "And lint", "delivery": "steer"]) }
        if how == .crashed {
            helper.event("turn.finished", ["turnId": "docs", "outcome": "crashed"])
            try await sessions.until { $0.thread(task.id)?.status == .interrupted }
            waits()
        } else if how != .beforeTheReply { fails() }

        try await sessions.until("\(how)") { $0.thread(task.id)?.queue != nil && $0.thread(task.id)?.status.active == false }
        #expect(await sessions.snapshot.thread(task.id)?.queue?.map(\.text) == [text], comment)
        #expect(await sessions.snapshot.thread(task.id)?.steps.map(\.text) == ["Fix the cart"], comment)
        try await sessions.run(["type": "open", "threadId": task.id])
        #expect(await sessions.snapshot.thread(task.id)?.steps.map(\.text) == ["Fix the cart"], comment)

        if how == .failed {
            let turn = try #require(await sessions.snapshot.thread(task.id)?.queue?.first?.turnId)
            try await sessions.run(["type": "unqueue", "threadId": task.id, "turnId": turn])
            #expect(trial.world.calls("turn.unqueue").first?["turnId"] as? String == "again")
            #expect(await sessions.snapshot.thread(task.id)?.queue == nil)
        } else {
            helper.event("turn.thread", ["turnId": "again", "threadId": key])
            try await sessions.until("\(how)") { $0.thread(task.id)?.status == .running }
            #expect(await sessions.snapshot.thread(task.id)?.queue == nil, comment)
            #expect(await sessions.snapshot.thread(task.id)?.steps.map(\.text) == ["Fix the cart", text], comment)
        }
        #expect(await sessions.close())
    }
}

private extension HarnessSessions {
    func begun(_ id: String) async { await lives[id]?.begin?.value }
}

/// A helper that ended early says which turn his first message has now, before the repeated request is answered.
@Test(arguments: [false, true], ["again", "first"])
func aFirstMessagePutBackBeforeItsAnswerIsShownOnce(_ listed: Bool, _ answer: String) async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let sessions = try trial.sessions(), world = trial.world
    let folder = try await trial.ready(sessions)
    func record(_ turn: String, _ status: String, _ queue: [Fields]) { world.record("t3-x", ["status": status, "turnId": turn, "title": "Fix the cart", "queue": queue]) }
    let first: Fields = ["turnId": "again", "text": "Fix the cart"], next: Fields = ["turnId": "next", "text": "Then docs"]
    world.prepare = { helper in
        // The stand-in's conversation has none of what the events below say.
        helper.on("thread.read") { helper, id, _ in helper.error(id, "unavailable") }
        helper.on("turn.start") { helper, id, params in
            helper.event("turn.waits", ["turnId": "again", "threadId": "t3-x", "text": "Fix the cart"])
            if listed { record("again", "running", [next]) }
            helper.reply(id, ["turnId": answer, "threadId": "t3-x"])
        }
    }
    world.helper.on("turn.start") { helper, _, params in
        world.record("t3-x", ["status": "queued", "turnId": "again", "title": "Fix the cart", "commandId": params["commandId"] as! String, "queue": [first, next]])
        helper.crash()
    }
    let id = try #require(try await sessions.run(["type": "send", "folderId": folder, "text": "Fix the cart"]).threads.first?.id)
    try await eventually { world.calls("turn.start").count == 2 }
    await sessions.begun(id)
    try await sessions.until { $0.thread(id)?.queue?.last?.text == "Then docs" }
    let helper = world.helper
    helper.event("turn.thread", ["turnId": "again", "threadId": "t3-x"])
    helper.event("turn.delta", ["turnId": "again", "text": "Done."])
    helper.event("turn.finished", ["turnId": "again", "outcome": "completed"])
    helper.event("turn.thread", ["turnId": "next", "threadId": "t3-x"])
    helper.event("turn.delta", ["turnId": "next", "text": "Written."])
    try await sessions.until { $0.thread(id)?.steps.last?.text == "Written." }
    #expect(await sessions.snapshot.thread(id)?.steps.map(\.text) == ["Fix the cart", "Done.", "Then docs", "Written."])
    #expect(await sessions.snapshot.thread(id)?.queue == nil)
    #expect(await sessions.close())
}

@Test func stopEverythingReachesEveryTaskItsTestsAndWhatIsHeld() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let sessions = try trial.sessions()
    #expect(await sessions.stopAll())
    #expect(trial.world.spawned.isEmpty, "with nothing running no helper is started")
    let folder = try await trial.ready(sessions)
    let running = try await trial.start(sessions, folder, "One")
    let held = try await trial.start(sessions, folder, "Two")
    let testing = try await trial.start(sessions, folder, "Three")
    try await sessions.run(["type": "message", "threadId": held.id, "text": "Later", "delivery": "queue"])
    try await sessions.run(["type": "stop", "threadId": held.id], turnId: await sessions.snapshot.thread(held.id)?.turnId)
    trial.world.helper.finish(testing.thread)
    try await sessions.until { $0.thread(testing.id)?.status == .completed }
    try await sessions.run(["type": "test", "threadId": testing.id, "scope": "all"])
    #expect(await sessions.snapshot.working == ["One", "Three"])
    try await sessions.run(["type": "stopAll"])
    #expect(await sessions.snapshot.working.isEmpty)
    #expect(Set(trial.world.calls("thread.stop").compactMap { $0["threadId"] as? String }) == [running.thread, held.thread])
    #expect(trial.world.calls("checks.stop").count == 1)
    #expect(await sessions.snapshot.thread(held.id)?.queue == nil)
    #expect(await sessions.snapshot.thread(testing.id)?.status == .completed, "a finished task stays finished")
    #expect(await sessions.close())
}

@Test func stoppingATaskShowsTheAgentsItsTurnStartedAsStoppedToo() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let sessions = try trial.sessions()
    let folder = try await trial.ready(sessions)
    let task = try await trial.start(sessions, folder, "Fix the cart")
    let helper = trial.world.helper
    helper.event("turn.child", ["turnId": "x", "threadId": "child", "parentThreadId": task.thread, "title": "Look around", "status": "running"])
    helper.event("turn.thread", ["turnId": "child-turn", "threadId": "child"])
    try await sessions.until { $0.thread("child")?.status == .running }
    helper.on("turn.stop") { helper, id, params in
        helper.event("turn.finished", ["turnId": "child-turn", "outcome": "stopped"])
        helper.event("turn.child", ["turnId": "x", "threadId": "child", "parentThreadId": task.thread, "title": "Look around", "status": "stopped"])
        helper.answer(id, "turn.stop", params)
    }
    try await sessions.run(["type": "stop", "threadId": task.id], turnId: await sessions.snapshot.thread(task.id)?.turnId)
    try await sessions.until { $0.threads.map(\.status) == [.interrupted, .interrupted] }
    #expect(await sessions.snapshot.working.isEmpty)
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
    let sessions = try HarnessSessions(directory: trial.directory, account: trial.account, link: link, pick: { trial.project }, log: noted.add)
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
