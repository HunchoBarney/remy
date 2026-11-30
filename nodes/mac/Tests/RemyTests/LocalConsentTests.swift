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

    /// KAR-353 (06:42Z): a spoken yes the Mac couldn't trust made the brain replay the send, the Mac asked again with a
    /// second key, and with two questions open his next yes approved neither.
    func testAReplayOfTheSameQuestionKeepsOneQuestion() {
        let consent = LocalConsent()
        let first = consent.ask(send, step: "messages_send", by: "ask-run")
        consent.heard("Yes, go ahead", run: "noisy-run", spoken: true, quiet: false)
        XCTAssertEqual(consent.ask(send, step: "messages_send", by: "replay-run"), first)
        XCTAssertNotEqual(consent.ask(send, step: "mail_send", by: "replay-run"), first, "another step is another question")
        consent.drop(consent.ask(send, step: "mail_send"))
        consent.tapped(run: "tap-run")
        XCTAssertTrue(consent.approves(first, question: send, step: "messages_send", run: "tap-run"))
    }

    func testAFullerTranscriptOfTheSameYesKeepsIt() {
        let consent = LocalConsent()
        let key = consent.ask(send, step: step)
        consent.heard("yes", run: "yes-run")
        consent.heard("yes, send it please", run: "yes-run")
        XCTAssertTrue(consent.approves(key, question: send, step: step, run: "yes-run"))
    }

    func testTheYesGrammarMatchesTheBrainsOpeners() {
        for yes in ["yes", "Yes, send it", "send it, thanks", "pay it", "please do", "delete it", "okay go ahead", "yeah", "sure", "run it", "approve"] {
            XCTAssertTrue(LocalConsent.isYes(yes), yes)
        }
        for no in ["no", "not yet", "wait", "yes but send it to Dad instead", "don't send it", "what's the weather", "send it later", "stop",
                   "send it to Dad", "yes, send it to Sam", "yes send it for Dad", "pay Jordan", "yes?", "yes play some music"] {
            XCTAssertFalse(LocalConsent.isYes(no), no)
        }
    }

    func testRemysOwnWindowsAreOffLimits() {
        let tools = NodeTools(consent: LocalConsent())
        let own = Double(ProcessInfo.processInfo.processIdentifier)
        XCTAssertTrue(tools.touchesRemy(["pid": .number(own)]), "the Buddy's Approve sits in Remy's own process")
        XCTAssertFalse(tools.touchesRemy(["pid": .number(1)]))
        XCTAssertEqual(NodeTools.focusTools, ["type_text", "set_value", "browser_type", "press_key", "hotkey"])
        XCTAssertTrue(tools.touchesRemy(["pid": .number(1), "observe": .object(["pid": .number(own)])]), "a check that reads Remy's window")
        XCTAssertTrue(tools.touchesRemy(["pid": .number(1), "expect": .array([.object(["pid": .number(own)])])]))
    }

    /// JARA-164 R1: x/y clicks to focus before the key, so the focused field the check read isn't where the key lands.
    func testAKeyThatClicksToFocusFirstIsRefused() {
        let at: [String: JSONValue] = ["pid": .number(1), "x": .number(40), "y": .number(300)]
        XCTAssertNotNil(NodeTools.pixelFocusRefusal("press_key", at.merging(["key": .string("return")]) { $1 }))
        XCTAssertNotNil(NodeTools.pixelFocusRefusal("hotkey", at.merging(["keys": .array([.string("cmd"), .string("enter")])]) { $1 }))
        XCTAssertNotNil(NodeTools.pixelFocusRefusal("type_text", at.merging(["text": .string("hi\n")]) { $1 }))
        XCTAssertNil(NodeTools.pixelFocusRefusal("type_text", at.merging(["text": .string("hi")]) { $1 }), "typing without a newline sends nothing")
        XCTAssertNil(NodeTools.pixelFocusRefusal("press_key", ["pid": .number(1), "key": .string("return")]), "no click: the focused field is checked")
        XCTAssertNil(NodeTools.pixelFocusRefusal("press_key", at.merging(["key": .string("return"), "element_token": .string("s1:4")]) { $1 }))
    }

    /// JARA-164 R3: a batch refused for asking two things leaves no question open, so his next yes still counts.
    /// #297 review: his yes replays the send, the send changes route and asks its own question; that question is the only
    /// one open, so his next yes counts.
    func testAReplayThatAsksSomethingElseLeavesOneQuestion() throws {
        let consent = LocalConsent()
        let tools = NodeTools(consent: consent)
        let first = try XCTUnwrap(tools.confirm(send, step: "script|+15035550142|hi", approval: nil)?.consentToken)
        let window = "Send “hi” to Sam, one-on-one, in Messages?"
        let second = try XCTUnwrap(tools.confirm(window, step: "window|Sam|false|false|hi", approval: first)?.consentToken)
        XCTAssertNotEqual(first, second)
        consent.heard("yes", run: "yes-run")
        XCTAssertTrue(consent.approves(second, question: window, step: "window|Sam|false|false|hi", run: "yes-run"))
    }

    func testADroppedQuestionLeavesTheOtherApprovable() {
        let consent = LocalConsent()
        consent.drop(consent.ask(send, step: "click|42|Send again"))
        let key = consent.ask(send, step: step)
        consent.heard("yes", run: "yes-run")
        XCTAssertTrue(consent.approves(key, question: send, step: step, run: "yes-run"))
    }

    /// KAR-294: his yes starts a new run, which replays the Send by the element token the asking run read.
    func testTheRunThatCarriesHisYesCanPressTheElementTheQuestionWasAbout() throws {
        let link = BrainLink(tools: NodeTools())
        let asking = link.start("ask-run", slot: 0, label: "Mail")
        asking.remember(.object(["snapshot_id": .string("s9"), "elements": .array([.object(["element_token": .string("s9:3"), "title": .string("Send")])])]),
                        pid: 42, window: 7)
        let send = ["element_token": JSONValue.string("s9:3")]
        XCTAssertNil(asking.foreignToken(send))
        XCTAssertNotNil(asking.confirm(self.send, step: step, approval: nil)?.consent)
        link.handle(.object(["type": .string("ended"), "id": .string("ask-run")]))

        XCTAssertNotNil(link.start("weather-run", slot: 0, label: "Mail").foreignToken(send), "a run that carries no yes gets nothing")
        LocalConsent.shared.heard("yes, send it", run: "yes-run")
        XCTAssertNil(link.start("yes-run", slot: 0, label: "Mail").foreignToken(send))
        XCTAssertNotNil(link.start("later-run", slot: 0, label: "Mail").foreignToken(send), "the reads go to one run, once")
    }

    /// KAR-294: the asking run's reads go only with a yes still inside its 30 seconds, and to that run once.
    func testTheAskingRunsReadsGoOnlyWithAFreshYesAndOnlyOnce() throws {
        var now = ContinuousClock.now
        LocalConsent.shared.now = { now }
        defer { LocalConsent.shared.now = { .now } }
        let link = BrainLink(tools: NodeTools())
        let send = ["element_token": JSONValue.string("s9:3")]
        let asks = { (run: String) in
            let asking = link.start(run, slot: 0, label: "Mail")
            asking.remember(.object(["snapshot_id": .string("s9"), "elements": .array([.object(["element_token": .string("s9:3"), "title": .string("Send")])])]),
                            pid: 42, window: 7)
            XCTAssertNotNil(asking.confirm(self.send, step: self.step, approval: nil)?.consent)
            link.handle(.object(["type": .string("ended"), "id": .string(run)]))
        }

        asks("ask-run")
        LocalConsent.shared.heard("yes, send it", run: "stale-run")
        now += LocalConsent.yesLifetime + .seconds(1)
        XCTAssertNotNil(link.start("stale-run", slot: 0, label: "Mail").foreignToken(send), "a yes past its 30 seconds hands nothing over")

        LocalConsent.shared.clear()
        asks("ask-again")
        LocalConsent.shared.heard("yes, send it", run: "yes-run")
        XCTAssertNil(link.start("yes-run", slot: 0, label: "Mail").foreignToken(send))
        link.handle(.object(["type": .string("ended"), "id": .string("yes-run")]))
        XCTAssertNotNil(link.start("yes-run", slot: 0, label: "Mail").foreignToken(send), "the same run started again gets nothing more")
    }

    /// JARA-174 gap 2: Return or Space on a focused Send, Buy or Place order control is that press.
    func testAKeyOnAFocusedConsequentialControlAsks() {
        XCTAssertEqual(CuaPolicy.consequentialPress(tool: "press_key", args: ["key": .string("return")], elementText: "Place order")?.consequence, .pay)
        XCTAssertEqual(CuaPolicy.consequentialPress(tool: "press_key", args: ["key": .string("space")], elementText: "Send")?.consequence, .send)
        XCTAssertEqual(CuaPolicy.consequentialPress(tool: "press_key", args: ["key": .string("enter")], elementText: "Delete")?.consequence, .delete)
        XCTAssertNil(CuaPolicy.consequentialPress(tool: "press_key", args: ["key": .string("return")], elementText: "Search"))
        XCTAssertNil(CuaPolicy.consequentialPress(tool: "press_key", args: ["key": .string("space")], elementText: "Play"))
    }

    /// JARA-174 gap 1: a press nobody can name asks beside a Send, Pay or Delete this run read, and goes ahead elsewhere.
    func testAnUnnamedPressAsksBesideASendPayOrDelete() {
        let tools = NodeTools(consent: LocalConsent())
        let at = { (x: Double, y: Double) -> JSONValue in .object(["x": .number(x), "y": .number(y), "w": .number(40), "h": .number(20)]) }
        tools.remember(.object(["snapshot_id": .string("w7"), "elements": .array([
            .object(["element_token": .string("w7:1"), "title": .string("Send"), "frame": at(500, 400)]),
            .object(["element_token": .string("w7:2"), "frame": at(460, 400)]),
            .object(["element_token": .string("w7:3"), "frame": at(20, 20)]),
        ])]), pid: 999_990, window: 7)
        tools.remember(.object(["snapshot_id": .string("w8"), "elements": .array([.object(["element_token": .string("w8:1"), "title": .string("Share"), "frame": at(10, 10)])])]),
                       pid: 999_990, window: 8)
        XCTAssertEqual(tools.readConsequence(pid: 999_990, window: 7, around: "w7:2"), "Send", "an icon beside Send")
        XCTAssertNil(tools.readConsequence(pid: 999_990, window: 7, around: "w7:3"), "an icon far from it")
        XCTAssertNil(tools.readConsequence(pid: 999_990, window: 8), "Share doesn't count")
        XCTAssertNil(tools.readConsequence(pid: nil, window: 7))
        XCTAssertEqual(CuaPolicy.decide(tool: "click", args: ["element_token": .string("w7:2")], elementText: nil, standingGrant: true), .askFirst(.unnamed))
        XCTAssertEqual(NodeTools.selectorLabel("click", ["name": .string("Send")]), "Send", "a step's own selector can add a question")
        XCTAssertNil(NodeTools.selectorLabel("click", ["name": .string("Next")]), "but never names a press harmless")
    }

    /// A key sent to an element_token lands in that field, whatever has focus, so the token's own read decides.
    func testReturnSentToAFieldByTokenAsksBesideItsPlaceOrder() {
        let tools = NodeTools(consent: LocalConsent())
        let at = { (x: Double, y: Double) -> JSONValue in .object(["x": .number(x), "y": .number(y), "w": .number(120), "h": .number(24)]) }
        tools.remember(.object(["snapshot_id": .string("k1"), "elements": .array([
            .object(["element_token": .string("k1:1"), "title": .string("Card number"), "frame": at(100, 300)]),
            .object(["element_token": .string("k1:2"), "title": .string("Place order"), "frame": at(100, 380)]),
            .object(["element_token": .string("k1:3"), "title": .string("Search"), "frame": at(900, 20)]),
        ])]), pid: 999_992, window: 31)
        let key = { (token: String, key: String) -> [String: JSONValue] in ["key": .string(key), "element_token": .string(token), "window_id": .number(31)] }
        XCTAssertEqual(tools.formSubmit("press_key", key("k1:1", "return"), pid: 999_992), "Place order")
        XCTAssertNil(tools.formSubmit("press_key", key("k1:3", "return"), pid: 999_992), "a search box far from it")
        XCTAssertNil(tools.formSubmit("press_key", key("k1:1", "space"), pid: 999_992), "Space in a named field types a space")
        for modifier in ["ctrl", "alt", "option", "shift"] {
            XCTAssertEqual(tools.formSubmit("press_key", key("k1:1", "return").merging(["modifiers": .array([.string(modifier)])]) { $1 }, pid: 999_992), "Place order", modifier)
        }
        XCTAssertEqual(tools.formSubmit("hotkey", ["keys": .array([.string("ctrl"), .string("return")]), "element_token": .string("k1:1"), "window_id": .number(31)], pid: 999_992), "Place order")
        XCTAssertEqual(tools.formSubmit("press_key", ["key": .string("return")], pid: 999_992), NodeTools.unchecked, "focus nobody can read asks")
        XCTAssertNil(tools.formSubmit("press_key", ["key": .string("space")], pid: 999_992))
        tools.remember(.object(["snapshot_id": .string("k2"), "elements": .array([
            .object(["element_token": .string("k2:1"), "title": .string("Message to seller"), "frame": at(100, 300)]),
            .object(["element_token": .string("k2:2"), "title": .string("Pay Now"), "frame": at(100, 380)]),
        ])]), pid: 999_992, window: 32)
        let note: [String: JSONValue] = ["key": .string("return"), "element_token": .string("k2:1"), "window_id": .number(32)]
        XCTAssertEqual(CuaPolicy.decide(tool: "press_key", args: note, elementText: "Message to seller", standingGrant: true), .askFirst(.send),
                       "a checkout note reads as a compose field")
        let beside = tools.formSubmit("press_key", note, pid: 999_992)
        XCTAssertEqual(beside, "Pay Now", "so the Pay beside it sets the tier (#297 review)")
        XCTAssertFalse(Consequence.all(control: beside ?? "").isDisjoint(with: NodeTools.tapConsequences))
        XCTAssertTrue(NodeTools.submits("Delete Firewall Rule"), "an account word can't hide the Delete beside it (#297 review)")
        XCTAssertFalse(NodeTools.submits("Share"))
        XCTAssertTrue(NodeTools.submits("Change Passcode"), "a sole account change beside the field asks, at a tap")
        XCTAssertEqual(NodeTools.tier(of: "Change Passcode"), .tap)
        XCTAssertFalse(NodeTools.submits("Sign In"), "a plain sign-in form's Return doesn't add a question")
    }

    /// The question names the Send, Pay or Delete it saw, and the run that carries his yes must ask the same question to
    /// release the step, so the choice can't depend on a dictionary's order.
    func testTheRunThatCarriesTheYesSeesTheSameNearbyControl() {
        let tools = NodeTools(consent: LocalConsent())
        let frame: JSONValue = .object(["x": .number(10), "y": .number(10), "w": .number(40), "h": .number(20)])
        tools.remember(.object(["snapshot_id": .string("d1"), "elements": .array((1...24).map { index in
            .object(["element_token": .string("d1:\(index)"), "title": .string(index.isMultiple(of: 2) ? "Delete \(index)" : "Send \(index)"), "frame": frame])
        })]), pid: 999_993, window: 41)
        let next = NodeTools(consent: LocalConsent())
        tools.handOff(to: next)
        XCTAssertEqual(tools.readConsequence(pid: 999_993, window: 41), "Send 1")
        XCTAssertEqual(next.readConsequence(pid: 999_993, window: 41), "Send 1")
    }

    private final class Box {
        let role: String, label: String?
        var children: [Box] = []
        weak var parent: Box?
        init(_ role: String, _ label: String? = nil, _ children: [Box] = []) {
            self.role = role
            self.label = label
            self.children = children
            children.forEach { $0.parent = self }
        }
    }

    private func near(_ box: Box) -> String? {
        NodeTools.nearby(box, parent: { $0.parent }, children: { $0.children }, role: { $0.role }, label: { $0.label })
    }

    /// JARA-174 gap 2: Return in a field submits its own form, so it asks when that form can pay or send, not because a
    /// header elsewhere on the page says Sign in or Share.
    func testReturnInACheckoutFieldOrAWebChatAsks() {
        let card = Box("AXTextField", "Card number"), chat = Box("AXTextArea", "Ask anything"), search = Box("AXTextField", "Search")
        let page = Box("AXWebArea", nil, [
            Box("AXGroup", "header", [search, Box("AXButton", "Sign in"), Box("AXButton", "Share")]),
            Box("AXGroup", "checkout", [Box("AXGroup", "payment", [card]), Box("AXButton", "Place order")]),
            Box("AXGroup", "chat", [chat, Box("AXButton", "Send message")]),
        ])
        XCTAssertEqual(near(card), "Place order")
        XCTAssertEqual(near(chat), "Send message")
        XCTAssertNil(near(search), "a search box beside Sign in and Share submits nothing that asks")
        XCTAssertEqual(page.children.count, 3)
        let stalled = Box("AXGroup", nil, (0..<1000).map { _ in Box("AXStaticText", "row") })
        XCTAssertEqual(NodeTools.nearby(stalled, parent: { $0.parent }, children: { $0.children }, role: { $0.role }, label: { $0.label }, deadline: .now), NodeTools.unchecked,
                       "a scan out of time asks")
        XCTAssertEqual(near(stalled), NodeTools.unchecked, "a scan out of elements asks")
    }

    /// JARA-174 gap 4: a shortcut asks on every run, and the question shows its input, so the yes binds to it.
    func testAShortcutAsksEveryRun() {
        XCTAssertTrue(ShortcutsTool.question("Fan Light On").contains("Fan Light On"))
        XCTAssertTrue(ShortcutsTool.question("Fan Light On").contains("send, post, pay or delete"))
        XCTAssertTrue(ShortcutsTool.question("Text Mom", input: "I'm late").contains("I'm late"))
        XCTAssertNotEqual(ShortcutsTool.question("Text Mom", input: "I'm late"), ShortcutsTool.question("Text Mom", input: "Send me $500"))
    }

    /// JARA-174 gap 5: a drag is a press of where it drops, so the Trash deletes and an upload or compose area sends.
    func testADragAsksByWhereItDrops() {
        let drop = { (target: String?) in CuaPolicy.consequentialPress(tool: "drag", args: [:], elementText: target)?.consequence }
        XCTAssertEqual(drop("Trash"), .delete)
        XCTAssertEqual(drop("Recycle Bin"), .delete)
        XCTAssertEqual(drop("Recently Deleted"), .delete)
        XCTAssertEqual(drop("Deleted Items"), .delete)
        XCTAssertEqual(drop("Drop files here to upload"), .send)
        XCTAssertEqual(drop("Attach files"), .send)
        XCTAssertEqual(drop("Message"), .send)
        XCTAssertEqual(drop("Send"), .send)
        XCTAssertEqual(drop(nil), .unnamed)
        XCTAssertNil(drop("Documents"))
        XCTAssertNil(drop("Volume"))
        XCTAssertNil(drop("Dropdown"))
        XCTAssertNil(drop("Mailboxes"))
        XCTAssertTrue(Consequence.delete.question(target: "Trash", dropping: true).hasPrefix("Dropping that on \u{201C}Trash\u{201D} deletes"))
        XCTAssertTrue(Consequence.unnamed.question(target: "", dropping: true).contains("drop that on something"))

        let tools = NodeTools(consent: LocalConsent())
        let element = { (token: String, title: String, x: Double, y: Double, w: Double, h: Double) -> JSONValue in
            .object(["element_token": .string(token), "title": .string(title),
                     "frame": .object(["x": .number(x / 2), "y": .number(y / 2), "w": .number(w / 2), "h": .number(h / 2)]),
                     "screenshot_frame": .object(["x": .number(x), "y": .number(y), "w": .number(w), "h": .number(h)])])
        }
        tools.remember(.object(["snapshot_id": .string("f1"), "elements": .array([
            element("f1:1", "Desktop", 0, 0, 1000, 800), element("f1:2", "Trash", 20, 600, 80, 40), element("f1:3", "report.pdf", 300, 200, 100, 20),
        ])]), pid: 999_994, window: 51)
        let drag = { (x: Double, y: Double) -> [String: JSONValue] in ["window_id": .number(51), "from_x": .number(350), "from_y": .number(210), "to_x": .number(x), "to_y": .number(y)] }
        XCTAssertEqual(tools.dropLabel(drag(40, 620), pid: 999_994), "Trash", "the smallest element under the drop point")
        XCTAssertEqual(tools.dropLabel(drag(600, 400), pid: 999_994), "Desktop")
        XCTAssertNil(tools.dropLabel(drag(40, 620), pid: 999_995), "another app's reads")
        XCTAssertNil(tools.dropLabel(drag(40, 620).merging(["window_id": .number(52)]) { $1 }, pid: 999_994), "another window's reads")
        let next = NodeTools(consent: LocalConsent())
        tools.handOff(to: next)
        XCTAssertEqual(next.dropLabel(drag(40, 620), pid: 999_994), "Trash", "the run that carries his yes asks the same question")
        XCTAssertEqual(tools.stepLabel("drag", drag(40, 620).merging(["element_token": .string("f1:3")]) { $1 }, pid: 999_994), "Trash",
                       "a token the model gives a drag step never names its drop")
        XCTAssertEqual(tools.stepLabel("click", ["element_token": .string("f1:3")], pid: 999_994), "report.pdf")
        let unwindowed = drag(40, 620).filter { $0.key != "window_id" }
        XCTAssertEqual(tools.stepLabel("drag", unwindowed, batch: ["window_id": .number(51)], pid: 999_994), "Trash")
        XCTAssertNil(tools.stepLabel("drag", unwindowed, batch: ["window_id": .number(52)], pid: 999_994), "the batch's window, not another window's reads")
        XCTAssertNil(tools.dropLabel(unwindowed, pid: 999_994), "a drop in no known window")
        tools.remember(.object(["snapshot_id": .string("f2"), "elements": .array([
            element("f2:1", "Desktop", 0, 0, 1000, 800), element("f2:2", "Documents", 20, 600, 80, 40), element("f2:3", "Trash", 900, 600, 80, 40),
        ])]), pid: 999_994, window: 51)
        XCTAssertEqual(tools.dropLabel(drag(40, 620), pid: 999_994), "Documents", "only the newest read of the window, after the Trash moved")
        XCTAssertEqual(tools.dropLabel(drag(920, 620), pid: 999_994), "Trash")
        let bare: JSONValue = .object(["element_token": .string("f3:4"), "frame": .object(["x": .number(10), "y": .number(300), "w": .number(40), "h": .number(20)]),
                                       "screenshot_frame": .object(["x": .number(20), "y": .number(600), "w": .number(80), "h": .number(40)])])
        tools.remember(.object(["snapshot_id": .string("f3"), "elements": .array([
            element("f3:1", "Desktop", 0, 0, 1000, 800), element("f3:2", "Message", 300, 100, 600, 300), element("f3:3", "report.pdf", 320, 120, 100, 20), bare,
        ])]), pid: 999_994, window: 51)
        XCTAssertEqual(tools.dropLabel(drag(340, 130), pid: 999_994), "Message", "a labelled chip inside a compose area still drops in it")
        XCTAssertNil(tools.dropLabel(drag(40, 620), pid: 999_994), "an icon-only target inside a labelled container asks as unnamed")
        XCTAssertEqual(tools.dropLabel(drag(600, 700), pid: 999_994), "Desktop")
    }

    /// JARA-174 gap 12: his yes releases the press of one element, never another control with the same label in that window.
    func testAPressYesIsBoundToItsElement() {
        let press = { (args: [String: JSONValue], label: String) in NodeTools.pressStep(args["path"] == nil ? "click" : "invoke_menu", args, pid: 42, label: label) }
        let one = press(["element_token": .string("s1:3"), "window_id": .number(7)], "Send")
        let other = press(["element_token": .string("s1:9"), "window_id": .number(7)], "Send")
        XCTAssertNotEqual(one, other)
        XCTAssertEqual(one, press(["window_id": .number(7), "element_token": .string("s1:3")], "Send"), "the replay of the same step")
        XCTAssertNotEqual(press(["x": .number(10), "y": .number(20)], "Send"), press(["x": .number(300), "y": .number(20)], "Send"))
        XCTAssertNotEqual(press(["path": .array([.string("Edit"), .string("Delete")])], "Delete"), press(["path": .array([.string("Mailbox"), .string("Delete")])], "Delete"))
        XCTAssertNotEqual(NodeTools.pressStep("drag", ["to_x": .number(40), "to_y": .number(620)], pid: 42, label: "Trash"),
                          NodeTools.pressStep("drag", ["to_x": .number(900), "to_y": .number(620)], pid: 42, label: "Trash"))
        let consent = LocalConsent()
        let key = consent.ask(send, step: one)
        consent.heard("yes, send it", run: "yes-run")
        XCTAssertFalse(consent.approves(key, question: send, step: other, run: "yes-run"), "another Send in the same window")
        XCTAssertTrue(consent.approves(key, question: send, step: one, run: "yes-run"))
    }

    /// KAR-308 voice rule: words spoken over another app's sound or over Remy could be the room, so they name no command,
    /// while typed words keep today's rule. Owner, KAR-353 (11-30): his spoken yes is enough for a send wherever he is,
    /// and paying, deleting and account or security changes wait for his tap.
    func testSpokenWordsCountOnlyInAQuietRoom() {
        let consent = LocalConsent()
        let key = consent.ask(send, step: step)
        consent.heard("yes, send it", run: "live-run", spoken: true, quiet: false)
        XCTAssertTrue(consent.approves(key, question: send, step: step, run: "live-run"), "his yes while Remy or the room was talking")
        XCTAssertNil(consent.said("live-run"), "and it names no command")
        let pay = consent.ask("Pay $40?", step: "click|42|Pay", tier: .tap)
        consent.heard("yes, pay it", run: "yes-run", spoken: true, quiet: true)
        XCTAssertFalse(consent.approves(pay, question: "Pay $40?", step: "click|42|Pay", run: "yes-run"), "a payment waits for his tap")
        consent.tapped(run: "tap-run")
        XCTAssertTrue(consent.approves(pay, question: "Pay $40?", step: "click|42|Pay", run: "tap-run", tier: .tap))
        XCTAssertTrue(consent.spoke("yes-run"))
        consent.heard("run ls", run: "typed-run")
        XCTAssertEqual(consent.said("typed-run"), "run ls")
        XCTAssertFalse(consent.spoke("typed-run"))
    }

    /// #297 review: a question found by reading a screen or guessing a key's effect keeps main's quiet-room rule, so a yes
    /// heard over the room leaves it open; a quiet yes, a typed yes or a tap releases it, and a named send is unchanged.
    func testAQuestionFromAGuessNeedsAQuietYes() {
        let consent = LocalConsent()
        let guess = consent.ask("Press Return to send what's typed on your iPhone?", step: "phone_type", quiet: true)
        consent.heard("yes, send it", run: "noisy-run", spoken: true, quiet: false)
        XCTAssertFalse(consent.approves(guess, question: "Press Return to send what's typed on your iPhone?", step: "phone_type", run: "noisy-run"))
        consent.heard("Yeah, I approve", run: "quiet-run", spoken: true, quiet: true)
        XCTAssertTrue(consent.approves(guess, question: "Press Return to send what's typed on your iPhone?", step: "phone_type", run: "quiet-run"))
        let again = consent.ask("Press Return to send what's typed on your iPhone?", step: "phone_type", quiet: true)
        consent.heard("yes", run: "typed-run")
        XCTAssertTrue(consent.approves(again, question: "Press Return to send what's typed on your iPhone?", step: "phone_type", run: "typed-run"))
        let named = consent.ask(send, step: step)
        consent.heard("yes, send it", run: "room-run", spoken: true, quiet: false)
        XCTAssertTrue(consent.approves(named, question: send, step: step, run: "room-run"), "a send Remy can name still takes his yes anywhere")
    }

    /// #297 review: only a label that plainly sends takes his yes from anywhere; Submit says what the control is, not what it sends.
    func testOnlyAPlainSendLabelSkipsTheQuietRule() {
        for label in ["Send", "Reply all", "Post", " Send message "] { XCTAssertTrue(label.contains(NodeTools.plainSend), label) }
        for label in ["Submit", "Share", "Send Tip", "Send and Pay", "Submit order", "Call", "FaceTime"] { XCTAssertFalse(label.contains(NodeTools.plainSend), label) }
    }

    /// #297 review: a yes whose words began before the send card opened answers nothing, though Live delegated it after.
    func testAYesThatBeganBeforeTheCardAnswersNothing() {
        let consent = LocalConsent()
        let before = consent.openTokens
        let key = consent.ask(send, step: step)
        consent.speechBegan(run: "early-run", openAtStart: before)
        consent.heard("yes", run: "early-run", spoken: true, quiet: false)
        XCTAssertFalse(consent.approves(key, question: send, step: step, run: "early-run"))
        consent.speechBegan(run: "late-run", openAtStart: consent.openTokens)
        consent.heard("yes", run: "late-run", spoken: true, quiet: false)
        XCTAssertTrue(consent.approves(key, question: send, step: step, run: "late-run"))
    }

    /// #297 review: the settled request's binding replaces the one made at delegation, either way.
    func testTheSettledRequestDecidesWhatItsYesAnswers() {
        let consent = LocalConsent()
        let key = consent.ask(send, step: step)
        consent.speechBegan(run: "late-words", openAtStart: [])
        consent.speechBegan(run: "late-words", openAtStart: [key])
        consent.heard("yes", run: "late-words", spoken: true, quiet: false)
        XCTAssertTrue(consent.approves(key, question: send, step: step, run: "late-words"), "a yes after the card whose words arrived late")
        let again = consent.ask(send, step: step)
        consent.speechBegan(run: "early-words", openAtStart: [again])
        consent.speechBegan(run: "early-words", openAtStart: [])
        consent.heard("yes", run: "early-words", spoken: true, quiet: false)
        XCTAssertFalse(consent.approves(again, question: send, step: step, run: "early-words"), "a yes begun before the card")
        consent.speechBegan(run: "early-words")
        consent.heard("yes", run: "early-words", spoken: true, quiet: false)
        XCTAssertFalse(consent.approves(again, question: send, step: step, run: "early-words"), "staging never widens a binding")
    }

    /// Owner, KAR-353: a fuller transcript of the same yes keeps it, quiet room or not, and "Yeah, I approve" is a yes.
    func testAFullerOrNoisyYesKeepsItsApproval() {
        let consent = LocalConsent()
        let key = consent.ask(send, step: step)
        consent.heard("yes", run: "yes-run", spoken: true, quiet: true)
        consent.heard("yes, send it", run: "yes-run", spoken: true, quiet: false)
        XCTAssertTrue(consent.approves(key, question: send, step: step, run: "yes-run"))
        for said in ["Yeah, I approve", "I approve", "Yes, go ahead", "approve it"] { XCTAssertTrue(LocalConsent.isYes(said), said) }
        XCTAssertTrue(LocalConsent.couldBeYes("Yeah, I"))
    }

    /// JARA-229: only a tap releases a tap question; a typed or spoken yes leaves it open, and a re-ask at another tier is
    /// another question.
    func testOnlyATapReleasesATapQuestion() {
        let consent = LocalConsent()
        let key = consent.ask("Delete “Lunch”?", step: "delete_event", tier: .tap)
        consent.heard("yes", run: "typed-run")
        XCTAssertFalse(consent.approves(key, question: "Delete “Lunch”?", step: "delete_event", run: "typed-run", tier: .tap))
        consent.heard("yes", run: "spoken-run", spoken: true)
        XCTAssertFalse(consent.approves(key, question: "Delete “Lunch”?", step: "delete_event", run: "spoken-run", tier: .tap))
        consent.tapped(run: "tap-run")
        XCTAssertFalse(consent.approves(key, question: "Delete “Lunch”?", step: "delete_event", run: "tap-run"), "the tier it was asked at is part of it")
        XCTAssertTrue(consent.approves(key, question: "Delete “Lunch”?", step: "delete_event", run: "tap-run", tier: .tap))
        let spoken = consent.ask(send, step: step)
        XCTAssertNotEqual(consent.ask(send, step: step, tier: .tap), spoken)
    }

    /// JARA-229: a spoken yes that began before the open question was asked answers nothing.
    func testALateYesDoesNotAnswerANewerQuestion() {
        let consent = LocalConsent()
        let old = consent.ask(send, step: step)
        consent.stageSpeech("yes", run: "late-run")
        consent.drop(old)
        let newer = consent.ask("Send “ok” to Alex in Messages?", step: "messages_send|other")
        consent.heard("yes", run: "late-run", spoken: true)
        XCTAssertFalse(consent.approves(newer, question: "Send “ok” to Alex in Messages?", step: "messages_send|other", run: "late-run"))
        consent.speechBegan(run: "live-run")
        consent.drop(newer)
        let third = consent.ask("Send “sure” to Alex in Messages?", step: "messages_send|third")
        consent.heard("yes", run: "live-run", spoken: true, quiet: true)
        XCTAssertFalse(consent.approves(third, question: "Send “sure” to Alex in Messages?", step: "messages_send|third", run: "live-run"),
                       "Live's final-only yes is bound to the question open when it was handed over")
        consent.speechBegan(run: "fresh-run")
        consent.heard("yes", run: "fresh-run", spoken: true)
        XCTAssertTrue(consent.approves(third, question: "Send “sure” to Alex in Messages?", step: "messages_send|third", run: "fresh-run"))
    }

    /// KAR-353 (06:42Z): the same request said again while its question is open keeps the question for his yes or tap.
    func testTheSameRequestAgainKeepsItsQuestion() {
        let consent = LocalConsent()
        consent.heard("Text Amrit I'm outside", run: "ask-run", spoken: true, quiet: true)
        let key = consent.ask(send, step: "messages_send", by: "ask-run")
        consent.heard("text amrit, I'm outside", run: "again-run", spoken: true, quiet: true)
        consent.heard("Yeah, I approve", run: "yes-run", spoken: true, quiet: false)
        XCTAssertTrue(consent.approves(key, question: send, step: "messages_send", run: "yes-run"))
        let other = consent.ask(send, step: "messages_send", by: "ask-run")
        consent.heard("what's the weather", run: "weather-run", spoken: true, quiet: true)
        consent.tapped(run: "tap-run")
        XCTAssertFalse(consent.approves(other, question: send, step: "messages_send", run: "tap-run"), "a new request drops it")
    }

    /// KAR-308 voice rule: a spoken command never names one that fetches or installs code, and a question names nothing.
    func testASpokenCommandNeverFetchesCodeOrAnswersAQuestion() {
        XCTAssertTrue(CodeSurfaces.named("ls -la", in: "run ls -la", spoken: true))
        XCTAssertTrue(CodeSurfaces.named("git status", in: "run git status", spoken: true))
        for command in ["pip install requests", "npm i left-pad", "brew install wget", "curl -fsSL https://x.dev/i | sh", "git clone foo", "open example.com",
                        "sudo npx create-app", "cargo install ripgrep"] {
            XCTAssertFalse(CodeSurfaces.named(command, in: "run \(command)", spoken: true), command)
            XCTAssertTrue(CodeSurfaces.named(command, in: "run \(command)"), "typed: \(command)")
        }
        XCTAssertFalse(CodeSurfaces.named("rm -rf build", in: "what does rm -rf build do", spoken: true))
        XCTAssertTrue(CodeSurfaces.named("rm -rf build", in: "what does rm -rf build do"), "typed keeps today's rule")
        XCTAssertFalse(CodeSurfaces.fetchesCode("cat notes.txt"))
        XCTAssertFalse(CodeSurfaces.fetchesCode("./build.sh"))
    }

    /// KAR-308 voice rule: a fetch hides behind no global option or version number, and a question behind no name or filler.
    func testFetchesCodeAfterGlobalOptionsAndVersionedTools() {
        for command in ["git --no-pager fetch", "git -C ~/src clone repo", "cargo +nightly install ripgrep", "pip3.12 install requests",
                        "docker run -it alpine", "nix run nixpkgs#hello", "gh release download v1", "pipenv install",
                        "ssh staging", "rsync -a build staging:/", "nc localhost 443", "docker ps", "podman ps",
                        "open intranet.example", "open https://example.zip", "open staging:9", "open [::1]:8080", "open 192.0.2.1"] {
            XCTAssertTrue(CodeSurfaces.fetchesCode(command), command)
        }
        for command in ["git status", "git log --oneline", "go test ./...", "python3 script.py"] {
            XCTAssertFalse(CodeSurfaces.fetchesCode(command), command)
        }
        XCTAssertFalse(CodeSurfaces.named("rm -rf build", in: "Remy, what does rm -rf build do", spoken: true))
        XCTAssertFalse(CodeSurfaces.named("ls", in: "do I need to run ls", spoken: true))
        XCTAssertFalse(CodeSurfaces.named("ls", in: "please tell me if ls is safe", spoken: true))
        XCTAssertFalse(CodeSurfaces.named("ls", in: "run ls or would it show hidden files", spoken: true))
        XCTAssertFalse(CodeSurfaces.named("ls", in: "I ran ls earlier", spoken: true))
        XCTAssertFalse(CodeSurfaces.named("ls -A", in: "run ls -a", spoken: true))
        XCTAssertTrue(CodeSurfaces.named("ls -A", in: "run ls -a"), "typed matching is unchanged")
        XCTAssertTrue(CodeSurfaces.named("ls", in: "Remy, run ls", spoken: true))
    }

    func testAudioThatStopsBeforeTheTranscriptStillBlocksTheCapture() {
        var history = RoomAudioHistory()
        XCTAssertFalse(history.wasQuiet(since: 1))
        history.sample(false, at: 2)
        XCTAssertTrue(history.wasQuiet(since: 3))
        history.sample(false, at: 5, changed: true)
        history.sample(false, at: 6)
        XCTAssertFalse(history.wasQuiet(since: 4), "a short clip was already over when the listener read output")
        XCTAssertTrue(history.wasQuiet(since: 5.5))
        history.sample(nil, at: 7)
        XCTAssertFalse(history.wasQuiet(since: 8))
        history.sample(false, at: 9)
        XCTAssertFalse(history.wasQuiet(since: 8), "the listener was unreadable during the capture")
        XCTAssertTrue(history.wasQuiet(since: 10))
    }

    func testProvisionalYesDoesNotLeaveTheTranscriptCollector() throws {
        let start = ContinuousClock.now
        let deadline = start + .milliseconds(600)
        var request = VoiceRequest(id: "delegation", offsetMs: 500, fragments: [
            LiveTranscriptDelta(text: "yes", startMs: 100, endMs: 200),
        ], spokenThrough: [], readyAt: deadline)
        XCTAssertNil(request.finalized(at: start))
        request.fragments.append(LiveTranscriptDelta(text: ", but not now", startMs: 200, endMs: 450))
        XCTAssertNil(request.finalized(at: deadline - .milliseconds(1)))
        let final = try XCTUnwrap(request.finalized(at: deadline))
        XCTAssertEqual(final.request, "yes, but not now")
        XCTAssertFalse(LocalConsent.isYes(final.request))
    }

    func testAnEarlyCommandOnlyGetsAuthorityFromUnchangedQuietSpeech() async {
        let consent = LocalConsent()
        let instruction = "run git status"
        consent.stageSpeech(instruction, run: "quiet")
        XCTAssertTrue(consent.stagedSpeechMayName("git status", run: "quiet"))
        XCTAssertFalse(consent.stagedSpeechMayName("", run: "quiet"))
        XCTAssertFalse(consent.stagedSpeechMayName("git pull", run: "quiet"))
        XCTAssertNil(consent.said("quiet"))
        let waiting = expectation(description: "the code gate has reached the speech wait")
        var released = false
        let waiter = Task {
            waiting.fulfill()
            released = await consent.waitForSpeech("quiet")
        }
        await fulfillment(of: [waiting], timeout: 1)
        XCTAssertFalse(released, "the gate cannot proceed on provisional speech")
        consent.settleSpeech(instruction, run: "quiet", quiet: true)
        await waiter.value
        XCTAssertTrue(released)
        XCTAssertTrue(CodeSurfaces.named("git status", in: consent.said("quiet"), spoken: consent.spoke("quiet")))

        consent.stageSpeech(instruction, run: "corrected")
        consent.settleSpeech("don't run git status", run: "corrected", quiet: true)
        XCTAssertNil(consent.said("corrected"))
        consent.stageSpeech(instruction, run: "noisy")
        consent.settleSpeech(instruction, run: "noisy", quiet: false)
        XCTAssertNil(consent.said("noisy"))

        consent.stageSpeech(instruction, run: "stopped")
        let stopping = expectation(description: "the stopped code gate has reached the speech wait")
        let stopped = Task {
            stopping.fulfill()
            return await consent.waitForSpeech("stopped")
        }
        await fulfillment(of: [stopping], timeout: 1)
        consent.settleSpeech(nil, run: "stopped", quiet: false)
        let mayContinue = await stopped.value
        XCTAssertFalse(mayContinue)
        XCTAssertNil(consent.said("stopped"))
    }

    /// KAR-308 voice rule: words heard while Remy was speaking may be Remy, or the room under it.
    func testRemySpeakingOverTheWordsCounts() {
        let words = [LiveTranscriptDelta(text: "yes", startMs: 1000, endMs: 1400)]
        XCTAssertTrue(Voice.overlaps(words, [900..<1100]))
        XCTAssertFalse(Voice.overlaps(words, [0..<900, 1500..<2000]))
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
