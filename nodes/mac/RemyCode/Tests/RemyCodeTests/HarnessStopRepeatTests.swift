import Foundation
import Testing
@testable import RemyCode

// A Stop nobody answered is asked again only while the task still does what he pressed it for. Otherwise nothing is sent,
// and the helper's list says what is left.

private enum Kind: CaseIterable { case single, everything }
/// What begins before the repeat. `again` is an agent of the turn before that the new turn wakes, and `alone` one that starts without a turn.
private enum New: CaseIterable { case nothing, turn, queued, test, agent, again, alone }

private struct Stage {
    let trial: HarnessTrial, sessions: HarnessSessions, task: (id: String, thread: String), asked = Held()
    var helper: FakeHarness { trial.world.helper }

    init(callLimit: Duration = .seconds(60)) async throws {
        trial = try HarnessTrial()
        sessions = try trial.sessions(callLimit: callLimit)
        task = try await trial.start(sessions, try await trial.ready(sessions), "Task")
    }

    func hold() { for method in ["turn.stop", "thread.stop"] { asked.hold(helper, method) } }

    /// How often the helper was asked to stop. After `obey` it does so at once, to whatever the task does then.
    var sent: Int { trial.world.calls("turn.stop").count + trial.world.calls("thread.stop").count }
    func obey() { for method in ["turn.stop", "thread.stop", "checks.stop"] { helper.on(method, nil) } }

    /// The helper's time to answer is over.
    func expire(_ request: Int) async { await sessions.current?.expire(request) }

    func press(_ kind: Kind) async throws -> Task<Bool, Never> {
        let turn = await sessions.snapshot.thread(task.id)?.turnId, before = asked.ids.count
        let pressed = Task { [sessions, id = task.id] in
            do {
                if kind == .single { try await sessions.run(["type": "stop", "threadId": id], turnId: turn) } else { try await sessions.run(["type": "stopAll"]) }
                return true
            } catch { return false }
        }
        try await eventually { asked.ids.count == before + 1 }
        return pressed
    }

    func agent(_ id: String, _ status: String) async throws {
        trial.world.record(id, ["parentThreadId": task.thread, "title": id, "status": status])
        helper.event("turn.child", ["threadId": id, "parentThreadId": task.thread, "title": id, "status": status])
        try await sessions.until { $0.thread(id).map { "\($0.status)" } == status }
    }

    /// Ends the turn, and sends another message that runs.
    func next() async throws {
        let sent = helper.calls("turn.message").count
        try await sessions.run(["type": "message", "threadId": task.id, "text": "Next", "delivery": "steer"])
        try await eventually { helper.calls("turn.message").count == sent + 1 }
        await sessions.lives[task.id]?.begin?.value
        let name = try #require(await sessions.lives[task.id]?.turn)
        trial.world.record(task.thread, ["status": "running", "turnId": name])
        helper.event("turn.thread", ["turnId": name, "threadId": task.thread])
        try await sessions.until { $0.thread(task.id)?.status == .running }
    }

    func queue(_ text: String) async throws -> String {
        try await sessions.run(["type": "message", "threadId": task.id, "text": text, "delivery": "queue"])
        let turn = try #require(await sessions.lives[task.id]?.messages.last?.turn)
        trial.world.record(task.thread, ["queue": [["turnId": turn, "text": text]]])
        return turn
    }

    func end() async throws {
        helper.finish(task.thread, "stopped")
        try await sessions.until { $0.thread(task.id)?.status == .interrupted }
    }

    func begin(_ new: New) async throws {
        switch new {
        case .nothing: break
        case .test: try await sessions.run(["type": "test", "threadId": task.id, "scope": "all"])
        case .alone: try await agent("new-agent", "running")
        case .turn: try await next()
        case .queued:
            try await next()
            _ = try await queue("After")
        case .agent:
            try await next()
            try await agent("new-agent", "running")
        case .again:
            try await agent("agent", "completed")
            try await next()
            try await agent("agent", "running")
        }
    }

    /// The new work goes on as if nothing had been pressed.
    func untouched(_ new: New, _ comment: Comment) async {
        let snapshot = await sessions.snapshot, thread = snapshot.thread(task.id)
        if ![.nothing, .test, .alone].contains(new) {
            #expect(thread?.status == .running && thread?.error == nil, comment)
        }
        #expect(thread?.queue?.map(\.text) == (new == .queued ? ["After"] : nil), comment)
        #expect((thread?.tests?.state == .running) == (new == .test), comment)
        #expect(helper.calls("checks.stop").isEmpty, comment)
        if [.agent, .alone].contains(new) { #expect(snapshot.thread("new-agent")?.status == .running, comment) }
        if new == .again { #expect(snapshot.thread("agent")?.status == .running, comment) }
    }

    func finish(_ comment: Comment) async {
        obey()
        #expect(await sessions.stopAll(), comment)
        #expect(await sessions.snapshot.working.isEmpty, comment)
        #expect(await sessions.close(), comment)
        trial.remove()
    }
}

@Test(arguments: Kind.allCases, New.allCases)
private func aStopThatRanOutOfTimeIsNotSentAgainOnceSomethingNewRuns(_ first: Kind, _ new: New) async throws {
    for later in [nil, Kind.single, .everything] {
        // Whether the agent that ran at the click still does, by the helper's list.
        for stays in [true, false] {
            let comment: Comment = "\(first), then \(later.map { "\($0)" } ?? "no other"), new: \(new), the agent \(stays ? "stays" : "is gone")"
            let stage = try await Stage()
            try await stage.agent("agent", "running")
            stage.hold()
            let pressed = try await stage.press(first)
            if let later {
                let second = try await stage.press(later)
                stage.helper.reply(stage.asked.ids[1], ["stopped": true, "unconfirmed": [String]()])
                _ = await second.value
                stage.trial.world.record(stage.task.thread, ["status": "stopped"])
            } else {
                try await stage.end()
            }
            try await stage.begin(new)
            if !stays, new != .again { stage.trial.world.record("agent", ["status": "stopped"]) }

            let sent = stage.sent
            stage.obey()
            await stage.expire(stage.asked.ids[0])
            let confirmed = await pressed.value
            // With only what he pressed it for there, asking again is right.
            let again = first == .everything && later == nil && [.nothing, .test].contains(new)
            #expect(stage.sent == sent + (again ? 1 : 0), comment)
            await stage.untouched(new, comment)

            let left = stays && later == nil && new != .again && !again
            let working = await stage.sessions.snapshot.working
            #expect(confirmed == (first == .single ? !left : working.isEmpty), comment)
            if new != .again {
                let agent: CodeThread.Status = switch later {
                case .single: .running
                case .everything: .interrupted
                case nil: !left ? .interrupted : first == .everything ? .stopping : .running
                }
                #expect(await stage.sessions.snapshot.thread("agent")?.status == agent, comment)
            }
            // A late yes to the first one finds nobody waiting for it.
            stage.helper.reply(stage.asked.ids[0], ["stopped": true, "unconfirmed": [String]()])
            await stage.finish(comment)
        }
    }
}

@Test(arguments: Kind.allCases)
private func aStopWhoseHelperIsLostNeverReachesWhatTheNextOneBrings(_ kind: Kind) async throws {
    enum Then: CaseIterable { case nothing, waited, after, sent }
    for then in Then.allCases {
        let comment: Comment = "\(kind), then \(then)"
        let stage = try await Stage()
        let world = stage.trial.world, task = stage.task, list = Held()
        let docs = then == .waited ? try await stage.queue("Docs") : nil
        stage.hold()
        let pressed = try await stage.press(kind)
        if then == .after {
            try await stage.end()
            try await stage.next()
        }
        let after = then == .after ? try await stage.queue("After") : nil
        world.prepare = { helper in
            // The helper says it goes on with what waited.
            if let turn = docs ?? after { world.record(task.thread, ["status": "running", "turnId": turn, "queue": [Any]()]) }
            if then == .sent { list.hold(helper, "thread.list") }
        }
        stage.helper.crash()
        if then == .sent {
            try await eventually { list.ids.count == 1 }
            try await stage.sessions.until { $0.thread(task.id)?.status.active == false || $0.thread(task.id)?.status == .stopping }
            stage.helper.on("thread.list", nil)
            stage.helper.answer(list.ids[0], "thread.list", [:])
        }
        let confirmed = await pressed.value
        let again = kind == .everything && then == .waited
        #expect(stage.sent == (again ? 2 : 1), comment)
        #expect(confirmed == (kind == .single || then != .after), comment)
        let expected: CodeThread.Status = then == .after || (then == .waited && !again) ? .running : .interrupted
        #expect(await stage.sessions.snapshot.thread(task.id)?.status == expected, comment)
        if then == .sent {
            try await stage.next()
            await stage.untouched(.turn, comment)
        }
        await stage.finish(comment)
    }
}

@Test func aStopPastItsRealLimitLeavesTheNextTurnAndItsQueue() async throws {
    let stage = try await Stage(callLimit: .seconds(2))
    stage.hold()
    let pressed = try await stage.press(.everything)
    try await stage.end()
    try await stage.begin(.queued)
    stage.obey()
    #expect(await pressed.value == false, "something runs")
    #expect(stage.sent == 1)
    await stage.untouched(.queued, "nothing was sent again")
    await stage.finish("a later Stop takes it all")
}

@Test func whatAnUnansweredStopEverythingTookIsNotShownAsWaiting() async throws {
    for dropped in [true, false] {
        let stage = try await Stage()
        _ = try await stage.queue("Docs")
        stage.hold()
        let pressed = try await stage.press(.everything)
        try await stage.end()
        try await stage.next()
        if dropped { stage.trial.world.record(stage.task.thread, ["queue": [Any]()]) }
        stage.obey()
        await stage.expire(stage.asked.ids[0])
        #expect(await pressed.value == false)
        #expect(stage.sent == 1)
        #expect(await stage.sessions.snapshot.thread(stage.task.id)?.status == .running)
        #expect(await stage.sessions.snapshot.thread(stage.task.id)?.queue?.map(\.text) == (dropped ? nil : ["Docs"]))
        await stage.finish("dropped: \(dropped)")
    }
}

@Test func aStopOfATestRunIsRepeatedOnlyWhileThatRunGoesOn() async throws {
    enum Then: CaseIterable { case runs, next, lost }
    for then in Then.allCases {
        let comment: Comment = "\(then)"
        let stage = try await Stage()
        let checks = Held(), id = stage.task.id
        try await stage.begin(.test)
        let run = try #require(await stage.sessions.snapshot.thread(id)?.tests?.runId)
        checks.hold(stage.helper, "checks.stop")
        let pressed = Task { [sessions = stage.sessions] in try await sessions.run(["type": "stopTest", "threadId": id]) }
        try await eventually { checks.ids.count == 1 }
        stage.obey()
        switch then {
        case .runs: await stage.expire(checks.ids[0])
        case .lost: stage.helper.crash()
        case .next:
            stage.helper.event("checks.finished", ["runId": run, "threadId": stage.task.thread, "outcome": "passed", "command": "npm test", "ms": 1, "scopeUsed": "all"])
            try await stage.sessions.until { $0.thread(id)?.tests?.state == .passed }
            try await stage.begin(.test)
            await stage.expire(checks.ids[0])
        }
        _ = try await pressed.value
        #expect(stage.trial.world.calls("checks.stop").map { $0["runId"] as? String } == (then == .runs ? [run, run] : [run]), comment)
        #expect(await stage.sessions.snapshot.thread(id)?.tests?.state == (then == .next ? .running : .stopped), comment)
        await stage.finish(comment)
    }
}

private enum Delete: CaseIterable {
    case remove, discard, forget
    var method: String { self == .forget ? "thread.forget" : "workspace.remove" }
    func command(_ id: String) -> Fields {
        switch self {
        case .remove: ["type": "removeWorkspace", "threadId": id]
        case .discard: ["type": "removeWorkspace", "threadId": id, "discard": true]
        case .forget: ["type": "forget", "threadId": id]
        }
    }
}
/// How the answer to a delete is lost.
private enum Lost: CaseIterable { case time, helper }

extension Stage {
    /// Presses a delete on a task that is over, lets this happen, and loses the answer.
    fileprivate func lose(_ delete: Delete, _ lost: Lost, ended: Bool = false, _ meanwhile: () async throws -> Void) async throws -> Result<Void, any Error> {
        if !ended { try await end() }
        let held = Held()
        held.hold(helper, delete.method)
        let pressed = Task { [sessions, id = task.id] in _ = try await sessions.run(delete.command(id)) }
        try await eventually { held.ids.count == 1 }
        try await meanwhile()
        helper.on(delete.method, nil)
        if lost == .time { await expire(held.ids[0]) } else { helper.crash() }
        return await pressed.result
    }
}

@Test(arguments: Delete.allCases, New.allCases)
private func whatDeletesIsNeverSentTwice(_ delete: Delete, _ new: New) async throws {
    for lost in Lost.allCases {
        let comment: Comment = "\(delete), lost: \(lost), new: \(new)"
        let stage = try await Stage(), id = stage.task.id
        let result = try await stage.lose(delete, lost) { try await stage.begin(new) }
        #expect(throws: CodeError.unconfirmed, comment) { try result.get() }
        #expect(stage.trial.world.calls(delete.method).count == 1, comment)
        let thread = await stage.sessions.snapshot.thread(id)
        #expect(thread != nil && thread?.workspaceMissing == nil && thread?.busy == nil, comment)
        if lost == .time { await stage.untouched(new, comment) }

        // Pressed again, it is a new question about what is there now.
        if new == .nothing {
            try await stage.sessions.run(delete.command(id))
            #expect(stage.trial.world.calls(delete.method).count == 2, comment)
        }
        await stage.finish(comment)
    }
}

@Test(arguments: Delete.allCases)
private func aDeleteWhoseAnswerWasLostIsDoneOnceTheHelperSaysItIsGone(_ delete: Delete) async throws {
    enum Says: CaseIterable { case gone, more, nothing }
    for lost in Lost.allCases {
        for says in Says.allCases {
            let comment: Comment = "\(delete), lost: \(lost), the list: \(says)"
            let stage = try await Stage(), id = stage.task.id, world = stage.trial.world
            let result = try await stage.lose(delete, lost) {
                if delete == .forget { world.forget(stage.task.thread) } else { world.record(stage.task.thread, ["workspaceMissing": true]) }
                if says == .more {
                    world.record("other", ["status": "completed"])
                    world.listed = 0
                }
                if says == .nothing {
                    func refuse(_ helper: FakeHarness) { helper.on("thread.list") { helper, id, _ in helper.error(id, "busy") } }
                    refuse(stage.helper)
                    world.prepare = refuse
                }
            }
            if says == .gone { _ = try result.get() } else { #expect(throws: CodeError.unconfirmed, comment) { try result.get() } }
            #expect(world.calls(delete.method).count == 1, comment)
            let thread = await stage.sessions.snapshot.thread(id)
            if delete == .forget {
                #expect((thread == nil) == (says == .gone), comment)
            } else {
                #expect(thread?.workspaceMissing == (says == .gone ? true : nil), comment)
            }
            #expect(await stage.sessions.close(), comment)
            stage.trial.remove()
        }
    }
}

// He moved the folder away and put another project in its place, so its tasks belong to a project no folder has now.

@Test(arguments: Delete.allCases)
private func aDeleteOnATaskOfTheProjectBeforeIsNotTakenAsDone(_ delete: Delete) async throws {
    for lost in Lost.allCases {
        for (gone, more) in [(false, false), (false, true), (true, false)] {
            let comment: Comment = "\(delete), lost: \(lost), gone: \(gone), more: \(more)"
            let stage = try await Stage(), id = stage.task.id, world = stage.trial.world
            try await stage.end()
            world.add(project: stage.trial.project.path, id: "p2")
            stage.helper.exitIdle()
            while await stage.sessions.current != nil { try await Task.sleep(for: .milliseconds(5)) }
            try await stage.sessions.run(["type": "wake"])
            #expect(await stage.sessions.snapshot.folders.first?.project?.projectId == "p2", comment)
            let result = try await stage.lose(delete, lost, ended: true) {
                if gone, delete == .forget { world.forget(stage.task.thread) }
                if gone, delete != .forget { world.record(stage.task.thread, ["workspaceMissing": true]) }
                if more { world.listed = 0 }
            }
            if gone { _ = try result.get() } else { #expect(throws: CodeError.unconfirmed, comment) { try result.get() } }
            #expect(world.calls(delete.method).count == 1, comment)
            let thread = await stage.sessions.snapshot.thread(id)
            #expect((thread == nil) == (gone && delete == .forget), comment)
            #expect(thread?.workspaceMissing == (gone && delete != .forget ? true : nil), comment)
            #expect(await stage.sessions.close(), comment)
            stage.trial.remove()
        }
    }
}

@Test func aStopOnATaskOfTheProjectBeforeIsNotTakenAsDone() async throws {
    let stage = try await Stage()
    try await stage.agent("agent", "running")
    stage.trial.world.add(project: stage.trial.project.path, id: "p2")
    try await stage.sessions.run(["type": "chooseFolder"])
    stage.hold()
    let pressed = try await stage.press(.everything)
    try await stage.end()
    try await stage.next()
    stage.obey()
    await stage.expire(stage.asked.ids[0])
    #expect(await pressed.value == false)
    #expect(stage.sent == 1)
    #expect(await stage.sessions.snapshot.thread("agent")?.status != .interrupted, "it still runs")
    await stage.finish("a later Stop takes it all")
}

@Test func onlyHisLatestChoiceAboutWatchingIsSentAgain() async throws {
    let stage = try await Stage()
    let id = stage.task.id, held = Held()
    func watch(_ autoFix: Bool) -> Task<Void, any Error> {
        Task { [sessions = stage.sessions] in _ = try await sessions.run(["type": "watch", "threadId": id, "autoFix": autoFix]) }
    }
    held.hold(stage.helper, "pr.watch")
    let on = watch(true)
    try await eventually { held.ids.count == 1 }
    stage.helper.on("pr.watch", nil)
    try await watch(false).value
    await stage.expire(held.ids[0])
    try await on.value
    #expect(stage.helper.calls("pr.watch").map { $0["autoFix"] as? Bool } == [true, false])
    #expect(await stage.sessions.snapshot.thread(id)?.watching == HarnessWatch(autoFix: false))
    await stage.finish("watching")
}

@Test func aTestRunGoesWithItsHelperEvenWhenTheNextOneIsThereFirst() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    // With this many tasks, what a helper says is taken in more slowly than it arrives.
    for i in 0..<900 { trial.world.record("old-\(i)", ["status": "completed"]) }
    let sessions = try trial.sessions()
    let task = try await trial.start(sessions, try await trial.ready(sessions), "Task"), old = trial.world.helper
    try await sessions.run(["type": "test", "threadId": task.id, "scope": "all"])
    // So the next helper is there before the old one's end is heard.
    for i in 0..<3000 { old.event("changes.updated", ["threadId": task.thread, "files": i, "additions": 1, "deletions": 0]) }
    old.crash()
    while await sessions.current?.isOpen == true { await Task.yield() }
    try await sessions.run(["type": "changes", "threadId": task.id])
    #expect(trial.world.spawned.count == 2)
    #expect(await sessions.snapshot.thread(task.id)?.tests?.state == .stopped)
    #expect(await sessions.close())
}
