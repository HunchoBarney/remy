import AppKit
import XCTest
@testable import Remy

@MainActor
final class ResumeOffersTests: XCTestCase {
    private let offer: [String: Any] = ["type": "resume", "offer": "o1", "app": "notion", "name": "Notion", "request": "summarise my Notion pages", "expires_at": 4_102_444_800_000.0]

    func testOnlyAPersonsTapFinishesAndTheAnswerNamesTheExactOffer() throws {
        var tapped = false
        let offers = ResumeOffers(isHardwareTap: { _ in tapped })
        offers.presents = false
        var sent: [[String: Any]] = []
        offers.send = { message, _ in sent.append(message) }
        XCTAssertTrue(offers.fromBrain(offer))
        offers.answer(offer: "o1", finish: true)
        XCTAssertTrue(sent.isEmpty, "a click that isn't a person's doesn't finish it")
        XCTAssertEqual(offers.current?.id, "o1")
        offers.answer(offer: "another", finish: true)
        tapped = true
        offers.answer(offer: "another", finish: true)
        XCTAssertTrue(sent.isEmpty, "a tap for another offer doesn't finish this one")
        offers.answer(offer: "o1", finish: true)
        let message = try XCTUnwrap(sent.first)
        XCTAssertEqual(message["type"] as? String, "resume.run")
        XCTAssertEqual(message["offer"] as? String, "o1")
        XCTAssertEqual(message["source"] as? String, "tap")
        XCTAssertNil(offers.current)
        offers.answer(offer: "o1", finish: true)
        XCTAssertEqual(sent.count, 1, "once")
    }

    func testNotNowAndExpiredOffersSendNothing() {
        let offers = ResumeOffers(isHardwareTap: { _ in true })
        offers.presents = false
        var sent = 0
        offers.send = { _, _ in sent += 1 }
        offers.fromBrain(offer)
        offers.answer(offer: "o1", finish: false)
        var old = offer
        old["expires_at"] = 1_000.0
        offers.fromBrain(old)
        XCTAssertNil(offers.current)
        XCTAssertEqual(sent, 0)
        offers.fromBrain(offer)
        offers.disconnected()
        XCTAssertNil(offers.current)
    }

    func testAClearedOrOverlongOfferIsNeverShown() {
        let offers = ResumeOffers(isHardwareTap: { _ in true })
        offers.presents = false
        offers.fromBrain(offer)
        XCTAssertTrue(offers.fromBrain(["type": "resume.cleared", "offer": "o1"]))
        XCTAssertNil(offers.current, "a deleted request takes its prompt down")
        var long = offer
        long["request"] = String(repeating: "x", count: ResumeOffers.maxRequest + 1)
        offers.fromBrain(long)
        XCTAssertNil(offers.current, "the prompt only offers what it can show in full")
        var lines = offer
        lines["request"] = "a\nb\nc\nd\ne\nf\ng"
        offers.fromBrain(lines)
        XCTAssertNil(offers.current, "nor a request of more lines than it shows")
        lines["request"] = "a\rb\u{2028}c\rd\u{2028}e\rf\u{2028}g"
        offers.fromBrain(lines)
        XCTAssertNil(offers.current, "however its lines break")
        var named = offer
        named["account"] = "Karanvir Kang"
        offers.fromBrain(named)
        XCTAssertEqual(offers.current?.account, "Karanvir Kang")
    }

    func testProgrammaticButtonActivationCannotFinish() {
        _ = NSApplication.shared
        let button = DeviceJoinAllowButton(frame: .zero)
        var activated = false
        button.onAllow = { _ in activated = true }
        button.performClick(nil)
        XCTAssertFalse(activated)
    }
}
