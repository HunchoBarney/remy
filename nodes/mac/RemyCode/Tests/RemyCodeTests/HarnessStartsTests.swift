import Foundation
import Testing
@testable import RemyCode

// Remy closing before the helper has answered. The sessions of before are left as they are, as when a process is killed,
// and new ones read what was saved.

private struct Life {
    let trial: HarnessTrial
    var world: HarnessWorld { trial.world }

    init() throws { trial = try HarnessTrial() }

    var folder: URL { trial.directory.appending(path: trial.account.uuidString) }
    var saved: String { (try? String(contentsOf: folder.appending(path: "harness.json"), encoding: .utf8)) ?? "" }
    func sent(_ method: String) -> [String] { world.calls(method).compactMap { $0["commandId"] as? String } }

    /// Remy is gone, and the helper with it.
    func next(_ log: @escaping CodeLog = { _ in }) throws -> HarnessSessions {
        world.interruptAll()
        let link = HelperLink { [world] in CodeHelper(channel: world.spawn()) }
        return try HarnessSessions(directory: trial.directory, account: trial.account, link: link, github: trial.github, pick: { [project = trial.project] in project }, log: log)
    }

    /// Takes a request, and does it when `done`, but never answers.
    func silence(_ helper: FakeHarness, _ method: String, done: ((Fields) -> Fields)? = nil) {
        helper.on(method) { [world] _, _, params in
            if let done { world.remember(params["commandId"] as! String, done(params)) }
        }
    }

    func words(_ sessions: HarnessSessions, _ id: String) async -> [String]? { await sessions.snapshot.thread(id)?.steps.map(\.text) }
}

@Test(arguments: [false, true])
func aNewTaskOutlivesRemyAndIsMadeOnce(_ had: Bool) async throws {
    let life = try Life(), world = life.world
    defer { life.trial.remove() }
    let first = try life.trial.sessions()
    let folder = try await life.trial.ready(first)
    life.silence(world.helper, "turn.start", done: had ? { params in
        world.record("made", ["status": "queued", "turnId": "t-1", "title": params["title"]!, "queue": [["turnId": "t-1", "text": params["prompt"]!]]])
        return ["turnId": "t-1", "threadId": "made"]
    } : nil)
    let id = try #require(try await first.run(["type": "send", "folderId": folder, "text": "Fix the pear cart", "context": "cart.ts", "base": "dev", "startFromOrigin": true,
                                               "includeUncommitted": true, "model": "gpt-5.5", "effort": "low", "mode": "ask"]).threads.first?.id)
    try await eventually { world.calls("turn.start").count == 1 }
    #expect(life.saved.contains("pear"))
    func mode(_ url: URL) throws -> Int? { try FileManager.default.attributesOfItem(atPath: url.path)[.posixPermissions] as? Int }
    #expect(try mode(life.folder.appending(path: "harness.json")) == 0o600)
    #expect(try mode(life.folder) == 0o700)

    let notes = HarnessNotes(), second = try life.next(notes.add)
    if had { world.record("made", ["status": "queued"]) }
    let shown = try #require(await second.snapshot.thread(id))
    #expect(shown.status == .starting && shown.title == "Fix the pear cart" && shown.steps.map(\.text) == ["Fix the pear cart"] && shown.loaded)
    #expect(await second.snapshot.working.isEmpty, "nothing works before there is a helper")
    try await second.run(["type": "wake"])
    try await eventually { world.calls("turn.start").count == 2 }
    if had {
        world.record("made", ["status": "running", "queue": [Any]()])
        world.helper.event("turn.thread", ["turnId": "t-1", "threadId": "made"])
    }
    try await second.until { $0.thread(id)?.status == .running }
    #expect(await second.snapshot.threads.map(\.id) == [id], "one task, under the id the page had")
    #expect(await life.words(second, id) == ["Fix the pear cart"])
    let calls = world.calls("turn.start").map { NSDictionary(dictionary: $0) }
    #expect(calls[0] == calls[1], "the same start, down to its command")
    if !had { try await eventually { !life.saved.contains("pear") } }
    world.helper.event("turn.finished", ["turnId": try #require(await second.lives[id]?.turn), "outcome": "completed"])
    try await second.until { $0.thread(id)?.status == .completed }
    #expect(!life.saved.contains("pear"), "the helper has his words now")
    #expect(!notes.events.contains { "\($0) \($0.line)".contains("pear") })
    #expect(await second.close())

    let third = try life.next()
    try await third.run(["type": "wake"])
    #expect(world.calls("turn.start").count == 2, "an answered one is never sent again")
    #expect(await third.close())
}

@Test func aTaskSentWhileTheHelperStartsOutlivesRemy() async throws {
    let life = try Life(), world = life.world, hello = Held()
    defer { life.trial.remove() }
    let first = try life.trial.sessions()
    let folder = try await life.trial.ready(first)
    world.helper.exitIdle()
    while await first.current != nil { try await Task.sleep(for: .milliseconds(5)) }
    world.prepare = { hello.hold($0, "hello") }
    let sending = Task { try await first.run(["type": "send", "folderId": folder, "text": "Fix the cart"]) }
    try await eventually { hello.ids.count == 1 }
    world.prepare = nil
    let second = try life.next()
    let id = try #require(await second.snapshot.threads.first?.id)
    try await second.run(["type": "wake"])
    try await second.until { $0.thread(id)?.status == .running }
    #expect(world.calls("turn.start").count == 1)
    #expect(await second.close())
    sending.cancel()
}

@Test func aTaskThatWasMadeAndEndedWithoutAnAnswerIsAskedForOnce() async throws {
    let life = try Life(), world = life.world
    defer { life.trial.remove() }
    let first = try life.trial.sessions()
    let folder = try await life.trial.ready(first)
    life.silence(world.helper, "turn.start") { _ in
        world.record("made", ["status": "running", "turnId": "t-1"])
        return ["turnId": "t-1", "threadId": "made"]
    }
    let id = try #require(try await first.run(["type": "send", "folderId": folder, "text": "Fix the cart"]).threads.first?.id)
    try await eventually { world.calls("turn.start").count == 1 }
    for _ in 0..<2 {
        let later = try life.next()
        try await later.run(["type": "wake"])
        try await later.until { $0.thread(id)?.status == .interrupted }
        #expect(await later.snapshot.threads.map(\.id) == [id])
        #expect(world.calls("turn.start").count == 2)
        #expect(!life.saved.contains("cart"))
        #expect(await later.close())
    }
}

/// A helper that ends while it makes a task's folder undoes the task. All it may keep is its answer.
@Test func aTaskWhoseFolderWasBeingMadeOutlivesRemy() async throws {
    enum Ends: CaseIterable { case killed, answerKept, quit, stopped }
    for ends in Ends.allCases {
        let comment: Comment = "\(ends)"
        let life = try Life(), world = life.world
        defer { life.trial.remove() }
        let first = try life.trial.sessions()
        let folder = try await life.trial.ready(first)
        world.helper.on("turn.start") { helper, id, params in
            if ends != .killed { world.remember(params["commandId"] as! String, ["turnId": "t-1", "threadId": "made"]) }
            helper.reply(id, ["turnId": "t-1", "threadId": "made"])
            helper.event("turn.thread", ["turnId": "t-1", "threadId": "made"])
        }
        let id = try #require(try await first.run(["type": "send", "folderId": folder, "text": "Fix the cart"]).threads.first?.id)
        try await first.until { $0.thread(id)?.status == .running }
        world.helper.on("turn.stop") { helper, id, _ in
            helper.event("turn.finished", ["turnId": "t-1", "outcome": "stopped"])
            helper.reply(id, ["stopped": true])
        }
        if ends == .stopped { try await first.run(["type": "stop", "threadId": id], turnId: await first.snapshot.thread(id)?.turnId) }
        if ends == .quit {
            world.helper.on("shutdown") { helper, id, params in
                helper.event("turn.finished", ["turnId": "t-1", "outcome": "stopped"])
                helper.answer(id, "shutdown", params)
            }
            #expect(await first.close(), comment)
        }

        let second = try life.next()
        try await second.run(["type": "wake"])
        if ends == .stopped {
            #expect(await second.snapshot.threads.isEmpty, "he stopped it, and nothing of it is left")
            #expect(world.calls("turn.start").count == 1)
        } else {
            try await second.until("\(ends)") { $0.thread(id)?.status == .running && $0.thread(id)?.path != nil }
            #expect(await second.snapshot.threads.map(\.id) == [id], comment)
            #expect(await life.words(second, id) == ["Fix the cart"], comment)
            #expect(Set(life.sent("turn.start")).count == (ends == .killed ? 1 : 2), comment)
            #expect(world.list.count == 1, comment)
            #expect(!life.saved.contains("cart"), comment)
        }
        #expect(await second.close())
    }
}

@Test func aStartTheHelperTurnsDownComesBackWithTheReasonAndIsNotTriedAgain() async throws {
    enum Why: CaseIterable { case refused, gone }
    for why in Why.allCases {
        let life = try Life(), world = life.world
        defer { life.trial.remove() }
        let first = try life.trial.sessions()
        let folder = try await life.trial.ready(first)
        life.silence(world.helper, "turn.start")
        let id = try #require(try await first.run(["type": "send", "folderId": folder, "text": "Fix the cart"]).threads.first?.id)
        try await eventually { world.calls("turn.start").count == 1 }

        let reason = why == .refused ? "This branch isn’t there any more." : "This folder has moved."
        if why == .refused { world.prepare = { $0.on("turn.start") { helper, id, _ in helper.error(id, "invalid", ["reason": "unknownBase", "detail": reason]) } } }
        if why == .gone { world.refuse(life.trial.project.path, ["reason": "notFound", "detail": reason]) }
        for _ in 0..<2 {
            let later = try life.next()
            try await later.run(["type": "wake"])
            try await later.until { $0.thread(id)?.status == .failed }
            #expect(await later.snapshot.thread(id)?.error == reason)
            #expect(await life.words(later, id) == ["Fix the cart"])
            #expect(world.calls("turn.start").count == (why == .refused ? 2 : 1), "once, and never again")
            await #expect(throws: CodeRefusal.self) { try await later.run(["type": "message", "threadId": id, "text": "Go", "delivery": "queue"]) }
            #expect(await later.snapshot.working.isEmpty)
            #expect(await later.close())
        }
        let last = try life.next()
        // The page removes a task's folder first.
        try await last.run(["type": "removeWorkspace", "threadId": id])
        try await last.run(["type": "forget", "threadId": id])
        #expect(await last.snapshot.threads.isEmpty)
        #expect(await last.close())
        #expect(try await life.next().snapshot.threads.isEmpty)
        #expect(!life.saved.contains("cart"))
    }
}

@Test(arguments: ["stop", "stopAll"], [true, false])
func aStartHeStoppedIsNotSentAgain(_ command: String, _ before: Bool) async throws {
    let life = try Life(), world = life.world
    defer { life.trial.remove() }
    let first = try life.trial.sessions()
    let folder = try await life.trial.ready(first)
    life.silence(world.helper, "turn.start")
    let task = try #require(try await first.run(["type": "send", "folderId": folder, "text": "Fix the cart"]).threads.first)
    try await eventually { world.calls("turn.start").count == 1 }
    let stopping = before ? Task { try await first.run(["type": command, "threadId": task.id], turnId: task.turnId) } : nil
    if before { try await first.until { $0.thread(task.id)?.status == .stopping } }

    let second = try life.next()
    if !before { try await second.run(["type": command, "threadId": task.id], turnId: "") }
    for _ in 0..<2 {
        #expect(await second.snapshot.thread(task.id)?.status == .interrupted)
        #expect(await life.words(second, task.id) == ["Fix the cart"])
        try await second.run(["type": "wake"])
    }
    #expect(world.calls("turn.start").count == 1)
    #expect(await second.snapshot.working.isEmpty)
    #expect(await second.close())
    stopping?.cancel()
}

@Test func aMessageToATaskOutlivesRemyAndRunsOnce() async throws {
    enum Then: CaseIterable { case lost, had, started, refused }
    for then in Then.allCases {
        let comment: Comment = "\(then)"
        let life = try Life(), world = life.world
        defer { life.trial.remove() }
        let first = try life.trial.sessions()
        let folder = try await life.trial.ready(first), task = try await life.trial.start(first, folder, "Fix the cart")
        world.helper.finish(task.thread)
        try await first.until { $0.thread(task.id)?.status == .completed }
        let method = then == .started ? "turn.start" : "turn.message"
        life.silence(world.helper, method, done: then == .had ? { _ in
            // It ran and was over before Remy closed.
            world.say(task.thread, "user", "Then docs")
            world.record(task.thread, ["status": "completed", "turnId": "docs"])
            return ["turnId": "docs", "threadId": task.thread]
        } : nil)
        let before = world.calls(method).count
        if then == .started {
            try await first.run(["type": "send", "folderId": folder, "threadId": task.id, "text": "Then docs"], turnId: await first.snapshot.thread(task.id)?.turnId)
        } else {
            try await first.run(["type": "message", "threadId": task.id, "text": "Then docs", "delivery": "steer"])
        }
        try await eventually { world.calls(method).count == before + 1 }

        if then == .lost {
            world.prepare = { $0.on("turn.message") { helper, id, _ in
                world.say(task.thread, "user", "Then docs")
                world.record(task.thread, ["status": "running", "turnId": "docs"])
                helper.reply(id, ["turnId": "docs", "threadId": task.thread])
                helper.event("turn.thread", ["turnId": "docs", "threadId": task.thread])
            } }
        }
        if then == .refused { world.prepare = { $0.on("turn.message") { helper, id, _ in helper.error(id, "invalid", ["detail": "Its folder is gone."]) } } }
        let second = try life.next()
        try await second.run(["type": "wake"])
        try await eventually { world.calls(method).count == before + 2 }
        let commands = life.sent(method).suffix(2)
        #expect(Set(commands).count == 1, comment)
        switch then {
        case .lost, .started: try await second.until("\(then)") { $0.thread(task.id)?.status == .running }
        case .had: try await second.until("\(then)") { $0.thread(task.id)?.status == .completed }
        case .refused:
            try await second.until("\(then)") { $0.thread(task.id)?.status == .failed }
            #expect(await second.snapshot.thread(task.id)?.error == "Its folder is gone.")
        }
        try await second.run(["type": "open", "threadId": task.id])
        #expect(await life.words(second, task.id) == ["Fix the cart", "Then docs"], comment)
        #expect(life.saved.contains("docs") == (then == .refused), comment)
        #expect(await second.close())

        let third = try life.next()
        try await third.run(["type": "wake"])
        try await third.run(["type": "open", "threadId": task.id])
        #expect(world.calls(method).count == before + 2, comment)
        #expect(await life.words(third, task.id) == ["Fix the cart", "Then docs"], comment)
        #expect(await third.close())
    }
}

@Test func aMessageQueuedBehindAWaitingTaskOutlivesRemy() async throws {
    for stops in [false, true] {
        let life = try Life(), world = life.world
        defer { life.trial.remove() }
        let first = try life.trial.sessions()
        let folder = try await life.trial.ready(first), task = try await life.trial.start(first, folder, "Fix the cart")
        let turn = try #require(world.list.first?["turnId"] as? String)
        life.silence(world.helper, "turn.message")
        let sending = Task { try await first.run(["type": "message", "threadId": task.id, "text": "Then docs", "delivery": "queue"]) }
        try await eventually { world.calls("turn.message").count == 1 }
        let stopping = stops ? Task { try await first.run(["type": "stopAll"]) } : nil
        if stops { try await eventually { world.calls("thread.stop").count == 1 } }

        let second = try life.next()
        world.record(task.thread, ["status": "queued", "queue": [["turnId": turn, "text": "Fix the cart"]]])
        try await second.run(["type": "wake"])
        if stops {
            try await Task.sleep(for: .milliseconds(100))
            #expect(world.calls("turn.message").count == 1, "he stopped everything")
        } else {
            try await second.until { $0.thread(task.id)?.queue?.map(\.text) == ["Fix the cart", "Then docs"] }
            try await eventually { !life.saved.contains("docs") }
            #expect(Set(life.sent("turn.message")).count == 1 && world.calls("turn.message").count == 2)
        }
        #expect(await second.close())
        sending.cancel()
        stopping?.cancel()
    }
}

// MARK: his own words

@Test func hisWordsShowOnceWhenATaskGoesOnByItself() async throws {
    // When he opens it: while it waits, once its turn began, or when the engine has his words.
    enum Opens: CaseIterable { case waiting, begun, there }
    for opens in Opens.allCases {
        for same in [false, true] {
            let comment: Comment = "\(opens), \(same ? "the same words as before" : "new words")"
            let life = try Life(), world = life.world
            defer { life.trial.remove() }
            let first = try life.trial.sessions()
            let folder = try await life.trial.ready(first), task = try await life.trial.start(first, folder, "Go on")
            world.say(task.thread, "assistant", "Done once")
            world.helper.finish(task.thread)
            try await first.until { $0.thread(task.id)?.status == .completed }
            #expect(await first.close())
            let words = same ? "Go on" : "Then docs"

            let second = try life.next()
            world.record(task.thread, ["status": "queued", "turnId": "next", "queue": [["turnId": "next", "text": words]]])
            try await second.run(["type": "wake"])
            func open() async throws { try await second.run(["type": "open", "threadId": task.id]) }
            if opens == .waiting { try await open() }
            world.record(task.thread, ["status": "running", "queue": [Any]()])
            world.helper.event("turn.thread", ["turnId": "next", "threadId": task.thread])
            try await second.until { $0.thread(task.id)?.status == .running }
            if opens != .there {
                try await open()
                #expect(await life.words(second, task.id) == ["Go on", "Done once", words], comment)
                try await open()
                #expect(await life.words(second, task.id) == ["Go on", "Done once", words], comment)
            }
            world.say(task.thread, "user", words)
            try await open()
            #expect(await life.words(second, task.id) == ["Go on", "Done once", words], comment)
            world.helper.event("turn.delta", ["turnId": "next", "text": "Done twice"])
            try await second.until { $0.thread(task.id)?.steps.last?.text == "Done twice" }
            world.say(task.thread, "assistant", "Done twice")
            try await open()
            #expect(await life.words(second, task.id) == ["Go on", "Done once", words, "Done twice"], comment)
            world.helper.finish(task.thread)
            try await second.until { $0.thread(task.id)?.status == .completed }
            try await open()
            #expect(await life.words(second, task.id) == ["Go on", "Done once", words, "Done twice"], comment)
            #expect(await second.close())
        }
    }
}

@Test(arguments: [true, false])
func aTaskStoppedBeforeItsAgentBeganKeepsHisWords(_ known: Bool) async throws {
    let life = try Life(), world = life.world
    defer { life.trial.remove() }
    let sessions = try life.trial.sessions()
    let folder = try await life.trial.ready(sessions)
    world.helper.on("turn.start") { helper, id, params in
        world.record("made", ["status": "running", "turnId": "t-1"])
        helper.reply(id, ["turnId": "t-1", "threadId": "made"])
        helper.event("turn.thread", ["turnId": "t-1", "threadId": "made"])
    }
    let id = try #require(try await sessions.run(["type": "send", "folderId": folder, "text": "Fix the cart"]).threads.first?.id)
    try await sessions.until { $0.thread(id)?.status == .running }
    try await sessions.run(["type": "open", "threadId": id])
    #expect(await life.words(sessions, id) == ["Fix the cart"])
    try await sessions.run(["type": "stop", "threadId": id], turnId: await sessions.snapshot.thread(id)?.turnId)
    // The helper has an empty conversation, or none at all.
    if !known { world.helper.on("thread.read") { helper, id, _ in helper.error(id, "stale") } }
    try await sessions.run(["type": "open", "threadId": id])
    #expect(await sessions.snapshot.thread(id)?.status == .interrupted)
    #expect(await life.words(sessions, id) == ["Fix the cart"])
    #expect(await sessions.close())
}

@Test func aLongTurnReadOnlyInPartDoesNotRepeatHisWordsAtItsEnd() async throws {
    let life = try Life(), world = life.world
    defer { life.trial.remove() }
    let sessions = try life.trial.sessions()
    let folder = try await life.trial.ready(sessions), task = try await life.trial.start(sessions, folder, "Long one")
    for i in 0..<150 { world.say(task.thread, "assistant", "line \(i)") }
    world.helper.finish(task.thread)
    try await sessions.until { $0.thread(task.id)?.status == .completed }
    try await sessions.run(["type": "open", "threadId": task.id])
    #expect(await life.words(sessions, task.id)?.last == "line 149")
    #expect(await life.words(sessions, task.id)?.contains("Long one") == false)
    #expect(await sessions.close())
}

// MARK: before the first list

@Test(arguments: [nil, "stop", "stopAll"])
func aTaskThatWaitsIsNotShownAsStoppedBeforeTheListIsIn(_ command: String?) async throws {
    let life = try Life(), world = life.world, list = Held()
    defer { life.trial.remove() }
    let first = try life.trial.sessions()
    let folder = try await life.trial.ready(first), task = try await life.trial.start(first, folder, "Fix the cart")
    let turn = try #require(world.list.first?["turnId"] as? String)

    let second = try life.next()
    world.record(task.thread, ["status": "queued", "queue": [["turnId": turn, "text": "Fix the cart"]]])
    world.prepare = { list.hold($0, "thread.list") }
    #expect(await second.snapshot.thread(task.id)?.status == .starting)
    let waking = Task { try await second.run([ "type": "wake"]) }
    try await eventually { list.ids.count == 1 }
    #expect(await second.snapshot.thread(task.id)?.status == .starting)
    #expect(await second.snapshot.working.isEmpty)
    let stopping = command.map { command in Task { try await second.run(["type": command, "threadId": task.id], turnId: "") } }
    if command != nil { try await Task.sleep(for: .milliseconds(50)) }
    world.helper.on("thread.list", nil)
    world.helper.answer(list.ids[0], "thread.list", [:])
    _ = try await waking.value
    _ = try await stopping?.value
    #expect(await second.snapshot.thread(task.id)?.status == (command == nil ? .starting : .interrupted))
    #expect(await second.snapshot.working.count == (command == nil ? 1 : 0))
    #expect(world.calls("turn.stop").count == (command == "stop" ? 1 : 0) && world.calls("thread.stop").count == (command == "stopAll" ? 1 : 0))
    #expect(await second.close())
}

@Test func stopEverythingReachesATaskFromBeforeWithoutAHelperYet() async throws {
    let life = try Life(), world = life.world
    defer { life.trial.remove() }
    let first = try life.trial.sessions()
    let folder = try await life.trial.ready(first), task = try await life.trial.start(first, folder, "Fix the cart")
    let turn = try #require(world.list.first?["turnId"] as? String)
    let second = try life.next()
    world.record(task.thread, ["status": "queued", "queue": [["turnId": turn, "text": "Fix the cart"], ["turnId": "docs", "text": "Then docs"]]])
    #expect(await second.stopAll())
    #expect(world.calls("thread.stop").count == 1)
    #expect(await second.snapshot.thread(task.id)?.queue == nil)
    #expect(await second.close())
}

@Test func openingATaskBeforeTheEngineHasHisNextWordsKeepsWhatWasSaidBefore() async throws {
    let life = try Life(), world = life.world
    defer { life.trial.remove() }
    let sessions = try life.trial.sessions()
    let folder = try await life.trial.ready(sessions), task = try await life.trial.start(sessions, folder, "First")
    try await sessions.run(["type": "message", "threadId": task.id, "text": "Second", "delivery": "queue"])
    let second = try #require(await sessions.lives[task.id]?.messages.first?.turn), first = try #require(await sessions.lives[task.id]?.turn)
    world.say(task.thread, "assistant", "First done")
    world.helper.event("turn.delta", ["turnId": first, "text": "First done"])
    world.helper.finish(task.thread)
    try await sessions.until { $0.thread(task.id)?.status == .completed }
    world.record(task.thread, ["status": "running", "turnId": second])
    world.helper.event("turn.thread", ["turnId": second, "threadId": task.thread])
    try await sessions.until { $0.thread(task.id)?.status == .running }
    for _ in 0..<2 {
        try await sessions.run(["type": "open", "threadId": task.id])
        #expect(await life.words(sessions, task.id) == ["First", "First done", "Second"])
    }
    #expect(await sessions.close())
}

@Test func aMessageForAWaitingTaskIsJoinedOrGivenBack() async throws {
    for joins in [true, false] {
        let life = try Life(), world = life.world
        defer { life.trial.remove() }
        let first = try life.trial.sessions()
        let folder = try await life.trial.ready(first), task = try await life.trial.start(first, folder, "Fix the cart")
        let turn = try #require(world.list.first?["turnId"] as? String)
        life.silence(world.helper, "turn.message")
        let sending = Task { try await first.run(["type": "message", "threadId": task.id, "text": "In blue", "delivery": "steer"]) }
        try await eventually { world.calls("turn.message").count == 1 }

        let second = try life.next()
        world.record(task.thread, ["status": "queued", "queue": [["turnId": turn, "text": "Fix the cart"]]])
        world.prepare = { $0.on("turn.message") { helper, id, _ in
            if joins { helper.reply(id, ["turnId": turn, "threadId": task.thread]) } else { helper.error(id, "invalid", ["detail": "Not now."]) }
        } }
        try await second.run(["type": "wake"])
        try await second.until { $0.thread(task.id).map { joins ? $0.queue?.map(\.text) == ["Fix the cart\n\nIn blue"] : $0.error == "Not now." } == true }
        #expect(await second.snapshot.thread(task.id)?.status == .starting, "its own turn still waits")
        world.record(task.thread, ["status": "running", "queue": [Any]()])
        world.helper.event("turn.thread", ["turnId": turn, "threadId": task.thread])
        try await second.until { $0.thread(task.id)?.status == .running }
        try await second.run(["type": "open", "threadId": task.id])
        #expect(await life.words(second, task.id)?.last == (joins ? "Fix the cart\n\nIn blue" : "Fix the cart"))
        #expect(life.saved.contains("blue") != joins)
        #expect(await second.close())
        sending.cancel()
    }
}

@Test func theSameWordsSentTwiceInARowShowForEachTurn() async throws {
    let life = try Life(), world = life.world
    defer { life.trial.remove() }
    let sessions = try life.trial.sessions()
    let folder = try await life.trial.ready(sessions), task = try await life.trial.start(sessions, folder, "First")
    for _ in 0..<2 { try await sessions.run(["type": "message", "threadId": task.id, "text": "Go on", "delivery": "queue"]) }
    let turns = try #require(await sessions.lives[task.id]?.messages.compactMap(\.turn))
    #expect(turns.count == 2)
    func end() async throws {
        world.helper.finish(task.thread)
        try await sessions.until { $0.thread(task.id)?.status == .completed }
    }
    func begin(_ turn: String) async throws {
        world.record(task.thread, ["status": "running", "turnId": turn])
        world.helper.event("turn.thread", ["turnId": turn, "threadId": task.thread])
        try await sessions.until { $0.thread(task.id)?.status == .running }
    }
    try await end()
    try await begin(turns[0])
    world.say(task.thread, "user", "Go on")
    world.say(task.thread, "assistant", "Once")
    try await Task.sleep(for: .milliseconds(10))
    try await end()
    try await sessions.run(["type": "open", "threadId": task.id])
    #expect(await life.words(sessions, task.id) == ["First", "Go on", "Once"])
    try await begin(turns[1])
    try await sessions.run(["type": "open", "threadId": task.id])
    #expect(await life.words(sessions, task.id) == ["First", "Go on", "Once", "Go on"])
    #expect(await sessions.close())
}

@Test func newsThatArrivesWhileTheListIsReadAgainCountsAfterIt() async throws {
    let life = try Life(), world = life.world, list = Held()
    defer { life.trial.remove() }
    let sessions = try life.trial.sessions()
    let folder = try await life.trial.ready(sessions), task = try await life.trial.start(sessions, folder, "Fix the cart")
    let turn = try #require(await sessions.lives[task.id]?.turn)
    world.helper.on("changes.status") { helper, id, _ in helper.error(id, "stale", ["reason": "workspaceMissing", "detail": "Its folder is gone."]) }
    list.hold(world.helper, "thread.list")
    let looking = Task { try? await sessions.run(["type": "changes", "threadId": task.id]) }
    try await eventually { list.ids.count == 1 }
    world.helper.event("turn.workspace", ["turnId": turn, "threadId": task.thread, "path": "/worktrees/pear", "branch": "remy/pear", "base": "main", "baseCommit": "abcdef0123"])
    try await Task.sleep(for: .milliseconds(50))
    world.helper.answer(list.ids[0], "thread.list", [:])
    _ = await looking.value
    #expect(await sessions.snapshot.thread(task.id)?.branch == "remy/pear")
    #expect(await sessions.close())
}
