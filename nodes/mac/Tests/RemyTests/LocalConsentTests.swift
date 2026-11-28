import XCTest
@testable import Remy

/// KAR-246 (JARA-140 N-01, N-05, N-06): a consequential step goes ahead only
/// with the Mac's own key for its question and a yes this Mac saw, once, in
/// the run that yes started, within 30 seconds.
@MainActor
final class LocalConsentTests: XCTestCase {
    private let send = Consequence.send.question(target: "Send")
    private let step = "click|42|Send"

    override func setUp() async throws { LocalConsent.shared.clear() }

    func testTheEchoedQuestionOrTheKeyAloneNeverApproves() throws {
        let tools = NodeTools(run: AgentRun(id: "yes-run", label: "Mail", slot: 0), consent: LocalConsent())
        let asked = try XCTUnwrap(tools.confirm(send, step: "mail_send", approval: nil))
        XCTAssertEqual(asked.consent, send)
        XCTAssertEqual(asked.json["consent_token"] as? String, asked.consentToken)
        let key = try XCTUnwrap(asked.consentToken)

        XCTAssertEqual(tools.confirm(send, step: "mail_send", approval: send)?.consent, send, "the brain's echo of the question approved it")
        XCTAssertEqual(tools.confirm(send, step: "mail_send", approval: key)?.consent, send, "the key approved it without a yes the Mac saw")
    }

    func testAYesTheMacHeardReleasesOneStepInItsOwnRun() throws {
        let consent = LocalConsent()
        let key = consent.ask(send, step: step)
        consent.heard("Yes, send it", run: "yes-run")

        XCTAssertFalse(consent.approves("forged", question: send, step: step, run: "yes-run"))
        XCTAssertFalse(consent.approves(key, question: send, step: "click|42|Delete", run: "yes-run"), "another element")
        XCTAssertFalse(consent.approves(key, question: send, step: "click|7|Send", run: "yes-run"), "another app")
        XCTAssertFalse(consent.approves(key, question: send, step: step, run: "other-run"), "another run")
        XCTAssertFalse(consent.approves(key, question: send, step: step, run: nil), "a call outside any run")
        XCTAssertTrue(consent.approves(key, question: send, step: step, run: "yes-run"))
        XCTAssertFalse(consent.approves(key, question: send, step: step, run: "yes-run"), "a yes is spent by its one step")
    }

    func testAYesLastsThirtySeconds() {
        let consent = LocalConsent()
        var now = Date(timeIntervalSince1970: 1_000)
        consent.now = { now }
        let key = consent.ask(send, step: step)
        now += 10
        consent.heard("yes", run: "yes-run")
        now += 31
        XCTAssertFalse(consent.approves(key, question: send, step: step, run: "yes-run"))
    }

    func testAQuestionPastTheBrainsLifetimeCantBeApproved() {
        let consent = LocalConsent()
        var now = Date(timeIntervalSince1970: 1_000)
        consent.now = { now }
        let key = consent.ask(send, step: step)
        now += LocalConsent.questionLifetime + 1
        consent.heard("yes", run: "yes-run")
        XCTAssertFalse(consent.approves(key, question: send, step: step, run: "yes-run"))
    }

    func testANoOrANewRequestDropsTheQuestion() {
        let consent = LocalConsent()
        let declined = consent.ask(send, step: step)
        consent.heard("no, not yet", run: "no-run")
        consent.heard("yes", run: "yes-run")
        XCTAssertFalse(consent.approves(declined, question: send, step: step, run: "yes-run"))

        let replaced = consent.ask(send, step: step)
        consent.heard("what's the weather", run: "weather-run")
        consent.tapped(run: "yes-run")
        XCTAssertFalse(consent.approves(replaced, question: send, step: step, run: "yes-run"))
    }

    func testTheBrainsNoDropsEveryQuestion() {
        let key = LocalConsent.shared.ask(send, step: step)
        BrainLink(tools: NodeTools()).handle(.object(["type": .string("confirm.cleared"), "id": .string("c1"), "outcome": .string("no")]))
        LocalConsent.shared.tapped(run: "yes-run")
        XCTAssertFalse(LocalConsent.shared.approves(key, question: send, step: step, run: "yes-run"))
    }

    func testAYesGoesToTheNewestQuestionOnly() {
        let consent = LocalConsent()
        var now = Date(timeIntervalSince1970: 1_000)
        consent.now = { now }
        let older = consent.ask(send, step: step)
        now += 1
        let newer = consent.ask(send, step: "click|42|Send again")
        consent.tapped(run: "home-1")
        XCTAssertFalse(consent.approves(older, question: send, step: step, run: "home-1"))
        XCTAssertTrue(consent.approves(newer, question: send, step: "click|42|Send again", run: "home-1"))
    }

    func testKeyboardAndMenuSendsAsk() {
        let keys = { (names: [String]) in JSONValue.array(names.map { .string($0) }) }
        XCTAssertEqual(CuaPolicy.consequentialPress(tool: "hotkey", args: ["keys": keys(["cmd", "shift", "d"])], elementText: nil)?.consequence, .send)
        XCTAssertEqual(CuaPolicy.consequentialPress(tool: "press_key", args: ["key": .string("return"), "modifiers": keys(["cmd"])], elementText: nil)?.consequence, .send)
        XCTAssertEqual(CuaPolicy.consequentialPress(tool: "hotkey", args: ["keys": keys(["cmd", "delete"])], elementText: nil)?.consequence, .delete)
        XCTAssertEqual(CuaPolicy.decide(tool: "invoke_menu", args: ["path": keys(["Message", "Send"])], elementText: "Send", standingGrant: true), .askFirst(.send))
        XCTAssertNil(CuaPolicy.consequentialPress(tool: "hotkey", args: ["keys": keys(["cmd", "c"])], elementText: nil))
    }
}
