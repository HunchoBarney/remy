import Foundation
import Testing
@testable import Remy

struct ClarificationVoiceTests {
    private let session = UUID()

    private func prompt(_ address: String, revision: Int = 1) throws -> ClarificationPrompt {
        try #require(ClarificationPrompt(JSONValue.object([
            "id": .string(UUID().uuidString), "revision": .number(Double(revision)),
            "address": .string(address), "text": .string("Which item should I delete?"),
        ])))
    }

    private func timeline(_ runs: [(Double, Double)]) -> SpeechTimeline {
        var heard = SpeechTimeline()
        for run in runs { heard.heard(from: run.0, to: run.1) }
        return heard
    }

    private func presented(_ address: String, at time: Double) throws -> (ClarificationVoice, ClarificationPrompt) {
        var voice = ClarificationVoice()
        let offer = try prompt(address)
        let got1 = voice.offer(offer)
        #expect(got1)
        voice.clarificationPresented(offer.selection, at: .init(session: session, began: time - 5, at: time))
        return (voice, offer)
    }

    @Test(arguments: ["Answer clarification 4 7 2, the fixture draft", "answer clarification four seven two: the fixture draft",
                      "Answer clarification 472 the fixture draft."])
    func anAddressedReplyAfterPlayoutSelectsItsRevisionOnce(said: String) throws {
        var (voice, offer) = try presented("472", at: 20)
        let heard = timeline([(10, 14.5), (21, 23)])
        let got2 = voice.classify(said, session: session, heard: heard)
        #expect(got2 == .reply(offer.selection, "the fixture draft"))
        let got3 = voice.classify(said, session: session, heard: heard)
        #expect(got3 == .rejected, "a question is answered once")
    }

    @Test func aReplyThatBeganBeforeOrDuringPlayoutIsRejected() throws {
        let said = "Answer clarification 4 7 2, the fixture draft"
        for heard in [timeline([(19, 23)]), timeline([(19.9, 19.95)]), timeline([(19, 19.8), (19.9, 23)]), timeline([]),
                      timeline([(19, 19.6), (20.3, 23)]), timeline([(17, 19), (21, 22)])] {
            var (voice, _) = try presented("472", at: 20)
            let got4 = voice.classify(said, session: session, heard: heard)
            #expect(got4 == .rejected)
        }
    }

    @Test func notYetPlayedWrongHandleOtherSessionOrNoAnswerIsRejected() throws {
        let heard = timeline([(21, 23)])
        var queued = ClarificationVoice()
        let got5 = queued.offer(try prompt("472"))
        #expect(got5)
        let got6 = queued.classify("Answer clarification 472, the fixture draft", session: session, heard: heard)
        #expect(got6 == .rejected)
        for said in ["Answer clarification 4 7 3, the fixture draft", "Answer clarification 4 7, the fixture draft",
                     "Answer clarification 4 7 2 1, the fixture draft", "Answer clarification 4 7 2", "Answer clarification the fixture draft"] {
            var (voice, _) = try presented("472", at: 20)
            let got7 = voice.classify(said, session: session, heard: heard)
            #expect(got7 == .rejected, "\(said)")
        }
        var (voice, _) = try presented("472", at: 20)
        let got8 = voice.classify("Answer clarification 472, the fixture draft", session: UUID(), heard: heard)
        #expect(got8 == .rejected)
    }

    @Test func aDelayedReplyCannotSelectTheQuestionThatReplacedIt() throws {
        var (voice, _) = try presented("472", at: 20)
        let next = try prompt("518", revision: 2)
        let got9 = voice.offer(next)
        #expect(got9)
        let heard = timeline([(21, 23), (31, 33)])
        let got10 = voice.classify("Answer clarification 472, the fixture draft", session: session, heard: heard)
        #expect(got10 == .rejected)
        voice.clarificationPresented(next.selection, at: .init(session: session, began: 30 - 5, at: 30))
        let got11 = voice.classify("Answer clarification 518, the fixture draft", session: session, heard: heard)
        #expect(got11 == .reply(next.selection, "the fixture draft"))
        let got12 = voice.offer(try prompt("472", revision: 3))
        #expect(!got12, "a handle is never reused in one voice session")
    }

    @Test func ordinaryVoiceKeepsItsOwnRoute() throws {
        var (voice, _) = try presented("472", at: 20)
        let heard = timeline([(21, 23)])
        for said in ["Alex Rivera", "Open Mail.", "Stop the standing desk task.", "Stop everything.", "Never mind.", "No, delete that.",
                     "Answer the email from Alex", "answer 3 emails"] {
            let got13 = voice.classify(said, session: session, heard: heard)
            #expect(got13 == .command, "\(said)")
        }
        voice.clear()
        let got14 = voice.classify("Answer clarification 472, the fixture draft", session: session, heard: heard)
        #expect(got14 == .rejected)
    }

    @Test func theSpokenQuestionCarriesItsHandleAsDigits() throws {
        #expect(try prompt("472").spokenText == "Which item should I delete? To answer, say: answer clarification 4 7 2, then your answer.")
        #expect(ClarificationPrompt(JSONValue.object(["id": .string(UUID().uuidString), "revision": .number(1),
                                                       "address": .string("123456789012"), "text": .string("Which?")])) == nil)
    }

    @Test func aPlayoutIsAnsweredOnlyBySpeechThatBeganAfterIt() {
        let playout = QuestionPlayout(session: session, began: 15, at: 20)
        #expect(playout.answered(by: timeline([(10, 14.7), (20.3, 22)])))
        for runs in [[(14, 15.5), (21, 22)], [(17, 19), (21, 22)], [(19.9, 20.1)], [(20, 21)], [(10, 12)], []] as [[(Double, Double)]] {
            #expect(!playout.answered(by: timeline(runs)), "\(runs)")
        }
        #expect(!QuestionPlayout(session: session, began: 21, at: 20).answered(by: timeline([(22, 23)])))
    }

    @Test func theTimelineJoinsNearbySpeechAndKeepsTheRecentRuns() {
        var heard = SpeechTimeline()
        heard.heard(from: 1, to: 2)
        heard.heard(from: 2.2, to: 3)
        heard.heard(from: 4, to: 5)
        #expect(heard.runs == [1...3, 4...5])
        #expect(!heard.quiet(at: 3.2) && heard.quiet(at: 3.3))
        #expect(heard.onset(after: 3.5) == 4)
        for second in 0..<100 { heard.heard(from: Double(10 + second * 2), to: Double(10 + second * 2) + 0.5) }
        #expect(heard.runs.count == SpeechTimeline.kept)
    }

    #if canImport(os)
    @Test func theRelayTimesHeardSpeechOnItsOwnClock() {
        let relay = LiveInputRelay(sampleRate: 1000, lead: 0, ringSeconds: 4)
        relay.beginInput(at: 8)
        relay.capture(since: 8)
        let loud = [Float](repeating: 0.5, count: 1000), silence = [Float](repeating: 0, count: 1000)
        loud.withUnsafeBufferPointer { relay.write($0, endingAt: 10) }
        silence.withUnsafeBufferPointer { relay.write($0, endingAt: 11) }
        loud[..<500].withUnsafeBufferPointer { relay.write($0, endingAt: 12) }
        let heard = relay.timeline
        #expect(heard.runs == [9...10, 11.5...12])
        #expect(heard.quiet(at: 10.5))
        #expect(heard.onset(after: 10.5) == 11.5)
    }
    #endif
}
