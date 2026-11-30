import Foundation
import Testing
@testable import Remy

struct TurnTimingTests {
    private func delta(_ text: String, _ start: Int, _ end: Int) -> LiveTranscriptDelta { LiveTranscriptDelta(text: text, startMs: start, endMs: end) }
    private func delegation(_ id: String, _ offset: Int) -> LiveDelegation { LiveDelegation(id: id, offsetMs: offset) }

    /// The 3 s and 5 s targets are measured from the end of his words, so the row carries them.
    @Test func aTurnMeasuresFromTheEndOfHisWords() throws {
        var log = TurnLog()
        _ = log.woke(phraseEnded: 10.0, at: 10.9, warm: true)
        _ = log.delegated(delegation("d1", 1200), at: 13.4, speechEnded: 12.6)
        log.requested("d1", at: 13.4)
        _ = log.replied("d1", brain: [], at: 15.5)
        log.spoke(delta("Done.", 3000, 3400), at: 16.0)
        let finished = log.end()
        let row = try #require(finished)
        #expect(row["speech_delegation_ms"] as? Int == 800)
        #expect(row["speech_reply_ms"] as? Int == 2900)
        #expect(row["speech_answer_ms"] as? Int == 3400)
    }

    /// "Hey Remy, open Safari" in one breath: the wake, Live's "On it.", the brain's reply and Remy saying it,
    /// written through the request log as one row with every span and token field.
    @Test func aDelegatedTurnIsOneRowWithEverySpanAndItsBrainTokens() throws {
        var log = TurnLog()
        let none1 = log.woke(phraseEnded: 100.0, at: 100.31, warm: true)
        #expect(none1 == nil)
        log.listening(at: 100.92)
        let none2 = log.heard(delta("Open", 410, 650))
        #expect(none2 == nil)
        let none3 = log.heard(delta(" Safari.", 650, 1180))
        #expect(none3 == nil)
        log.spoke(delta("On it.", 1960, 2400), at: 101.95)
        let none4 = log.delegated(delegation("d1", 2400), at: 102.0)
        #expect(none4 == nil)
        log.requested("d1", at: 102.0)
        let wire = try JSONDecoder().decode(JSONValue.self, from: Data("""
        [{"input":5104,"cached":4864,"cache_write":128,"output":38,"ms":1490,"tier":"ultrafast"},
         {"input":5390,"cached":0,"cache_write":256,"output":21,"ms":820}]
        """.utf8))
        let brain = try #require(wire.array).compactMap(BrainCallTiming.init(wire:))
        #expect(log.replied("d1", brain: brain, at: 104.55) == nil)
        log.spoke(delta("Safari's open.", 5200, 5900), at: 105.18)
        log.spoke(delta(" Anything else?", 5900, 6500), at: 105.4)
        let finished = log.heard(delta("No thanks.", 9000, 9600))
        let row = try #require(finished)

        let directory = FileManager.default.temporaryDirectory.appending(path: "turn-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: directory) }
        RequestLog(directory: directory).write("turn", row)
        var line: Data?
        for _ in 0..<200 where line == nil {
            line = try? Data(contentsOf: directory.appending(path: "requests.jsonl"))
            if line == nil { Thread.sleep(forTimeInterval: 0.01) }
        }
        let data = try #require(line)
        print("turn row:", String(decoding: data, as: UTF8.self))
        let object = try JSONSerialization.jsonObject(with: data)
        let written = try #require(object as? [String: Any])
        #expect(written["event"] as? String == "turn")
        #expect(written["warm"] as? Bool == true)
        #expect(written["wake_confirm_ms"] as? Int == 310)
        #expect(written["wake_session_ms"] as? Int == 920)
        #expect(written["speech_audio_ms"] as? Int == 780)
        #expect(written["request"] as? String == "d1")
        #expect(written["delegation_request_ms"] as? Int == 0)
        #expect(written["delegation_reply_ms"] as? Int == 2550)
        #expect(written["reply_speech_ms"] as? Int == 630)
        #expect(written["input_tokens"] as? Int == 10494)
        #expect(written["cached_tokens"] as? Int == 4864)
        #expect(written["cache_write_tokens"] as? Int == 384)
        #expect(written["output_tokens"] as? Int == 59)
        let calls = try #require(written["brain_calls"] as? [[String: Any]])
        #expect(calls.count == 2)
        #expect(calls.first?["cached"] as? Int == 4864)
        #expect(calls.first?["ms"] as? Int == 1490)
        #expect(calls.first?["tier"] as? String == "ultrafast")
        #expect(calls.first?["cache_miss"] as? Bool == false)
        #expect(calls.last?["tier"] == nil)
        #expect(calls.last?["cache_miss"] as? Bool == true)
    }

    /// "Hey Remy, open Messages" heard and run on the Mac: one row with no session, and no row after it.
    @Test func aCommandRunOnTheMacIsOneRowWithItsSpans() throws {
        var log = TurnLog()
        _ = log.woke(phraseEnded: 50.0, at: 50.3, warm: true)
        log.decidedOnMac(at: 51.65)
        let finished = log.ranOnMac("mac-1", speechEnded: 50.95, at: 52.1)
        let row = try #require(finished)
        #expect(row["on_mac"] as? Bool == true)
        #expect(row["request"] as? String == "mac-1")
        #expect(row["wake_confirm_ms"] as? Int == 300)
        #expect(row["mac_hear_ms"] as? Int == 1350)
        #expect(row["mac_run_ms"] as? Int == 450)
        #expect(row["speech_done_ms"] as? Int == 1150)
        #expect(row["wake_session_ms"] == nil)
        let none = log.end()
        #expect(none == nil)
    }

    @Test func theNextTurnHasNoWakeAndSpeechWithNoAnswerIsNoTurn() throws {
        var log = TurnLog()
        _ = log.woke(phraseEnded: 10, at: 10.3, warm: false)
        log.listening(at: 11.2)
        _ = log.heard(delta("What time is it?", 300, 900))
        log.spoke(delta("It's ten past nine.", 1500, 2600), at: 12.4)
        let firstRow = log.heard(delta("Thanks.", 8000, 8400))
        let first = try #require(firstRow)
        #expect(first["warm"] as? Bool == false)
        #expect(first["speech_audio_ms"] as? Int == 600)
        #expect(first["request"] == nil)
        log.spoke(delta("Any time.", 8900, 9400), at: 18)
        let secondRow = log.end()
        let second = try #require(secondRow)
        #expect(second["wake_confirm_ms"] == nil)
        #expect(second["speech_audio_ms"] as? Int == 500)
        _ = log.heard(delta("so anyway the TV", 20000, 21000))
        let none5 = log.end()
        #expect(none5 == nil)
    }

    /// Live's input transcript can trail Remy's first words: those words are still the turn's question,
    /// and a request's trailing transcript still moves the end of the person's speech.
    @Test func aTranscriptThatTrailsRemysAnswerStaysInItsTurn() throws {
        var log = TurnLog()
        log.spoke(delta("It's ten past nine.", 1500, 2600), at: 12.4)
        let none7 = log.heard(delta("What time is it?", 300, 900))
        #expect(none7 == nil)
        let firstRow = log.heard(delta("Thanks.", 8000, 8400))
        let first = try #require(firstRow)
        #expect(first["speech_audio_ms"] as? Int == 600)

        _ = log.heard(delta("Open", 9000, 9300))
        log.spoke(delta("On it.", 9900, 10300), at: 20)
        _ = log.delegated(delegation("d1", 10300), at: 20.1)
        let none8 = log.heard(delta(" Safari.", 9300, 9700))
        #expect(none8 == nil)
        #expect(log.replied("d1", brain: [], at: 21) == nil)
        let secondRow = log.end()
        let second = try #require(secondRow)
        #expect(second["speech_audio_ms"] as? Int == 200)
    }

    @Test func overlappingDelegationsKeepTheSlowReplyAndSixCalls() throws {
        var log = TurnLog()
        let call = try #require(BrainCallTiming(wire: .object(["input": .number(10), "cached": .number(8), "tier": .string("ultrafast")])))
        _ = log.heard(delta("First request.", 0, 800))
        log.spoke(delta("On it.", 1200, 1700), at: 99)
        #expect(log.delegated(delegation("slow", 1700), at: 100) == nil)
        log.requested("slow", at: 100.002)
        #expect(log.heard(delta("Second request.", 7000, 7800)) == nil)
        #expect(log.delegated(delegation("fast", 8100), at: 106.558) == nil)
        log.requested("fast", at: 106.563)
        #expect(log.replied("fast", brain: Array(repeating: call, count: 2), at: 110.906) == nil)
        log.spoke(delta("Second result.", 12200, 13000), at: 111.502)
        let fastRow = log.heard(delta("Another request.", 21700, 22300))
        let slowRow = log.replied("slow", brain: Array(repeating: call, count: 6), at: 122.454)
        let fast = try #require(fastRow)
        let slow = try #require(slowRow)

        #expect(fast["request"] as? String == "fast")
        #expect(slow["request"] as? String == "slow")
        #expect((fast["non_sample_timing"] as? [String: Int]) == ["delegation_request_ms": 5, "delegation_reply_ms": 4348])
        #expect((slow["non_sample_timing"] as? [String: Int]) == ["delegation_request_ms": 2, "delegation_reply_ms": 22454])
        #expect((fast["brain_calls"] as? [[String: Any]])?.count == 2)
        #expect((slow["brain_calls"] as? [[String: Any]])?.count == 6)
        #expect(slow["input_tokens"] as? Int == 60)
        for row in [fast, slow] {
            #expect(row["overlap"] as? Bool == true)
            #expect(row["delegation_reply_ms"] == nil)
            #expect(row["speech_audio_ms"] == nil)
            #expect(row["reply_speech_ms"] == nil)
        }
        #expect(log.replied("slow", brain: [call], at: 123) == nil)
        log.spoke(delta("Third result.", 23000, 24000), at: 124)
        let thirdRow = log.end()
        let third = try #require(thirdRow)
        #expect(third["overlap"] == nil)
        #expect(third["speech_audio_ms"] as? Int == 700)
    }

    @Test func detachedDelegationsSettleOnceByID() throws {
        var log = TurnLog()
        _ = log.delegated(delegation("cancelled", 1000), at: 1)
        _ = log.delegated(delegation("reply", 2000), at: 2)
        log.requested("cancelled", at: 2.2)
        log.requested("cancelled", at: 2.3)
        log.requested("reply", at: 2.4)
        let cancelledRow = log.cancel("cancelled")
        let cancelled = try #require(cancelledRow)
        #expect(cancelled["request"] as? String == "cancelled")
        #expect(cancelled["cancelled"] as? Bool == true)
        #expect((cancelled["non_sample_timing"] as? [String: Int]) == ["delegation_request_ms": 1200])
        #expect(log.cancel("cancelled") == nil)
        #expect(log.replied("cancelled", brain: [], at: 2.8) == nil)

        _ = log.delegated(delegation("unsent", 3000), at: 3)
        #expect(log.end() == nil)
        let unsent = log.cancelUnsent()
        #expect(unsent.count == 1)
        #expect(unsent.first?["request"] as? String == "unsent")
        #expect(unsent.first?["cancelled"] as? Bool == true)
        let replyRow = log.replied("reply", brain: [], at: 4)
        let reply = try #require(replyRow)
        #expect(reply["request"] as? String == "reply")
        #expect((reply["non_sample_timing"] as? [String: Int]) == ["delegation_request_ms": 400, "delegation_reply_ms": 2000])
        #expect(log.cancelAll().isEmpty)
    }

    @Test func lateSpeechFillsAMissingSpanButOverlappingAudioIsNotASample() throws {
        var log = TurnLog()
        _ = log.delegated(delegation("late", 1500), at: 1.5)
        log.spoke(delta("On it.", 1600, 2000), at: 1.6)
        _ = log.heard(delta("Late transcript.", 1000, 1200))
        #expect(log.replied("late", brain: [], at: 2.1, quiet: true) == nil)
        log.spoke(delta("Unrelated output.", 2100, 2800), at: 2.2)
        let lateRow = log.heard(delta("Next request.", 3000, 3600))
        let late = try #require(lateRow)
        #expect(late["speech_audio_ms"] as? Int == 400)
        #expect(late["reply_speech_ms"] == nil)

        log.spoke(delta("Early ack.", 3400, 3800), at: 3.8)
        let crossingRow = log.end()
        let crossing = try #require(crossingRow)
        #expect(crossing["speech_audio_ms"] == nil)
        #expect(crossing["speech_overlap"] as? Bool == true)
    }

    @Test func backwardsUptimeNeverBecomesANegativeOrZeroSample() throws {
        var log = TurnLog()
        _ = log.woke(phraseEnded: 2, at: 1.9999, warm: false)
        log.listening(at: 1.8)
        log.decidedOnMac(at: 1.7)
        let localRow = log.ranOnMac("local", speechEnded: 2.2, at: 1.6)
        let row = try #require(localRow)
        #expect(row.keys.sorted() == ["on_mac", "request", "warm"])

        _ = log.delegated(delegation("remote", 1000), at: 5)
        log.requested("remote", at: 4.9999)
        #expect(log.replied("remote", brain: [], at: 7) == nil)
        log.spoke(delta("Out of order.", 2000, 2400), at: 6.5)
        let remoteRow = log.end()
        let remote = try #require(remoteRow)
        #expect(remote["delegation_request_ms"] == nil)
        #expect(remote["delegation_reply_ms"] as? Int == 2000)
        #expect(remote["reply_speech_ms"] == nil)
    }
}
