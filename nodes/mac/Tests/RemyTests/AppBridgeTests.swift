import AppKit
import XCTest
@testable import Remy

@MainActor
final class AppBridgeTests: XCTestCase {
    func testStaleHandsFreeControlsDoNothingButTypedChatAndSettingsWork() {
        let home = HomeLink(brain: BrainLink())
        var typed: [String] = []
        var changed: [SettingsSnapshot.Key] = []
        home.ask = { _, text, _, _ in typed.append(text) }
        home.setNative = { key, _ in changed.append(key) }
        home.setWake = { _ in XCTFail("wake") }
        home.setEyes = { _ in XCTFail("camera") }
        home.calibrateEyes = { XCTFail("gaze") }
        home.listen = { XCTFail("voice"); return nil }
        for type in ["wake.settings", "eyes.settings", "eyes.calibrate", "voice.start"] {
            home.window.onMessage?(["type": type, "on": true])
        }
        for key in ["floating", "menu_events", "alerts_speak", "alerts_notify", "crash_reports"] {
            home.window.onMessage?(["type": "settings.set", "key": key, "on": true])
        }
        for text in ["", "  ", "\n", " open Safari "] {
            home.window.onMessage?(["type": "request", "id": "chat", "text": text])
        }
        XCTAssertEqual(changed, [.crashReports])
        XCTAssertEqual(typed, ["open Safari"])
    }

    func testTypedOnlyHelloAndDeniedCallsOnEveryConnection() async throws {
        let brain = BrainLink()
        var sent: [[String: Any]] = []
        brain.frames = { sent.append($0) }
        for attempt in 1...2 {
            let hello = await brain.hello()
            XCTAssertEqual(hello["appOnly"] as? Bool, true)
            for flag in ["screen", "remote_requester", "phone", "tv"] {
                XCTAssertEqual(hello[flag] as? Bool, false)
            }
            XCTAssertEqual((hello["tools"] as? [Any])?.count, 0)
            let capabilities = try XCTUnwrap(hello["capabilities"] as? [String])
            XCTAssertTrue(capabilities.contains(BrainLink.receiptsCapability))
            XCTAssertTrue(capabilities.contains("bots.v1"))
            XCTAssertTrue(capabilities.contains(BrainLink.coreCapability))
            XCTAssertTrue(capabilities.contains(BrainLink.coreAlertsCapability))
            XCTAssertTrue(capabilities.contains(BrainLink.coreRemindersCapability))
            XCTAssertTrue(Set(capabilities).isDisjoint(with: BrainLink.localSpeechCapabilities + [BrainLink.windowLayoutCapability, BrainLink.typingVerifyCapability, BrainLink.offerAlertsCapability, SpokenConfirmations.capability]))
            brain.handle(.object(["type": .string("ready")]))
            brain.handle(.object(["type": .string("features"), "types": .array([.string("app-only.v1")])]))
            brain.handle(.object(["type": .string("call"), "id": .string("old"), "tool": .string("computer")]))
            XCTAssertEqual(sent.last?["type"] as? String, "result")
            XCTAssertEqual(sent.last?["ok"] as? Bool, false)
            brain.request(id: "typed-\(attempt)", text: "open Safari")
            XCTAssertEqual(sent.last?["via"] as? String, "typed")
            XCTAssertNil(sent.last?["apps"])
            brain.stopRun()
            XCTAssertEqual(sent.last?["type"] as? String, "stop")
            brain.disconnect(message: "offline")
        }
    }

    func testDisconnectedApprovalDoesNotSurviveToAnotherAccount() throws {
        let surface = try XCTUnwrap(HomeLink(brain: BrainLink()).window.surface)
        XCTAssertFalse(surface.joins.presents || surface.confirmations.presents || surface.resumes.presents)
        let expiry = Date.now.addingTimeInterval(60).timeIntervalSince1970 * 1000
        surface.joins.fromBrain(["type": "devices.join", "join": "test", "expires_at": expiry,
                                 "device": ["name": "Test device", "fingerprint": "123"]])
        XCTAssertNotNil(surface.joins.current)
        surface.disconnected()
        XCTAssertNil(surface.joins.current)
    }

    func testOldConfirmationCannotBecomeAnUnboundYes() {
        let home = HomeLink(brain: BrainLink())
        home.answer = { _, _ in XCTFail("Stale approval became a new request") }
        home.window.onMessage?(["type": "confirm.answer", "id": "old", "yes": true])
    }

    func testOnlyTheCurrentInWindowConfirmationGoesToBrainOnce() {
        let brain = BrainLink()
        brain.handle(.object(["type": .string("ready")]))
        var answers: [String] = []
        let home = HomeLink(brain: brain, forward: { message, _ in
            answers.append(message["id"] as? String ?? "")
            XCTAssertNil(message["action"])
            XCTAssertNil(message["signature"])
        })
        let expiry = Date.now.addingTimeInterval(30).timeIntervalSince1970 * 1000
        for id in ["current", "cancelled"] {
            home.fromBrain(.object(["type": .string("confirm"), "id": .string(id), "prompt": .string("Test"), "expires_at": .number(expiry)]))
        }
        home.fromBrain(.object(["type": .string("confirm.cleared"), "id": .string("cancelled")]))
        for id in ["cancelled", "other", "current", "current"] {
            home.window.onMessage?(["type": "confirm.answer", "id": id, "yes": true, "action": "forged", "signature": "forged"])
        }
        XCTAssertEqual(answers, ["current"])
    }

    func testWorkerMustAcknowledgeModeOnEachSocketBeforeAgentWork() {
        let brain = BrainLink()
        var sent: [String] = []
        brain.frames = { sent.append($0["type"] as? String ?? "") }
        brain.handle(.object(["type": .string("ready")]))
        brain.handle(.object(["type": .string("features"), "types": .array([.string("app-only.v1")])]))
        brain.request(id: "one", text: "ask")
        XCTAssertEqual(sent, ["request"])
        brain.disconnect(message: "lost", reconnecting: true)
        sent = []
        brain.request(id: "two", text: "ask")
        brain.handle(.object(["type": .string("ready")]))
        brain.handle(.object(["type": .string("features"), "types": .array([.string(BrainLink.receiptsCapability)])]))
        brain.request(id: "three", text: "ask")
        brain.handle(.object(["type": .string("call"), "id": .string("old"), "tool": .string("computer")]))
        brain.forward(["type": "suggestion.act", "action": "accept"]) {}
        brain.forward(["type": "confirm.answer", "yes": false]) {}
        for type in ["resume.run", "task.help", "feed.act", "confirm.answer", "calendar.get", "apps.connect"] {
            brain.forward(["type": type, "id": "test"]) {}
        }
        brain.stopRun()
        XCTAssertEqual(sent, ["result", "confirm.answer", "calendar.get", "apps.connect", "stop"])
    }

    func testCoreMessagesReachTheBrainAndNothingStartsWhilePausedOrUnacknowledged() {
        let start: [String: Any] = ["type": "core.change", "id": "start", "key": "press-0001", "command": ["op": "thread.create", "text": "Fix it"]]
        let yes: [String: Any] = ["type": "core.change", "id": "yes", "key": "press-0002", "command": ["op": "request.answer", "request": "r", "yes": true]]
        let no: [String: Any] = ["type": "core.change", "id": "no", "key": "press-0003", "command": ["op": "request.answer", "request": "r", "yes": false]]
        let stop: [String: Any] = ["type": "core.change", "id": "stop", "key": "press-0004", "command": ["op": "run.stop", "all": true]]
        let edit: [String: Any] = ["type": "core.change", "id": "edit", "key": "press-0005", "command": ["op": "issue.update", "issue": "REMY-1", "set": ["priority": "high"]]]
        let reads: [[String: Any]] = [["type": "core.get", "id": "get", "query": ["op": "open"]], ["type": "core.watch", "id": "watch", "logs": []], ["type": "core.fetch", "id": "fetch", "result": "x"]]

        let brain = BrainLink()
        brain.handle(.object(["type": .string("ready")]))
        var relayed: [String] = []
        let defaults = UserDefaults(suiteName: "AppBridgeTests-\(UUID().uuidString)")!
        let home = HomeLink(brain: brain, forward: { message, _ in
            XCTAssertNil(message["workHome"])
            relayed.append(message["id"] as? String ?? "")
        }, defaults: defaults)
        home.localSignIn = { "first" }
        let key = home.savedHomeKey()!
        let messages = (reads + [start, yes, no, stop, edit]).map { message in
            var tagged = message
            if ["core.get", "core.change"].contains(message["type"] as? String ?? "") { tagged["workHome"] = key }
            return tagged
        }
        for message in messages { home.window.onMessage?(message) }
        XCTAssertEqual(relayed, ["get", "watch", "fetch", "start", "yes", "no", "stop", "edit"])
        relayed = []
        home.paused(true)
        for message in messages { home.window.onMessage?(message) }
        XCTAssertEqual(relayed, ["get", "watch", "fetch", "no", "stop", "edit"])

        relayed = []
        home.window.onMessage?(edit)
        home.localSignIn = { "second" }
        home.window.onMessage?(messages.last!)
        home.window.onMessage?(messages[0])
        for op in ["list", "read", "events"] {
            home.window.onMessage?(["type": "core.get", "id": op, "workHome": key, "query": ["op": op]])
        }
        XCTAssertTrue(relayed.isEmpty)
        var fresh = edit
        fresh["workHome"] = home.savedHomeKey()
        home.window.onMessage?(fresh)
        XCTAssertEqual(relayed, ["edit"])

        let unready = BrainLink()
        var sent: [String] = []
        unready.frames = { sent.append($0["id"] as? String ?? "") }
        for message in [start, yes, no, stop, edit] { unready.forward(message) {} }
        XCTAssertEqual(sent, ["no", "stop", "edit"])
    }

    func testAddingAndRemovingAComputerReachesTheBrain() {
        var relayed: [String] = []
        let home = HomeLink(brain: BrainLink(), forward: { message, _ in relayed.append(message["id"] as? String ?? "") })
        home.window.onMessage?(["type": "runners.invite", "id": "code"])
        home.window.onMessage?(["type": "runners.remove", "id": "gone", "runner": "rnr_1"])
        XCTAssertEqual(relayed, ["code", "gone"])
    }

    func testStoppingFromTheMenuReachesSharedWorkWhenTheBrainHasIt() {
        var relayed: [[String: Any]] = []
        let home = HomeLink(brain: BrainLink(), forward: { message, _ in relayed.append(message) })
        home.stopSharedWork()
        home.fromBrain(.object(["type": .string("features"), "types": .array([.string("bots.v1")])]))
        home.stopSharedWork()
        XCTAssertTrue(relayed.isEmpty)
        home.fromBrain(.object(["type": .string("features"), "types": .array([.string(BrainLink.coreCapability)])]))
        home.stopSharedWork()
        XCTAssertEqual(relayed.count, 1)
        XCTAssertEqual(relayed[0]["type"] as? String, "core.change")
        XCTAssertGreaterThanOrEqual((relayed[0]["key"] as? String ?? "").count, 8)
        XCTAssertEqual(relayed[0]["command"] as? NSDictionary, ["op": "run.stop", "all": true])
    }

    func testTalkingWithTheWindowClosedStartsANewConversationEachTime() {
        var relayed: [[String: Any]] = []
        let home = HomeLink(brain: BrainLink(), forward: { message, _ in relayed.append(message) })
        home.show(AppVoice.Shown(phase: .listening))
        home.show(AppVoice.Shown())
        XCTAssertTrue(relayed.isEmpty, "nothing to tell a brain without shared work")
        home.fromBrain(.object(["type": .string("features"), "types": .array([.string(BrainLink.coreCapability)])]))
        for _ in 0..<2 {
            home.show(AppVoice.Shown(phase: .listening))
            home.show(AppVoice.Shown(phase: .thinking))
            home.show(AppVoice.Shown(phase: .listening, partial: "And then"))
            home.show(AppVoice.Shown())
        }
        XCTAssertEqual(relayed.map { $0["type"] as? String }, ["core.watch", "core.watch"])
        XCTAssertTrue(relayed.allSatisfy { $0["talk"] is NSNull && ($0["logs"] as? [String]) == [] })
        relayed = []
        home.window.onMessage?(["type": "core.watch", "id": "1", "logs": [String](), "talk": "thr_1"])
        home.show(AppVoice.Shown(phase: .listening))
        home.show(AppVoice.Shown())
        XCTAssertEqual(relayed.compactMap { $0["id"] as? String }, ["1"], "a page that said where his words go says it again itself")
        home.window.windowWillClose(Notification(name: NSWindow.willCloseNotification))
        home.show(AppVoice.Shown(phase: .listening))
        XCTAssertTrue(relayed.last?["talk"] is NSNull)
    }

    func testWordsHeldThroughADropGoWhereHeWasLookingWhenHeSaidThem() {
        let brain = BrainLink()
        brain.offerVoice = true
        let home = HomeLink(brain: brain)
        var sent: [[String: Any]] = []
        brain.frames = { sent.append($0) }
        brain.onHome = { home.fromBrain($0) }
        brain.onConnected = { home.connected($0) }
        brain.onSpoken = { home.spoke(id: $0, as: $1) }
        let types = ["app-only.v1", AppVoice.capability, BrainLink.coreCapability, BrainLink.receiptsCapability, BrainLink.pipelineCapability]
        func connect() {
            brain.handle(.object(["type": .string("ready")]))
            brain.handle(.object(["type": .string("features"), "types": .array(types.map(JSONValue.string))]))
        }
        func look(_ id: String, _ thread: String) {
            home.window.onMessage?(["type": "core.watch", "id": id, "logs": [String](), "talk": thread])
        }
        func say(_ id: String) {
            home.requested(id: id, text: id)
            brain.request(id: id, text: id, speech: .final(quiet: true, confirmation: nil))
        }
        connect()
        look("1", "thr_a")
        brain.handle(.object(["type": .string("core"), "id": .string("1")]))
        home.show(AppVoice.Shown(phase: .listening))
        brain.disconnect(message: "lost", closeSocket: false, reconnecting: true)
        say("still here")
        look("2", "thr_b")
        say("the first there")
        say("the second there")
        look("3", "thr_c")
        say("and here")
        sent = []
        connect()
        XCTAssertEqual(sent.compactMap { $0["talk"] as? String ?? $0["text"] as? String },
                       ["still here", "thr_b", "the first there", "the second there", "thr_c", "and here"])
        sent = []
        look("4", "thr_c")
        say("now")
        XCTAssertEqual(sent.compactMap { $0["talk"] as? String ?? $0["text"] as? String }, ["thr_c", "now"])
    }

    func testWordsAroundADropGoWhereHeIsLookingBeforeThePageHearsTheBrainIsBack() {
        let brain = BrainLink()
        brain.offerVoice = true
        let home = HomeLink(brain: brain)
        var sent: [[String: Any]] = []
        brain.frames = { sent.append($0) }
        brain.onHome = { home.fromBrain($0) }
        brain.onConnected = { home.connected($0) }
        brain.onSpoken = { home.spoke(id: $0, as: $1) }
        let types = ["app-only.v1", AppVoice.capability, BrainLink.coreCapability, BrainLink.receiptsCapability, BrainLink.pipelineCapability]
        func connect() {
            sent = []
            brain.handle(.object(["type": .string("ready")]))
            brain.handle(.object(["type": .string("features"), "types": .array(types.map(JSONValue.string))]))
        }
        func drop() { brain.disconnect(message: "lost", closeSocket: false, reconnecting: true) }
        func answer(_ id: String) { brain.handle(.object(["type": .string("core"), "id": .string(id)])) }
        func look(_ id: String, _ thread: String) {
            home.window.onMessage?(["type": "core.watch", "id": id, "logs": [String](), "talk": thread])
        }
        func say(_ id: String) {
            home.requested(id: id, text: id)
            brain.request(id: id, text: id, speech: .final(quiet: true, confirmation: nil))
        }
        func again(_ id: String) {
            home.window.onMessage?(["type": "core.watch", "id": id, "logs": [String](), "talk": "thr_a", "aim": "move"])
        }
        var order: [String] { sent.compactMap { $0["talk"] as? String ?? $0["text"] as? String } }

        connect()
        again("0")
        answer("0")
        again("1")
        home.show(AppVoice.Shown(phase: .listening))
        drop()
        say("still here")
        look("2", "thr_b")
        say("held there")
        look("3", "thr_c")
        connect()
        say("first back")
        say("second back")
        XCTAssertEqual(order, ["still here", "thr_b", "held there", "thr_c", "first back", "second back"], "the brain already took his move to thr_a")
        XCTAssertEqual(home.said.count, 2, "what he said before he moved on no longer opens")

        let ids = sent.filter { $0["text"] != nil }.compactMap { $0["id"] as? String }
        drop()
        say("held here")
        connect()
        XCTAssertEqual(order, ["thr_a", "still here", "thr_b", "held there", "thr_c", "first back", "second back", "held here"], "again in the order he said them")
        XCTAssertEqual(Set(sent.filter { $0["text"] != nil }.compactMap { $0["id"] as? String }).subtracting(ids).count, 1, "sent again under the same names")
        XCTAssertEqual(home.said.count, 3, "each is named once")

        for id in ["2", "3"] { answer(id) }
        look("4", "thr_d")
        say("into a dead line")
        look("5", "thr_e")
        drop()
        connect()
        say("after it")
        XCTAssertEqual(Array(order.suffix(4)), ["thr_d", "into a dead line", "thr_e", "after it"])
    }

    func testAPageHearsWhatHeAskedForInThisTalkOnly() {
        let home = HomeLink(brain: BrainLink())
        home.requested(id: "typed", text: "Before")
        home.show(AppVoice.Shown(phase: .listening))
        home.requested(id: "a", text: "What's on tomorrow?")
        home.spoke(id: "a", as: "r1")
        home.spoke(id: "typed", as: "r0")
        XCTAssertEqual(home.said, ["r1"])
        home.show(AppVoice.Shown(phase: .thinking))
        home.show(AppVoice.Shown())
        XCTAssertEqual(home.said, ["r1"])
        home.show(AppVoice.Shown(phase: .listening))
        XCTAssertEqual(home.said, [])
        home.spoke(id: "a", as: "r1")
        XCTAssertEqual(home.said, [], "words held back until the next talk aren't part of it")
    }

    func testUnacknowledgedReconnectCanCheckReceiptsButCannotReplayThem() throws {
        for state in ["reserved", "unsent"] {
            let brain = BrainLink()
            var sent: [[String: Any]] = []
            var errors: [String] = []
            brain.frames = { sent.append($0) }
            brain.onReply = { id, _, state, _, _, _ in if state == "error" { errors.append(id) } }
            brain.handle(.object(["type": .string("ready")]))
            brain.handle(.object(["type": .string("features"), "types": .array([.string("app-only.v1"), .string(BrainLink.receiptsCapability)])]))
            brain.request(id: "typed", text: "open Safari")
            let request = try XCTUnwrap(sent.last?["request"] as? String)
            brain.disconnect(message: "lost", reconnecting: true)
            brain.handle(.object(["type": .string("ready")]))
            brain.handle(.object(["type": .string("features"), "types": .array([.string(BrainLink.receiptsCapability)])]))
            brain.handle(.object(["type": .string("request.receipt"), "request": .string(request), "state": .string(state)]))
            XCTAssertEqual(sent.compactMap { $0["type"] as? String }, ["request.reserve", "request.status"])
            XCTAssertEqual(errors, ["typed"])
        }
    }

    func testStopAllRetiresApprovalsButTargetedStopDoesNot() {
        let brain = BrainLink()
        brain.handle(.object(["type": .string("ready")]))
        brain.handle(.object(["type": .string("features"), "types": .array([.string("app-only.v1")])]))
        var answers: [String] = []
        let home = HomeLink(brain: brain, forward: { message, _ in answers.append(message["id"] as? String ?? "") })
        let expires = Date.now.addingTimeInterval(60).timeIntervalSince1970 * 1000
        for id in ["a", "b"] {
            let card: JSONValue = .object(["type": .string("confirm"), "id": .string(id), "prompt": .string("Delete?"), "expires_at": .number(expires)])
            home.fromBrain(card)
            if id == "a" {
                home.window.onMessage?(["type": "stop", "run": "other"])
                home.connected(false)
                home.connected(true)
                home.fromBrain(card)
            }
            else {
                home.window.onMessage?(["type": "stop"])
                home.fromBrain(card)
            }
            home.window.onMessage?(["type": "confirm.answer", "id": id, "yes": true])
        }
        XCTAssertEqual(answers, ["a"])
    }

    /// Home with a live connection, what it sent, and what the page was shown about cards.
    @MainActor private final class Cards {
        let brain = BrainLink()
        var answers: [(yes: Bool, request: String, failed: () -> Void)] = []
        var shown: [String] = []
        /// Whether an answer fails before Home hands it over.
        var unsendable = false
        private(set) var home: HomeLink!

        init() {
            brain.handle(.object(["type": .string("ready")]))
            home = HomeLink(brain: brain, forward: { [unowned self] message, failed in
                guard message["type"] as? String == "confirm.answer" else { return }
                if unsendable { return failed() }
                answers.append((message["yes"] as? Bool == true, message["request"] as? String ?? "", failed))
            })
            home.showCard = { [unowned self] in shown.append($0["error"] as? String ?? $0["type"] as? String ?? "") }
        }

        func ask(_ id: String, _ fields: [String: JSONValue], for seconds: Double = 60) {
            let card: [String: JSONValue] = ["type": .string("confirm"), "id": .string(id), "prompt": .string("Gmail: send email. Should I go ahead?"),
                                             "expires_at": .number(Date.now.addingTimeInterval(seconds).timeIntervalSince1970 * 1000)]
            home.fromBrain(.object(card.merging(fields) { $1 }))
        }
        func tap(_ id: String, yes: Bool = true) { home.window.onMessage?(["type": "confirm.answer", "id": id, "yes": yes]) }
        func stop(_ run: String? = nil) {
            var message = ["type": "stop", "id": "stop"]
            message["run"] = run
            home.window.onMessage?(message)
        }
        func drop() {
            home.connected(false)
            home.connected(true)
        }
    }
    private static let gmail: [String: JSONValue] = ["kind": .string("send"), "app": .string("Gmail")]
    private static let alreadySent = "Your answer to that was already sent. Check whether it went through before asking again."

    /// The brain takes a connected app's send down before it runs, so one it sends again was never answered.
    func testALostYesToAGmailSendCanBeTappedAgainAndSendsOnce() {
        let cards = Cards()
        cards.ask("mail", Self.gmail)
        cards.tap("mail")
        cards.tap("mail")
        cards.ask("mail", Self.gmail)
        cards.tap("mail")
        XCTAssertEqual(cards.answers.count, 1, "on its way")
        XCTAssertEqual(cards.shown.last, Self.alreadySent)
        cards.drop()
        cards.tap("mail")
        XCTAssertEqual(cards.answers.count, 1, "only the brain knows whether it arrived")
        cards.ask("mail", Self.gmail)
        XCTAssertEqual(cards.shown.last, "confirm")
        cards.tap("mail")
        XCTAssertEqual(cards.answers.map(\.yes), [true, true])
        XCTAssertNotEqual(cards.answers.first?.request, cards.answers.last?.request)
        cards.drop()
        cards.home.fromBrain(.object(["type": .string("confirm.cleared"), "id": .string("mail"), "outcome": .string("yes")]))
        cards.ask("mail", Self.gmail)
        cards.answers.last?.failed()
        cards.tap("mail")
        XCTAssertEqual(cards.answers.count, 2, "used")
    }

    func testAFailedSendBringsAGmailCardBackAndAnOldFailureUndoesNothing() {
        let cards = Cards()
        cards.ask("mail", Self.gmail)
        cards.tap("mail")
        let lost = cards.answers.last?.failed
        lost?()
        XCTAssertEqual(cards.shown.last, "confirm")
        cards.tap("mail", yes: false)
        lost?()
        cards.ask("mail", Self.gmail)
        cards.tap("mail")
        XCTAssertEqual(cards.answers.map(\.yes), [true, false], "his no stands, whatever became of the older yes")
        cards.home.fromBrain(.object(["type": .string("confirm.cleared"), "id": .string("mail"), "outcome": .string("no")]))
        lost?()
        cards.ask("mail", Self.gmail)
        cards.tap("mail")
        XCTAssertEqual(cards.answers.count, 2)
    }

    /// The brain can send these again while the first answer is still at work.
    func testAnAnsweredMacStepOrCleanupStaysClosedAfterADrop() {
        let rows: JSONValue = .array([.object(["label": .string("Shop"), "count": .number(9)])])
        let kinds: [[String: JSONValue]] = [
            ["kind": .string("send"), "app": .string("Mail"), "question": .string("token")],
            ["kind": .string("delete"), "app": .string("Calendar"), "question": .string("token"), "run": .string("rr_1")],
            ["kind": .string("other"), "app": .string("Gmail"), "breakdown": rows],
            ["kind": .string("other"), "app": .string("Gmail")],
            ["kind": .string("other")], [:],
        ]
        for fields in kinds {
            for yes in [true, false] {
                let cards = Cards()
                cards.ask("card", fields)
                cards.tap("card", yes: yes)
                cards.drop()
                cards.ask("card", fields)
                XCTAssertEqual(cards.shown.last, Self.alreadySent)
                cards.tap("card", yes: !yes)
                cards.tap("card")
                XCTAssertEqual(cards.answers.map(\.yes), [yes], "\(fields)")

                let failed = Cards()
                failed.ask("card", fields)
                failed.tap("card", yes: yes)
                failed.answers.last?.failed()
                XCTAssertEqual(failed.shown.last, Self.alreadySent, "it may have arrived")
                failed.tap("card")
                XCTAssertEqual(failed.answers.count, 1)

                let unsent = Cards()
                unsent.ask("card", fields)
                unsent.unsendable = true
                unsent.tap("card", yes: yes)
                unsent.unsendable = false
                unsent.tap("card", yes: yes)
                XCTAssertEqual(unsent.answers.count, 1, "the first never left this Mac")
            }
        }
    }

    func testStopRetiresTheCardsOfWhatItStoppedAndNoOther() {
        let reply = "Gmail: send email. Should I go ahead?"
        for (stopped, retired) in [(nil, true), ("mine", true), ("other", false)] as [(String?, Bool)] {
            let answered = Cards()
            answered.ask("mail", Self.gmail)
            answered.home.replied(id: "mine", text: reply, state: "confirm")
            answered.tap("mail")
            answered.stop(stopped)
            answered.answers.last?.failed()
            answered.tap("mail")
            XCTAssertEqual(answered.answers.count, retired ? 1 : 2, "\(stopped ?? "all"), in the gap before the failure")

            let offline = Cards()
            offline.ask("mail", Self.gmail)
            offline.home.replied(id: "mine", text: reply, state: "confirm")
            offline.home.connected(false)
            offline.stop(stopped)
            offline.home.connected(true)
            offline.ask("mail", Self.gmail)
            offline.tap("mail")
            XCTAssertEqual(offline.answers.count, retired ? 0 : 1, "\(stopped ?? "all"), before the Stop reached the brain")
        }
        let named = Cards()
        named.ask("step", ["kind": .string("send"), "question": .string("token"), "run": .string("mine")])
        named.stop("mine")
        named.ask("step", ["kind": .string("send"), "question": .string("token"), "run": .string("mine")])
        named.tap("step")
        XCTAssertEqual(named.answers.count, 0, "a card that names its run")
        let step = Cards()
        step.ask("step", ["kind": .string("send"), "question": .string("token"), "prompt": .string("Send it to Sam?")])
        step.home.replied(id: "mine", text: "Send it to Sam. Tap Approve on the Mac to continue.", state: "confirm")
        step.stop("mine")
        step.ask("step", ["kind": .string("send"), "question": .string("token"), "prompt": .string("Send it to Sam?")])
        step.tap("step")
        XCTAssertEqual(step.answers.count, 0, "a step on this Mac")
    }

    /// Without request receipts a card doesn't say whose it is until its reply comes, right behind it.
    func testStoppingARequestBeforeItsReplyRetiresItsCard() {
        for answered in [false, true] {
            for replied in [false, true] {
                let cards = Cards()
                cards.home.requested(id: "mine", text: "Email Ada")
                cards.ask("mail", Self.gmail)
                if answered { cards.tap("mail") }
                cards.stop("mine")
                if replied { cards.home.replied(id: "mine", text: "Gmail: send email. Should I go ahead?", state: "confirm") }
                cards.drop()
                cards.ask("mail", Self.gmail)
                cards.tap("mail")
                XCTAssertEqual(cards.answers.count, answered ? 1 : 0)
            }
        }
    }

    /// The brain counts messages before it looks at them, so this one refusal says the answer was never read.
    func testOnlyTheRateLimitUnlocksAnAnsweredCard() {
        for fields in [Self.gmail, ["kind": .string("send"), "question": .string("token")]] {
            for (error, unlocked) in [("Too many requests at once. Try again in a moment.", true), ("tap_required", false), ("Something went wrong.", false)] {
                let cards = Cards()
                cards.ask("card", fields)
                cards.tap("card")
                cards.home.fromBrain(.object(["type": .string("error"), "id": .string("card"), "error": .string(error)]))
                cards.tap("card")
                XCTAssertEqual(cards.answers.count, unlocked ? 2 : 1, error)
            }
        }
    }

    func testALateFailureNeverShowsAnExpiredCard() async throws {
        let cards = Cards()
        cards.ask("mail", Self.gmail, for: 0.2)
        cards.tap("mail")
        try await Task.sleep(for: .milliseconds(300))
        cards.answers.last?.failed()
        XCTAssertEqual(cards.shown, ["confirm", "confirm.cleared"])
    }

    func testClosingDeviceSetupRetiresMintAndTVSearch() throws {
        let name = "AppBridgeTests-\(UUID())"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: name))
        defer { defaults.removePersistentDomain(forName: name) }
        let tv = TVPairing(find: { _ in [] }, probe: { _ in nil }, pair: { _, _, _ in })
        let model = Onboarding(defaults: defaults, tv: tv)
        model.devicesEnabled = true
        var asked: [String] = []
        model.devices.send = { message, _ in
            if message["type"] as? String == "devices.link", let id = message["id"] as? String { asked.append(id) }
        }
        let window = HomeWindow(appOnly: true)
        window.present(.setup(model))
        model.embed([.devices], start: {}, completed: {})
        XCTAssertTrue(asked.isEmpty)
        model.reopenSetup()
        let first = try XCTUnwrap(asked.last)
        tv.start()
        window.windowWillClose(Notification(name: NSWindow.willCloseNotification))
        model.devices.fromBrain(["type": "devices.link", "id": first, "code": "ABCDEF", "url": "https://example.invalid/link"])
        XCTAssertNil(model.devices.link)
        XCTAssertEqual(tv.state, .idle)
        model.reconnectDevices()
        XCTAssertEqual(asked, [first])
        model.reopenSetup()
        XCTAssertEqual(asked.count, 2)
        XCTAssertNotEqual(first, asked.last)
        model.devices.stop()
        tv.cancel()
    }
}
