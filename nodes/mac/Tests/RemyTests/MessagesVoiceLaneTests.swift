import Foundation
import Testing
@testable import Remy

@MainActor
struct MessagesVoiceLaneTests {
    private let harbor = MessagesVoiceLane.Chat(name: "Harbor", id: MessagesFixture.chat)

    private func lane(_ fixture: MessagesFixture, consent: LocalConsent, sent: @escaping (String) -> Void,
                      found: MessagesVoiceLane.Found? = nil) -> MessagesVoiceLane {
        let found = found ?? .chat(harbor)
        let lane = MessagesVoiceLane(consent: consent, reader: fixture.reader, find: { _ in found }) { body, chat in
            #expect(chat == MessagesFixture.chat)
            sent(body)
        }
        lane.delivery = MessagesReadbackTests.quick
        return lane
    }

    private func say(_ lane: MessagesVoiceLane, _ text: String, run: String) async -> String?? {
        guard let work = lane.take(text, run: run, quiet: true) else { return .none }
        return .some(await work())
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
        }) { _, _ in sent += 1 }
        lane.delivery = MessagesReadbackTests.quick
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

    @Test func thePlannerCantSendATextAnyOtherWay() async {
        let result = await NodeTools().run("messages_send", ["chat": .string("Harbor"), "text": .string("hi")])
        #expect(!result.ok)
        #expect(result.error == MessagesVoiceLane.plannerRefusal)
    }
}
