import EventKit
import Foundation
import Testing
@testable import Remy

/// App-only Chat's own Mac tools. Nothing here reaches a real app, calendar, contact or message: every store, script,
/// permission and history is a stand-in, and each test has its own consent.
@MainActor
struct ChatToolsTests {
    private static let draft = "Sam <sam@example.test>\u{1F}Lunch\u{1F}Noon?"

    /// The scripts that ran, and what each answers.
    private final class Mail: @unchecked Sendable {
        private let lock = NSLock()
        private var ran: [String] = []
        var sources: [String] { lock.withLock { ran } }
        func add(_ source: String) { lock.withLock { ran.append(source) } }
    }

    private func tools(mail: Mail = Mail(), access: Automation.Status = .granted,
                       answer: @escaping @Sendable (String) async -> AppIntegrations.ScriptOutcome = { _ in .done("") }) -> ChatTools {
        let tools = ChatTools(consent: LocalConsent())
        tools.integrations = AppIntegrations(script: { _, _ in nil }, openInFront: { _, _ in 0 },
                                             addEvent: { _ in .saved }, addReminder: { _, _, _ in .saved })
        tools.openStore = { _ in nil }
        tools.script = { source, _, _ in
            mail.add(source)
            return await answer(source)
        }
        tools.mailAccess = { access }
        tools.contactsRefused = { false }
        tools.recipient = { _ in nil }
        tools.reader = MessagesReadback(path: FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString))
        return tools
    }

    private func sending(_ mail: Mail = Mail()) -> ChatTools {
        let describe = MailTool.describeScript, send = MailTool.sendScript, draft = Self.draft
        return tools(mail: mail) { $0 == describe ? .done(draft) : $0 == send ? .done("sent") : .failed }
    }

    // MARK: the connection

    private final class Wire {
        var frames: [[String: Any]] = []
        func result(_ id: String) -> [String: Any]? { frames.last { $0["type"] as? String == "result" && $0["id"] as? String == id } }
    }

    private func link(_ tools: ChatTools?, features: [String] = ["app-only.v1", ChatTools.capability]) -> (BrainLink, Wire) {
        let link = BrainLink(chatTools: tools, requiresReceipts: false)
        let wire = Wire()
        link.frames = { wire.frames.append($0) }
        connect(link, features)
        return (link, wire)
    }

    private func connect(_ link: BrainLink, _ features: [String]) {
        link.handle(.object(["type": .string("ready"), "reads_unsure": .bool(true)]))
        link.handle(.object(["type": .string("features"), "types": .array(features.map { .string($0) })]))
    }

    private func call(_ link: BrainLink, _ id: String, _ tool: String, _ args: [String: JSONValue] = [:], run: String = "r1") {
        link.handle(.object(["type": .string("call"), "id": .string(id), "tool": .string(tool), "args": .object(args), "run": .string(run)]))
    }

    private func wait(_ ready: () -> Bool) async {
        for _ in 0..<400 where !ready() { try? await Task.sleep(for: .milliseconds(5)) }
    }

    @Test func helloOffersOnlyTheAllowedToolsAndOnlyWithARunner() async throws {
        let hello = await link(tools()).0.hello()
        #expect(hello["appOnly"] as? Bool == true)
        #expect(try #require(hello["capabilities"] as? [String]).contains(ChatTools.capability))
        #expect((hello["tools"] as? [[String: Any]])?.compactMap { $0["name"] as? String } == ChatTools.names)
        #expect(Set(ChatTools.names).isDisjoint(with: NodeTools.passthrough.union(["messages_send", "computer", "open_app", "run_shortcut", "set_timer"])))
        let plain = await link(nil).0.hello()
        #expect(try #require(plain["capabilities"] as? [String]).contains(ChatTools.capability) == false)
        #expect((plain["tools"] as? [Any])?.isEmpty == true)
    }

    @Test(arguments: [["app-only.v1"], [ChatTools.capability], []])
    func aBrainThatDidntAgreeOnThisConnectionRunsNothing(_ features: [String]) {
        let mail = Mail()
        let (link, wire) = link(sending(mail))
        link.disconnect(message: "lost", reconnecting: true)
        connect(link, features)
        call(link, "c", "mail_inbox")
        #expect(wire.result("c")?["ok"] as? Bool == false)
        #expect(mail.sources.isEmpty)
    }

    @Test(arguments: ["messages_send", "computer", "open_app", "clipboard_read", "run_shortcut", "phone_read", "tv_status", "run_steps", "type_focused", "set_timer"])
    func aToolOutsideTheListIsRefusedWhateverTheBrainAsks(_ tool: String) async {
        let mail = Mail()
        let (link, wire) = link(tools(mail: mail))
        call(link, "c", tool, ["text": .string("hi"), "chat": .string("Sam")])
        await wait { wire.result("c") != nil }
        #expect(wire.result("c")?["ok"] as? Bool == false)
        #expect(mail.sources.isEmpty)
    }

    @Test func aCallFromAnotherDeviceIsRefused() {
        let (link, wire) = link(tools())
        link.handle(.object(["type": .string("call"), "id": .string("c"), "tool": .string("mail_inbox"), "from": .string("PC")]))
        #expect(wire.result("c")?["ok"] as? Bool == false)
    }

    @Test func aDroppedConnectionStopsTheStepAndNeverAnswersOnTheNextOne() async {
        let mail = Mail()
        let (link, wire) = link(tools(mail: mail) { _ in
            try? await Task.sleep(for: .seconds(30))
            return Task.isCancelled ? .timedOut : .done("late")
        })
        call(link, "c", "mail_inbox")
        await wait { !mail.sources.isEmpty }
        link.disconnect(message: "lost", reconnecting: true)
        connect(link, ["app-only.v1", ChatTools.capability])
        try? await Task.sleep(for: .milliseconds(50))
        #expect(wire.result("c") == nil)
    }

    @Test func stopEndsTheStepAndStillAnswersThatItMayHaveHappened() async {
        let mail = Mail()
        let reply = MailTool.replyScript
        let (link, wire) = link(tools(mail: mail) { source in
            #expect(source == reply)
            try? await Task.sleep(for: .seconds(30))
            return Task.isCancelled ? .timedOut : .done("5")
        })
        call(link, "c", "mail_reply", ["id": .number(4), "body": .string("Yes")])
        await wait { !mail.sources.isEmpty }
        link.stopRun("r1")
        await wait { wire.result("c") != nil }
        #expect(wire.result("c")?["unsure"] as? Bool == true)
        call(link, "after", "mail_inbox")
        #expect(wire.result("after")?["ok"] as? Bool == false, "a stopped run starts nothing more")
        #expect(mail.sources.count == 1)
    }

    @Test func stopRightBehindTheCallStartsNothing() async {
        let mail = Mail()
        let (link, wire) = link(tools(mail: mail))
        call(link, "c", "mail_inbox")
        link.stopRun("r1")
        await wait { wire.result("c") != nil }
        #expect(wire.result("c")?["ok"] as? Bool == false)
        #expect(mail.sources.isEmpty)
    }

    // MARK: approval

    /// The whole path: the brain's call asks, the card's tap goes through Home's window, and the replay sends once.
    @Test(arguments: [false, true])
    func anEmailGoesOutOnceAfterATapOnItsCard(_ receipt: Bool) async throws {
        let mail = Mail()
        let (link, wire) = link(sending(mail))
        var answers: [[String: Any]] = []
        let home = HomeLink(brain: link, forward: { message, _ in answers.append(message) }, defaults: try #require(UserDefaults(suiteName: "ChatToolsTests-\(UUID())")))
        link.onHome = { home.fromBrain($0) }
        let args: [String: JSONValue] = ["draft_id": .number(7), "final": .bool(true)]
        call(link, "ask", "mail_send", args)
        await wait { wire.result("ask") != nil }
        let asked = try #require(wire.result("ask"))
        #expect(asked["consent_tier"] as? String == "tap")
        #expect((asked["consent"] as? String)?.contains("Sam <sam@example.test>") == true)
        let token = try #require(asked["consent_token"] as? String)
        link.handle(.object(["type": .string("reply"), "id": .string("r1"), "state": .string("confirm"), "text": .string("Send it?")]))

        link.chatTools?.consent.heard("yes, send it", run: "typed")
        let approved = args.merging(["approval": .string(token), "approved": .string("Send it?")]) { $1 }
        call(link, "typed", "mail_send", approved, run: "typed")
        await wait { wire.result("typed") != nil }
        #expect(wire.result("typed")?["ok"] as? Bool == false, "a typed yes never sends")
        #expect(wire.result("typed")?["consent_token"] as? String == token)

        var card: [String: JSONValue] = ["type": .string("confirm"), "id": .string("card"), "prompt": .string("Send it?"), "question": .string(token),
                                         "expires_at": .number(Date.now.addingTimeInterval(60).timeIntervalSince1970 * 1000)]
        if receipt { card["run"] = .string("r1") }
        link.handle(.object(card))
        home.window.onMessage?(["type": "confirm.answer", "id": "card", "yes": true])
        let run = receipt ? "r1" : try #require(answers.first?["request"] as? String)
        call(link, "other", "mail_send", approved, run: "someone-else")
        await wait { wire.result("other") != nil }
        #expect(wire.result("other")?["ok"] as? Bool == false, "the tap is for its own run")
        #expect(!mail.sources.contains(MailTool.sendScript))
        call(link, "tap", "mail_send", approved, run: run)
        await wait { wire.result("tap") != nil }
        #expect(wire.result("tap")?["ok"] as? Bool == true)
        call(link, "again", "mail_send", approved, run: run)
        await wait { wire.result("again") != nil }
        #expect(wire.result("again")?["ok"] as? Bool == false, "one tap, one send")
        #expect(mail.sources.filter { $0 == MailTool.sendScript }.count == 1)
    }

    /// The brain can send this card again after a drop while it already has the yes, so it stays closed, and the one yes
    /// still lets the step run once.
    @Test(arguments: [false, true], [false, true])
    func aStepAnsweredBeforeADropStaysClosedAndRunsAtMostOnce(_ receipt: Bool, _ started: Bool) async throws {
        let mail = Mail()
        let describe = MailTool.describeScript, send = MailTool.sendScript, draft = Self.draft
        let tools = tools(mail: mail) { source in
            guard source == send else { return source == describe ? .done(draft) : .failed }
            if started { try? await Task.sleep(for: .seconds(30)) }
            return Task.isCancelled ? .timedOut : .done("sent")
        }
        let (link, wire) = link(tools)
        var taps: [[String: Any]] = []
        let home = HomeLink(brain: link, forward: { message, _ in taps.append(message) }, defaults: try #require(UserDefaults(suiteName: "ChatToolsTests-\(UUID())")))
        link.onHome = { home.fromBrain($0) }
        link.onConnected = { home.connected($0) }
        let args: [String: JSONValue] = ["draft_id": .number(7), "final": .bool(true)]
        call(link, "ask", "mail_send", args)
        await wait { wire.result("ask") != nil }
        let token = try #require(wire.result("ask")?["consent_token"] as? String)
        var card: [String: JSONValue] = ["type": .string("confirm"), "id": .string("card"), "prompt": .string("Send it?"), "question": .string(token),
                                         "expires_at": .number(Date.now.addingTimeInterval(60).timeIntervalSince1970 * 1000)]
        if receipt { card["run"] = .string("r1") }
        link.handle(.object(card))
        home.window.onMessage?(["type": "confirm.answer", "id": "card", "yes": true])
        let run = receipt ? "r1" : try #require(taps.first?["request"] as? String)
        let approved = args.merging(["approval": .string(token), "approved": .string("Send it?")]) { $1 }
        if started {
            call(link, "first", "mail_send", approved, run: run)
            await wait { mail.sources.contains(send) }
        }

        link.disconnect(message: "lost", reconnecting: true)
        connect(link, ["app-only.v1", ChatTools.capability])
        link.handle(.object(card))
        home.window.onMessage?(["type": "confirm.answer", "id": "card", "yes": true])
        #expect(taps.count == 1)
        for id in ["again", "once more"] {
            call(link, id, "mail_send", approved, run: run)
            await wait { wire.result(id) != nil }
        }
        #expect(wire.result("again")?["ok"] as? Bool == !started)
        #expect(wire.result("once more")?["ok"] as? Bool == false)
        #expect(mail.sources.filter { $0 == send }.count == 1)
    }

    /// The Stop is lost in a drop, and the brain sends the approved step to the new connection while the yes is fresh.
    @Test(arguments: [nil, "r1", "someone-else"] as [String?], [(false, false), (false, true), (true, false), (true, true)])
    func aStopTakesBackAYesWhoseStepHasntStarted(_ stopped: String?, _ given: (receipt: Bool, resent: Bool)) async throws {
        let mail = Mail()
        let (link, wire) = link(sending(mail))
        var taps: [[String: Any]] = []
        let home = HomeLink(brain: link, forward: { message, _ in taps.append(message) }, defaults: try #require(UserDefaults(suiteName: "ChatToolsTests-\(UUID())")))
        link.onHome = { home.fromBrain($0) }
        link.onConnected = { home.connected($0) }
        func reconnect() {
            link.disconnect(message: "lost", reconnecting: true)
            connect(link, ["app-only.v1", ChatTools.capability])
        }
        let args: [String: JSONValue] = ["draft_id": .number(7), "final": .bool(true)]
        call(link, "ask", "mail_send", args)
        await wait { wire.result("ask") != nil }
        let token = try #require(wire.result("ask")?["consent_token"] as? String)
        var card: [String: JSONValue] = ["type": .string("confirm"), "id": .string("card"), "prompt": .string("Send it?"), "question": .string(token),
                                         "expires_at": .number(Date.now.addingTimeInterval(60).timeIntervalSince1970 * 1000)]
        if given.receipt { card["run"] = .string("r1") }
        link.handle(.object(card))
        home.replied(id: "r1", text: "Send it. Tap Approve on the Mac to continue.", state: "confirm")
        home.window.onMessage?(["type": "confirm.answer", "id": "card", "yes": true])
        if given.resent {
            reconnect()
            link.handle(.object(card))
        }
        var stop: [String: Any] = ["type": "stop", "id": "stop"]
        stop["run"] = stopped
        home.window.onMessage?(stop)
        reconnect()
        let run = given.receipt ? "r1" : try #require(taps.first?["request"] as? String)
        call(link, "step", "mail_send", args.merging(["approval": .string(token), "approved": .string("Send it?")]) { $1 }, run: run)
        await wait { wire.result("step") != nil }
        #expect(wire.result("step")?["ok"] as? Bool == (stopped == "someone-else"))
        #expect(mail.sources.contains(MailTool.sendScript) == (stopped == "someone-else"))
    }

    @Test func aTapReleasesOnlyItsOwnStepAndANewRequestOrPauseDropsIt() {
        let tools = tools()
        func asked() -> String? { tools.confirm("Delete “Dentist”?", step: "delete_event|a", approval: nil, run: "r")?.consentToken }
        var token = asked()
        tools.consent.tapped(run: "tap")
        #expect(tools.confirm("Delete “Dentist”?", step: "delete_event|b", approval: token, run: "tap") != nil, "another event")
        tools.consent.clear()
        token = asked()
        tools.consent.tapped(run: "tap")
        #expect(tools.confirm("Delete “Dentist”?", step: "delete_event|a", approval: "forged", run: "tap") != nil)
        tools.consent.clear()
        let (link, _) = link(tools)
        token = asked()
        link.handle(.object(["type": .string("confirm"), "id": .string("card"), "question": .string(token ?? "")]))
        link.request(id: "next", text: "What's the weather?")
        link.handle(.object(["type": .string("confirm.cleared"), "id": .string("card"), "outcome": .string("no")]))
        tools.consent.tapped(run: "tap")
        #expect(tools.confirm("Delete “Dentist”?", step: "delete_event|a", approval: token, run: "tap") != nil)
        tools.consent.clear()
        token = asked()
        link.stop()
        tools.consent.tapped(run: "tap")
        #expect(tools.confirm("Delete “Dentist”?", step: "delete_event|a", approval: token, run: "tap") != nil, "signing out or pausing drops it")
    }

    /// The brain takes the old card down only once the new step has asked (docs/node-protocol.md, "Chat's own Mac tools").
    @Test(arguments: ["b", "a"])
    func aCardThatReplacesAnotherIsTheOneATapApproves(_ second: String) {
        let tools = tools()
        func step(_ event: String, _ approval: String? = nil) -> NodeResult? {
            tools.confirm("Delete “\(event)”?", step: "delete_event|\(event)", approval: approval, run: "tap")
        }
        let old = step("a")?.consentToken
        tools.shown("card-1", question: old)
        let new = step(second)?.consentToken
        #expect(old != new)
        tools.cleared("card-1")
        tools.shown("card-2", question: new)
        tools.shown("card-2", question: new)
        #expect(tools.consent.openTokens == [new])
        tools.answered("card-1", yes: true, run: "tap")
        #expect(step(second, new) != nil, "the old card approves nothing")
        tools.answered("card-2", yes: true, run: "lost")
        tools.answered("card-2", yes: true, run: "tap")
        #expect(step(second, new) == nil, "a tap that never got through can be made again")
        #expect(step(second, new) != nil, "and it lets the step run once")
        let last = step("a")?.consentToken
        tools.shown("card-3", question: last)
        tools.cleared("card-3")
        tools.answered("card-3", yes: true, run: "tap")
        #expect(step("a", last) != nil, "its card is gone")
    }

    /// Two requests can each ask before either card is up, so the brain says which question a card is for.
    @Test(arguments: [false, true])
    func twoQuestionsAtOnceEachBelongToTheirOwnCard(_ secondFirst: Bool) {
        let tools = tools()
        let (link, _) = link(tools)
        func step(_ event: String, _ approval: String? = nil) -> NodeResult? {
            tools.confirm("Delete “\(event)”?", step: "delete_event|\(event)", approval: approval, run: event)
        }
        func card(_ event: String, _ token: String?) {
            link.handle(.object(["type": .string("confirm"), "id": .string("card-\(event)"), "question": .string(token ?? "")]))
        }
        let tokens = ["a": step("a")?.consentToken, "b": step("b")?.consentToken]
        let (gone, left) = secondFirst ? ("b", "a") : ("a", "b")
        card(gone, tokens[gone] ?? nil)
        link.handle(.object(["type": .string("confirm.cleared"), "id": .string("card-\(gone)"), "outcome": .string("expired")]))
        card(left, tokens[left] ?? nil)
        link.handle(.object(["type": .string("confirm"), "id": .string("gmail")]))
        tools.answered("gmail", yes: true, run: left)
        #expect(step(left, tokens[left] ?? nil) != nil, "a card for something else approves nothing here")
        tools.answered("card-\(left)", yes: true, run: left)
        #expect(step(gone, tokens[gone] ?? nil) != nil, "the other question stays unapproved")
        #expect(step(left, tokens[left] ?? nil) == nil)
        #expect(step(left, tokens[left] ?? nil) != nil, "once")
    }

    /// Made longer in Calendar after he was asked, the event would end at a time the card never showed.
    @Test func aYesToAMoveCoversWhereItEnds() throws {
        let tools = tools()
        let args: [String: JSONValue] = ["id": .string("e1"), "start": .string("2026-12-24T15:00:00Z")]
        func move(_ minutes: Double, _ approval: String? = nil) throws -> NodeResult? {
            let was = Date(timeIntervalSince1970: 1_800_000_000)
            let (start, end) = try #require(CalendarTool.moveTimes(args, from: was, to: was.addingTimeInterval(minutes * 60), allDay: false))
            let ask = try #require(CalendarTool.moveAsk("Gym", args, start, end, allDay: false, guests: 0, alwaysAsk: true))
            return tools.confirm(ask.question, step: NodeTools.digest(ask.step), approval: approval, run: "tap")
        }
        let half = try #require(try move(30))
        tools.shown("card", question: half.consentToken)
        tools.answered("card", yes: true, run: "tap")
        let hour = try #require(try move(60, half.consentToken), "a longer event asks again")
        #expect(hour.consent != half.consent)
        #expect(try move(30, half.consentToken) != nil, "and the first yes is spent")
        tools.shown("card-2", question: hour.consentToken)
        tools.answered("card-2", yes: true, run: "tap")
        #expect(try move(60, hour.consentToken) == nil)
    }

    @Test func aMoveNamesTheDaysItCovers() {
        let start = Calendar.current.startOfDay(for: Date(timeIntervalSince1970: 1_800_000_000))
        let day = CalendarTool.when(start, allDay: true)
        let next = Calendar.current.date(byAdding: .day, value: 1, to: start)!
        #expect(CalendarTool.span(start, next, allDay: true) == "\(day), all day")
        #expect(CalendarTool.span(start, next.addingTimeInterval(-1), allDay: true) == "\(day), all day")
        let after = Calendar.current.date(byAdding: .day, value: 2, to: start)!
        #expect(CalendarTool.span(start, after, allDay: true) == "\(day) to \(CalendarTool.when(next, allDay: true)), all day")
        #expect(CalendarTool.span(start, next.addingTimeInterval(3600), allDay: false).hasSuffix(CalendarTool.when(next.addingTimeInterval(3600), allDay: false)))
    }

    private static func losAngeles() throws -> Calendar {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try #require(TimeZone(identifier: "America/Los_Angeles"))
        return calendar
    }

    /// The clocks go forward on March 14, 2027 and back on November 7, so those days are 23 and 25 hours long.
    @Test(arguments: [("2027-03-10", "2027-03-14", 1), ("2027-03-10", "2027-03-13", 3), ("2027-11-07", "2027-11-10", 1),
                      ("2027-03-14", "2027-03-20", 2), ("2027-06-01", "2027-11-07", 1)], [0, 1])
    func anAllDayEventKeepsItsNumberOfDays(_ move: (was: String, to: String, days: Int), _ short: Double) throws {
        let calendar = try Self.losAngeles()
        let days = Date.ISO8601FormatStyle(timeZone: calendar.timeZone).year().month().day()
        let was = try days.parse(move.was), to = try days.parse(move.to)
        func midnight(_ count: Int, after day: Date) throws -> Date { try #require(calendar.date(byAdding: .day, value: count, to: day)) }
        let args: [String: JSONValue] = ["start": .string(to.formatted(.iso8601))]
        let moved = try #require(CalendarTool.moveTimes(args, from: was, to: midnight(move.days, after: was).addingTimeInterval(-short), allDay: true, calendar: calendar))
        #expect(moved.start == to)
        #expect(try moved.end == midnight(move.days, after: to).addingTimeInterval(-1))
        let last = CalendarTool.when(moved.end, allDay: true, calendar: calendar)
        #expect(CalendarTool.span(moved.start, moved.end, allDay: true, calendar: calendar).hasSuffix("\(last), all day"))
        #expect(CalendarTool.span(moved.start, moved.end, allDay: true, calendar: calendar).contains(" to ") == (move.days > 1))
    }

    @Test func onlyAMoveAcrossAClockChangeNamesTheZones() throws {
        let calendar = try Self.losAngeles()
        func span(_ start: String, minutes: Double) throws -> String {
            let start = try Date.ISO8601FormatStyle().parse(start)
            return CalendarTool.span(start, start.addingTimeInterval(minutes * 60), allDay: false, calendar: calendar)
        }
        func zones(_ said: String) -> [String] { said.matches(of: #/P[DS]T|GMT.\d/#).map { String($0.output) } }
        let back = try span("2027-11-07T08:45:00Z", minutes: 30)
        #expect(Set(zones(back)).count == 2, "\(back)")
        #expect(back.contains("1:45") && back.contains("1:15"))
        #expect(try zones(span("2027-03-14T09:45:00Z", minutes: 30)).count == 2, "the clocks go forward")
        #expect(try zones(span("2027-11-06T20:00:00Z", minutes: 24 * 60)).count == 2, "into the next day")
        #expect(try zones(span("2027-11-07T09:45:00Z", minutes: 30)).isEmpty, "after the change")
        #expect(try zones(span("2027-11-06T20:00:00Z", minutes: 30)).isEmpty)
    }

    /// A request can wait its turn, or be answered without touching the card: only the brain knows when the card goes.
    @Test(arguments: [false, true])
    func aRequestLeavesTheWaitingCardForATap(_ spoken: Bool) {
        let speech: SpeechTrust? = spoken ? .final(quiet: true, confirmation: nil) : nil
        let tools = tools()
        let (link, wire) = link(tools)
        link.offerVoice = true
        connect(link, ["app-only.v1", ChatTools.capability, AppVoice.capability])
        let token = tools.confirm("Delete “Dentist”?", step: "delete_event|a", approval: nil, run: "r")?.consentToken
        link.handle(.object(["type": .string("confirm"), "id": .string("card"), "question": .string(token ?? "")]))
        link.request(id: "yes", text: "Yes, delete it", speech: speech)
        #expect(tools.confirm("Delete “Dentist”?", step: "delete_event|a", approval: token, run: "yes") != nil, "a yes in words never approves")
        link.request(id: "next", text: "What's the weather?", speech: speech)
        #expect(wire.frames.filter { $0["via"] as? String == (spoken ? "voice" : "typed") }.count == 2)
        tools.answered("card", yes: true, run: "tap")
        #expect(tools.confirm("Delete “Dentist”?", step: "delete_event|a", approval: token, run: "tap") == nil)
    }

    @Test func everyMoveAsksInChatButOnlyOneWithGuestsAsksOtherwise() {
        #expect(CalendarTool.moveQuestion("Gym", to: "Fri", guests: 0, alwaysAsk: false) == nil)
        #expect(CalendarTool.moveQuestion("Gym", to: "Fri", guests: 0, alwaysAsk: true) == "Move “Gym” to Fri?")
        #expect(CalendarTool.moveQuestion("Gym", to: "Fri", guests: 2, alwaysAsk: false) == "Move “Gym” to Fri? Its 2 guests will get an update.")
    }

    // MARK: permissions and slow apps

    @Test(arguments: [("calendar_events", "Calendars"), ("new_event", "Calendars"), ("delete_event", "Calendars"), ("reminders", "Reminders"), ("add_reminder", "Reminders")])
    func aRefusedPermissionNamesItsSetting(_ tool: String, _ pane: String) async {
        let result = await tools().run(tool, [:], run: "r")
        #expect(!result.ok && result.error?.contains("Privacy & Security → \(pane)") == true)
    }

    @Test func anEventIsAddedWithoutACardAndNeverAfterTheBrainGaveUp() async {
        let args: [String: JSONValue] = ["title": .string("Gym"), "start": .string("2026-12-22T18:00:00Z"), "end": .string("2026-12-22T19:00:00Z")]
        let tools = tools()
        tools.openStore = { _ in EKEventStore() }
        let added = await tools.run("new_event", args, run: "r")
        #expect(added.ok && added.consent == nil)
        tools.budget = .zero
        #expect(await tools.run("new_event", args, run: "r").ok == false, "permission granted too late adds nothing")
    }

    @Test func mailSaysWhichSettingOrThatItWasSlow() async {
        let denied = await tools(access: .denied) { _ in .failed }.run("mail_inbox", [:], run: "r")
        #expect(denied.error?.contains("Privacy & Security → Automation") == true)
        let waiting = await tools(access: .notAsked) { _ in .timedOut }.run("mail_reply", ["id": .number(1), "body": .string("Hi")], run: "r")
        #expect(waiting.error?.contains("choose Allow") == true && !waiting.unsure)
        let slow = await tools(access: .unknown) { _ in .timedOut }.run("mail_inbox", [:], run: "r")
        #expect(slow.error?.contains("took too long") == true && !slow.unsure)
        let cut = await tools { _ in .timedOut }.run("mail_reply", ["id": .number(1), "body": .string("Hi")], run: "r")
        #expect(cut.unsure, "a write cut off partway may have happened")
        let mail = Mail()
        let late = tools(mail: mail)
        late.budget = .zero
        #expect(await late.run("mail_inbox", [:], run: "r").ok == false)
        #expect(mail.sources.isEmpty)
    }

    @Test func ambiguousOrMissingMailDestinationsStayOutOfTheWireReply() async throws {
        func contact(_ name: String, _ emails: String...) -> ContactsLookup.Person {
            ContactsLookup.Person(display: name, names: [name], phones: [], emails: emails)
        }
        let other = contact("Alex", "other@example.test")
        let cases = [
            ("Alec", [contact("Alex Chen", "shared@example.test"), contact("Alen", "other@example.test")]),
            ("Alec", [contact("Alex Chen", "shared@example.test"), contact("Alex Wang", "shared@example.test"),
                      contact("Alex Hall", "shared@example.test"), contact("Alex Bell", "bell@example.test")]),
            ("Alex Chen", [contact("Alex Chen"), other]),
            ("Alex Chen", [contact("Alex Chen", "  "), other]),
            ("Alex", [contact("Alex"), other]),
            ("Alex", [contact("Alex", "alex1@example.test", "alex2@example.test")]),
            ("Alex", [contact("Alex Chen", "shared@home.example"), contact("Alex Lee", "shared@home.example", "lee@work.example")]),
        ]
        for (name, rows) in cases {
            for people in [rows, Array(rows.reversed())] {
                let mail = Mail()
                let tools = tools(mail: mail, access: .notAsked)
                tools.mailContacts = { $0(people) }
                let (link, wire) = link(tools)
                call(link, "c", "mail_draft", ["to": .string(name)])
                await wait { wire.result("c") != nil }
                let result = try #require(wire.result("c"))
                #expect(result["ok"] as? Bool == false)
                #expect(result["error"] as? String == "Which full email address should I use?")
                #expect(Set(result.keys) == ["type", "id", "ok", "error"])
                #expect(mail.sources.isEmpty)
            }
        }
    }

    @Test func anEmailToANameSaysWhenContactsIsOff() async {
        let mail = Mail()
        let tools = tools(mail: mail)
        tools.contactsRefused = { true }
        let result = await tools.run("mail_draft", ["to": .string("Sam"), "body": .string("Hi")], run: "r")
        #expect(result.error?.contains("Privacy & Security → Contacts") == true)
        #expect(mail.sources.isEmpty)
    }

    // MARK: Messages

    private func messages(_ fixture: MessagesFixture) throws -> ChatTools {
        try fixture.exec("ALTER TABLE chat ADD COLUMN display_name TEXT")
        let tools = tools()
        tools.reader = fixture.reader
        tools.recipient = { $0 == "Sam" ? .person(name: "Sam", names: ["Sam"], handles: ["(503) 555-0100"]) : nil }
        return tools
    }

    @Test func aChatIsReadOldestFirstFromHistoryAlone() async throws {
        let fixture = try MessagesFixture()
        let tools = try messages(fixture)
        try fixture.insert(outgoing: 0, text: "'First'", date: 1_000_000_000)
        try fixture.insert(text: "NULL", body: MessagesFixture.helloArchive, date: 2_000_000_000)
        try fixture.insert(chat: 2, handle: "2", outgoing: 0, text: "'Someone else'", date: 3_000_000_000)
        try fixture.insert(chat: 3, outgoing: 0, text: "'In the group'", date: 4_000_000_000)
        try fixture.insert(outgoing: 0, text: "NULL", body: "X'00'", date: 5_000_000_000)
        let text = try #require(await tools.run("messages_read", ["chat": .string("Sam")], run: "r").text)
        let first = try #require(text.range(of: "First")), hello = try #require(text.range(of: "Hello"))
        #expect(first.lowerBound < hello.lowerBound)
        #expect(text.contains("You, ") && text.contains("can't read"))
        #expect(!text.contains("Someone else") && !text.contains("In the group"))
        let last = try #require(await tools.run("messages_read", ["chat": .string("Sam"), "count": .number(1)], run: "r").text)
        #expect(!last.contains("Hello") && last.contains("can't read"))
    }

    @Test func aGroupIsFoundByItsNameAndTwoAreAskedAbout() async throws {
        let fixture = try MessagesFixture()
        let tools = try messages(fixture)
        #expect(await tools.run("messages_read", ["chat": .string("Climbers"), "group": .bool(true)], run: "r").ok == false)
        try fixture.exec("UPDATE chat SET display_name = 'Climbers North' WHERE ROWID = 3; INSERT INTO chat (guid, display_name) VALUES ('any;+;chat43', 'Climbers South')")
        let both = await tools.run("messages_read", ["chat": .string("Climbers"), "group": .bool(true)], run: "r")
        #expect(both.error == "Which group: Climbers North or Climbers South?")
        #expect(try fixture.reader.recent(in: [3], count: 5).isEmpty)
        try fixture.insert(chat: 3, text: "'See you there'")
        let one = await tools.run("messages_read", ["chat": .string("climbers north"), "group": .bool(true)], run: "r")
        #expect(one.text?.contains("See you there") == true)
        try fixture.exec("UPDATE chat SET display_name = 'Climbers North' WHERE guid = 'any;+;chat43'; INSERT INTO chat_handle_join SELECT ROWID, 1 FROM chat WHERE guid = 'any;+;chat43'")
        let twins = await tools.run("messages_read", ["chat": .string("Climbers North"), "group": .bool(true)], run: "r")
        #expect(!twins.ok && twins.error?.contains("More than one group") == true)
        try fixture.exec("INSERT INTO chat_handle_join SELECT ROWID, 2 FROM chat WHERE guid = 'any;+;chat43'")
        #expect(await tools.run("messages_read", ["chat": .string("Climbers North"), "group": .bool(true)], run: "r").ok, "one group kept in two rows")
    }

    @Test func noChatNobodyOrNoHistoryIsSaidPlainly() async throws {
        let fixture = try MessagesFixture()
        let tools = try messages(fixture)
        #expect(await tools.run("messages_read", [:], run: "r").error?.contains("Which chat") == true)
        #expect(await tools.run("messages_read", ["chat": .string("Nobody")], run: "r").error?.contains("Contacts") == true)
        #expect(await tools.run("messages_read", ["chat": .string("Sam")], run: "r").text?.contains("no messages with Sam") == true)
        #expect(await self.tools().run("messages_read", ["chat": .string("Sam")], run: "r").ok == false)
    }
}
