import Foundation
import Testing
@testable import RemyCode

private struct Gap: CustomTestStringConvertible {
    let method: String
    let yes, named: Bool
    var testDescription: String { "\(method), \(yes ? "yes" : "no"), the new turn \(named ? "has" : "hasn’t") its name" }
    static let all = ["turn.stop", "thread.stop"].flatMap { method in
        [true, false].flatMap { yes in [true, false].map { Gap(method: method, yes: yes, named: $0) } }
    }
}

@Test(arguments: Gap.all)
private func aStopAnsweredLateSaysNothingAboutWhatHeSentSince(_ gap: Gap) async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let sessions = try trial.sessions()
    let folder = try await trial.ready(sessions)
    let task = try await trial.start(sessions, folder, "Fix the cart")
    let helper = trial.world.helper, stop = Held(), message = Held()
    let first = try #require(trial.world.list.first?["turnId"] as? String)
    func turn() async -> String? { await sessions.snapshot.thread(task.id)?.turnId }

    stop.hold(helper, gap.method)
    let old = await turn()
    let stopping = Task {
        if gap.method == "turn.stop" { try await sessions.run(["type": "stop", "threadId": task.id], turnId: old) } else { try await sessions.run(["type": "stopAll"]) }
    }
    try await eventually { stop.ids.count == 1 }
    helper.event("turn.finished", ["turnId": first, "outcome": "stopped"])
    try await sessions.until { $0.thread(task.id)?.status == .interrupted }
    #expect(await sessions.snapshot.working == ["Fix the cart"], "nobody said yes yet")

    message.hold(helper, "turn.message")
    try await sessions.run(["type": "message", "threadId": task.id, "text": "Do the header", "delivery": "steer"])
    try await eventually { message.ids.count == 1 }
    let new = await turn()
    #expect(new != old)
    func name() async throws {
        trial.world.record(task.thread, ["status": "running", "turnId": "header"])
        helper.reply(message.ids[0], ["turnId": "header", "threadId": task.thread])
        helper.event("turn.thread", ["turnId": "header", "threadId": task.thread])
        try await sessions.until { $0.thread(task.id)?.status == .running }
    }
    if gap.named { try await name() }
    let queueing = Task { try await sessions.run(["type": "message", "threadId": task.id, "text": "Then docs", "delivery": "queue"]) }
    if gap.named {
        try await eventually { message.ids.count == 2 }
        helper.reply(message.ids[1], ["turnId": "docs", "threadId": task.thread])
        _ = try await queueing.value
    }

    helper.reply(stop.ids[0], gap.yes ? ["stopped": true, "unconfirmed": [String]()] : ["stopped": false, "unconfirmed": [task.thread]])
    // Stop everything also says no while the new turn runs.
    let quiet = gap.yes && gap.method == "turn.stop"
    let answer = await stopping.result
    #expect(quiet ? (try? answer.get()) != nil : (try? answer.get()) == nil)
    #expect(await turn() == new)
    #expect(await sessions.snapshot.thread(task.id)?.status == (gap.named ? .running : .starting))
    #expect(await sessions.snapshot.thread(task.id)?.error == nil)
    if !gap.named {
        try await name()
        try await eventually { message.ids.count == 2 }
        helper.reply(message.ids[1], ["turnId": "docs", "threadId": task.thread])
        _ = try await queueing.value
    }
    #expect(await sessions.snapshot.thread(task.id)?.queue?.map(\.text) == ["Then docs"])

    helper.event("turn.delta", ["turnId": "header", "text": "The header is done"])
    helper.event("turn.finished", ["turnId": "header", "outcome": "completed"])
    try await sessions.until { $0.thread(task.id)?.status == .completed }
    #expect(await sessions.snapshot.thread(task.id)?.steps.map(\.text) == ["Fix the cart", "Do the header", "The header is done"])
    #expect(await sessions.snapshot.working == (gap.yes ? [] : ["Fix the cart"]), "a no counts until a yes, whatever ran since")

    trial.world.record(task.thread, ["status": "running", "turnId": "docs"])
    helper.event("turn.thread", ["turnId": "docs", "threadId": task.thread])
    try await sessions.until { $0.thread(task.id)?.status == .running }
    helper.on("turn.stop", nil)
    try await sessions.run(["type": "stop", "threadId": task.id], turnId: await turn())
    #expect(helper.calls("turn.stop").last?["turnId"] as? String == "docs", "its Stop is a request of its own")
    #expect(await sessions.snapshot.thread(task.id)?.status == .interrupted)
    #expect(await sessions.snapshot.working.isEmpty)
    #expect(await sessions.close())
}

@Test(arguments: ["turn.stop", "thread.stop"], [true, false])
func aTurnThatEndedNeverStandsForTheYesOfAStop(_ method: String, _ endsFirst: Bool) async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let sessions = try trial.sessions()
    let folder = try await trial.ready(sessions)
    let task = try await trial.start(sessions, folder, "Fix the cart")
    let other = try await trial.start(sessions, folder, "Docs")
    trial.world.helper.finish(other.thread)
    try await sessions.until { $0.thread(other.id)?.status == .completed }
    let helper = trial.world.helper
    let turn = await sessions.snapshot.thread(task.id)?.turnId
    let first = try #require(trial.world.list.first { $0["threadId"] as? String == task.thread }?["turnId"] as? String)
    func press() async throws {
        if method == "turn.stop" { try await sessions.run(["type": "stop", "threadId": task.id], turnId: turn) } else { try await sessions.run(["type": "stopAll"]) }
    }
    let ended: Fields = ["turnId": first, "outcome": "stopped"]
    helper.on(method) { [ended = JSONText(ended)] helper, id, _ in
        if endsFirst { helper.event("turn.finished", ended.fields) }
        helper.reply(id, ["stopped": false, "unconfirmed": ["an-agent"]])
        if !endsFirst { helper.event("turn.finished", ended.fields) }
    }
    await #expect(throws: CodeError.unconfirmed) { try await press() }
    // Something that comes after it all: by then the end of the turn was heard, too.
    helper.event("changes.updated", ["threadId": task.thread, "files": 1, "additions": 1, "deletions": 0])
    try await sessions.until { $0.thread(task.id)?.size != nil }
    #expect(await sessions.snapshot.thread(task.id)?.status == .stopping)
    #expect(await sessions.snapshot.thread(task.id)?.error == "Stop not confirmed.")
    #expect(await sessions.snapshot.working == ["Fix the cart"])

    await #expect(throws: CodeError.unconfirmed) { try await press() }
    #expect(helper.calls(method).count == 2, "trying again asks again")
    #expect(await sessions.snapshot.working == ["Fix the cart"])

    helper.on(method) { helper, id, _ in helper.reply(id, ["stopped": true, "unconfirmed": [String]()]) }
    try await press()
    #expect(await sessions.snapshot.thread(task.id)?.status == .interrupted)
    #expect(await sessions.snapshot.thread(task.id)?.error == nil)
    #expect(await sessions.snapshot.working.isEmpty)
    #expect(await sessions.close())
}

@Test func aStopThatWaitedForTheStartLeavesTheNextTurnAlone() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let sessions = try trial.sessions()
    let folder = try await trial.ready(sessions)
    let task = try await trial.start(sessions, folder, "Fix the cart")
    let helper = trial.world.helper, message = Held()
    helper.finish(task.thread)
    try await sessions.until { $0.thread(task.id)?.status == .completed }
    message.hold(helper, "turn.message")
    try await sessions.run(["type": "message", "threadId": task.id, "text": "Then docs", "delivery": "steer"])
    try await eventually { message.ids.count == 1 }
    let docs = await sessions.snapshot.thread(task.id)?.turnId
    let stopping = Task { try await sessions.run(["type": "stop", "threadId": task.id], turnId: docs) }
    try await sessions.until { $0.thread(task.id)?.status == .stopping }
    // The turn is over, and the helper began one of its own, before the start is answered.
    helper.event("turn.thread", ["turnId": "docs", "threadId": task.thread])
    helper.event("turn.finished", ["turnId": "docs", "outcome": "completed"])
    helper.event("turn.thread", ["turnId": "fix", "threadId": task.thread])
    try await sessions.until { $0.thread(task.id)?.status == .running }
    helper.reply(message.ids[0], ["turnId": "docs", "threadId": task.thread])
    _ = try await stopping.value
    #expect(await sessions.snapshot.thread(task.id)?.status == .running)
    #expect(await sessions.snapshot.thread(task.id)?.turnId != docs)
    #expect(helper.calls("turn.stop").isEmpty && helper.calls("thread.stop").isEmpty)
    #expect(await sessions.close())
}

@Test func anAgentThatWouldNotStopIsSaidSoAndGoesWithTheNextStop() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let sessions = try trial.sessions()
    let folder = try await trial.ready(sessions)
    let task = try await trial.start(sessions, folder, "Fix the cart")
    let helper = trial.world.helper
    let first = try #require(trial.world.list.first?["turnId"] as? String)
    helper.event("turn.child", ["threadId": "child", "parentThreadId": task.thread, "title": "Look around", "status": "running"])
    try await sessions.until { $0.thread("child")?.status == .running }
    helper.on("thread.stop") { helper, id, _ in
        helper.event("turn.finished", ["turnId": first, "outcome": "stopped"])
        helper.reply(id, ["stopped": false, "unconfirmed": ["child"]])
    }
    #expect(await sessions.stopAll() == false)
    #expect(await sessions.snapshot.threads.map(\.status) == [.stopping, .stopping])
    #expect(await sessions.snapshot.threads.map(\.error) == ["Stop not confirmed.", "Stop not confirmed."])
    helper.on("turn.stop") { helper, id, _ in helper.reply(id, ["stopped": true]) }
    try await sessions.run(["type": "stop", "threadId": task.id], turnId: await sessions.snapshot.thread(task.id)?.turnId)
    #expect(await sessions.snapshot.threads.map(\.status) == [.interrupted, .interrupted])
    #expect(await sessions.snapshot.threads.allSatisfy { $0.error == nil })
    #expect(await sessions.snapshot.working.isEmpty)
    #expect(await sessions.close())
}

@Test func aHelperThatIsGoneTookWithItWhatItCouldNotStop() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let sessions = try trial.sessions()
    let folder = try await trial.ready(sessions)
    let task = try await trial.start(sessions, folder, "Fix the cart")
    trial.world.helper.on("turn.stop") { helper, id, _ in helper.reply(id, ["stopped": false]) }
    await #expect(throws: CodeError.unconfirmed) {
        try await sessions.run(["type": "stop", "threadId": task.id], turnId: await sessions.snapshot.thread(task.id)?.turnId)
    }
    #expect(await sessions.snapshot.working == ["Fix the cart"])
    trial.world.helper.crash()
    try await sessions.until { $0.working.isEmpty }
    #expect(await sessions.snapshot.thread(task.id)?.status == .interrupted)
    #expect(await sessions.close())
}

@Test func aHelperThatLeavesTakesAnUnconfirmedStopWithIt() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let sessions = try trial.sessions()
    let folder = try await trial.ready(sessions)
    let task = try await trial.start(sessions, folder, "Fix the cart")
    let helper = trial.world.helper, stop = Held()
    stop.hold(helper, "turn.stop")
    let turn = await sessions.snapshot.thread(task.id)?.turnId
    let stopping = Task { try await sessions.run(["type": "stop", "threadId": task.id], turnId: turn) }
    try await eventually { stop.ids.count == 1 }
    helper.finish(task.thread, "stopped")
    try await sessions.until { $0.thread(task.id)?.status == .interrupted }
    helper.on("turn.message") { helper, id, _ in helper.reply(id, ["turnId": "header", "threadId": task.thread]) }
    try await sessions.run(["type": "message", "threadId": task.id, "text": "Do the header", "delivery": "steer"])
    helper.reply(stop.ids[0], ["stopped": false])
    await #expect(throws: CodeError.unconfirmed) { try await stopping.value }
    helper.event("turn.thread", ["turnId": "header", "threadId": task.thread])
    helper.event("turn.finished", ["turnId": "header", "outcome": "completed"])
    try await sessions.until { $0.thread(task.id)?.status == .completed }
    #expect(await sessions.snapshot.working == ["Fix the cart"])
    helper.exitIdle()
    try await sessions.until { $0.working.isEmpty }
    #expect(await sessions.snapshot.thread(task.id)?.status == .completed)
    #expect(trial.world.spawned.count == 1, "nothing runs, so none is started")
    #expect(await sessions.close())
}

private struct JSONText: Sendable {
    let data: Data
    init(_ fields: Fields) { data = try! JSONSerialization.data(withJSONObject: fields) }
    var fields: Fields { try! JSONSerialization.jsonObject(with: data) as! Fields }
}
