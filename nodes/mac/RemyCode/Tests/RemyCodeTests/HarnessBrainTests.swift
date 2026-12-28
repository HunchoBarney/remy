import Foundation
import Testing
@testable import RemyCode

/// The app's side of the link, and what went out on it.
@MainActor
private final class Link {
    var terms = BrainRunner.Terms(name: "Studio Mac", publish: false, merge: false)
    var sent: [String] = []
    var arrived: [UUID] = []
    var account: UUID?
    private(set) var runner: BrainRunner!

    init(_ account: UUID?) {
        self.account = account
        runner = BrainRunner(terms: { [self] in terms }, send: { [self] in sent.append($0["type"] as! String) })
        runner.account = { [self] in self.account }
        runner.arrived = { [self] in arrived.append($0) }
    }

    func up() { runner.connected(features: ["core.v1", BrainRunner.capability]) }
    func say(_ type: String, _ more: Fields = [:]) {
        let taken = runner.receive(type, try! JSONSerialization.data(withJSONObject: ["type": type].merging(more) { $1 }))
        #expect(taken)
    }
}

@MainActor
@Test func aLinkedWaitWithoutATurnRefreshesTheAvailableModels() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let link = Link(trial.account)
    trial.world.record("t9", ["title": "Sample", "status": "completed", "commandId": "core-r1", "core": "thread-1"])
    let sessions = try trial.sessions(brain: link.runner)
    _ = try await trial.ready(sessions)
    try await sessions.until { $0.threads.first?.core == "thread-1" && $0.models?.first?.id == "gpt-5.5" }
    let helper = trial.world.helper
    helper.on("models.list") { helper, id, _ in
        helper.reply(id, ["models": [["id": "b", "name": "Replacement", "efforts": ["high"]]], "defaultModel": "b"])
    }
    helper.event("turn.waits", ["turnId": "waiting", "threadId": "t9", "text": "X"])
    try await sessions.until { $0.threads.first?.queue?.first?.text == "X" && $0.models?.first?.id == "b" }
    #expect(await sessions.snapshot.threads.first?.model == "gpt-5.5")
    #expect(helper.calls("turn.start").isEmpty && helper.calls("turn.message").isEmpty)
    #expect(await sessions.close())
}

@MainActor
@Test(arguments: ["reconnect", "repeat", "stale", "stale across auth"])
func aWaitingLinkedTaskKeepsItsModelWhileTheCatalogChanges(_ change: String) async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let link = Link(trial.account)
    trial.world.record("t9", ["title": "Sample", "status": "completed", "commandId": "core-r1", "core": "thread-1", "model": "m"])
    let sessions = try trial.sessions(brain: link.runner)
    _ = try await trial.ready(sessions)
    try await sessions.until { $0.threads.first?.core == "thread-1" && $0.defaultModel == "gpt-5.5" }
    let helper = trial.world.helper
    func list(_ model: String) {
        helper.on("models.list") { helper, id, _ in
            helper.reply(id, ["models": [["id": model, "name": model, "efforts": ["high"]]], "defaultModel": model])
        }
    }
    func waitAgain() { helper.event("turn.waits", ["turnId": "waiting", "threadId": "t9", "text": "X"]) }
    list("m")
    waitAgain()
    try await sessions.until { $0.threads.first?.queue?.first?.text == "X" && $0.models?.first?.id == "m" && $0.defaultModel == "m" }
    let attached = await sessions.current
    let current = try #require(attached)
    list("b")
    switch change {
    case "reconnect":
        helper.on("auth.disconnect") { helper, id, _ in helper.reply(id, ["state": "signedOut"]) }
        try await sessions.run(["type": "disconnect"])
        let out = await sessions.snapshot
        #expect(out.codex == .signedOut)
        #expect(out.models?.isEmpty != false && out.defaultModel == nil)
        helper.event("auth", ["state": "connected", "account": "Plus"])
        try await sessions.until { $0.codex == .ready && $0.defaultModel == "b" }
    case "repeat":
        waitAgain()
        try await sessions.until { $0.defaultModel == "b" }
    default:
        let (reads, sink) = AsyncStream<Int>.makeStream()
        helper.on("models.list") { _, id, _ in sink.yield(id) }
        let old = Task { await sessions.loadModels(on: current, refresh: true) }
        var ids = reads.makeAsyncIterator()
        let next = await ids.next()
        let id = try #require(next)
        list("b")
        if change == "stale across auth" {
            helper.event("auth", ["state": "signedOut"])
            try await sessions.until { $0.codex == .signedOut && $0.defaultModel == nil }
            helper.event("auth", ["state": "connected", "account": "Plus"])
            try await sessions.until { $0.codex == .ready && $0.defaultModel == "b" }
        } else {
            await sessions.loadModels(on: current, refresh: true)
        }
        helper.reply(id, ["models": [["id": "m", "name": "Old", "efforts": ["high"]]], "defaultModel": "m"])
        await old.value
    }
    let now = await sessions.snapshot
    let task = try #require(now.threads.first)
    #expect(now.models?.map { $0.id } == ["b"])
    #expect(now.defaultModel == "b")
    #expect(task.model == "m")
    #expect(task.queue?.count == 1 && task.queue?.first?.turnId == "waiting" && task.queue?.first?.text == "X")
    #expect(helper.calls("turn.start").isEmpty && helper.calls("turn.message").isEmpty)
    #expect(await sessions.close())
}

@MainActor
@Test(arguments: [false, true])
func aSecondHoldShowsTheTasksNewModelWithoutChangingTheCatalogDefault(_ sameTurn: Bool) async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let link = Link(trial.account)
    trial.world.record("t9", ["title": "Sample", "status": "completed", "commandId": "core-r1", "core": "thread-1", "model": "m", "effort": "high"])
    let sessions = try trial.sessions(brain: link.runner)
    _ = try await trial.ready(sessions)
    try await sessions.until { $0.threads.first?.core == "thread-1" && $0.defaultModel == "gpt-5.5" }
    let helper = trial.world.helper
    func hold(_ turn: String, _ model: String, catalog: String) {
        helper.on("models.list") { helper, id, _ in
            helper.reply(id, ["models": [["id": catalog, "name": catalog, "efforts": ["high"]]], "defaultModel": catalog])
        }
        helper.event("turn.waits", ["turnId": turn, "threadId": "t9", "text": "X", "model": model])
    }
    hold("old", "m", catalog: "b")
    try await sessions.until { $0.threads.first?.queue?.first?.turnId == "old" && $0.defaultModel == "b" }
    let old = await sessions.snapshot
    if !sameTurn { helper.event("turn.finished", ["turnId": "old", "outcome": "stopped"]) }
    let turn = sameTurn ? "old" : "again"
    hold(turn, "b", catalog: "m")
    try await sessions.until { $0.threads.first?.model == "b" && $0.defaultModel == "m" }
    let now = await sessions.snapshot
    let task = try #require(now.threads.first)
    #expect(task.queue?.count == 1 && task.queue?.first?.turnId == turn && task.queue?.first?.text == "X")
    #expect(task.effort == "high" && task.mode == .edit)
    #expect(now.models?.map { $0.id } == ["m"])
    let update = try #require(try JSONSerialization.jsonObject(with: now.payload(since: old)) as? Fields)
    #expect((update["threads"] as? [Fields])?.first?["model"] as? String == "b")
    #expect(helper.calls("turn.start").isEmpty && helper.calls("turn.message").isEmpty)
    #expect(await sessions.close())
}

@MainActor
@Test func anUnsupportedLocalPlanIsStillConnected() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let sessions = try trial.sessions()
    _ = try await trial.ready(sessions)
    try await sessions.until { $0.codex == .ready && $0.defaultModel == "gpt-5.5" }
    let helper = trial.world.helper
    let old = await sessions.snapshot
    helper.event("auth", ["state": "connected", "account": "Plus", "planUnavailable": true])
    try await sessions.until { $0.planUnavailable == true }
    let refused = await sessions.snapshot
    #expect(refused.codex == .ready && refused.disconnectRequired == nil && refused.defaultModel == old.defaultModel)
    let update = try #require(try JSONSerialization.jsonObject(with: refused.payload(since: old)) as? Fields)
    #expect(update["planUnavailable"] as? Bool == true)
    helper.event("auth", ["state": "connected", "account": "Plus"])
    try await sessions.until { $0.planUnavailable == nil }
    let cleared = try #require(try JSONSerialization.jsonObject(with: await sessions.snapshot.payload(since: refused)) as? Fields)
    #expect(cleared["planUnavailable"] is NSNull)
    #expect(helper.calls("turn.start").isEmpty && helper.calls("turn.message").isEmpty)
    #expect(await sessions.close())
}

private extension HarnessWorld {
    var heard: [Fields] { calls("runner.receive") }
    func connected(_ count: Int, line: Int = #line) async throws -> Fields {
        try await eventually(line) { self.calls("runner.connect").count >= count }
        #expect(calls("runner.connect").count == count)
        return calls("runner.connect").last!
    }
}

@MainActor
@Test func theHelperHearsOfTheLinkWithHisProjectsAndEveryFrameInOrder() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let link = Link(trial.account)
    let sessions = try trial.sessions(brain: link.runner)
    #expect(trial.world.spawned.isEmpty)

    link.up()
    #expect(link.arrived == [trial.account])
    let first = try await trial.world.connected(1)
    #expect(first["name"] as? String == "Studio Mac" && first["folders"] as? [String] == [])
    #expect(first["publish"] as? Bool == false && first["merge"] as? Bool == false)
    #expect(first["link"] as? String == link.runner.link)
    #expect(first["app"] as? String == BrainRunner.opening)

    _ = try await trial.ready(sessions)
    #expect(try await trial.world.connected(2)["folders"] as? [String] == ["p1"])

    for n in 0..<20 { link.say("runner.command", ["n": n]) }
    try await eventually { trial.world.heard.count == 20 }
    let numbers = try trial.world.heard.map { try (JSONSerialization.jsonObject(with: Data(($0["text"] as! String).utf8)) as! Fields)["n"] as! Int }
    #expect(numbers == Array(0..<20))
    #expect(trial.world.calls("runner.connect").count == 2)

    link.terms.publish = true
    link.say("runner.command")
    #expect(try await trial.world.connected(3)["publish"] as? Bool == true)
    #expect(await sessions.close())
}

@MainActor
@Test func aFrameTooLongForALineGoesInParts() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let link = Link(trial.account)
    let sessions = try trial.sessions(brain: link.runner)
    link.up()
    _ = try await trial.world.connected(1)
    let words = String(repeating: "\"é/😀\\", count: 40_000)
    link.say("runner.ready", ["words": words])
    link.say("runner.command")
    try await eventually { trial.world.heard.count == 3 }
    let parts = trial.world.heard
    #expect(parts.map { $0["more"] as? Bool } == [true, nil, nil])
    let whole = parts.dropLast().map { $0["text"] as! String }.joined()
    let same = (try JSONSerialization.jsonObject(with: Data(whole.utf8)) as? Fields)?["words"] as? String == words
    #expect(same)
    #expect(await sessions.close())
}

@MainActor
@Test func whatTheHelperSendsGoesOutOnItsOwnLinkOnly() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let link = Link(trial.account)
    let sessions = try trial.sessions(brain: link.runner)
    link.up()
    let old = try await trial.world.connected(1)["link"] as! String
    let helper = trial.world.helper
    func send(_ type: String, _ link: String) { helper.event("runner.send", ["text": "{\"type\":\"\(type)\"}", "link": link]) }
    send("runner.hello", old)
    try await eventually { link.sent == ["runner.hello"] }

    link.runner.disconnected()
    try await eventually { !helper.calls("runner.disconnect").isEmpty }
    link.up()
    let new = try await trial.world.connected(2)["link"] as! String
    #expect(new != old)
    send("runner.report", old)
    send("stop", new)
    send("runner.live", new)
    try await eventually { link.sent.count == 2 }
    #expect(link.sent == ["runner.hello", "runner.live"])
    #expect(await sessions.close())
}

@MainActor
@Test func anotherAccountsHelperNeverHearsOfThisConnection() async throws {
    let trial = try HarnessTrial(), other = try HarnessTrial()
    defer {
        trial.remove()
        other.remove()
    }
    let link = Link(nil)
    let mine = try trial.sessions(brain: link.runner), theirs = try other.sessions(brain: link.runner)
    link.up()
    #expect(link.runner.link == nil && link.arrived.isEmpty)
    link.account = trial.account
    link.runner.accountChanged()
    _ = try await trial.world.connected(1)

    // Signed in as someone else on the connection that was the first account's.
    link.account = other.account
    link.runner.accountChanged()
    #expect(link.runner.link == nil)
    link.say("runner.command")
    try await eventually { !trial.world.calls("runner.disconnect").isEmpty }
    #expect(trial.world.heard.isEmpty && other.world.spawned.isEmpty)

    link.runner.disconnected()
    link.up()
    _ = try await other.world.connected(1)
    link.say("runner.command")
    try await eventually { other.world.heard.count == 1 }
    #expect(trial.world.heard.isEmpty && trial.world.calls("runner.connect").count == 1)
    #expect(await mine.close())
    #expect(await theirs.close())
}

@MainActor
@Test func aBrainThatTakesNoWorkStartsNothing() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let link = Link(trial.account)
    let sessions = try trial.sessions(brain: link.runner)
    link.runner.connected(features: ["core.v1"])
    link.say("runner.command")
    #expect(!link.runner.receive("chat", Data("{}".utf8)))
    try await Task.sleep(for: .milliseconds(100))
    #expect(trial.world.spawned.isEmpty && link.arrived.isEmpty)
    #expect(await sessions.close())
}

@MainActor
@Test func aHelperThatWentToSleepWakesForTheNextFrame() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let link = Link(trial.account)
    let sessions = try trial.sessions(brain: link.runner)
    await sessions.retryAfter(.milliseconds(5))
    link.up()
    _ = try await trial.world.connected(1)
    trial.world.helper.exitIdle()
    while await sessions.current != nil { try await Task.sleep(for: .milliseconds(5)) }
    try await Task.sleep(for: .milliseconds(100))
    #expect(trial.world.spawned.count == 1)

    link.say("runner.command")
    _ = try await trial.world.connected(2)
    try await eventually { trial.world.helper.calls("runner.receive").count == 1 }
    let asked = trial.world.helper.methods
    #expect(asked.firstIndex(of: "runner.connect")! < asked.firstIndex(of: "runner.receive")!)
    #expect(trial.world.spawned.count == 2)
    #expect(await sessions.close())
}

@MainActor
@Test func aHelperThatKeepsFailingIsTriedAgainOnlyWhileTheLinkIsUp() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let link = Link(trial.account)
    let sessions = try trial.sessions(brain: link.runner)
    await sessions.retryAfter(.milliseconds(5))
    link.up()
    _ = try await trial.world.connected(1)
    for n in 2...6 {
        trial.world.helper.crash()
        _ = try await trial.world.connected(n)
    }
    #expect(await sessions.falls == 5)
    #expect(await sessions.nextWait == .milliseconds(160), "each wait is twice the one before")
    await sessions.retryAfter(.milliseconds(20))
    trial.world.helper.crash()
    link.runner.disconnected()
    try await Task.sleep(for: .milliseconds(1500))
    #expect(trial.world.spawned.count == 6)
    #expect(await sessions.close())
}

@MainActor
@Test func aTaskTheBrainBeganShowsAtOnceAndOnce() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let link = Link(trial.account)
    let sessions = try trial.sessions(brain: link.runner)
    _ = try await trial.ready(sessions)
    link.up()
    _ = try await trial.world.connected(1)
    trial.world.record("t9", ["title": "Fix the cart", "turnId": "turn-9", "commandId": "core-r1", "core": "thread-1"])
    let helper = trial.world.helper
    helper.event("thread.started", trial.world.list[0])
    helper.event("thread.started", trial.world.list[0])
    helper.event("turn.text", ["turnId": "turn-9", "text": "Looking."])
    try await sessions.until { $0.threads.first?.status == .running }
    let threads = await sessions.snapshot.threads
    #expect(threads.count == 1 && threads[0].title == "Fix the cart" && threads[0].core == "thread-1")
    let page = try JSONSerialization.jsonObject(with: await sessions.snapshot.payload(since: nil)) as! Fields
    #expect((page["threads"] as! [Fields])[0]["core"] as? String == "thread-1")
    helper.finish("t9")
    try await sessions.until { $0.threads.first?.status == .completed }
    #expect(trial.world.calls("turn.start").isEmpty && trial.world.calls("turn.message").isEmpty)
    #expect(await sessions.close())
}

@MainActor
@Test func aTokenForTheBrainsRunIsHandedOver() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let link = Link(trial.account)
    let sessions = try trial.sessions(brain: link.runner)
    link.up()
    _ = try await trial.world.connected(1)
    trial.world.helper.event("github.needed", ["host": "github.com", "repository": "acme/shop", "reason": "missing"])
    try await eventually { trial.world.calls("github.token").contains { $0["token"] as? String == FakeGitHub.secret } }
    #expect(trial.github.requests.count == 1)
    #expect(await sessions.close())
}

/// A task of the Brain's that runs, on a link that is up.
@MainActor
private func working(_ trial: HarnessTrial, _ link: Link) async throws -> HarnessSessions {
    let sessions = try trial.sessions(brain: link.runner)
    _ = try await trial.ready(sessions)
    link.up()
    _ = try await trial.world.connected(1)
    trial.world.record("t9", ["title": "Fix the cart", "turnId": "turn-9", "commandId": "core-r1", "core": "thread-1"])
    trial.world.helper.event("thread.started", trial.world.list[0])
    try await sessions.until { $0.threads.first?.status == .running }
    return sessions
}

@MainActor
@Test(arguments: [false, true], [false, true])
func aStopWhileTheHelperIsDownReachesTheNextOneBeforeTheBrainDoes(_ everything: Bool, _ listed: Bool) async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let link = Link(trial.account), held = Held()
    let sessions = try await working(trial, link)
    // Before the new helper says anything, or once it has said that the task is over.
    trial.world.prepare = { held.hold($0, listed ? "thread.list" : "hello") }
    trial.world.helper.crash()
    try await eventually { held.ids.count == 1 }
    #expect(await sessions.snapshot.working == ["Fix the cart"], "until the next one has it, it goes on")
    let id = await sessions.snapshot.threads[0].id
    let pressed = Task {
        if everything { return await sessions.stopAll() }
        return (try? await sessions.run(["type": "stop", "threadId": id], turnId: "turn-9")) != nil
    }
    while await sessions.store.stopped.isEmpty { try await Task.sleep(for: .milliseconds(5)) }
    let helper = trial.world.helper
    helper.on("thread.list", nil)
    helper.answer(held.ids[0], listed ? "thread.list" : "hello", [:])
    #expect(await pressed.value)
    _ = try await trial.world.connected(2)
    let asked = helper.methods
    #expect(helper.calls("runner.stop").first?["threadId"] as? String == (everything ? nil : "t9"))
    #expect(asked.firstIndex(of: "runner.stop")! < asked.firstIndex(of: "runner.connect")!)
    #expect(await sessions.snapshot.threads[0].status == .interrupted)
    #expect(await sessions.store.stopped.isEmpty)
    #expect(await sessions.close())
}

/// A run that was cut off is listed as stopped until the Brain is there again, or isn't listed yet right after a launch.
@MainActor
@Test(arguments: [false, true])
func stopEverythingReachesARunTheListCallsOver(_ launched: Bool) async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let link = Link(trial.account)
    trial.world.record("t9", ["title": "Fix the cart", "status": "stopped", "commandId": "core-r1", "core": "thread-1"])
    let sessions = try trial.sessions(brain: link.runner)
    if !launched {
        _ = try await trial.ready(sessions)
        try await sessions.until { $0.threads.first?.status == .interrupted }
    }
    #expect(await sessions.stopAll())
    #expect(trial.world.spawned.count == (launched ? 0 : 1), "no helper starts only for that")
    #expect(await sessions.store.stoppedAll == launched, "one that runs hears it at once, so it never ends what he starts later")
    link.up()
    _ = try await trial.world.connected(1)
    let helper = trial.world.helper, asked = helper.methods
    #expect(helper.calls("runner.stop").count == 1 && helper.calls("runner.stop")[0]["threadId"] == nil)
    #expect(asked.firstIndex(of: "runner.stop")! < asked.firstIndex(of: "runner.connect")!)
    #expect(await !sessions.store.stoppedAll)
    #expect(await sessions.close())
}

@MainActor
@Test func aStopTheHelperHasIsNotKeptThoughItIsntOverYet() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let link = Link(trial.account)
    let sessions = try await working(trial, link)
    trial.world.helper.on("turn.stop") { helper, id, _ in helper.reply(id, ["stopped": false, "unconfirmed": ["t9"]]) }
    let id = await sessions.snapshot.threads[0].id
    await #expect(throws: CodeError.unconfirmed) { try await sessions.run(["type": "stop", "threadId": id], turnId: "turn-9") }
    #expect(await sessions.store.stopped.isEmpty)
    #expect(await sessions.close())
}

@MainActor
@Test func aStopNoHelperAnsweredIsKeptForTheNextTimeRemyRuns() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let link = Link(trial.account), held = Held()
    let sessions = try await working(trial, link)
    trial.world.prepare = { held.hold($0, "hello") }
    trial.world.helper.crash()
    try await eventually { held.ids.count == 1 }
    let id = await sessions.snapshot.threads[0].id
    Task { try? await sessions.run(["type": "stop", "threadId": id], turnId: "turn-9") }
    try await sessions.until { $0.threads[0].status == .stopping }
    #expect(await sessions.store.stopped == ["t9"])

    // Remy is gone at this moment, and opened again.
    trial.world.prepare = nil
    let again = Link(trial.account)
    let next = try trial.sessions(brain: again.runner)
    again.up()
    _ = try await trial.world.connected(2)
    let asked = trial.world.helper.methods
    #expect(asked.firstIndex(of: "runner.stop")! < asked.firstIndex(of: "runner.connect")!)
    #expect(await next.store.stopped.isEmpty)
    #expect(await next.close())
}

@MainActor
@Test func aStopOfAWorkingHelperIsNotSentAgainByTheNext() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let link = Link(trial.account)
    let sessions = try await working(trial, link)
    let id = await sessions.snapshot.threads[0].id
    try await sessions.run(["type": "stop", "threadId": id], turnId: "turn-9")
    #expect(await sessions.store.stopped.isEmpty)
    trial.world.helper.crash()
    link.say("runner.command")
    try await eventually { trial.world.spawned.count == 2 }
    _ = try await trial.world.connected(2)
    #expect(trial.world.calls("runner.stop").isEmpty)
    #expect(await sessions.close())
}

@MainActor
@Test func aHelperThatCameAnotherWayHearsTheBrainWhileARetryStillWaits() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let link = Link(trial.account)
    let sessions = try trial.sessions(brain: link.runner)
    link.up()
    _ = try await trial.world.connected(1)
    await sessions.retryAfter(.seconds(600))
    trial.world.helper.crash()
    while await sessions.returning == nil { try await Task.sleep(for: .milliseconds(5)) }
    // He opens Code before the wait is over.
    _ = try await trial.ready(sessions)
    try await eventually { trial.world.helper.calls("runner.connect").count >= 1 }
    while await sessions.returning != nil { try await Task.sleep(for: .milliseconds(5)) }
    link.say("runner.ready")
    try await eventually { trial.world.heard.count == 1 }
    #expect(await sessions.close())
}

@MainActor
@Test func aFrameThatMeetsAHelperGoingToSleepWakesTheNextAtOnce() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let link = Link(trial.account)
    let sessions = try trial.sessions(brain: link.runner)
    link.up()
    _ = try await trial.world.connected(1)
    await sessions.retryAfter(.seconds(600))
    trial.world.helper.on("runner.receive") { helper, id, _ in
        helper.event("idle.exit", [:])
        helper.error(id, "unavailable")
        helper.exitIdle()
    }
    link.say("runner.command")
    _ = try await trial.world.connected(2)
    #expect(await sessions.falls == 0)
    #expect(await sessions.close())
}

private extension HarnessSessions {
    func retryAfter(_ wait: Duration) { firstWait = wait }
}
