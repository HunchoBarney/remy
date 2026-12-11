import Foundation
import Testing
@testable import Remy

/// What Live said, as the lane's speech hooks see it: by default each line Remy says is heard whole before the next request.
@MainActor
final class LiveSpeech {
    var conversation = 1
    var lines: [String] = []
    /// What the next request is said to have begun after; nil when it began while Remy was speaking or can't be placed.
    var heard: ((MessagesVoiceLane.SpeechMark) -> String?)?
    /// How long after Remy's last word the next request began.
    var quiet: Duration = .milliseconds(500)
    var playout = LivePlayout(rendering: true, delay: nil)

    func wire(_ lane: MessagesVoiceLane) {
        lane.speechMark = { [unowned self] in MessagesVoiceLane.SpeechMark(conversation: self.conversation, said: self.lines.count) }
        lane.saidBefore = { [unowned self] mark, _ in
            let text: String?
            if let heard = self.heard { text = heard(mark) }
            else { text = mark.conversation == self.conversation ? self.lines.dropFirst(mark.said).joined(separator: " ") : nil }
            return text.map { MessagesVoiceLane.Said(text: $0, quiet: self.quiet) }
        }
        lane.playout = { [unowned self] in self.playout }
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
        let line = await work()
        if let line {
            lane.presenting(line, run: run)
            live.lines.append(line)
        }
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

    /// JARA-116: a yes whose words arrive after the question, but which began before Remy finished saying it, sends nothing.
    @Test func aYesThatBeganBeforeTheQuestionWasSaidSendsNothing() async throws {
        let fixture = try MessagesFixture()
        let consent = LocalConsent()
        var sent = 0
        let lane = self.lane(fixture, consent: consent) { _ in sent += 1 }
        _ = await say(lane, "Text Harbor saying hi", run: "ask")
        live.heard = { _ in nil }
        consent.speechBegan(run: "early", openAtStart: consent.openTokens)
        #expect(await say(lane, "Yes", run: "early") == "I didn’t send it. Ask me again when you’re ready.")
        #expect(await say(lane, "Yes", run: "late") == .none)
        #expect(sent == 0)
    }

    /// Remy has to have said the words and who they're for. A paraphrase, a cut-off question or none at all sends nothing.
    @Test func aYesToAQuestionRemyDidntSayWholeSendsNothing() async throws {
        let fixture = try MessagesFixture()
        var sent = 0
        for said in ["Want me to send that to Harbor?", "Send “Blue lantern” to", "", "Send “Blue lantern, wait” to Harbor in Messages?",
                     "Blue lantern, wait for the second bell. Send it to Sam in Messages? Harbor"] {
            let lane = self.lane(fixture, consent: LocalConsent()) { _ in sent += 1 }
            _ = await say(lane, "Text Harbor saying Blue lantern, wait for the second bell.", run: "ask")
            live.heard = { _ in said }
            #expect(await say(lane, "Yes", run: "yes") == "I didn’t send it. Ask me again when you’re ready.", "\(said)")
            live.heard = nil
        }
        let unasked = self.lane(fixture, consent: LocalConsent()) { _ in sent += 1 }
        unasked.speechMark = { nil }
        _ = await say(unasked, "Text Harbor saying hi", run: "ask")
        #expect(await say(unasked, "Yes", run: "yes") == "I didn’t send it. Ask me again when you’re ready.", "no conversation to ask in")
        #expect(sent == 0)
        let body = "Blue lantern, wait for the second bell."
        let question = "Send “\(body)” to Harbor in Messages?"
        #expect(MessagesVoiceLane.heard(question, in: question))
        #expect(MessagesVoiceLane.heard(question, in: "Sure. Send “blue lantern wait for the second bell” to Harbor in Messages"))
        #expect(MessagesVoiceLane.heard("Send “See you? Bye.” to Harbor in Messages?", in: "Okay. Send “See you? Bye.” to Harbor in Messages?"),
                "a body with its own sentences")
        #expect(!MessagesVoiceLane.heard(question, in: "Should I text Harbor: “Blue lantern, wait for the second bell”?"), "a paraphrase")
        #expect(!MessagesVoiceLane.heard(question, in: "I won’t send “Blue lantern, wait for the second bell.” to Harbor in Messages."),
                "inside another sentence")
        #expect(!MessagesVoiceLane.heard(question, in: "\(question) Actually, never mind."), "not Live's last words")
        #expect(!MessagesVoiceLane.heard("Send “hi” to Harbor in Messages?", in: "Send “high” to Harbor in Messages?"), "whole words only")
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

    /// JARA-1's ruling on JARA-116: a yes has to start at least 300 ms after the question's last word, or after the
    /// receiver's playout delay when WebRTC reports a longer one.
    @Test func aYesTooSoonAfterTheQuestionPlayedSendsNothing() async throws {
        let fixture = try MessagesFixture()
        var sent: [String] = []
        for (quiet, delay, sends) in [(250, nil, false), (299, nil, false), (300, nil, true), (500, 600, false), (650, 600, true)] as [(Int, Int?, Bool)] {
            let lane = self.lane(fixture, consent: LocalConsent()) { body in
                sent.append(body)
                try? fixture.insert(text: "'hi \(quiet)'")
            }
            live.quiet = .milliseconds(quiet)
            live.playout = LivePlayout(rendering: true, delay: delay.map { .milliseconds($0) })
            _ = await say(lane, "Text Harbor saying hi \(quiet)", run: "ask")
            let said = await say(lane, "Yes", run: "yes")
            #expect(said == (sends ? "Sent." : "I didn’t send it. Ask me again when you’re ready."), "quiet \(quiet) ms, delay \(String(describing: delay))")
        }
        #expect(sent == ["hi 300", "hi 650"])
    }

    /// JARA-1's ruling: when Live's voice isn't playing on this Mac, no yes counts.
    @Test func aYesWhileRemysVoiceIsntPlayingSendsNothing() async throws {
        let fixture = try MessagesFixture()
        var sent = 0
        let lane = self.lane(fixture, consent: LocalConsent()) { _ in sent += 1 }
        live.playout = .silent
        _ = await say(lane, "Text Harbor saying hi", run: "ask")
        #expect(await say(lane, "Yes", run: "yes") == MessagesVoiceLane.unheard)
        #expect(await say(lane, "Yes", run: "again") == .none)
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
