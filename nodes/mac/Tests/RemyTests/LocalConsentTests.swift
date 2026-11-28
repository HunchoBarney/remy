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
        var now = ContinuousClock.now
        consent.now = { now }
        let key = consent.ask(send, step: step)
        now += .seconds(10)
        consent.heard("yes", run: "yes-run")
        now += .seconds(31)
        XCTAssertFalse(consent.approves(key, question: send, step: step, run: "yes-run"))
    }

    func testAQuestionPastTheBrainsLifetimeCantBeApproved() {
        let consent = LocalConsent()
        var now = ContinuousClock.now
        consent.now = { now }
        let key = consent.ask(send, step: step)
        now += LocalConsent.questionLifetime + .seconds(1)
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

    func testAYesWhileTwoQuestionsAreOpenApprovesNeither() {
        let consent = LocalConsent()
        let first = consent.ask(send, step: step)
        let second = consent.ask(send, step: "click|42|Send again")
        consent.tapped(run: "home-1")
        XCTAssertFalse(consent.approves(first, question: send, step: step, run: "home-1"))
        XCTAssertFalse(consent.approves(second, question: send, step: "click|42|Send again", run: "home-1"))
        let again = consent.ask(send, step: step)
        consent.heard("yes", run: "yes-run")
        XCTAssertTrue(consent.approves(again, question: send, step: step, run: "yes-run"), "asked again alone, his yes counts")
    }

    func testAFullerTranscriptOfTheSameYesKeepsIt() {
        let consent = LocalConsent()
        let key = consent.ask(send, step: step)
        consent.heard("yes", run: "yes-run")
        consent.heard("yes, send it to Sam", run: "yes-run")
        XCTAssertTrue(consent.approves(key, question: send, step: step, run: "yes-run"))
    }

    func testTheYesGrammarMatchesTheBrainsOpeners() {
        for yes in ["yes", "Yes, send it", "send it, thanks", "pay it", "please do", "delete it", "okay go ahead", "yeah", "sure", "run it", "approve"] {
            XCTAssertTrue(LocalConsent.isYes(yes), yes)
        }
        for no in ["no", "not yet", "wait", "yes but send it to Dad instead", "don't send it", "what's the weather", "send it later", "stop"] {
            XCTAssertFalse(LocalConsent.isYes(no), no)
        }
    }

    func testRemysOwnWindowsAreOffLimits() {
        let tools = NodeTools(consent: LocalConsent())
        let own = Double(ProcessInfo.processInfo.processIdentifier)
        XCTAssertTrue(tools.touchesRemy(["pid": .number(own)]), "the Buddy's Approve sits in Remy's own process")
        XCTAssertFalse(tools.touchesRemy(["pid": .number(1)]))
        XCTAssertEqual(NodeTools.focusTools, ["type_text", "set_value", "browser_type", "press_key", "hotkey"])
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
