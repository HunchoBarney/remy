import Foundation
import Testing
@testable import RemyCode

// Every way two Stops, their answers and new work can fall together. What each case has to show follows from one rule:
// the latest Stop's answer counts, for what was there when he pressed it, and nothing else changes anything.

private enum Kind: CaseIterable { case single, everything }
private enum Answer: CaseIterable { case yes, no, none }
/// What begins after the first Stop. `again` is an agent of the turn before that the new turn wakes.
private enum New: CaseIterable { case nothing, turn, test, agent, again }

private struct Case: CustomStringConvertible {
    let first: Kind, answer: Answer
    let second: (kind: Kind, answer: Answer, reversed: Bool)?
    let new: New
    var description: String { "\(first) \(answer), then \(second.map { "\($0.kind) \($0.answer)\($0.reversed ? ", answered first" : "")" } ?? "no other"), new: \(new)" }

    static func all(_ first: Kind, _ new: New) -> [Case] {
        Answer.allCases.flatMap { answer in
            [Case(first: first, answer: answer, second: nil, new: new)] + Kind.allCases.flatMap { kind in
                // Without a turn there is no Stop on the task to press.
                kind == .single && new == .test ? [] : Answer.allCases.flatMap { second in
                    [false, true].map { Case(first: first, answer: answer, second: (kind, second, $0), new: new) }
                }
            }
        }
    }
}

/// What he sees in the end.
private struct Seen: Equatable {
    var task: CodeThread.Status, error: String?, agent: CodeThread.Status, newAgent: CodeThread.Status?
    var testing: Bool, working: Bool, confirmed: Bool

    init(_ one: Case) {
        let last = one.second.map { ($0.kind, $0.answer) } ?? (one.first, one.answer)
        let own = one.new == .nothing || one.new == .test || one.second != nil
        task = !own ? .running : last.1 == .yes ? .interrupted : .stopping
        error = task == .stopping ? "Stop not confirmed." : nil
        // An agent is over only when Stop everything says so: `turn.stop` names nobody.
        func agent(stopped: Bool) -> CodeThread.Status { !stopped || last.0 == .single ? .running : last.1 == .yes ? .interrupted : .stopping }
        self.agent = agent(stopped: one.new != .again || one.second != nil)
        newAgent = one.new == .agent ? agent(stopped: one.second != nil) : nil
        testing = one.new == .test && one.second?.kind != .everything
        working = task.active || testing || last.1 != .yes
        confirmed = last.0 == .single ? last.1 == .yes : !working && !self.agent.active && newAgent?.active != true
    }

    init(_ snapshot: HarnessSnapshot, _ id: String, confirmed: Bool) throws {
        let thread = try #require(snapshot.thread(id))
        (task, error, testing, working) = (thread.status, thread.error, thread.tests?.state == .running, thread.working)
        agent = try #require(snapshot.thread("agent")?.status)
        newAgent = snapshot.thread("new-agent")?.status
        self.confirmed = confirmed
    }
}

@Test(arguments: Kind.allCases, New.allCases)
private func onlyTheLatestStopCountsAndOnlyForWhatWasThere(_ first: Kind, _ new: New) async throws {
    for one in Case.all(first, new) {
        let trial = try HarnessTrial()
        defer { trial.remove() }
        let sessions = try trial.sessions()
        let folder = try await trial.ready(sessions)
        let task = try await trial.start(sessions, folder, "Task")
        let helper = trial.world.helper, asked = Held()
        func agent(_ id: String, _ status: String) async throws {
            helper.event("turn.child", ["threadId": id, "parentThreadId": task.thread, "title": id, "status": status])
            try await sessions.until("\(one)") { $0.thread(id).map { "\($0.status)" } == status }
        }
        func press(_ kind: Kind) async throws -> Task<Bool, Never> {
            let turn = await sessions.snapshot.thread(task.id)?.turnId, before = asked.ids.count
            let pressed = Task {
                do {
                    if kind == .single { try await sessions.run(["type": "stop", "threadId": task.id], turnId: turn) } else { try await sessions.run(["type": "stopAll"]) }
                    return true
                } catch { return false }
            }
            try await eventually { asked.ids.count == before + 1 }
            return pressed
        }
        func reply(_ i: Int, _ answer: Answer) {
            if answer == .none { return helper.error(asked.ids[i], "unavailable") }
            helper.reply(asked.ids[i], ["stopped": answer == .yes, "unconfirmed": answer == .yes ? [] : [task.thread, "agent", "new-agent"]])
        }

        try await agent("agent", "running")
        asked.hold(helper, "turn.stop")
        asked.hold(helper, "thread.stop")
        let pressed = try await press(one.first)
        if new != .nothing {
            helper.finish(task.thread, "stopped")
            try await sessions.until("\(one)") { $0.thread(task.id)?.status == .interrupted }
        }
        switch new {
        case .nothing: break
        case .test: try await sessions.run(["type": "test", "threadId": task.id, "scope": "all"])
        case .turn, .agent, .again:
            if new == .again { try await agent("agent", "completed") }
            try await sessions.run(["type": "message", "threadId": task.id, "text": "New", "delivery": "steer"])
            try await eventually { helper.calls("turn.message").count == 1 }
            await sessions.lives[task.id]?.begin?.value
            let name = try #require(await sessions.lives[task.id]?.turn)
            helper.event("turn.thread", ["turnId": name, "threadId": task.thread])
            try await sessions.until("\(one)") { $0.thread(task.id)?.status == .running }
            if new == .agent { try await agent("new-agent", "running") }
            if new == .again { try await agent("agent", "running") }
        }

        var last = pressed
        if let second = one.second {
            last = try await press(second.kind)
            if second.reversed {
                reply(1, second.answer)
                _ = await last.value
                reply(0, one.answer)
                _ = await pressed.value
            } else {
                reply(0, one.answer)
                _ = await pressed.value
                reply(1, second.answer)
            }
        } else {
            reply(0, one.answer)
        }
        let confirmed = await last.value
        let seen = try Seen(await sessions.snapshot, task.id, confirmed: confirmed)
        #expect(seen == Seen(one), "\(one)")
        #expect(asked.ids.count == (one.second == nil ? 1 : 2), "\(one)")
        #expect(helper.calls("checks.stop").count == (new == .test && !seen.testing ? 1 : 0), "\(one)")

        // Whatever was left, one more Stop everything that gets its yes ends it.
        helper.on("turn.stop", nil)
        helper.on("thread.stop", nil)
        #expect(await sessions.stopAll(), "\(one)")
        #expect(await sessions.snapshot.working.isEmpty, "\(one)")
        #expect(await sessions.close())
    }
}

@Test func stopEverythingLeavesATurnThatBeganWhileAStartWasUnanswered() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let sessions = try trial.sessions()
    let folder = try await trial.ready(sessions)
    let task = try await trial.start(sessions, folder, "Fix the cart"), other = try await trial.start(sessions, folder, "Other")
    let helper = trial.world.helper, message = Held()
    helper.finish(task.thread)
    try await sessions.until { $0.thread(task.id)?.status == .completed }
    message.hold(helper, "turn.message")
    try await sessions.run(["type": "message", "threadId": task.id, "text": "Then docs", "delivery": "steer"])
    try await eventually { message.ids.count == 1 }
    let stopping = Task { await sessions.stopAll() }
    try await sessions.until { $0.thread(task.id)?.status == .stopping && $0.thread(other.id)?.status == .interrupted }
    helper.event("turn.thread", ["turnId": "docs", "threadId": task.thread])
    helper.event("turn.finished", ["turnId": "docs", "outcome": "completed"])
    helper.event("turn.thread", ["turnId": "fix", "threadId": task.thread])
    try await sessions.until { $0.thread(task.id)?.status == .running }
    helper.reply(message.ids[0], ["turnId": "docs", "threadId": task.thread])
    #expect(await stopping.value == false, "something runs")
    #expect(await sessions.snapshot.thread(task.id)?.status == .running)
    #expect(helper.calls("thread.stop").map { $0["threadId"] as? String } == [other.thread])
    #expect(await sessions.close())
}

@Test func stopEverythingTakesWhatWaitedEvenOnceItRuns() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let sessions = try trial.sessions()
    let folder = try await trial.ready(sessions)
    let task = try await trial.start(sessions, folder, "Fix the cart")
    let helper = trial.world.helper, message = Held()
    try await sessions.run(["type": "message", "threadId": task.id, "text": "Then docs", "delivery": "queue"])
    let docs = try #require(await sessions.lives[task.id]?.messages.first?.turn)
    helper.finish(task.thread, "failed")
    try await sessions.until { $0.thread(task.id)?.status == .failed }
    message.hold(helper, "turn.message")
    try await sessions.run(["type": "message", "threadId": task.id, "text": "First this", "delivery": "steer"])
    try await eventually { message.ids.count == 1 }
    let stopping = Task { await sessions.stopAll() }
    try await sessions.until { $0.thread(task.id)?.status == .stopping }
    helper.event("turn.thread", ["turnId": "this", "threadId": task.thread])
    helper.event("turn.finished", ["turnId": "this", "outcome": "completed"])
    helper.event("turn.thread", ["turnId": docs, "threadId": task.thread])
    try await sessions.until { $0.thread(task.id)?.status == .running }
    helper.reply(message.ids[0], ["turnId": "this", "threadId": task.thread])
    #expect(await stopping.value)
    #expect(await sessions.snapshot.thread(task.id)?.status == .interrupted)
    #expect(helper.calls("thread.stop").count == 1)
    #expect(await sessions.close())
}

@Test func whatWaitedGoesWithItsStopEverythingWhateverHeStoppedLater() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let sessions = try trial.sessions()
    let folder = try await trial.ready(sessions)
    let task = try await trial.start(sessions, folder, "Fix the cart")
    let helper = trial.world.helper, asked = Held()
    try await sessions.run(["type": "message", "threadId": task.id, "text": "Then docs", "delivery": "queue"])
    asked.hold(helper, "thread.stop")
    let stopping = Task { await sessions.stopAll() }
    try await eventually { asked.ids.count == 1 }
    helper.finish(task.thread, "stopped")
    try await sessions.until { $0.thread(task.id)?.status == .interrupted }
    try await sessions.run(["type": "message", "threadId": task.id, "text": "First this", "delivery": "steer"])
    try await sessions.run(["type": "message", "threadId": task.id, "text": "Then lint", "delivery": "queue"])
    trial.world.record(task.thread, ["status": "running", "turnId": try #require(await sessions.lives[task.id]?.turn)])
    try await sessions.run(["type": "stop", "threadId": task.id], turnId: await sessions.snapshot.thread(task.id)?.turnId)
    #expect(await sessions.snapshot.thread(task.id)?.queue?.map(\.text) == ["Then docs", "Then lint"])
    helper.reply(asked.ids[0], ["stopped": true, "unconfirmed": [String]()])
    #expect(await stopping.value == false, "what he sent since still waits")
    #expect(await sessions.snapshot.thread(task.id)?.queue?.map(\.text) == ["Then lint"])
    #expect(await sessions.snapshot.working.isEmpty)
    #expect(await sessions.close())
}

@Test func aStopOfATestRunNeverReachesTheNextOne() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let sessions = try trial.sessions()
    let folder = try await trial.ready(sessions)
    let task = try await trial.start(sessions, folder, "Fix the cart")
    let helper = trial.world.helper, threads = Held(), checks = Held(), starts = Held()
    func finished(_ run: String) { helper.event("checks.finished", ["runId": run, "threadId": task.thread, "outcome": "passed", "command": "npm test", "ms": 1, "scopeUsed": "all"]) }
    func test(_ i: Int) async throws -> Task<Void, any Error> {
        let test = Task { _ = try await sessions.run(["type": "test", "threadId": task.id, "scope": "all"]) }
        try await eventually { starts.ids.count == i + 1 }
        return test
    }
    starts.hold(helper, "checks.run")
    threads.hold(helper, "thread.stop")
    checks.hold(helper, "checks.stop")

    // Its start isn't answered when he presses Stop everything: it is stopped once it has its name.
    let one = try await test(0)
    let stopping = Task { await sessions.stopAll() }
    try await eventually { threads.ids.count == 1 }
    #expect(helper.calls("checks.stop").isEmpty)
    helper.reply(starts.ids[0], ["runId": "one"])
    _ = try await one.value
    try await eventually { checks.ids.count == 1 }
    finished("one")
    try await sessions.until { $0.thread(task.id)?.tests?.state == .passed }
    let two = try await test(1)
    helper.reply(starts.ids[1], ["runId": "two"])
    _ = try await two.value
    helper.reply(checks.ids[0], ["stopped": true])
    helper.reply(threads.ids[0], ["stopped": true, "unconfirmed": [String]()])
    #expect(await stopping.value == false, "the next run is at work")
    #expect(helper.calls("checks.stop").map { $0["runId"] as? String } == ["one"])
    #expect(await sessions.snapshot.thread(task.id)?.tests?.state == .running)
    #expect(await sessions.snapshot.thread(task.id)?.status == .interrupted)

    // The same for its own Stop, and there too only the later one's answer counts.
    let first = Task { try await sessions.run(["type": "stopTest", "threadId": task.id]) }
    try await eventually { checks.ids.count == 2 }
    let second = Task { try await sessions.run(["type": "stopTest", "threadId": task.id]) }
    try await eventually { checks.ids.count == 3 }
    helper.reply(checks.ids[1], ["stopped": true])
    _ = try await first.value
    #expect(await sessions.snapshot.thread(task.id)?.tests?.state == .running)
    helper.reply(checks.ids[2], ["stopped": false])
    await #expect(throws: CodeError.unconfirmed) { try await second.value }
    helper.on("checks.stop", nil)
    try await sessions.run(["type": "stopTest", "threadId": task.id])
    #expect(await sessions.snapshot.working.isEmpty)
    #expect(await sessions.close())
}

@Test func stopEverythingWhileANewHelperIsReadTakesWhatItBroughtAndNotWhatHeSendsNext() async throws {
    for newer in [false, true] {
        let trial = try HarnessTrial()
        defer { trial.remove() }
        let sessions = try trial.sessions()
        let folder = try await trial.ready(sessions)
        let task = try await trial.start(sessions, folder, "Fix the cart")
        try await sessions.run(["type": "message", "threadId": task.id, "text": "Then docs", "delivery": "queue"])
        let docs = try #require(await sessions.lives[task.id]?.messages.first?.turn)
        trial.world.helper.finish(task.thread, "failed")
        trial.world.record(task.thread, ["queue": [["turnId": docs, "text": "Then docs"]]])
        trial.world.record("waits", ["status": "queued", "turnId": "w1", "title": "Waits", "queue": [["turnId": "w1", "text": "Waits"]]])
        try await sessions.until { $0.thread(task.id)?.status == .failed }
        let list = Held()
        trial.world.helper.exitIdle()
        try await sessions.until { _ in true }
        while await sessions.current != nil { try await Task.sleep(for: .milliseconds(5)) }
        trial.world.prepare = { list.hold($0, "thread.list") }
        let waking = Task { try await sessions.run(["type": "wake"]) }
        try await eventually { list.ids.count == 1 }

        let stopping = Task { await sessions.stopAll() }
        // The Stop has its number before what he sends next.
        let counted = await sessions.counted
        while await sessions.counted == counted, !Task.isCancelled { try await Task.sleep(for: .milliseconds(5)) }
        let sending = newer ? Task { try await sessions.run(["type": "message", "threadId": task.id, "text": "And lint", "delivery": "queue"]) } : nil
        if newer { try await sessions.until { $0.thread(task.id)?.queue?.count == 2 } }
        let helper = trial.world.helper
        helper.on("thread.list", nil)
        helper.answer(list.ids[0], "thread.list", [:])
        #expect(await stopping.value == !newer)
        _ = try await waking.value
        _ = try await sending?.value
        #expect(await sessions.snapshot.thread("waits")?.status == .interrupted)
        #expect(Set(helper.calls("thread.stop").compactMap { $0["threadId"] as? String }) == (newer ? ["waits"] : ["waits", task.thread]))
        #expect(await sessions.snapshot.thread(task.id)?.queue?.map(\.text) == (newer ? ["Then docs", "And lint"] : nil), "asking would have ended the new one, too")
        #expect(await sessions.close())
    }
}
