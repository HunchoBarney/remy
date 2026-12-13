import Foundation
import Testing
@testable import Remy

/// The Mac's question speaker and microphone timing, as the lane's hooks see them: by default each question plays to the
/// end at once and the next yes is said after it.
@MainActor
final class LiveSpeech {
    var asked: [String] = []
    /// Whether the Mac can say a question now.
    var speaks = true
    /// Whether a question keeps playing until a test calls `finish`.
    var holds = false
    /// Whether a yes was said only after the question finished playing, with nothing over it.
    var answeredAfter = true
    struct Checked: Equatable {
        let run: String
        let asked: String
    }
    /// Each yes checked, and the request whose question it was checked against.
    var checked: [Checked] = []
    /// The questions stopped while the Mac was still saying them.
    var stopped: [String] = []
    private var playing: [(text: String, finish: () -> Void)] = []

    func wire(_ lane: MessagesVoiceLane) {
        lane.sayQuestion = { [unowned self] text, played in
            guard self.speaks else { return false }
            self.asked.append(text)
            let finish = { played(QuestionPlayout(session: UUID(), began: 1, at: 2)) }
            if self.holds { self.playing.append((text, finish)) } else { finish() }
            return true
        }
        lane.stopQuestion = { [unowned self] text in
            guard self.playing.contains(where: { $0.text == text }) else { return }
            self.stopped.append(text)
            self.playing.removeAll { $0.text == text }
        }
        lane.answered = { [unowned self] run, asked, _ in
            self.checked.append(Checked(run: run, asked: asked))
            return self.answeredAfter
        }
    }

    func finish() {
        let done = playing
        playing = []
        done.forEach { $0.finish() }
    }
}

@MainActor
struct MessagesVoiceLaneTests {
    private let harbor = MessagesVoiceLane.Chat(name: "Harbor", id: MessagesFixture.chat)
    private let live = LiveSpeech()

    private func lane(_ fixture: MessagesFixture, consent: LocalConsent, sent: @escaping (String) -> Void,
                      found: MessagesVoiceLane.Found? = nil) -> MessagesVoiceLane {
        let found = found ?? .chat(harbor)
        let lane = MessagesVoiceLane(consent: consent, reader: fixture.reader, find: { _ in found }) { body, chat, claim in
            #expect(chat == MessagesFixture.chat)
            guard claim() else { return }
            sent(body)
        }
        lane.delivery = MessagesReadbackTests.quick
        lane.clock = fixture.clock.readback
        live.wire(lane)
        return lane
    }

    /// One settled request, and what Remy says back, the way RemyApp's textOnMac says it.
    private func say(_ lane: MessagesVoiceLane, _ text: String, run: String) async -> String?? {
        guard let work = lane.take(text, run: run, quiet: true) else { return .none }
        guard let line = await work() else { return .some(nil) }
        if case .unasked(let instead) = lane.ask(line, run: run) { return .some(instead) }
        return .some(line)
    }

    @Test func oneTextOneYesOneSendThenSent() async throws {
        let fixture = try MessagesFixture()
        var sent: [String] = []
        let lane = self.lane(fixture, consent: LocalConsent()) { body in
            sent.append(body)
            try? fixture.insert(text: "'Blue lantern, wait for the second bell.'")
        }
        #expect(await say(lane, "Text Harbor saying Blue lantern, wait for the second bell.", run: "ask")
            == "Send “Blue lantern, wait for the second bell.” to Harbor in Messages?")
        #expect(await say(lane, "Yes, go ahead", run: "yes") == "Sent.")
        #expect(sent == ["Blue lantern, wait for the second bell."])
        #expect(live.checked == [LiveSpeech.Checked(run: "yes", asked: "ask")], "the yes is held to the question its text's request led to")
        #expect(await say(lane, "Yes", run: "again") == .none, "a second yes has nothing to send")
        #expect(sent.count == 1)
    }

    @Test func aCorrectedTextReplacesTheOneWaiting() async throws {
        let fixture = try MessagesFixture()
        var sent: [String] = []
        let lane = self.lane(fixture, consent: LocalConsent()) { body in
            sent.append(body)
            try? fixture.insert(text: "'See you?'")
        }
        _ = await say(lane, "Text Harbor saying See you!", run: "first")
        #expect(await say(lane, "Text Harbor saying See you?", run: "second") == "Send “See you?” to Harbor in Messages?")
        #expect(await say(lane, "Yes", run: "yes") == "Sent.")
        #expect(sent == ["See you?"])
    }

    @Test func aYesBegunBeforeTheQuestionSendsNothing() async throws {
        let fixture = try MessagesFixture()
        let consent = LocalConsent()
        var sent = 0
        let lane = self.lane(fixture, consent: consent) { _ in sent += 1 }
        _ = await say(lane, "Text Harbor saying hi", run: "ask")
        consent.speechBegan(run: "early", openAtStart: [])
        #expect(await say(lane, "Yes", run: "early") == "I didn’t send it. Ask me again when you’re ready.")
        #expect(await say(lane, "Yes", run: "late") == .none)
        #expect(sent == 0)
    }

    /// JARA-1's ruling, through KAR-449's seam: the Mac says the question word for word, and a yes counts only when it was
    /// said after the question finished playing, with nothing said over it.
    @Test func theMacSaysTheQuestionAndOnlyAYesAfterItCounts() async throws {
        let fixture = try MessagesFixture()
        var sent = 0
        let lane = self.lane(fixture, consent: LocalConsent()) { _ in sent += 1 }
        live.answeredAfter = false
        #expect(await say(lane, "Text Harbor saying Blue lantern, wait for the second bell.", run: "ask")
            == "Send “Blue lantern, wait for the second bell.” to Harbor in Messages?")
        #expect(live.asked == ["Send “Blue lantern, wait for the second bell.” to Harbor in Messages?"], "the Mac says the exact question")
        #expect(await say(lane, "Yes", run: "over") == "I didn’t send it. Ask me again when you’re ready.", "said over it, or before it")
        #expect(await say(lane, "Yes", run: "late") == .none)
        #expect(sent == 0)
    }

    /// A yes before the question has finished playing has nothing open to answer.
    @Test func aYesWhileTheQuestionIsStillPlayingSendsNothing() async throws {
        let fixture = try MessagesFixture()
        var sent = 0
        let lane = self.lane(fixture, consent: LocalConsent()) { _ in sent += 1 }
        live.holds = true
        _ = await say(lane, "Text Harbor saying hi", run: "ask")
        #expect(await say(lane, "Yes", run: "early") == "I didn’t send it. Ask me again when you’re ready.")
        live.finish()
        #expect(await say(lane, "Yes", run: "late") == .none, "the text went with the early yes")
        #expect(sent == 0)
    }

    /// JARA-116: Stop, or any other request, while the Mac is still saying the question cuts it off, and it never opens.
    @Test func stopOrAnotherRequestMidQuestionStopsSayingIt() async throws {
        let fixture = try MessagesFixture()
        var sent = 0
        let question = "Send “hi” to Harbor in Messages?"
        for stop in [true, false] {
            let live = LiveSpeech()
            let lane = MessagesVoiceLane(consent: LocalConsent(), reader: fixture.reader, find: { [harbor] _ in .chat(harbor) }) { _, _, claim in
                if claim() { sent += 1 }
            }
            live.wire(lane)
            live.holds = true
            #expect(await say(lane, "Text Harbor saying hi", run: "ask") == question)
            if stop { lane.stop() } else { #expect(lane.take("What's the weather", run: "other", quiet: true) == nil) }
            #expect(live.stopped == [question])
            live.finish()
            #expect(await say(lane, "Yes", run: "yes") == .none, "nothing opened")
        }
        #expect(sent == 0)
    }

    /// JARA-1's ruling: when the Mac can't play the question, nothing is asked and no yes can count.
    @Test func aQuestionTheMacCantSayDropsTheText() async throws {
        let fixture = try MessagesFixture()
        var sent = 0
        let lane = self.lane(fixture, consent: LocalConsent()) { _ in sent += 1 }
        live.speaks = false
        #expect(await say(lane, "Text Harbor saying hi", run: "ask") == "I can’t ask you out loud right now, so I didn’t send it. Ask me again in a moment.")
        #expect(await say(lane, "Yes", run: "yes") == .none)
        #expect(sent == 0)
    }

    /// JARA-116: Stop, or a newer request, after the writer starts but before osascript launches sends nothing.
    @Test func stopBeforeTheScriptLaunchesSendsNothing() async throws {
        let fixture = try MessagesFixture()
        let chat = harbor
        var sent = 0
        for stop in [true, false] {
            var lane: MessagesVoiceLane!
            lane = MessagesVoiceLane(consent: LocalConsent(), reader: fixture.reader, find: { _ in .chat(chat) }) { _, _, claim in
                if stop { lane.stop() } else { _ = lane.take("What's the weather", run: "other", quiet: true) }
                if claim() { sent += 1 }
            }
            lane.delivery = MessagesReadbackTests.quick
            lane.clock = fixture.clock.readback
            live.wire(lane)
            _ = await say(lane, "Text Harbor saying hi", run: "ask")
            #expect(await say(lane, "Yes", run: "yes") == MessagesOutcome.notSent.spoken)
        }
        #expect(sent == 0)
    }

    /// JARA-116 and Codex: Stop, or any other request, while Remy looks the person up leaves nothing to say yes to.
    @Test func stopOrAnotherRequestDuringTheLookupAsksNothing() async throws {
        let fixture = try MessagesFixture()
        let harbor = harbor
        var sent = 0
        for stop in [true, false] {
            let lane = MessagesVoiceLane(consent: LocalConsent(), reader: fixture.reader, find: { _ in
                try? await Task.sleep(for: .milliseconds(100))
                return .chat(harbor)
            }) { _, _, claim in if claim() { sent += 1 } }
            lane.delivery = MessagesReadbackTests.quick
            lane.clock = fixture.clock.readback
            live.wire(lane)
            let work = try #require(lane.take("Text Harbor saying hi", run: "ask", quiet: true))
            let asking = Task { await work() }
            if stop { lane.stop() } else { #expect(lane.take("What's the weather", run: "other", quiet: true) == nil) }
            #expect(await asking.value == nil)
            #expect(await say(lane, "Yes", run: "yes") == .none)
        }
        #expect(sent == 0)
    }

    /// JARA-116: Stop, or a newer request, between the yes and the send keeps the text from going out.
    @Test func stopOrANewerRequestAfterTheYesSendsNothing() async throws {
        let fixture = try MessagesFixture()
        var sent = 0
        for stop in [true, false] {
            let lane = self.lane(fixture, consent: LocalConsent()) { _ in sent += 1 }
            _ = await say(lane, "Text Harbor saying hi", run: "ask")
            let work = try #require(lane.take("Yes", run: "yes", quiet: true))
            if stop { lane.stop() } else { #expect(lane.take("What's the weather", run: "other", quiet: true) == nil) }
            #expect(await work() == MessagesOutcome.notSent.spoken)
        }
        #expect(sent == 0)
    }

    @Test func anUnconfirmedSendIsNeverRetried() async throws {
        let fixture = try MessagesFixture()
        var sent = 0
        let lane = self.lane(fixture, consent: LocalConsent()) { _ in sent += 1 }
        _ = await say(lane, "Text Harbor saying hi", run: "ask")
        #expect(await say(lane, "Yes", run: "yes") == MessagesOutcome.unconfirmed.spoken)
        #expect(await say(lane, "Yes, send it", run: "again") == .none)
        #expect(sent == 1)
    }

    @Test func noOrAnyOtherRequestDropsTheText() async throws {
        let fixture = try MessagesFixture()
        var sent = 0
        let lane = self.lane(fixture, consent: LocalConsent()) { _ in sent += 1 }
        _ = await say(lane, "Text Harbor saying hi", run: "ask")
        #expect(await say(lane, "No", run: "no") == "Okay, I won’t send it.")
        #expect(await say(lane, "Yes", run: "yes") == .none)
        _ = await say(lane, "Text Harbor saying hi", run: "ask2")
        #expect(await say(lane, "What's the weather", run: "other") == .none)
        #expect(await say(lane, "Yes", run: "yes2") == .none)
        #expect(sent == 0)
    }

    @Test func anyOtherRequestDuringTheLookupDropsTheText() async throws {
        let fixture = try MessagesFixture()
        var sent = 0
        let (lookup, finish) = AsyncStream<Void>.makeStream()
        let chat = harbor
        let lane = MessagesVoiceLane(consent: LocalConsent(), reader: fixture.reader, find: { _ in
            for await _ in lookup {}
            return .chat(chat)
        }) { _, _, claim in if claim() { sent += 1 } }
        lane.delivery = MessagesReadbackTests.quick
        lane.clock = fixture.clock.readback
        let ask = try #require(lane.take("Text Harbor saying hi", run: "ask", quiet: true))
        let asked = Task { await ask() }
        await Task.yield()
        #expect(lane.take("No", run: "no", quiet: true) == nil)
        finish.finish()
        #expect(await asked.value == nil, "a text dropped during its lookup is never asked about")
        #expect(await say(lane, "Yes", run: "yes") == .none)
        #expect(sent == 0)
    }

    @Test func stopDropsTheWaitingTextAndUnconfirmsASendInFlight() async throws {
        let fixture = try MessagesFixture()
        var sent = 0
        var stopping: MessagesVoiceLane?
        let lane = self.lane(fixture, consent: LocalConsent()) { _ in
            sent += 1
            try? fixture.insert(text: "'hi'")
            stopping?.stop()
        }
        _ = await say(lane, "Text Harbor saying hi", run: "ask")
        lane.stop()
        #expect(await say(lane, "Yes", run: "yes") == .none, "Stop dropped the text")
        #expect(sent == 0)
        _ = await say(lane, "Text Harbor saying hi", run: "ask2")
        stopping = lane
        #expect(await say(lane, "Yes", run: "yes2") == MessagesOutcome.unconfirmed.spoken, "Stop during the readback never says Sent")
        #expect(sent == 1)
    }

    @Test func aChatItCantReadBackIsNeverAskedAbout() async throws {
        let fixture = try MessagesFixture()
        var sent = 0
        let group = MessagesVoiceLane.Chat(name: "Harbor", id: "any;+;chat42")
        let lane = self.lane(fixture, consent: LocalConsent(), sent: { _ in sent += 1 }, found: .chat(group))
        #expect(await say(lane, "Text Harbor saying hi", run: "ask") == "I can’t check your chat with Harbor in Messages, so I didn’t send it.")
        #expect(await say(lane, "Yes", run: "yes") == .none)
        let unknown = self.lane(fixture, consent: LocalConsent(), sent: { _ in sent += 1 }, found: .say("I can’t find Harbor in your contacts."))
        #expect(await say(unknown, "Text Harbor saying hi", run: "ask") == "I can’t find Harbor in your contacts.")
        #expect(sent == 0)
    }

    /// JARA-116 and Codex: the fence looks at every app a call or any step of its batch acts in, not just the first.
    @Test func theFenceSeesEveryAppABatchActsIn() {
        let apps: ([String: JSONValue]) -> [Int32] = { args in
            if let pid = args["pid"]?.integer { return [Int32(pid)] }
            return args["app"]?.string == "Mess" ? [7, 8] : []
        }
        #expect(NodeTools.actingIn(["pid": .number(1)], steps: [["pid": .number(2)], [:]], apps: apps, working: 9) == [1, 2, 1])
        #expect(NodeTools.actingIn([:], steps: [[:], ["app": .string("Mess")]], apps: apps, working: 9) == [9, 9, 7, 8])
        #expect(NodeTools.actingIn([:], steps: [], apps: apps, working: nil).isEmpty)
        let carried = NodeTools.windowSpecs(["steps": .array([
            .object(["wait_for": .object(["app": .string("Messages")]), "click": .object(["x": .number(1)])]),
            .object(["type_text": .object(["text": .string("On my way")])]),
        ])])
        #expect(carried.contains { $0["app"]?.string == "Messages" }, "a wait_for window the driver carries to later steps")
        #expect(!NodeTools.namesUnresolvedTarget(carried))
        let titled = ["window": JSONValue.string("Harbor"), "steps": .array([.object(["type_text": .object(["text": .string("On my way")])])])]
        #expect(NodeTools.namesUnresolvedTarget(NodeTools.windowSpecs(titled)), "the batch's window found by title, in any app")
        let stepTitled: [String: JSONValue] = ["steps": .array([.object(["press_key": .object(["key": .string("return"), "window": .string("Harbor")])])])]
        #expect(NodeTools.namesUnresolvedTarget(NodeTools.windowSpecs(stepTitled)), "a step's window found by title")
        let checked: [String: JSONValue] = ["steps": .array([.object(["wait_for": .object(["window": .string("Harbor")]), "click": .object(["x": .number(1)])])])]
        #expect(NodeTools.namesUnresolvedTarget(NodeTools.windowSpecs(checked)), "a wait_for window found by title")
        #expect(NodeTools.namesUnresolvedTarget(NodeTools.windowSpecs(["pid": .string("812"), "text": .string("hi")])), "a pid the driver coerces")
        #expect(!NodeTools.namesUnresolvedTarget(NodeTools.windowSpecs(["pid": .number(812), "window": .string("Harbor")])), "a title in a named app")
    }

    @Test func thePlannerCantSendATextAnyOtherWay() async {
        let result = await NodeTools().run("messages_send", ["chat": .string("Harbor"), "text": .string("hi")])
        #expect(!result.ok)
        #expect(result.error == MessagesVoiceLane.plannerRefusal)
    }
}
