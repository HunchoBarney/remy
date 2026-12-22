import Foundation
import os
import Testing
@testable import Remy

/// KAR-506: one clock from his last word to Remy's answer, with nothing he said in it.
struct VoiceTimingTests {
    private func delta(_ text: String, _ start: Int, _ end: Int) -> LiveTranscriptDelta { LiveTranscriptDelta(text: text, startMs: start, endMs: end) }

    private func timeline(of row: [String: Any]?) throws -> (timeline: [String: Any], marks: [String: Int]) {
        let row = try #require(row)
        let timeline = try #require(row["timeline"] as? [String: Any])
        return (timeline, try #require(timeline["marks"] as? [String: Int]))
    }

    /// "Hey Remy, open Safari please": Live hears it and says "On it.", the brain opens Safari on the Mac, and Remy says so.
    @Test func aDelegatedTurnPlacesEveryMarkAfterHisLastWord() throws {
        var log = TurnLog()
        _ = log.woke(phraseEnded: 100.0, at: 100.3, warm: true)
        #expect(log.heard(delta("Open", 410, 650), at: 101.0) == nil)
        #expect(log.heard(delta(" Safari", 650, 1180), at: 101.3) == nil)
        #expect(log.delegated(LiveDelegation(id: "d1", offsetMs: 1200), at: 101.6, speechEnded: 101.2) == nil)
        #expect(log.heard(delta(" please.", 1180, 1250), at: 101.9) == nil)
        log.spoke(delta("On it.", 1960, 2300), at: 102.0)
        log.requested("d1", at: 102.2)
        #expect(log.heard(delta(" Late.", 1240, 1250), at: 102.25) == nil)
        log.sent("d1", at: 102.3)
        log.tool("d1", started: 102.9, ended: 103.0)
        log.tool("d1", started: 103.0, ended: 103.1)
        log.brain("d1", BrainMarks(ms: 1000, marks: ["context_ms": 100, "first_model_ms": 400, "first_call_ms": 450, "text": 9]))
        #expect(log.replied("d1", brain: [], at: 103.5) == nil)
        log.spoke(delta("Safari's open.", 4000, 4500), at: 104.0)
        let (timeline, marks) = try self.timeline(of: log.end())

        #expect(timeline["path"] as? String == "live")
        #expect(timeline["request"] as? String == "d1")
        #expect(marks == ["end_of_speech": 400, "transcript_tail": 700, "transcript_final": 1000, "request_sent": 1100,
                          "brain_received": 1200, "context_ready": 1300, "planner_first": 1600, "tool_dispatch": 1650,
                          "tool_start": 1700, "tool_end": 1900, "reply_received": 2300, "first_audio": 800, "result_spoken": 2800])
        #expect(timeline["heard_ms"] as? Int == 800)
        #expect(timeline["within_budget"] as? Bool == true)
        let written = try JSONSerialization.data(withJSONObject: timeline)
        #expect(!String(decoding: written, as: UTF8.self).localizedCaseInsensitiveContains("safari"))
    }

    /// "Hey Remy, open Notes" runs on the Mac with no session; it was slow, so the quick ack sounded first.
    @Test func aCommandOnTheMacIsHeardByItsAckOrItsResult() throws {
        var log = TurnLog()
        _ = log.woke(phraseEnded: 50.0, at: 50.3, warm: false)
        log.settledOnMac(speechEnded: 51.0, at: 51.6, heardOut: true)
        log.decidedOnMac(at: 51.9)
        #expect(!log.acknowledged)
        log.acked(at: 52.2)
        log.acked(at: 52.4)
        #expect(log.acknowledged)
        let (timeline, marks) = try self.timeline(of: log.ranOnMac("mac-1", speechEnded: 51.0, at: 52.6))
        #expect(timeline["path"] as? String == "mac")
        #expect(marks == ["end_of_speech": 600, "transcript_final": 900, "tool_start": 900, "quick_ack": 1200, "tool_end": 1600, "done": 1600])
        #expect(timeline["heard_ms"] as? Int == 1200)
        #expect(timeline["within_budget"] as? Bool == true)

        _ = log.woke(phraseEnded: 60.0, at: 60.3, warm: false)
        log.settledOnMac(speechEnded: 61.0, at: 61.6, heardOut: true)
        log.decidedOnMac(at: 62.4)
        let (slow, slowMarks) = try self.timeline(of: log.ranOnMac("mac-2", speechEnded: 61.0, at: 63.0))
        #expect(slowMarks["done"] == 2000)
        #expect(slow["within_budget"] as? Bool == false)
    }

    /// The Mac heard the pause but the words weren't a command: it acked, opened Live, and Live delegated later.
    /// The clock still starts at his last word as the Mac heard it, not Live's later delegation.
    @Test func aRequestTheMacHandsToLiveStartsAtTheMacsPause() throws {
        var log = TurnLog()
        _ = log.woke(phraseEnded: 10.0, at: 10.3, warm: false)
        log.settledOnMac(speechEnded: 11.0, at: 11.6, heardOut: true)
        #expect(log.heardOutOnMac)
        log.decidedOnMac(at: 11.9)
        log.acked(at: 12.0)
        log.listening(at: 12.8)
        _ = log.heard(delta("Read my newest email", 300, 1400), at: 13.1)
        log.spoke(delta("On it.", 1500, 1800), at: 13.4)
        _ = log.delegated(LiveDelegation(id: "d2", offsetMs: 1450), at: 13.5, speechEnded: 12.9)
        log.requested("d2", at: 14.1)
        #expect(log.replied("d2", brain: [], at: 16.0) == nil)
        let (timeline, marks) = try self.timeline(of: log.end())
        #expect(timeline["path"] as? String == "mac_then_live")
        #expect(marks["end_of_speech"] == 600)
        #expect(marks["delegated"] == 2500)
        #expect(marks["quick_ack"] == 1000)
        #expect(marks["transcript_final"] == 3100)
        // Live's clock says "On it." came 100 ms after his words, but the relay played them in late: on this Mac's clock it was 2.4 s.
        #expect(marks["first_audio"] == 2400)
        #expect(timeline["heard_ms"] as? Int == 1000)
    }

    /// He asks for the next thing while Live is still saying the last answer, and that answer's transcript reaches the
    /// Mac just after his last word. It was talking over him, not answering: only Live's "On it." for his new request counts.
    @Test func liveStillTalkingOverHimIsNotItsFirstWord() throws {
        var log = TurnLog()
        _ = log.woke(phraseEnded: 100.0, at: 100.3, warm: true)
        _ = log.heard(delta("Open Safari", 410, 1180), at: 101.3)
        _ = log.delegated(LiveDelegation(id: "d1", offsetMs: 1200), at: 101.6, speechEnded: 101.2)
        log.spoke(delta("On it.", 1960, 2300), at: 102.0)
        log.requested("d1", at: 102.2)
        #expect(log.replied("d1", brain: [], at: 103.5) == nil)
        log.spoke(delta("Safari's open.", 4000, 4500), at: 104.0)
        let previous = log.heard(delta("Now open Notes", 4200, 5200), at: 105.1)
        #expect(previous != nil)
        log.spoke(delta(" Anything else?", 4600, 5000), at: 105.3)
        _ = log.delegated(LiveDelegation(id: "d2", offsetMs: 5250), at: 105.5, speechEnded: 105.2)
        log.spoke(delta("On it.", 6900, 7200), at: 107.0)
        log.requested("d2", at: 107.1)
        #expect(log.replied("d2", brain: [], at: 108.0) == nil)
        let (timeline, marks) = try self.timeline(of: log.end())
        #expect(timeline["request"] as? String == "d2")
        #expect(marks["first_audio"] == nil)
        #expect(timeline["heard_ms"] == nil)
    }

    /// "Hey Remy, open the notes from yesterday's call and…" runs past the Mac's 8 s limit with no pause: the Mac hands
    /// the words to Live while he is still talking. That is not his last word, so no ack sounds and the clock starts at
    /// the end Live hears.
    @Test func wordsTheMacCutOffDontStartTheClock() throws {
        var log = TurnLog()
        _ = log.woke(phraseEnded: 10.0, at: 10.3, warm: false)
        log.settledOnMac(speechEnded: 18.2, at: 18.3, heardOut: false)
        log.decidedOnMac(at: 18.4)
        #expect(!log.heardOutOnMac)
        log.listening(at: 19.0)
        _ = log.heard(delta("Open the notes from yesterday's call", 300, 11_000), at: 21.0)
        _ = log.delegated(LiveDelegation(id: "d3", offsetMs: 11_050), at: 21.4, speechEnded: 21.0)
        log.requested("d3", at: 21.6)
        #expect(log.replied("d3", brain: [], at: 23.0) == nil)
        let (timeline, marks) = try self.timeline(of: log.end())
        #expect(timeline["path"] as? String == "live")
        #expect(marks["end_of_speech"] == 400)
        #expect(marks["delegated"] == nil)
        #expect(marks["transcript_final"] == 600)
        #expect(marks["reply_received"] == 2000)
    }

    /// The brain's marks travel as whole ms; anything else in the object is dropped.
    @Test func brainMarksReadOnlyTheirOwnTimes() throws {
        let reply = try JSONDecoder().decode(JSONValue.self, from: Data("""
        {"type":"reply","id":"d1","text":"Done.","ms":820,"marks":{"context_ms":40,"first_model_ms":610,"first_call_ms":-3,"note":"hi","extra_ms":5}}
        """.utf8))
        #expect(BrainMarks(reply: reply) == BrainMarks(ms: 820, marks: ["context_ms": 40, "first_model_ms": 610]))
        let old = try JSONDecoder().decode(JSONValue.self, from: Data(#"{"type":"reply","id":"d1","text":"Done.","ms":820}"#.utf8))
        #expect(BrainMarks(reply: old)?.marks == [:])
        let none = try JSONDecoder().decode(JSONValue.self, from: Data(#"{"type":"reply","id":"d1","text":"Done."}"#.utf8))
        #expect(BrainMarks(reply: none) == nil)
    }

    /// Without a last word there's nothing to measure from, so no timeline.
    @Test func noLastWordNoTimeline() throws {
        var log = TurnLog()
        _ = log.delegated(LiveDelegation(id: "typed", offsetMs: 0), at: 5)
        log.requested("typed", at: 5.1)
        _ = log.replied("typed", brain: [], at: 6)
        let ended = log.end()
        let row = try #require(ended)
        #expect(row["timeline"] == nil)
    }

    @Test func theReadoutGivesMediansAndTheBudget() throws {
        let directory = FileManager.default.temporaryDirectory.appending(path: "voice-timing-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: directory) }
        let log = VoiceTimingLog(directory: directory)
        for (heard, final) in [(700, 1000), (900, 1200), (1800, 1400)] {
            log.write(["path": "live", "request": "d", "heard_ms": heard, "within_budget": heard <= 1500,
                       "marks": ["end_of_speech": 400, "first_audio": heard, "transcript_final": final]])
        }
        log.flush()
        let lines = try String(contentsOf: log.file, encoding: .utf8).split(separator: "\n")
        #expect(lines.count == 3)
        let readout = try String(contentsOf: log.readout, encoding: .utf8)
        print(readout)
        #expect(readout.contains("Heard within 1500 ms (a quick ack, Live's first word, or a Mac command done): 2 of 3 turns."))
        #expect(readout.contains("heard: p50 900, p90 1800"))
        #expect(readout.contains("end_of_speech        400    400     3"))
        #expect(readout.contains("transcript_final    1200   1400     3"))
        #expect(readout.contains("path=live heard=1800 end_of_speech=400 transcript_final=1400 first_audio=1800"))
        #expect(VoiceTimingLog.percentile([], 0.5) == nil)
        #expect(VoiceTimingLog.percentile([5], 0.9) == 5)
    }

    /// Live talks from 1 s, in 10 ms buffers, until `end`; the first interruption it reports.
    private func interruption(liveUntil end: Double, pause: ClosedRange<Double>? = nil, his: [ClosedRange<Double>]) -> Int? {
        var meter = InterruptionMeter()
        var heard = SpeechTimeline()
        for run in his { heard.heard(from: run.lowerBound, to: run.upperBound) }
        for tick in 100...1200 {
            let now = Double(tick) / 100
            let loud = now <= end && !(pause?.contains(now) ?? false)
            if let ms = meter.voice(level: loud ? 0.1 : 0, at: now)?.interrupted(by: heard) { return ms }
        }
        return nil
    }

    @Test func talkingOverRemyIsTimedFromHisFirstWordToQuiet() {
        #expect(interruption(liveUntil: 4.4, his: [4.0...5.0]) == 400)
        #expect(interruption(liveUntil: 4.6, his: [3.8...4.1, 4.45...5.0]) == 800)
        #expect(interruption(liveUntil: 5.0, pause: 4.2...4.6, his: [4.0...5.5]) == 1000)
    }

    @Test func onlyTalkingOverRemyIsAnInterruption() {
        #expect(interruption(liveUntil: 4, his: []) == nil)
        #expect(interruption(liveUntil: 4, his: [4.5...5.5]) == nil)
        #expect(interruption(liveUntil: 4, his: [0.2...0.9]) == nil)
        #expect(interruption(liveUntil: 4, his: [3.6...3.7]) == nil)
        #expect(interruption(liveUntil: 9, his: [4.0...4.5]) == nil)
        #expect(interruption(liveUntil: 7, his: [4.0...4.5]) == 3000)
    }

    @Test func interruptionsHaveTheirOwnLineInTheReadout() throws {
        let directory = FileManager.default.temporaryDirectory.appending(path: "voice-timing-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: directory) }
        let log = VoiceTimingLog(directory: directory)
        log.write(["path": "live", "heard_ms": 900, "within_budget": true, "marks": ["first_audio": 900]])
        for ms in [300, 500, 900] { log.write(["path": "interrupt", "interrupt_ms": ms]) }
        log.flush()
        let readout = try String(contentsOf: log.readout, encoding: .utf8)
        #expect(readout.contains("the latest 1 turns"))
        #expect(readout.contains("Quiet after he talked over Remy: p50 500, p90 900, n 3"))
        #expect(VoiceTimingLog.line(["path": "interrupt", "interrupt_ms": 300]) == "path=interrupt interrupt=300")
    }

    @Test func theQuickAckLandsInsideTheTarget() {
        #expect(abs(QuickAck.delay(lastWord: 10, now: 10.7) - (QuickAck.after - 0.7)) < 1e-9)
        #expect(QuickAck.delay(lastWord: 10, now: 11.5) == QuickAck.grace)
        #expect((QuickAck.after + QuickAck.grace) * 1000 <= Double(TurnTiming.ackBudgetMs))
        let suite = "voice-timing-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        #expect(QuickAck.enabled(defaults))
        defaults.set(false, forKey: QuickAck.key)
        #expect(!QuickAck.enabled(defaults))
    }
}

@MainActor
struct VoiceTimingLinkTests {
    /// The wait's sleep is cancelled by the cut, never slept out, however long a busy main actor delays this test.
    @Test(.timeLimit(.minutes(1))) func aCutWaitReturnsAtOnce() async {
        let pauses = OSAllocatedUnfairLock(initialState: (asked: [Duration](), cancelled: [Bool]()))
        let retry = RetryWait { duration in
            pauses.withLock { $0.asked.append(duration) }
            let cancelled = (try? await Task.sleep(for: .seconds(3600))) == nil
            pauses.withLock { $0.cancelled.append(cancelled) }
        }
        let waiting = Task { await retry.wait(.seconds(30)) }
        while !retry.waiting { await Task.yield() }
        retry.now()
        #expect(await waiting.value)
        #expect(!retry.waiting)
        #expect(pauses.withLock { $0.asked } == [.seconds(30)])
        #expect(pauses.withLock { $0.cancelled } == [true])
        #expect(retry.cut == 1)
        retry.now()
        #expect(retry.cut == 1)
    }

    /// A request said while the link waits to reconnect cuts the wait short, so it goes out on an attempt made now.
    @Test func aHeldRequestCutsTheReconnectWait() async {
        let link = BrainLink(tools: NodeTools(), scheduleReceiptTimer: { _, _ in })
        link.frames = { _ in }
        let waiting = Task { await link.retry.wait(.seconds(30)) }
        while !link.retry.waiting { await Task.yield() }
        link.recordRequest("r1")
        link.submit("r1", ["type": "request", "id": "r1", "text": "fixture"])
        #expect(await waiting.value)
        #expect(link.retry.cut == 1)
    }

    /// Home's "Retrying in 30 s" turns into "Retrying now" when a held request cuts the reconnect wait short.
    @Test func aCutReconnectWaitTellsHomeItIsRetryingNow() async {
        let link = BrainLink(tools: NodeTools(), scheduleReceiptTimer: { _, _ in })
        var tries: [Date] = []
        link.onRetry = { tries.append($0) }
        let started = Date()
        let waiting = Task { await link.waitToRetry(seconds: 30) }
        while !link.retry.waiting { await Task.yield() }
        #expect(tries.count == 1)
        #expect(tries.first.map { $0.timeIntervalSince(started) > 25 } == true)
        link.retry.now()
        #expect(await waiting.value)
        #expect(tries.count == 2 && tries[1] < tries[0])
    }

    /// The request's sent mark comes when its text goes out (after `reserved` under a receipt), under its local id,
    /// and the brain's marks come with its reply.
    @Test func theLinkReportsWhenTheTextLeftAndTheBrainsMarks() throws {
        let link = BrainLink(tools: NodeTools(), scheduleReceiptTimer: { _, _ in })
        var frames: [[String: Any]] = []
        var sent: [String] = []
        var brain: [(String, BrainMarks)] = []
        link.frames = { frames.append($0) }
        link.onRequestSent = { sent.append($0) }
        link.onBrainMarks = { brain.append(($0, $1)) }
        link.handle(.object(["type": .string("ready")]))
        link.handle(.object(["type": .string("features"), "types": .array([.string(BrainLink.receiptsCapability)])]))
        link.recordRequest("r1")
        link.submit("r1", ["type": "request", "id": "r1", "text": "fixture"])
        #expect(frames.last?["type"] as? String == "request.reserve")
        #expect(sent.isEmpty)
        let request = try #require(frames.last?["request"] as? String)
        link.handle(.object(["type": .string("request.receipt"), "request": .string(request), "state": .string("reserved")]))
        #expect(frames.last?["type"] as? String == "request")
        #expect(sent == ["r1"])
        link.handle(.object(["type": .string("request.receipt"), "request": .string(request), "state": .string("accepted"), "run": .string("run-1")]))
        link.handle(.object(["type": .string("reply"), "id": .string("run-1"), "text": .string("Done."), "state": .string("done"), "ms": .number(640),
                             "marks": .object(["context_ms": .number(20), "first_model_ms": .number(500)])]))
        #expect(brain.count == 1)
        #expect(brain.first?.0 == "r1")
        #expect(brain.first?.1 == BrainMarks(ms: 640, marks: ["context_ms": 20, "first_model_ms": 500]))
    }
}
