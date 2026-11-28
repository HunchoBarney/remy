import Foundation
import Testing
@testable import Remy

struct TurnTimingTests {
    private func delta(_ text: String, _ start: Int, _ end: Int) -> LiveTranscriptDelta { LiveTranscriptDelta(text: text, startMs: start, endMs: end) }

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
        let none4 = log.delegated("d1", at: 102.0)
        #expect(none4 == nil)
        log.requested("d1", at: 102.0)
        let brain = [["input": 5104, "cached": 4864, "cache_write": 128, "output": 38, "ms": 1490],
                     ["input": 5390, "cached": 4992, "cache_write": 256, "output": 21, "ms": 820]]
        log.replied("d1", brain: brain, at: 104.55)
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
        #expect(written["cached_tokens"] as? Int == 9856)
        #expect(written["cache_write_tokens"] as? Int == 384)
        #expect(written["output_tokens"] as? Int == 59)
        #expect((written["brain_calls"] as? [[String: Int]]) == brain)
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
        _ = log.delegated("d1", at: 20.1)
        let none8 = log.heard(delta(" Safari.", 9300, 9700))
        #expect(none8 == nil)
        log.replied("d1", brain: [], at: 21)
        let secondRow = log.end()
        let second = try #require(secondRow)
        #expect(second["speech_audio_ms"] as? Int == 200)
    }

    /// A request the brain is still working on stays one turn while the person keeps talking,
    /// and a second delegation starts the next turn.
    @Test func speechWhileTheBrainWorksStaysInTheTurnAndANewDelegationStartsTheNext() throws {
        var log = TurnLog()
        _ = log.heard(delta("Find my flight.", 0, 800))
        log.spoke(delta("On it.", 1300, 1700), at: 2)
        _ = log.delegated("d1", at: 2.1)
        let none6 = log.heard(delta("the one on Friday", 2500, 3300))
        #expect(none6 == nil)
        let firstRow = log.delegated("d2", at: 3.9)
        let first = try #require(firstRow)
        #expect(first["request"] as? String == "d1")
        #expect(first["speech_audio_ms"] as? Int == 500)
        log.replied("d1", brain: [["input": 1]], at: 4)
        #expect(log.turn.replied == nil)
        log.replied("d2", brain: [], at: 6.1)
        let secondRow = log.end()
        let second = try #require(secondRow)
        #expect(second["delegation_reply_ms"] as? Int == 2200)
        #expect(second["brain_calls"] == nil)
    }
}
