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
        let home = HomeLink(brain: brain, forward: { message, _ in relayed.append(message["id"] as? String ?? "") })
        for message in reads + [start, yes, no, stop, edit] { home.window.onMessage?(message) }
        XCTAssertEqual(relayed, ["get", "watch", "fetch", "start", "yes", "no", "stop", "edit"])
        relayed = []
        home.paused(true)
        for message in reads + [start, yes, no, stop, edit] { home.window.onMessage?(message) }
        XCTAssertEqual(relayed, ["get", "watch", "fetch", "no", "stop", "edit"])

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
