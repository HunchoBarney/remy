import Foundation
import Testing
@testable import RemyCode

// What he stops, takes back or forgets while the helper may have it without having said so.

extension FakeHarness {
    /// Takes a new task and says nothing, as when the link breaks right after.
    func swallowStart(_ world: HarnessWorld) {
        on("turn.start") { _, _, params in
            world.record("made", ["status": "queued", "turnId": "t-1", "commandId": params["commandId"]!, "queue": [["turnId": "t-1", "text": params["prompt"]!]]])
            world.remember(params["commandId"] as! String, ["turnId": "t-1", "threadId": "made"])
        }
    }
}

extension Life {
    /// The commands still kept as stopped.
    var revoked: [String] {
        let index = try? JSONSerialization.jsonObject(with: Data(saved.utf8)) as? Fields
        return ((index?["revoked"] as? Fields) ?? [:]).keys.sorted()
    }

    /// What the last helper was asked before its list, which is when it goes on with what was left.
    var beforeTheList: [String] { Array(world.helper.methods.prefix { $0 != "thread.list" }) }

    /// Nothing can be written any more, also not by root.
    func breakDisk() throws {
        let file = folder.appending(path: "harness.json")
        try FileManager.default.removeItem(at: file)
        try FileManager.default.createDirectory(at: file.appending(path: "in the way"), withIntermediateDirectories: true)
    }

    func mendDisk() throws { try FileManager.default.removeItem(at: folder.appending(path: "harness.json")) }
}

@Test(arguments: ["stop", "stopAll", "forget"], [true, false])
func whatHeStoppedBeforeTheHelperStartedNeverRuns(_ command: String, _ had: Bool) async throws {
    let life = try Life(), world = life.world
    defer { life.trial.remove() }
    let first = try life.trial.sessions()
    let folder = try await life.trial.ready(first)
    if had { world.helper.swallowStart(world) } else { life.silence(world.helper, "turn.start") }
    let id = try #require(try await first.run(["type": "send", "folderId": folder, "text": "Fix the cart"]).threads.first?.id)
    try await eventually { world.calls("turn.start").count == 1 }
    let sent = life.sent("turn.start")

    let second = try life.next()
    if had { world.record("made", ["status": "queued"]) }
    if command == "stopAll" { #expect(await second.stopAll()) } else { try await second.run(["type": "stop", "threadId": id], turnId: "") }
    // Nothing runs, so no helper is needed to say so. What may wait behind it only the helper knows.
    #expect(world.spawned.count == (command == "stopAll" ? 2 : 1))
    #expect(life.revoked == (command == "stopAll" ? [] : sent), "the next helper still has to hear of it")
    if command == "forget" { try await second.run(["type": "forget", "threadId": id]) }
    #expect(life.revoked == (command == "stop" ? sent : []))
    #expect(life.saved.contains("cart") == (command != "forget"))

    try await second.run(["type": "wake"])
    #expect(life.beforeTheList.contains("turn.revoke"))
    #expect(world.calls("turn.revoke").map { $0["commandIds"] as? [String] } == [sent])
    #expect(life.revoked.isEmpty)
    #expect(world.calls("turn.start").count == 1)
    #expect(world.list.map { $0["status"] as? String } == (had ? ["stopped"] : []))
    if command == "forget" {
        #expect(await second.snapshot.thread(id) == nil)
    } else {
        #expect(await second.snapshot.threads.map(\.id) == [id], "one task, not another beside it")
        #expect(await second.snapshot.thread(id)?.status == .interrupted)
        #expect(await life.words(second, id) == ["Fix the cart"])
    }
    #expect(await second.snapshot.working.isEmpty)
    #expect(await second.close())
}

@Test func nothingSentWhileTheHelperStartsGoesOutOnceEverythingWasStopped() async throws {
    let life = try Life(), world = life.world, hello = Held()
    defer { life.trial.remove() }
    let sessions = try life.trial.sessions()
    let folder = try await life.trial.ready(sessions), task = try await life.trial.start(sessions, folder, "First")
    world.helper.finish(task.thread)
    try await sessions.until { $0.thread(task.id)?.status == .completed }
    world.helper.exitIdle()
    while await sessions.current != nil { try await Task.sleep(for: .milliseconds(5)) }
    world.prepare = { hello.hold($0, "hello") }
    let made = Task { try await sessions.run(["type": "send", "folderId": folder, "text": "Fix the pear"]) }
    try await eventually { hello.ids.count == 1 && life.saved.contains("pear") }
    let turn = await sessions.snapshot.thread(task.id)?.turnId
    let more = Task { try await sessions.run(["type": "send", "folderId": folder, "threadId": task.id, "text": "And the plum"], turnId: turn) }
    try await eventually { life.saved.contains("plum") }
    let before = world.calls("turn.start").count
    #expect(await sessions.stopAll(), "none of it was sent")
    #expect(life.revoked.count == 2)

    world.helper.on("hello", nil)
    world.helper.answer(hello.ids[0], "hello", [:])
    for sending in [made, more] { await #expect(throws: (any Error).self, "he gets his words back") { try await sending.value } }
    #expect(world.calls("turn.start").count == before && world.calls("turn.message").isEmpty)
    #expect(life.beforeTheList.last == "turn.revoke" || life.beforeTheList.contains("turn.revoke"))
    #expect(life.revoked.isEmpty)
    #expect(await sessions.snapshot.working.isEmpty)
    #expect(await sessions.close())
}

@Test func aNewHelperIsAskedForNothingElseBeforeItSaysWhatHeStoppedIsOver() async throws {
    enum Answer: CaseIterable { case no, silence }
    for answer in Answer.allCases {
        let comment: Comment = "\(answer)"
        let life = try Life(), world = life.world, held = Held()
        defer { life.trial.remove() }
        let first = try life.trial.sessions()
        let folder = try await life.trial.ready(first)
        world.helper.swallowStart(world)
        let id = try #require(try await first.run(["type": "send", "folderId": folder, "text": "Fix the cart"]).threads.first?.id)
        try await eventually { world.calls("turn.start").count == 1 }
        let sent = life.sent("turn.start")

        let second = try life.next(callLimit: .milliseconds(300))
        try await second.run(["type": "stop", "threadId": id], turnId: "")
        world.prepare = { held.hold($0, "turn.revoke") }
        let waking = Task { try await second.run(["type": "wake"]) }
        try await eventually { held.ids.count == 1 }
        let asked = world.helper
        #expect(!asked.methods.contains("thread.list") && !asked.methods.contains("turn.start"), comment)
        if answer == .no {
            asked.reply(held.ids[0], ["stopped": false])
            _ = try await waking.value
            #expect(life.revoked == sent, "kept until it says yes")
            asked.on("turn.revoke") { helper, id, _ in helper.reply(id, ["stopped": false]) }
            #expect(await second.stopAll() == false, "what it began may still run")
            #expect(await second.snapshot.codex == .ready, "Code opens all the same")
            asked.on("turn.revoke", nil)
            #expect(await second.stopAll(), comment)
        } else {
            world.prepare = nil
            _ = try await waking.value
            try await second.run(["type": "wake"])
            #expect(world.helper !== asked && !asked.methods.contains("thread.list"), "one that doesn't answer is not used")
        }
        #expect(life.revoked.isEmpty, comment)
        #expect(await second.snapshot.thread(id)?.status == .interrupted, comment)
        #expect(world.calls("turn.start").count == 1, comment)
        #expect(await second.close(), comment)
    }
}

@Test(arguments: ["stop", "stopAll"], ["steer", "queue"])
func aStopIsConfirmedOnlyOnceTheUnansweredMessageIsOverToo(_ command: String, _ delivery: String) async throws {
    let life = try Life(), world = life.world
    defer { life.trial.remove() }
    let first = try life.trial.sessions()
    let folder = try await life.trial.ready(first), task = try await life.trial.start(first, folder, "Fix the cart")
    life.silence(world.helper, "turn.message")
    let sending = Task { try await first.run(["type": "message", "threadId": task.id, "text": "In blue", "delivery": delivery]) }
    try await eventually { world.calls("turn.message").count == 1 }
    let sent = life.sent("turn.message")
    world.helper.on("turn.revoke") { helper, id, _ in helper.reply(id, ["stopped": false]) }
    let turn = await first.snapshot.thread(task.id)?.turnId
    func press() async throws { try await first.run(["type": command, "threadId": task.id], turnId: turn) }
    await #expect(throws: CodeError.unconfirmed) { try await press() }
    #expect(world.calls("turn.revoke").last?["commandIds"] as? [String] == sent)
    #expect(await first.snapshot.thread(task.id)?.error == "Stop not confirmed.")
    #expect(life.revoked == sent)

    // Remy closes with that open, or he presses it again.
    let second = try life.next()
    try await second.run(["type": "wake"])
    #expect(life.beforeTheList.contains("turn.revoke") && life.revoked.isEmpty)
    #expect(world.calls("turn.message").count == 1, "the message isn't sent again")
    #expect(await second.close())
    sending.cancel()
}

@Test func aStopTriedAgainAlsoAsksForTheMessageThatWasNotConfirmed() async throws {
    let life = try Life(), world = life.world
    defer { life.trial.remove() }
    let sessions = try life.trial.sessions()
    let folder = try await life.trial.ready(sessions), task = try await life.trial.start(sessions, folder, "Fix the cart")
    life.silence(world.helper, "turn.message")
    let sending = Task { try await sessions.run(["type": "message", "threadId": task.id, "text": "In blue", "delivery": "steer"]) }
    try await eventually { world.calls("turn.message").count == 1 }
    world.helper.on("turn.revoke") { helper, id, _ in helper.reply(id, ["stopped": false]) }
    let turn = await sessions.snapshot.thread(task.id)?.turnId
    for _ in 0..<2 { await #expect(throws: CodeError.unconfirmed) { try await sessions.run(["type": "stop", "threadId": task.id], turnId: turn) } }
    world.helper.on("turn.revoke", nil)
    try await sessions.run(["type": "stop", "threadId": task.id], turnId: turn)
    #expect(await sessions.snapshot.thread(task.id)?.status == .interrupted)
    #expect(await sessions.snapshot.working.isEmpty && life.revoked.isEmpty)
    #expect(await sessions.close())
    sending.cancel()
}

@Test(arguments: ["stop", "stopAll"])
func aStartWhoseAnswerIsLostWhileItIsStoppedIsNotSentToTheNextHelper(_ command: String) async throws {
    let life = try Life(), world = life.world
    defer { life.trial.remove() }
    let sessions = try life.trial.sessions()
    let folder = try await life.trial.ready(sessions)
    world.helper.swallowStart(world)
    let task = try #require(try await sessions.run(["type": "send", "folderId": folder, "text": "Fix the cart"]).threads.first)
    try await eventually { world.calls("turn.start").count == 1 }
    world.prepare = { _ in world.record("made", ["status": "queued"]) }
    let stopping = Task { try await sessions.run(["type": command, "threadId": task.id], turnId: task.turnId) }
    try await sessions.until { $0.thread(task.id)?.status == .stopping }
    world.helper.crash()
    _ = try await stopping.value
    #expect(world.calls("turn.start").count == 1)
    #expect(world.spawned.count == 1 || life.beforeTheList.contains("turn.revoke"))
    try await sessions.run(["type": "wake"])
    #expect(life.revoked.isEmpty && world.list.map { $0["status"] as? String } == ["stopped"])
    #expect(await sessions.snapshot.threads.map(\.id) == [task.id])
    #expect(await sessions.snapshot.thread(task.id)?.status == .interrupted)
    #expect(await sessions.close())
}

@Test func aFollowUpStoppedBeforeItsAnswerLeavesWhatWaitsBehindIt() async throws {
    let life = try Life(), world = life.world
    defer { life.trial.remove() }
    let sessions = try life.trial.sessions(callLimit: .milliseconds(300))
    let folder = try await life.trial.ready(sessions), task = try await life.trial.start(sessions, folder, "First")
    world.helper.finish(task.thread)
    try await sessions.until { $0.thread(task.id)?.status == .completed }
    life.silence(world.helper, "turn.start")
    try await sessions.run(["type": "send", "folderId": folder, "threadId": task.id, "text": "Second"], turnId: await sessions.snapshot.thread(task.id)?.turnId)
    try await eventually { world.calls("turn.start").count == 2 }
    world.helper.on("turn.revoke") { helper, id, _ in helper.reply(id, ["stopped": false]) }
    let turn = await sessions.snapshot.thread(task.id)?.turnId
    await #expect(throws: CodeError.unconfirmed) { try await sessions.run(["type": "stop", "threadId": task.id], turnId: turn) }
    #expect(await sessions.snapshot.thread(task.id)?.error == "Stop not confirmed.")
    #expect(await sessions.snapshot.working.count == 1)
    world.helper.on("turn.revoke", nil)
    try await sessions.run(["type": "stop", "threadId": task.id], turnId: turn)
    #expect(world.calls("turn.start").count == 2 && world.calls("thread.stop").isEmpty, "its command names it, so the queue is left alone")
    #expect(world.calls("turn.revoke").allSatisfy { $0["commandIds"] as? [String] == life.sent("turn.start").suffix(1) })
    #expect(await sessions.snapshot.thread(task.id)?.status == .interrupted)
    #expect(await sessions.close())
}

/// It waits for the start to be answered, and would begin a turn of its own once the task is stopped.
@Test func aMessageBehindAStartThatIsStoppedGoesBackToHim() async throws {
    for answers in [true, false] {
        let life = try Life(), world = life.world, start = Held()
        defer { life.trial.remove() }
        let sessions = try life.trial.sessions()
        let folder = try await life.trial.ready(sessions)
        start.hold(world.helper, "turn.start")
        let task = try #require(try await sessions.run(["type": "send", "folderId": folder, "text": "First"]).threads.first)
        try await eventually { start.ids.count == 1 }
        let sending = Task { try await sessions.run(["type": "message", "threadId": task.id, "text": "Then docs", "delivery": "queue"]) }
        try await eventually { life.saved.contains("docs") }
        let stopping = Task { try await sessions.run(["type": "stop", "threadId": task.id], turnId: task.turnId) }
        try await sessions.until { $0.thread(task.id)?.status == .stopping }
        if answers { world.helper.answer(start.ids[0], "turn.start", world.calls("turn.start")[0]) } else { world.helper.crash() }
        _ = try await stopping.value
        await #expect(throws: (any Error).self) { try await sending.value }
        #expect(world.calls("turn.message").isEmpty && world.calls("turn.start").count == 1)
        #expect(await sessions.snapshot.thread(task.id)?.status == .interrupted)
        #expect(await sessions.snapshot.working.isEmpty)
        #expect(await sessions.close())
    }
}

@Test func aMessageTakenBackBeforeItsAnswerIsRevoked() async throws {
    let life = try Life(), world = life.world
    defer { life.trial.remove() }
    let sessions = try life.trial.sessions()
    let folder = try await life.trial.ready(sessions), task = try await life.trial.start(sessions, folder, "First")
    life.silence(world.helper, "turn.message")
    let sending = Task { try await sessions.run(["type": "message", "threadId": task.id, "text": "Then docs", "delivery": "queue"]) }
    try await sessions.until { $0.thread(task.id)?.queue?.count == 1 }
    try await eventually { world.calls("turn.message").count == 1 }
    let message = try #require(await sessions.snapshot.thread(task.id)?.queue?.first?.turnId)
    world.helper.on("turn.revoke") { helper, id, _ in helper.reply(id, ["stopped": false]) }
    await #expect(throws: CodeError.unconfirmed) { try await sessions.run(["type": "unqueue", "threadId": task.id, "turnId": message]) }
    #expect(await sessions.snapshot.thread(task.id)?.queue?.count == 1)
    world.helper.on("turn.revoke", nil)
    try await sessions.run(["type": "unqueue", "threadId": task.id, "turnId": message])
    #expect(world.calls("turn.revoke").last?["commandIds"] as? [String] == life.sent("turn.message"))
    #expect(await sessions.snapshot.thread(task.id)?.queue == nil && life.revoked.isEmpty)
    #expect(await sessions.snapshot.thread(task.id)?.status == .running, "the turn before it goes on")
    world.helper.crash()
    _ = try? await sessions.run(["type": "wake"])
    #expect(world.calls("turn.message").count == 1)
    #expect(await sessions.close())
    sending.cancel()
}

@Test func forgettingATaskAlsoForgetsWhatWasOnItsWayToIt() async throws {
    let life = try Life(), world = life.world
    defer { life.trial.remove() }
    let first = try life.trial.sessions()
    let folder = try await life.trial.ready(first), task = try await life.trial.start(first, folder, "First")
    world.helper.finish(task.thread)
    try await first.until { $0.thread(task.id)?.status == .completed }
    life.silence(world.helper, "turn.message")
    let sending = Task { try await first.run(["type": "message", "threadId": task.id, "text": "Then docs", "delivery": "queue"]) }
    try await eventually { world.calls("turn.message").count == 1 }

    let second = try life.next()
    try await second.run(["type": "forget", "threadId": task.id])
    #expect(life.beforeTheList.contains("turn.revoke"))
    #expect(world.calls("turn.revoke").map { $0["commandIds"] as? [String] } == [life.sent("turn.message")])
    #expect(world.helper.calls("turn.start").isEmpty && world.helper.calls("turn.message").isEmpty)
    #expect(await second.snapshot.threads.isEmpty && !life.saved.contains("docs"))
    #expect(await second.close())
    sending.cancel()
}

@Test func aTaskWhoseStartWasNeverConfirmedIsForgottenAtTheHelperToo() async throws {
    let life = try Life(), world = life.world
    defer { life.trial.remove() }
    let first = try life.trial.sessions()
    let folder = try await life.trial.ready(first)
    life.silence(world.helper, "turn.start")
    let id = try #require(try await first.run(["type": "send", "folderId": folder, "text": "Fix the cart"]).threads.first?.id)
    try await eventually { world.calls("turn.start").count == 1 }
    let second = try life.next(callLimit: .milliseconds(300))
    world.prepare = { life.silence($0, "turn.start") }
    try await second.run(["type": "wake"])
    try await second.until { $0.thread(id)?.status == .failed }
    #expect(world.calls("turn.revoke").isEmpty)
    try await second.run(["type": "forget", "threadId": id])
    #expect(world.calls("turn.revoke").last?["commandIds"] as? [String] == Array(Set(life.sent("turn.start"))))
    #expect(await second.snapshot.threads.isEmpty && !life.saved.contains("cart"))
    #expect(await second.close())
}

// MARK: what isn't sent by itself

@Test func whatCanNotBeSavedIsNotSent() async throws {
    let life = try Life(), world = life.world
    defer { life.trial.remove() }
    let sessions = try life.trial.sessions()
    let folder = try await life.trial.ready(sessions), task = try await life.trial.start(sessions, folder, "First")
    try life.breakDisk()
    let refusal = CodeRefusal("Remy couldn’t save this on your Mac, so it wasn’t sent. Try again.")
    await #expect(throws: refusal) { try await sessions.run(["type": "send", "folderId": folder, "text": "Second"]) }
    await #expect(throws: refusal) { try await sessions.run(["type": "message", "threadId": task.id, "text": "Second", "delivery": "queue"]) }
    #expect(world.calls("turn.start").count == 1 && world.calls("turn.message").isEmpty)
    let shown = await sessions.snapshot
    #expect(shown.threads.map(\.id) == [task.id] && shown.thread(task.id)?.queue == nil)
    #expect(await sessions.close())
}

@Test func aStopOfWhatDoesNotShowAsATaskYetNeedsTheFileToo() async throws {
    let life = try Life(), world = life.world, hello = Held()
    defer { life.trial.remove() }
    let sessions = try life.trial.sessions()
    let folder = try await life.trial.ready(sessions)
    world.helper.exitIdle()
    while await sessions.current != nil { try await Task.sleep(for: .milliseconds(5)) }
    world.prepare = { hello.hold($0, "hello") }
    let sending = Task { try await sessions.run(["type": "send", "folderId": folder, "text": "Fix the pear"]) }
    try await eventually { hello.ids.count == 1 && life.saved.contains("pear") }
    try life.breakDisk()
    #expect(await sessions.snapshot.threads.isEmpty)
    #expect(await sessions.stopAll() == false)
    try life.mendDisk()
    #expect(await sessions.stopAll())
    #expect(life.revoked.count == 1)
    world.helper.on("hello", nil)
    world.helper.answer(hello.ids[0], "hello", [:])
    await #expect(throws: (any Error).self) { try await sending.value }
    #expect(world.calls("turn.start").isEmpty)
    #expect(await sessions.close())
}

@Test func aStopThatCanNotBeSavedIsNotConfirmedWithoutAHelper() async throws {
    let life = try Life(), world = life.world
    defer { life.trial.remove() }
    let first = try life.trial.sessions()
    let folder = try await life.trial.ready(first)
    world.helper.swallowStart(world)
    let id = try #require(try await first.run(["type": "send", "folderId": folder, "text": "Fix the cart"]).threads.first?.id)
    try await eventually { world.calls("turn.start").count == 1 }
    let second = try life.next()
    try life.breakDisk()
    #expect(await second.stopAll() == false)
    #expect(await second.snapshot.thread(id)?.error == "Stop not confirmed.")
    try life.mendDisk()
    #expect(await second.stopAll())
    #expect(await second.snapshot.thread(id)?.status == .interrupted)
    #expect(life.revoked.isEmpty && world.calls("turn.start").count == 1)
    #expect(await second.close())
}

/// The start was saved and then nothing can be written any more, so the file still has it when he stops the task.
@Test(arguments: ["stop", "stopAll"], [true, false])
func aStopTheFileKnowsNothingOfIsNotConfirmed(_ command: String, _ recovers: Bool) async throws {
    let life = try Life(), world = life.world
    defer { life.trial.remove() }
    let first = try life.trial.sessions()
    let folder = try await life.trial.ready(first)
    // It is stopped before its agent began, so the helper keeps nothing but its answer.
    world.helper.on("turn.start") { helper, id, params in
        world.remember(params["commandId"] as! String, ["turnId": "t-1", "threadId": "made"])
        helper.reply(id, ["turnId": "t-1", "threadId": "made"])
    }
    world.helper.on("turn.stop") { helper, id, _ in
        helper.event("turn.finished", ["turnId": "t-1", "outcome": "stopped"])
        helper.reply(id, ["stopped": true])
    }
    world.helper.on("thread.stop") { helper, id, _ in
        helper.event("turn.finished", ["turnId": "t-1", "outcome": "stopped"])
        helper.reply(id, ["stopped": true, "unconfirmed": [String]()])
    }
    let task = try #require(try await first.run(["type": "send", "folderId": folder, "text": "Fix the cart"]).threads.first)
    while await first.lives[task.id]?.thread == nil { try await Task.sleep(for: .milliseconds(5)) }
    let file = life.saved
    try life.breakDisk()
    world.helper.event("turn.workspace", ["turnId": "t-1", "threadId": "made", "path": "/worktrees/made", "branch": "remy/made", "base": "main", "baseCommit": "abcdef0123"])
    try await first.until { $0.thread(task.id)?.path != nil }
    func press() async throws { try await first.run(["type": command, "threadId": task.id], turnId: task.turnId) }
    for _ in 0..<2 {
        await #expect(throws: CodeError.unconfirmed) { try await press() }
        #expect(await first.snapshot.thread(task.id)?.error == "Stop not confirmed.")
        #expect(await first.snapshot.working.count == 1)
    }
    #expect(world.calls("turn.stop").count + world.calls("thread.stop").count == 1, "the helper has said yes already")
    if recovers {
        // It is saved as soon as that works again, without him.
        try life.mendDisk()
        try await first.until { $0.thread(task.id)?.status == .interrupted && $0.working.isEmpty }
        #expect(!life.saved.contains("cart"))
        #expect(await first.stopAll())
        #expect(await first.close())
        return
    }
    #expect(await first.close())
    try life.mendDisk()
    try Data(file.utf8).write(to: life.folder.appending(path: "harness.json"))
    let sent = life.sent("turn.start")
    for _ in 0..<2 {
        let later = try life.next()
        try await later.run(["type": "wake"])
        try await later.until { $0.thread(task.id)?.status == .failed }
        #expect(await life.words(later, task.id) == ["Fix the cart"])
        #expect(await later.close())
    }
    #expect(Set(life.sent("turn.start")) == Set(sent), "never under a new command, which the helper would run")
    #expect(world.list.isEmpty)
}

@Test(arguments: ["unqueue", "forget"])
func takingBackOrForgettingNeedsTheFileToo(_ command: String) async throws {
    let life = try Life(), world = life.world
    defer { life.trial.remove() }
    let sessions = try life.trial.sessions()
    let folder = try await life.trial.ready(sessions), task = try await life.trial.start(sessions, folder, "First")
    life.silence(world.helper, "turn.message")
    let sending = Task { try await sessions.run(["type": "message", "threadId": task.id, "text": "Then docs", "delivery": "queue"]) }
    try await eventually { world.calls("turn.message").count == 1 }
    let message = try #require(await sessions.snapshot.thread(task.id)?.queue?.first?.turnId)
    if command == "forget" {
        world.helper.finish(task.thread)
        try await sessions.until { $0.thread(task.id)?.status == .completed }
    }
    try life.breakDisk()
    await #expect(throws: CodeError.unconfirmed) { try await sessions.run(["type": command, "threadId": task.id, "turnId": message]) }
    #expect(world.calls("thread.forget").isEmpty, "nothing is deleted before that")
    #expect(await sessions.snapshot.threads.map(\.id) == [task.id])
    try life.mendDisk()
    if command == "forget" { try await sessions.run(["type": "forget", "threadId": task.id]) }
    try await eventually { !life.saved.isEmpty && !life.saved.contains("\"ended\":null") && life.revoked.isEmpty }
    #expect(await sessions.close())
    sending.cancel()
    let next = try life.next()
    try await next.run(["type": "wake"])
    #expect(world.calls("turn.message").count == 1)
    #expect(await next.close())
}

@Test(arguments: [true, false])
func aStartIsNotSentToAnotherProjectInTheSameFolder(_ restarted: Bool) async throws {
    let life = try Life(), world = life.world, hello = Held()
    defer { life.trial.remove() }
    let first = try life.trial.sessions()
    let folder = try await life.trial.ready(first)
    let reason = "This folder is another project now. Start this task again."
    if restarted {
        life.silence(world.helper, "turn.start")
        let id = try #require(try await first.run(["type": "send", "folderId": folder, "text": "Fix the cart", "includeUncommitted": true]).threads.first?.id)
        try await eventually { world.calls("turn.start").count == 1 }
        world.add(project: life.trial.project.path, id: "p2")
        for _ in 0..<2 {
            let later = try life.next()
            try await later.run(["type": "wake"])
            try await later.until { $0.thread(id)?.status == .failed }
            #expect(await later.snapshot.thread(id)?.error == reason)
            #expect(await life.words(later, id) == ["Fix the cart"])
            #expect(life.revoked.isEmpty && world.calls("turn.revoke").count == 1, "the helper was told, before he is asked to start it again")
            #expect(await later.close())
        }
        #expect(world.calls("turn.start").count == 1)
        #expect(world.calls("turn.revoke").map { $0["commandIds"] as? [String] } == [life.sent("turn.start")], "should the helper have it after all, it won't run beside the new one")
    } else {
        // It changes while the helper starts for what he just sent.
        world.helper.exitIdle()
        while await first.current != nil { try await Task.sleep(for: .milliseconds(5)) }
        world.prepare = { hello.hold($0, "hello") }
        let sending = Task { try await first.run(["type": "send", "folderId": folder, "text": "Fix the cart"]) }
        try await eventually { hello.ids.count == 1 && life.saved.contains("cart") }
        world.add(project: life.trial.project.path, id: "p2")
        world.helper.on("hello", nil)
        world.helper.answer(hello.ids[0], "hello", [:])
        await #expect(throws: CodeRefusal(reason)) { try await sending.value }
        #expect(world.calls("turn.start").isEmpty)
        try await first.run(["type": "send", "folderId": folder, "text": "Fix the cart"])
        try await eventually { world.calls("turn.start").count == 1 }
        #expect((world.calls("turn.start")[0]["workspace"] as? Fields)?["projectId"] as? String == "p2", "sent again, he means the one that is there")
        #expect(await first.close())
    }
}

@Test func aTaskFromBeforeInAFolderThatChangedIsStillFollowed() async throws {
    let life = try Life(), world = life.world
    defer { life.trial.remove() }
    let first = try life.trial.sessions()
    let folder = try await life.trial.ready(first), task = try await life.trial.start(first, folder, "Fix the cart")
    let second = try life.next()
    world.record(task.thread, ["status": "completed", "turnId": NSNull()])
    world.add(project: life.trial.project.path, id: "p2")
    try await second.run(["type": "wake"])
    #expect(await second.snapshot.thread(task.id)?.status == .completed)
    #expect(await second.snapshot.working.isEmpty)
    #expect(await second.close())
}

@Test func whatIsOlderThanTheHelpersMemoryWaitsForHim() async throws {
    for (days, sends) in [(5.9, true), (6.1, false)] {
        for message in [true, false] {
            let comment: Comment = "\(days) days, \(message ? "a message" : "a task")"
            let life = try Life(), world = life.world
            defer { life.trial.remove() }
            let first = try life.trial.sessions()
            let folder = try await life.trial.ready(first), task = try await life.trial.start(first, folder, "First")
            let method = message ? "turn.message" : "turn.start"
            life.silence(world.helper, method)
            let before = world.calls(method).count
            let sending = Task {
                if message { try await first.run(["type": "message", "threadId": task.id, "text": "Fix the cart", "delivery": "queue"]) }
                if !message { try await first.run(["type": "send", "folderId": folder, "text": "Fix the cart"]) }
            }
            try await eventually { world.calls(method).count == before + 1 }
            let file = life.folder.appending(path: "harness.json")
            var index = try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: file)) as? Fields)
            var starts = try #require(index["starts"] as? [Fields])
            #expect(starts.count == 1, comment)
            starts[0]["at"] = HarnessSessions.now(-days * 86_400)
            index["starts"] = starts
            try JSONSerialization.data(withJSONObject: index).write(to: file)

            let second = try life.next()
            try await second.run(["type": "wake"])
            let id = message ? task.id : try #require(starts[0]["taskId"] as? String)
            if sends {
                try await eventually { world.calls(method).count == before + 2 }
            } else {
                try await second.until { $0.thread(id)?.error?.contains("more than 6 days ago") == true }
                #expect(world.calls(method).count == before + 1, comment)
                try await second.run(["type": "open", "threadId": id])
                #expect(await life.words(second, id)?.last == "Fix the cart", comment)
                #expect(await second.snapshot.working.isEmpty, comment)
            }
            #expect(await second.close(), comment)
            sending.cancel()
        }
    }
}

// MARK: what waits behind it

/// The only place is taken. He stops a task that hasn't begun, and a message he had queued behind it stays with it.
@Test func whatWaitsBehindATaskHeStoppedBeforeItBeganStaysWithIt() async throws {
    enum Stops: CaseIterable { case afterClosing, atOnce, withItsFolder, onceListed }
    for stops in Stops.allCases {
        for forgets in [false, true] {
            let comment: Comment = "\(stops), \(forgets ? "forgets it" : "goes on")"
            let life = try Life(), world = life.world
            defer { life.trial.remove() }
            /// The engine has nothing of the task until he goes on.
            @Sendable func prepare(_ helper: FakeHarness) {
                helper.on("thread.read") { helper, id, params in
                    world.conversation("made").isEmpty ? helper.error(id, "stale") : helper.answer(id, "thread.read", params)
                }
                helper.on("turn.stop") { helper, id, _ in
                    world.record("made", ["status": "stopped", "queue": [["turnId": "t-2", "text": "Then docs"]]])
                    helper.event("turn.finished", ["turnId": "t-1", "outcome": "stopped"])
                    helper.reply(id, ["stopped": true])
                }
            }
            let first = try life.trial.sessions { helper in prepare(helper) }
            let folder = try await life.trial.ready(first)
            world.helper.on("turn.start") { helper, id, params in
                world.record("made", ["status": "queued", "turnId": "t-1", "commandId": params["commandId"]!, "queue": [["turnId": "t-1", "text": params["prompt"]!]]])
                world.remember(params["commandId"] as! String, ["turnId": "t-1", "threadId": "made"])
                helper.reply(id, ["turnId": "t-1", "threadId": "made"])
            }
            world.helper.on("turn.message") { helper, id, _ in
                world.record("made", ["queue": [["turnId": "t-1", "text": "Fix the cart"], ["turnId": "t-2", "text": "Then docs"]]])
                helper.reply(id, ["turnId": "t-2", "threadId": "made"])
            }
            let id = try #require(try await first.run(["type": "send", "folderId": folder, "text": "Fix the cart"]).threads.first?.id)
            try await first.run(["type": "message", "threadId": id, "text": "Then docs", "delivery": "queue"])
            if stops == .withItsFolder || stops == .onceListed {
                world.helper.event("turn.workspace", ["turnId": "t-1", "threadId": "made", "path": "/worktrees/made", "branch": "remy/made", "base": "main", "baseCommit": "abcdef0123"])
                try await first.until { $0.thread(id)?.path != nil }
            }
            world.prepare = prepare
            func next() throws -> HarnessSessions {
                let status = world.list[0]["status"] as! String
                let sessions = try life.next()
                world.record("made", ["status": status])
                return sessions
            }
            var sessions = stops == .atOnce || stops == .withItsFolder ? first : try next()
            try await sessions.run(["type": "stop", "threadId": id], turnId: stops == .atOnce || stops == .withItsFolder ? await first.snapshot.thread(id)?.turnId : "")
            for round in 0..<3 {
                if round > 0 { sessions = try next() }
                try await sessions.run(["type": "wake"])
                for _ in 0..<2 {
                    let task = await sessions.snapshot.thread(id)
                    #expect(await sessions.snapshot.threads.map(\.id) == [id], comment)
                    #expect(task?.status == .interrupted && task?.queue?.map(\.text) == ["Then docs"], comment)
                    try await sessions.run(["type": "open", "threadId": id])
                    #expect(await life.words(sessions, id) == ["Fix the cart"], comment)
                }
                #expect(await sessions.snapshot.working.isEmpty, comment)
            }
            if forgets {
                // The page removes a task's folder first, and the helper never made this one.
                world.helper.on("workspace.remove") { helper, id, _ in helper.error(id, "stale") }
                try await sessions.run(["type": "removeWorkspace", "threadId": id])
                #expect(await sessions.snapshot.thread(id)?.workspaceMissing == nil, comment)
                try await sessions.run(["type": "forget", "threadId": id])
                world.forget("made")
                #expect(!life.saved.contains("cart") && !life.saved.contains("docs"), comment)
                let last = try life.next()
                try await last.run(["type": "wake"])
                #expect(await last.snapshot.threads.isEmpty, comment)
                #expect(await last.close(), comment)
            } else {
                world.helper.on("turn.message") { helper, id, params in
                    world.say("made", "user", params["text"] as! String)
                    world.record("made", ["status": "running", "turnId": "t-3"])
                    helper.reply(id, ["turnId": "t-3", "threadId": "made"])
                    helper.event("turn.thread", ["turnId": "t-3", "threadId": "made"])
                }
                try await sessions.run(["type": "message", "threadId": id, "text": "Go on", "delivery": stops == .atOnce ? "queue" : "steer"])
                try await eventually { world.calls("turn.message").count == 2 && !life.saved.contains("Go on") }
                #expect(!life.saved.contains("cart"), "he went on, and nothing old is kept")
            }
            #expect(await sessions.close(), comment)
        }
    }
}

@Test func aStoppedTaskTheAgentWorkedOnLeavesNoWordsOnThisMac() async throws {
    let life = try Life(), world = life.world
    defer { life.trial.remove() }
    let sessions = try life.trial.sessions()
    let folder = try await life.trial.ready(sessions), task = try await life.trial.start(sessions, folder, "Fix the cart")
    try await sessions.run(["type": "message", "threadId": task.id, "text": "Then docs", "delivery": "queue"])
    world.helper.event("turn.delta", ["turnId": try #require(await sessions.lives[task.id]?.turn), "text": "Looking"])
    try await sessions.until { $0.thread(task.id)?.steps.last?.text == "Looking" }
    try await sessions.run(["type": "stop", "threadId": task.id], turnId: await sessions.snapshot.thread(task.id)?.turnId)
    #expect(await sessions.snapshot.thread(task.id)?.queue?.map(\.text) == ["Then docs"])
    #expect(!life.saved.contains("cart") && !life.saved.contains("docs"))
    #expect(await sessions.close())
}

/// Remy is open again and Code is not. Only the helper knows what waits behind a task that isn't at work.
@Test(arguments: ["stopped", "completed"], [true, false])
func stopEverythingBeforeTheFirstListReachesWhatOnlyTheHelperKnows(_ status: String, _ lists: Bool) async throws {
    let life = try Life(), world = life.world
    defer { life.trial.remove() }
    let first = try life.trial.sessions()
    let folder = try await life.trial.ready(first), task = try await life.trial.start(first, folder, "Fix the cart")
    world.helper.event("turn.finished", ["turnId": try #require(await first.lives[task.id]?.turn), "outcome": status])
    try await first.until { $0.thread(task.id)?.status.active == false }
    #expect(await first.close())
    world.record(task.thread, ["status": status, "queue": [["turnId": "t-2", "text": "Then docs"]]])
    world.prepare = { helper in
        helper.on("thread.stop") { helper, id, params in
            world.record(params["threadId"] as! String, ["queue": [Any]()])
            helper.reply(id, ["stopped": true, "unconfirmed": [String]()])
        }
        if !lists { helper.on("thread.list") { helper, id, _ in helper.error(id, "unavailable") } }
    }

    let second = try life.next()
    #expect(await second.stopAll() == lists)
    #expect(world.calls("thread.stop").map { $0["threadId"] as? String } == (lists ? [task.thread] : []))
    if lists {
        #expect(await second.snapshot.thread(task.id)?.queue == nil)
        let spawned = world.spawned.count
        #expect(await second.stopAll())
        #expect(world.spawned.count == spawned && world.calls("thread.stop").count == 1, "nothing is left to stop")
    }
    #expect(await second.close())
}

@Test func stopEverythingWithoutAnyTaskNeedsNoHelper() async throws {
    let life = try Life()
    defer { life.trial.remove() }
    let first = try life.trial.sessions()
    _ = try await life.trial.ready(first)
    #expect(await first.close())
    let second = try life.next()
    #expect(await second.stopAll())
    #expect(life.world.spawned.count == 1)
    #expect(await second.close())
}

/// The helper drops a task that never began once nothing waits behind it. What he said in it is only here then.
@Test func hisWordsStayWhenHeTakesBackWhatWaitedBehindThem() async throws {
    let life = try Life(), world = life.world
    defer { life.trial.remove() }
    let first = try life.trial.sessions()
    let folder = try await life.trial.ready(first)
    world.helper.on("turn.start") { helper, id, params in
        world.record("made", ["status": "queued", "turnId": "t-1", "commandId": params["commandId"]!, "queue": [["turnId": "t-1", "text": params["prompt"]!]]])
        helper.reply(id, ["turnId": "t-1", "threadId": "made"])
    }
    world.helper.on("turn.message") { helper, id, _ in helper.reply(id, ["turnId": "t-2", "threadId": "made"]) }
    world.helper.on("turn.stop") { helper, id, _ in
        helper.event("turn.finished", ["turnId": "t-1", "outcome": "stopped"])
        helper.reply(id, ["stopped": true])
    }
    let id = try #require(try await first.run(["type": "send", "folderId": folder, "text": "Fix the cart"]).threads.first?.id)
    try await first.run(["type": "message", "threadId": id, "text": "Then docs", "delivery": "queue"])
    try await first.run(["type": "stop", "threadId": id], turnId: await first.snapshot.thread(id)?.turnId)
    let waiting = try #require(await first.snapshot.thread(id)?.queue?.first)
    try await first.run(["type": "unqueue", "threadId": id, "turnId": waiting.turnId])
    #expect(await first.close())
    world.forget("made")
    world.prepare = { helper in
        for method in ["thread.read", "turn.start", "turn.message", "workspace.remove"] { helper.on(method) { helper, id, _ in helper.error(id, "stale") } }
    }

    for round in 0..<3 {
        let sessions = try life.next()
        try await sessions.run(["type": "wake"])
        let task = await sessions.snapshot.thread(id)
        #expect(task?.status == .interrupted && task?.title == "Fix the cart" && task?.queue == nil, "round \(round)")
        try await sessions.run(["type": "open", "threadId": id])
        #expect(await life.words(sessions, id) == ["Fix the cart"], "round \(round)")
        if round == 1 {
            try await sessions.run(["type": "message", "threadId": id, "text": "Go on", "delivery": "steer"])
            try await sessions.until { $0.thread(id)?.error == "This task can’t go on. Start a new one." }
            #expect(await life.words(sessions, id) == ["Fix the cart", "Go on"])
            try await sessions.run(["type": "open", "threadId": id])
            #expect(await life.words(sessions, id) == ["Fix the cart", "Go on"])
        }
        if round == 2 {
            try await sessions.run(["type": "removeWorkspace", "threadId": id])
            try await sessions.run(["type": "forget", "threadId": id])
            #expect(!life.saved.contains("cart"))
        }
        #expect(await sessions.close())
    }
    let last = try life.next()
    try await last.run(["type": "wake"])
    #expect(await last.snapshot.threads.isEmpty)
    #expect(await last.close())
}

/// He stops it and forgets it before Code is open. The helper kept it for what waits behind it.
@Test func aTaskHeForgetsBeforeTheFirstListDoesNotComeBack() async throws {
    let life = try Life(), world = life.world
    defer { life.trial.remove() }
    let first = try life.trial.sessions()
    let folder = try await life.trial.ready(first)
    world.helper.swallowStart(world)
    let id = try #require(try await first.run(["type": "send", "folderId": folder, "text": "Fix the cart"]).threads.first?.id)
    try await eventually { world.calls("turn.start").count == 1 }
    world.record("made", ["queue": [["turnId": "t-1", "text": "Fix the cart"], ["turnId": "t-2", "text": "Then docs"]]])
    world.prepare = { helper in
        helper.on("thread.forget") { helper, id, params in
            world.forget(params["threadId"] as! String)
            helper.reply(id, ["forgotten": true])
        }
    }
    let second = try life.next()
    try await second.run(["type": "stop", "threadId": id], turnId: "")
    try await second.run(["type": "removeWorkspace", "threadId": id])
    try await second.run(["type": "forget", "threadId": id])
    #expect(await second.snapshot.threads.isEmpty && world.list.isEmpty && !life.saved.contains("cart"))
    #expect(await second.close())
}

/// The project his task was started in is gone, so the helper refuses what would make it go on.
@Test(arguments: [false, true])
func aMessageRefusedBecauseItsProjectIsGoneGoesBackToHimAndTheRestStaysHeld(_ closed: Bool) async throws {
    let life = try Life(), world = life.world, why = "The project this task was started in isn’t there any more."
    defer { life.trial.remove() }
    let first = try life.trial.sessions()
    let folder = try await life.trial.ready(first), task = try await life.trial.start(first, folder, "Fix the cart")
    world.helper.event("turn.finished", ["turnId": try #require(await first.lives[task.id]?.turn), "outcome": "stopped"])
    try await first.until { $0.thread(task.id)?.status == .interrupted }
    #expect(await first.close())
    world.record(task.thread, ["status": "stopped", "queue": [["turnId": "t-2", "text": "Then docs"]]])
    world.prepare = { helper in helper.on("turn.message") { helper, id, _ in helper.error(id, "invalid", ["reason": "notFound", "detail": why]) } }

    var sessions = try life.next()
    try await sessions.run(["type": "wake"])
    try await sessions.run(["type": "open", "threadId": task.id])
    if closed {
        life.silence(world.helper, "turn.message")
        let sending = Task { [sessions] in try await sessions.run(["type": "message", "threadId": task.id, "text": "Go on", "delivery": "steer"]) }
        try await eventually { world.calls("turn.message").count == 1 }
        #expect(await sessions.close())
        _ = await sending.result
        sessions = try life.next()
        try await sessions.run(["type": "wake"])
        try await sessions.until { $0.thread(task.id)?.error == why }
        try await sessions.run(["type": "open", "threadId": task.id])
        #expect(await life.words(sessions, task.id) == ["Fix the cart", "Go on"])
    } else {
        do {
            try await sessions.run(["type": "message", "threadId": task.id, "text": "Later", "delivery": "queue"])
            Issue.record("It wasn't refused")
        } catch { #expect((error as? CodeRefusal)?.message == why) }
        #expect(await life.words(sessions, task.id) == ["Fix the cart"], "the page has it again")
        // One that goes ahead of what waits shows in the task, with the reason.
        try await sessions.run(["type": "message", "threadId": task.id, "text": "Go on", "delivery": "steer"])
        try await sessions.until { $0.thread(task.id)?.error == why }
        try await sessions.run(["type": "open", "threadId": task.id])
        #expect(await life.words(sessions, task.id) == ["Fix the cart", "Go on"])
    }
    let shown = await sessions.snapshot.thread(task.id)
    #expect(shown?.status.active == false && shown?.queue?.map(\.text) == ["Then docs"])
    #expect(await sessions.snapshot.working.isEmpty)
    #expect(await sessions.close())
}
