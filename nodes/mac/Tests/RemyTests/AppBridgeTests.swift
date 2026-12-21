import XCTest
@testable import Remy

@MainActor
final class AppBridgeTests: XCTestCase {
    func testStaleHandsFreeControlsDoNothingButTypedChatAndSettingsWork() {
        let home = HomeLink(brain: BrainLink())
        var typed: [String] = []
        var changed: [SettingsSnapshot.Key] = []
        home.ask = { _, text, _ in typed.append(text) }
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
            XCTAssertTrue(Set(capabilities).isDisjoint(with: BrainLink.localSpeechCapabilities + [BrainLink.windowLayoutCapability, BrainLink.typingVerifyCapability, BrainLink.offerAlertsCapability, SpokenConfirmations.capability]))
            brain.handle(.object(["type": .string("ready")]))
            brain.handle(.object(["type": .string("features"), "types": .array([])]))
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
}
