import Foundation
import XCTest
@testable import Remy

@MainActor
final class RemoteConfirmationsTests: XCTestCase {
    private let actionDigest = String(repeating: "a", count: 64)

    private func card(_ id: String = "step", tier: String = "ordinary", expires: Double = 61_000) -> [String: Any] {
        ["type": "confirm", "remote": true, "id": id, "prompt": "Demo PC: Click Send?",
         "tier": tier, "action": actionDigest, "expires_at": expires]
    }

    func testOnlyAnAcceptedPhysicalEventCanEchoTheExactAction() {
        var physical = false
        let confirmations = RemoteConfirmations(isTap: { _ in physical })
        confirmations.presents = false
        confirmations.now = { Date(timeIntervalSince1970: 1) }
        var answers = [[String: Any]]()
        confirmations.send = { message, _ in answers.append(message) }

        XCTAssertTrue(confirmations.fromBrain(card()))
        XCTAssertEqual(confirmations.current?.prompt, "Demo PC: Click Send?")
        confirmations.answer("step", yes: true)
        XCTAssertTrue(answers.isEmpty)
        physical = true
        confirmations.answer("stale", yes: true)
        XCTAssertTrue(answers.isEmpty)
        confirmations.answer("step", yes: true)
        XCTAssertEqual(answers.count, 1)
        XCTAssertEqual(answers[0]["id"] as? String, "step")
        XCTAssertEqual(answers[0]["action"] as? String, actionDigest)
        XCTAssertEqual(answers[0]["source"] as? String, "tap")
        XCTAssertEqual(answers[0]["yes"] as? Bool, true)
        XCTAssertTrue(confirmations.fromBrain(card()))
        XCTAssertEqual(confirmations.current?.id, "step")
        XCTAssertNotNil(confirmations.status)
        confirmations.answer("step", yes: true)
        confirmations.answer("step", yes: false)
        XCTAssertEqual(answers.count, 1)
        XCTAssertFalse(confirmations.fromBrain(["type": "confirm.cleared", "id": "other", "outcome": "yes"]))
        XCTAssertTrue(confirmations.fromBrain(["type": "confirm.cleared", "id": "step", "outcome": "unknown"]))
        XCTAssertEqual(confirmations.current?.id, "step")
        XCTAssertTrue(confirmations.fromBrain(["type": "confirm.cleared", "id": "step", "outcome": "yes"]))
        XCTAssertTrue(confirmations.fromBrain(card()))
        XCTAssertNil(confirmations.current)
    }

    func testPaymentExpiryAndDisconnectNeverAnswerYes() {
        let confirmations = RemoteConfirmations(isTap: { _ in true })
        confirmations.presents = false
        var time = Date(timeIntervalSince1970: 1)
        confirmations.now = { time }
        confirmations.send = { _, _ in XCTFail("An unavailable card cannot be answered") }

        XCTAssertTrue(confirmations.fromBrain(card(tier: "payment")))
        XCTAssertNil(confirmations.current)
        XCTAssertTrue(confirmations.fromBrain(card(expires: 1000)))
        XCTAssertNil(confirmations.current)
        XCTAssertTrue(confirmations.fromBrain(card()))
        time = Date(timeIntervalSince1970: 61)
        confirmations.answer("step", yes: true)
        XCTAssertNil(confirmations.current)
        XCTAssertNotNil(confirmations.notice)
        confirmations.dismissNotice()
        XCTAssertTrue(confirmations.fromBrain(card("second", expires: 120_000)))
        confirmations.disconnected()
        confirmations.answer("second", yes: true)
        XCTAssertNil(confirmations.current)
    }

    func testCloudClearsReachHomeButDeviceClearsStayNative() {
        let confirmations = RemoteConfirmations(isTap: { _ in true })
        confirmations.presents = false
        confirmations.now = { Date(timeIntervalSince1970: 1) }

        XCTAssertTrue(confirmations.fromBrain(card("pc")))
        XCTAssertTrue(confirmations.fromBrain(["type": "confirm.cleared", "id": "pc", "outcome": "no"]))
        XCTAssertNil(confirmations.current)

        var cloud = card("cloud")
        cloud["device"] = "cloud"
        XCTAssertTrue(confirmations.fromBrain(cloud))
        confirmations.answer("cloud", yes: true)
        XCTAssertFalse(confirmations.fromBrain(["type": "confirm.cleared", "id": "cloud", "outcome": "yes"]))
        XCTAssertNil(confirmations.current)
    }

    func testFailedDeliveryDoesNotResendAndOnlyTheMatchingReceiptSettlesTheFirstCard() {
        let confirmations = RemoteConfirmations(isTap: { _ in true })
        confirmations.presents = false
        confirmations.now = { Date(timeIntervalSince1970: 1) }
        var failed: (() -> Void)?
        var sends = 0
        confirmations.send = { _, callback in
            sends += 1
            failed = callback
        }

        XCTAssertTrue(confirmations.fromBrain(card("first")))
        XCTAssertTrue(confirmations.fromBrain(card("second")))
        confirmations.answer("first", yes: true)
        failed?()
        XCTAssertTrue(confirmations.status?.contains("couldn’t confirm delivery") == true)
        confirmations.answer("first", yes: true)
        confirmations.answer("first", yes: false)
        XCTAssertEqual(sends, 1)
        XCTAssertTrue(confirmations.fromBrain(["type": "confirm.cleared", "id": "second", "outcome": "no"]))
        XCTAssertNotNil(confirmations.status)
        XCTAssertEqual(confirmations.current?.id, "first")
        XCTAssertTrue(confirmations.fromBrain(["type": "confirm.cleared", "id": "first", "outcome": "refused"]))
        XCTAssertNil(confirmations.current)
        XCTAssertNil(confirmations.status)
        XCTAssertNotNil(confirmations.notice)
        failed?()
        XCTAssertNil(confirmations.status)
    }

    func testDisconnectClearsQueuedApprovalsWithoutResendingAnUnconfirmedAnswer() {
        let confirmations = RemoteConfirmations(isTap: { _ in true })
        confirmations.presents = false
        confirmations.now = { Date(timeIntervalSince1970: 1) }
        var sends = 0
        confirmations.send = { _, _ in sends += 1 }

        XCTAssertTrue(confirmations.fromBrain(card("pending")))
        XCTAssertTrue(confirmations.fromBrain(card("queued")))
        confirmations.answer("pending", yes: true)
        confirmations.disconnected()
        XCTAssertNil(confirmations.current)
        XCTAssertTrue(confirmations.notice?.contains("before it could confirm your answer") == true)
        confirmations.dismissNotice()
        XCTAssertTrue(confirmations.fromBrain(card("pending")))
        XCTAssertNil(confirmations.current)
        XCTAssertEqual(sends, 1)
    }

    func testExpiryReportsAnUnconfirmedAnswerAndCannotSendItAgain() {
        let confirmations = RemoteConfirmations(isTap: { _ in true })
        confirmations.presents = false
        var time = Date(timeIntervalSince1970: 1)
        confirmations.now = { time }
        var answers = [String]()
        confirmations.send = { message, _ in
            if let id = message["id"] as? String { answers.append(id) }
        }

        XCTAssertTrue(confirmations.fromBrain(card("first")))
        XCTAssertTrue(confirmations.fromBrain(card("second", expires: 120_000)))
        confirmations.answer("first", yes: true)
        time = Date(timeIntervalSince1970: 61)
        XCTAssertTrue(confirmations.fromBrain(card("third", expires: 180_000)))

        XCTAssertTrue(confirmations.notice?.contains("before Remy could confirm your answer") == true)
        XCTAssertNil(confirmations.status)
        XCTAssertEqual(confirmations.current?.id, "second")
        confirmations.answer("first", yes: true)
        confirmations.answer("second", yes: false)
        XCTAssertEqual(answers, ["first"])
        confirmations.dismissNotice()
        confirmations.answer("second", yes: false)
        XCTAssertEqual(answers, ["first", "second"])
    }
}
