import Foundation
import Synchronization
import Testing
@testable import RemyCode

// What he sent and nobody answers for: it never stands in the way of a Stop or of his other tasks.

private extension Life {
    var marks: [String] { (try? FileManager.default.contentsOfDirectory(atPath: folder.appending(path: "unsent").path)) ?? [] }

    func idle(_ sessions: HarnessSessions, _ folder: String, _ text: String) async throws -> (id: String, thread: String) {
        let task = try await trial.start(sessions, folder, text)
        world.helper.finish(task.thread)
        try await sessions.until { $0.thread(task.id)?.status == .completed }
        return task
    }
}

/// The helper took it and is gone, and no other one starts.
@Test(.timeLimit(.minutes(1)), arguments: ["stop", "stopAll", "unqueue"])
func aStopIsAnsweredWhileNoHelperStarts(_ how: String) async throws {
    let life = try Life(), world = life.world, tries = Atomic(0), broken = Atomic(false)
    defer { life.trial.remove() }
    let link = HelperLink {
        tries.add(1, ordering: .relaxed)
        if broken.load(ordering: .relaxed) { throw CodeError.unavailable }
        return CodeHelper(channel: world.spawn(), callLimit: .milliseconds(100))
    }
    let sessions = try HarnessSessions(directory: life.trial.directory, account: life.trial.account, link: link, github: life.trial.github, pick: { [project = life.trial.project] in project })
    let folder = try await life.trial.ready(sessions), queues = how == "unqueue"
    let task = queues ? try await life.trial.start(sessions, folder, "Fix the cart") : try await life.idle(sessions, folder, "Fix the cart")
    world.helper.on("turn.message") { helper, _, _ in
        broken.store(true, ordering: .relaxed)
        helper.crash()
    }
    let sending = Task { try await sessions.run(["type": "message", "threadId": task.id, "text": "Then docs", "delivery": queues ? "queue" : "steer"]) }
    try await eventually { broken.load(ordering: .relaxed) }
    try await sessions.until { $0.thread(task.id)?.queue?.isEmpty == false || $0.thread(task.id)?.status == .starting }
    let before = tries.load(ordering: .relaxed), asked = ContinuousClock.now
    let thread = try #require(await sessions.snapshot.thread(task.id))
    switch how {
    case "stop": try await sessions.run(["type": "stop", "threadId": task.id], turnId: thread.turnId)
    case "stopAll": #expect(await sessions.stopAll())
    default: try await sessions.run(["type": "unqueue", "threadId": task.id, "turnId": try #require(thread.queue?.first?.turnId)])
    }
    _ = try? await sending.value
    #expect(asked.duration(to: .now) < .seconds(5))
    try await Task.sleep(for: .milliseconds(300))
    #expect(tries.load(ordering: .relaxed) - before < 10, "a helper that can't start isn't tried without a pause")
    #expect(await sessions.snapshot.thread(task.id)?.status.active == false)
    #expect(life.marks.isEmpty)
    #expect(await sessions.close())
}

@Test func aMessageNoHelperAnswersDoesNotHoldBackTheOthersAfterARestart() async throws {
    let life = try Life(), world = life.world
    defer { life.trial.remove() }
    let first = try life.trial.sessions()
    let folder = try await life.trial.ready(first)
    let one = try await life.trial.start(first, folder, "One"), two = try await life.trial.start(first, folder, "Two")
    life.silence(world.helper, "turn.message")
    let sending = [(one.id, "One more"), (one.id, "One last"), (two.id, "Two more")].map { id, text in
        Task { try await first.run(["type": "message", "threadId": id, "text": text, "delivery": "queue"]) }
    }
    try await eventually { world.calls("turn.message").count == 3 }

    let second = try life.next()
    for task in [one, two] { world.record(task.thread, ["status": "running"]) }
    world.prepare = { helper in
        helper.on("turn.message") { helper, id, params in if params["threadId"] as? String != one.thread { helper.answer(id, "turn.message", params) } }
    }
    try await second.run(["type": "wake"])
    try await second.until { Set($0.thread(one.id)?.queue?.map(\.text) ?? []) == ["One more", "One last"] && $0.thread(two.id)?.queue?.map(\.text) == ["Two more"] }
    try await eventually { !life.saved.contains("Two more") }
    #expect(life.saved.contains("One more") && life.saved.contains("One last"))
    #expect(Set(life.sent("turn.message")).count == 3)
    #expect(await second.close())
    sending.forEach { $0.cancel() }
}

@Test func aProjectStaysWhileAMessageIsOnItsWayToIt() async throws {
    let life = try Life(), world = life.world, held = Held()
    defer { life.trial.remove() }
    let sessions = try life.trial.sessions()
    let folder = try await life.trial.ready(sessions), task = try await life.trial.start(sessions, folder, "Fix the cart")
    held.hold(world.helper, "turn.message")
    let sending = Task { try await sessions.run(["type": "message", "threadId": task.id, "text": "Then docs", "delivery": "queue"]) }
    try await eventually { held.ids.count == 1 }
    world.helper.finish(task.thread)
    try await sessions.until { $0.thread(task.id)?.status == .completed }
    await #expect(throws: CodeRefusal("A message is still on its way to this project. Take it back, or try again once it has gone.")) {
        try await sessions.run(["type": "removeFolder", "folderId": folder])
    }
    #expect(await sessions.snapshot.folders.count == 1)
    world.helper.error(held.ids[0], "invalid")
    await #expect(throws: (any Error).self) { try await sending.value }
    #expect(try await sessions.run(["type": "removeFolder", "folderId": folder]).folders.isEmpty)
    #expect(await sessions.close())
}

@Test func stopEverythingIsNotConfirmedWhileTheHelperSaysSomethingStillRuns() async throws {
    let life = try Life(), world = life.world
    defer { life.trial.remove() }
    let sessions = try life.trial.sessions()
    _ = try await life.idle(sessions, try await life.trial.ready(sessions), "Fix the cart")
    world.helper.on("runner.stop") { helper, id, _ in helper.reply(id, ["stopped": false]) }
    #expect(await sessions.stopAll() == false)
    world.helper.on("runner.stop", nil)
    #expect(await sessions.stopAll())
    #expect(await sessions.close())
}

/// He presses it before the first list, so the new helper hears of it while it still starts.
@Test func stopEverythingAtLaunchIsNotConfirmedWhenTheNewHelperSaysNo() async throws {
    let life = try Life(), world = life.world
    defer { life.trial.remove() }
    let first = try life.trial.sessions()
    _ = try await life.idle(first, try await life.trial.ready(first), "Fix the cart")
    let second = try life.next()
    world.prepare = { helper in helper.on("runner.stop") { helper, id, _ in helper.reply(id, ["stopped": false]) } }
    #expect(await second.stopAll() == false)
    #expect(world.calls("runner.stop").count == 1)
    world.helper.on("runner.stop", nil)
    #expect(await second.stopAll())
    #expect(await second.close())
}

/// Its task was over by the time Remy came back, so it begins the next turn and isn't also shown as waiting.
@Test(arguments: [false, true])
func aMessageSentAgainAfterARestartIsNotAlsoShownAsWaiting(_ fails: Bool) async throws {
    let life = try Life(), world = life.world, held = Held()
    defer { life.trial.remove() }
    let first = try life.trial.sessions()
    let task = try await life.trial.start(first, try await life.trial.ready(first), "Fix the cart")
    life.silence(world.helper, "turn.message")
    let sending = Task { try await first.run(["type": "message", "threadId": task.id, "text": "Then docs", "delivery": "queue"]) }
    try await eventually { world.calls("turn.message").count == 1 }
    let second = try life.next()
    world.record(task.thread, ["status": "completed"])
    world.prepare = { helper in held.hold(helper, "turn.message") }
    try await second.run(["type": "wake"])
    try await eventually { held.ids.count == 1 }
    try await second.until { $0.thread(task.id)?.status == .starting }
    #expect(await second.snapshot.thread(task.id)?.queue == nil)
    if fails {
        world.helper.error(held.ids[0], "limitReached")
        try await second.until { $0.thread(task.id)?.status.active == false }
        #expect(await second.snapshot.thread(task.id)?.queue == nil)
    }
    #expect(await second.close())
    sending.cancel()
}

/// The engine can't be asked what became of it, so the helper can't say no.
@Test(arguments: ["steer", "queue"], [true, false])
func aMessageTheHelperCanNotTellAboutYetIsAskedForAgain(_ delivery: String, _ idle: Bool) async throws {
    let life = try Life(), world = life.world
    defer { life.trial.remove() }
    let sessions = try life.trial.sessions()
    let folder = try await life.trial.ready(sessions)
    let task = idle ? try await life.idle(sessions, folder, "Fix the cart") : try await life.trial.start(sessions, folder, "Fix the cart")
    world.helper.on("turn.message") { helper, id, _ in helper.error(id, "unavailable", ["reason": "unsettled"]) }
    let sending = Task { try await sessions.run(["type": "message", "threadId": task.id, "text": "Then docs", "delivery": delivery]) }
    try await eventually { world.calls("turn.message").count == 2 }
    #expect(await sessions.snapshot.thread(task.id)?.status == (idle ? .starting : .running))
    #expect(life.saved.contains("docs"))
    world.helper.on("turn.message", nil)
    _ = try await sending.value
    try await eventually { !life.saved.contains("docs") }
    #expect(Set(life.sent("turn.message")).count == 1)
    #expect(await sessions.close())
}

/// The new turn number the message has by then isn't newer than his Stop.
@Test func stopEverythingAlsoTakesAMessagePutBackMeanwhile() async throws {
    let life = try Life(), world = life.world, held = Held()
    defer { life.trial.remove() }
    let sessions = try life.trial.sessions()
    let task = try await life.trial.start(sessions, try await life.trial.ready(sessions), "Fix the cart")
    held.hold(world.helper, "thread.stop")
    let stopping = Task { await sessions.stopAll() }
    try await eventually { held.ids.count == 1 }
    let turn = try #require(world.list.first?["turnId"] as? String)
    world.helper.event("turn.waits", ["turnId": "again", "threadId": task.thread, "text": "Fix the cart"])
    world.helper.event("turn.finished", ["turnId": "again", "outcome": "stopped"])
    world.helper.event("turn.finished", ["turnId": turn, "outcome": "stopped"])
    world.helper.reply(held.ids[0], ["stopped": true, "unconfirmed": [String]()])
    #expect(await stopping.value)
    #expect(await sessions.snapshot.thread(task.id)?.queue == nil)
    #expect(await sessions.close())
}

/// The engine had his words when he opened the task, and the agent didn't.
@Test(arguments: [false, true])
func wordsPutBackAfterTheConversationWasReadShowOnlyAsWaiting(_ meanwhile: Bool) async throws {
    let life = try Life(), world = life.world, held = Held()
    defer { life.trial.remove() }
    let sessions = try life.trial.sessions()
    let task = try await life.idle(sessions, try await life.trial.ready(sessions), "Fix the cart")
    world.helper.on("turn.message") { [world] helper, id, _ in
        world.say(task.thread, "user", "Then docs")
        helper.reply(id, ["turnId": "docs", "threadId": task.thread])
        helper.event("turn.thread", ["turnId": "docs", "threadId": task.thread])
    }
    try await sessions.run(["type": "message", "threadId": task.id, "text": "Then docs", "delivery": "steer"])
    try await sessions.until { $0.thread(task.id)?.status == .running }
    let items = world.conversation(task.thread)
    world.helper.event("turn.finished", ["turnId": "docs", "outcome": "crashed"])
    try await sessions.until { $0.thread(task.id)?.status == .interrupted }
    if meanwhile { held.hold(world.helper, "thread.read") }
    let opening = Task { try await sessions.run(["type": "open", "threadId": task.id]) }
    if meanwhile { try await eventually { held.ids.count == 1 } } else {
        _ = try await opening.value
        #expect(await life.words(sessions, task.id) == ["Fix the cart", "Then docs"])
    }
    world.helper.event("turn.waits", ["turnId": "again", "threadId": task.thread, "text": "Then docs"])
    try await sessions.until { $0.thread(task.id)?.queue?.map(\.text) == ["Then docs"] }
    if meanwhile {
        world.helper.on("thread.read") { helper, id, _ in helper.reply(id, ["items": Array(items.dropLast()), "more": false]) }
        world.helper.reply(held.ids[0], ["items": items, "more": false])
        _ = try await opening.value
    }
    #expect(await life.words(sessions, task.id) == ["Fix the cart"])
    #expect(await sessions.close())
}

@Test func whatWasAnsweredLeavesNoFileBehind() async throws {
    let life = try Life()
    defer { life.trial.remove() }
    let sessions = try life.trial.sessions()
    let task = try await life.trial.start(sessions, try await life.trial.ready(sessions), "Fix the cart")
    for text in ["Then docs", "Then tests"] { try await sessions.run(["type": "message", "threadId": task.id, "text": text, "delivery": "queue"]) }
    try await eventually { !life.saved.contains("Then") }
    #expect(life.marks.isEmpty)
    #expect(await sessions.close())
}

/// The next one goes as soon as the first one's turn says it began, not when it would have been asked for again.
@Test func aMessageIsNotKeptWaitingOnceTheOneBeforeItRuns() async throws {
    let life = try Life(), world = life.world
    defer { life.trial.remove() }
    let sessions = try life.trial.sessions(callLimit: .milliseconds(100))
    let task = try await life.idle(sessions, try await life.trial.ready(sessions), "Fix the cart")
    life.silence(world.helper, "turn.message")
    try await sessions.run(["type": "message", "threadId": task.id, "text": "Then docs", "delivery": "steer"])
    // By now it waits four seconds before it asks again.
    try await eventually { world.calls("turn.message").count >= 6 }
    world.helper.on("turn.message") { helper, id, params in
        helper.reply(id, ["turnId": params["text"] as? String == "Then docs" ? "docs" : "tests", "threadId": task.thread])
    }
    try await Task.sleep(for: .milliseconds(200))
    let began = ContinuousClock.now
    world.helper.event("turn.thread", ["turnId": "docs", "threadId": task.thread])
    try await sessions.run(["type": "message", "threadId": task.id, "text": "Then tests", "delivery": "queue"])
    #expect(began.duration(to: .now) < .seconds(2.5))
    #expect(await sessions.close())
}
