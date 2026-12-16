import Foundation
import Testing
@testable import Remy

@MainActor
struct VoiceRequestQueueTests {
    private let prefix = "Type into the scratch field: The first line is ready. The second line is ready."
    private let tail = " End with violet lantern."

    @Test(arguments: [false, true])
    func completeSpeechDispatchesExactlyOnceAtSettlement(tailArrivesLate: Bool) {
        let queue = VoiceRequestQueue()
        let start = ContinuousClock.now
        let readyAt = start + .milliseconds(600)
        let first = LiveTranscriptDelta(text: "Type into the scratch field: The first line is ready.", startMs: 0, endMs: 1100)
        let middle = LiveTranscriptDelta(text: " The second line is ready.", startMs: 1450, endMs: 2300)
        let last = LiveTranscriptDelta(text: tail, startMs: 3000, endMs: 3900)
        let request = VoiceRequest(id: "fixture", offsetMs: 4000, fragments: tailArrivesLate ? [first, middle] : [first, middle, last],
                                   spokenThrough: [], readyAt: readyAt)
        var dispatched: [String] = []
        let record: (VoiceRequest, String, String) -> Void = { _, text, _ in dispatched.append(text) }

        #expect(queue.append(request))
        #expect(!queue.append(request))
        queue.dispatch(request.id, at: start + .milliseconds(350), record)
        if tailArrivesLate { #expect(queue.consume(last)) }
        queue.dispatch(request.id, at: readyAt - .milliseconds(1), record)
        #expect(dispatched.isEmpty)

        queue.dispatch(request.id, at: readyAt, record)
        #expect(!queue.append(request))
        queue.dispatch(request.id, at: readyAt + .milliseconds(1), record)
        #expect(dispatched == [prefix + tail])
    }

    @Test(arguments: ["connection_lost", "expired"])
    func knownIncompleteClosureNeverDispatches(_ reason: String) throws {
        let frame = Data(#"{"type":"session.closed","reason":"\#(reason)","usage":{"seconds":1}}"#.utf8)
        guard case .closed(let closed, _)? = try LiveSessionEvent.decode(frame) else {
            Issue.record("Live did not decode the terminal event")
            return
        }
        #expect(closed == (reason == "expired" ? .expired : .connectionLost))

        let queue = VoiceRequestQueue()
        let start = ContinuousClock.now
        let readyAt = start + .milliseconds(600)
        let request = VoiceRequest(id: "interrupted", offsetMs: 4000,
                                   fragments: [LiveTranscriptDelta(text: prefix, startMs: 0, endMs: 2300)],
                                   spokenThrough: [], readyAt: readyAt)
        var dispatched: [String] = []
        let record: (VoiceRequest, String, String) -> Void = { _, text, _ in dispatched.append(text) }

        #expect(queue.append(request))
        queue.dispatch(request.id, at: start + .milliseconds(350), record)
        queue.reset()
        #expect(!queue.append(request))
        queue.dispatch(request.id, at: readyAt, record)
        #expect(dispatched.isEmpty)
    }
}

/// KAR-449 end of speech, from the retained long-speech captures: Live's delegation is a guess that the person stopped.
/// Times are milliseconds after the delegation arrived; offsets are on Live's own clock.
@MainActor
struct EndOfSpeechTests {
    private let prefix = "Type into the fixture the first part of the sentence"
    private let tail = " and retain the ending words of the sentence"
    private let start = ContinuousClock.now
    private func at(_ ms: Int) -> ContinuousClock.Instant { start + .milliseconds(ms) }
    private func quiet(_ ms: Int) -> Duration { .milliseconds(ms) }

    private func request(_ text: String, endMs: Int, offsetMs: Int, id: String = "first") -> VoiceRequest {
        VoiceRequest(id: id, offsetMs: offsetMs, fragments: [LiveTranscriptDelta(text: text, startMs: 0, endMs: endMs)],
                     spokenThrough: [], readyAt: at(600))
    }

    @Test(arguments: [1200, 1999])
    func dictationWithANaturalPauseArrivesWholeOnce(pause: Int) {
        let queue = VoiceRequestQueue()
        var sent: [String] = []
        let send: (VoiceRequest, String, String) -> Void = { _, text, _ in sent.append(text) }
        #expect(queue.append(request(prefix, endMs: 1000, offsetMs: 1200)))
        #expect(queue.dispatch("first", at: at(600), quiet: quiet(800), send) != nil, "Live delegated during the pause")
        let resumed = pause - 800
        #expect(queue.dispatch("first", at: at(resumed - 1), quiet: quiet(pause - 1), send) != nil)
        let more = LiveTranscriptDelta(text: tail, startMs: 1000 + pause, endMs: 1700 + pause)
        #expect(!queue.consume(more, at: at(resumed + 900)), "room speech until Live delegates it")
        #expect(queue.absorb("second", offsetMs: 2000 + pause, fragments: [more], at: at(resumed + 1000)))
        #expect(!queue.append(VoiceRequest(id: "second", offsetMs: 2000 + pause, fragments: [], spokenThrough: [], readyAt: at(resumed + 1600))))
        #expect(queue.dispatch("first", at: at(resumed + 1800), quiet: quiet(1100), send) != nil)
        #expect(sent.isEmpty)
        #expect(queue.dispatch("first", at: at(resumed + 2700), quiet: quiet(2000), send) == nil)
        queue.dispatch("first", at: at(resumed + 2800), quiet: quiet(2100), send)
        #expect(sent == [prefix + tail])
    }

    @Test(arguments: [
        ("Click the blue Save button in the fixture toolbar now", false),
        ("Change the price of Pine in the fixture sheet to sixty nine", false),
        ("The one I want is Bloom 27, not Ruby 53.", false),
        ("Open the fixture spreadsheet and select the second row of the", true),
        ("Open the fixture spreadsheet and select the second row,", true),
        ("Change the price of Pine in the fixture sheet", true),
        ("Type into the fixture the first part of the sentence", true),
        ("Send Alex the fixture notes about the launch tomorrow", true),
        ("Search the fixture wiki for the launch checklist owner", true),
    ])
    func onlyALongRequestStillComposingWaitsOutANaturalPause(_ text: String, holds: Bool) {
        let queue = VoiceRequestQueue()
        var sent: [String] = []
        let send: (VoiceRequest, String, String) -> Void = { _, text, _ in sent.append(text) }
        queue.append(request(text, endMs: 1000, offsetMs: 1200))
        #expect((queue.dispatch("first", at: at(600), quiet: quiet(800), send) != nil) == holds)
        if holds {
            #expect(queue.dispatch("first", at: at(1400), quiet: quiet(1600), send) != nil)
            queue.dispatch("first", at: at(1400), quiet: quiet(2000), send)
        }
        #expect(sent == [text])
    }

    @Test func aCompleteLongCommandStillWaitsForItsOwnLateWords() {
        let queue = VoiceRequestQueue()
        var sent: [String] = []
        let send: (VoiceRequest, String, String) -> Void = { _, text, _ in sent.append(text) }
        queue.append(request("Click the blue Save button in the fixture", endMs: 900, offsetMs: 1200))
        #expect(queue.consume(LiveTranscriptDelta(text: " toolbar now", startMs: 950, endMs: 1150), at: at(500)))
        #expect(queue.dispatch("first", at: at(600), quiet: quiet(100), send) != nil)
        #expect(queue.dispatch("first", at: at(1100), quiet: quiet(500), send) != nil)
        queue.dispatch("first", at: at(1100), quiet: quiet(600), send)
        #expect(sent == ["Click the blue Save button in the fixture toolbar now"])
    }

    @Test func aSpokenCorrectionAfterAPauseStaysInTheSameRequest() {
        let queue = VoiceRequestQueue()
        var sent: [String] = []
        let draft = "Text Alex the fixture meeting moved to five tomorrow"
        let correction = LiveTranscriptDelta(text: ", no, make it six.", startMs: 2600, endMs: 3400)
        queue.append(request(draft, endMs: 1500, offsetMs: 1700))
        queue.dispatch("first", at: at(600), quiet: quiet(900)) { _, text, _ in sent.append(text) }
        #expect(!queue.consume(correction, at: at(1500)))
        #expect(queue.absorb("second", offsetMs: 3600, fragments: [correction], at: at(1700)))
        queue.dispatch("first", at: at(2100), quiet: quiet(1000)) { _, text, _ in sent.append(text) }
        #expect(sent.isEmpty)
        queue.dispatch("first", at: at(3800), quiet: quiet(2000)) { _, text, _ in sent.append(text) }
        #expect(sent == [draft + ", no, make it six."])
    }

    @Test func aTailPastTheCutoffJoinsAShortRequestThatKeptGoing() {
        let queue = VoiceRequestQueue()
        var sent: [String] = []
        queue.append(request("Open the notes", endMs: 600, offsetMs: 700))
        let more = LiveTranscriptDelta(text: " for the fixture launch", startMs: 1000, endMs: 1500)
        #expect(!queue.consume(more, at: at(450)))
        #expect(queue.dispatch("first", at: at(600), quiet: quiet(100)) { _, text, _ in sent.append(text) } != nil, "Live may still delegate it")
        #expect(queue.absorb("second", offsetMs: 1700, fragments: [more], at: at(700)))
        #expect(queue.dispatch("first", at: at(1299), quiet: quiet(650)) { _, text, _ in sent.append(text) } != nil, "its transcript may still trail")
        queue.dispatch("first", at: at(1300), quiet: quiet(650)) { _, text, _ in sent.append(text) }
        #expect(sent == ["Open the notes for the fixture launch"])
    }

    @Test func soundWithoutWordsDelaysAShortCommandByOneTranscriptLagAtMost() {
        let queue = VoiceRequestQueue()
        var sent: [String] = []
        queue.append(request("Open Safari", endMs: 500, offsetMs: 700))
        #expect(queue.dispatch("first", at: at(1199), quiet: .zero) { _, text, _ in sent.append(text) } != nil)
        #expect(queue.dispatch("first", at: at(1200), quiet: .zero) { _, text, _ in sent.append(text) } == nil)
        #expect(sent == ["Open Safari"])
    }

    @Test(arguments: [600, 5000])
    func aShortCommandInAQuietRoomKeepsTodaysTiming(micQuietMs: Int) {
        let queue = VoiceRequestQueue()
        var sent: [String] = []
        queue.append(request("Open Safari", endMs: 500, offsetMs: 700))
        #expect(queue.dispatch("first", at: at(599), quiet: quiet(micQuietMs)) { _, text, _ in sent.append(text) } != nil)
        #expect(queue.dispatch("first", at: at(600), quiet: quiet(micQuietMs)) { _, text, _ in sent.append(text) } == nil)
        #expect(sent == ["Open Safari"])
    }

    @Test func aPauseLongerThanDictationAllowsIsANewRequest() {
        let queue = VoiceRequestQueue()
        var sent: [String] = []
        let send: (VoiceRequest, String, String) -> Void = { _, text, _ in sent.append(text) }
        queue.append(request(prefix, endMs: 1000, offsetMs: 1200))
        queue.dispatch("first", at: at(1400), quiet: quiet(2000), send)
        #expect(sent == [prefix])
        #expect(!queue.consume(LiveTranscriptDelta(text: tail, startMs: 3500, endMs: 4200), at: at(2600)))
        #expect(!queue.absorb("second", offsetMs: 4400, fragments: []))
    }

    @Test func noiseWithoutWordsCannotHoldDictationOpen() {
        let queue = VoiceRequestQueue()
        var sent: [String] = []
        queue.append(request(prefix, endMs: 1000, offsetMs: 1200))
        #expect(queue.dispatch("first", at: at(3199), quiet: .zero) { _, text, _ in sent.append(text) } != nil)
        queue.dispatch("first", at: at(3200), quiet: .zero) { _, text, _ in sent.append(text) }
        #expect(sent == [prefix])
    }

    @Test func stopDuringTheHoldSendsNothingAndKeepsLaterWordsOut() {
        let queue = VoiceRequestQueue()
        var sent: [String] = []
        queue.append(request(prefix, endMs: 1000, offsetMs: 1200))
        #expect(queue.dispatch("first", at: at(600), quiet: quiet(800)) { _, text, _ in sent.append(text) } != nil)
        #expect(queue.cancel("first"))
        #expect(!queue.consume(LiveTranscriptDelta(text: tail, startMs: 2500, endMs: 3200), at: at(1500)))
        #expect(!queue.absorb("second", offsetMs: 3400, fragments: [LiveTranscriptDelta(text: tail, startMs: 2500, endMs: 3200)]))
        queue.dispatch("first", at: at(1600), quiet: quiet(100)) { _, text, _ in sent.append(text) }
        #expect(sent.isEmpty)
    }

    @Test func aLateDuplicateOfTheHeardTailIsDroppedAfterDispatch() {
        let queue = VoiceRequestQueue()
        var sent: [String] = []
        let piece = LiveTranscriptDelta(text: tail, startMs: 2500, endMs: 3200)
        queue.append(request(prefix, endMs: 1000, offsetMs: 1200))
        #expect(queue.absorb("second", offsetMs: 3400, fragments: [piece], at: at(1000)))
        queue.dispatch("first", at: at(4000), quiet: quiet(2000)) { _, text, _ in sent.append(text) }
        #expect(sent == [prefix + tail])
        #expect(queue.consume(piece, at: at(4100)), "already sent, so never a request of its own")
        #expect(!queue.consume(LiveTranscriptDelta(text: "Open Mail", startMs: 6000, endMs: 6400), at: at(5000)))
    }

    @Test func wordsHeardAfterTheDelegationCountWhenTrustingTheSpeech() {
        let queue = VoiceRequestQueue()
        var heard: [LiveTranscriptDelta] = []
        let piece = LiveTranscriptDelta(text: " yes, send it", startMs: 2500, endMs: 3200)
        queue.append(request(prefix, endMs: 1000, offsetMs: 1200))
        #expect(queue.absorb("second", offsetMs: 3400, fragments: [piece], at: at(1000)))
        queue.dispatch("first", at: at(4000), quiet: quiet(2000)) { request, _, _ in heard = request.heard }
        #expect(heard.contains(piece), "Remy's own voice over the continuation must keep the request untrusted")
    }

    @Test func aLateFragmentOfTheRequestStillDelaysItsEnd() {
        let queue = VoiceRequestQueue()
        var sent: [String] = []
        queue.append(request(prefix, endMs: 1000, offsetMs: 1200))
        #expect(queue.consume(LiveTranscriptDelta(text: " still", startMs: 1100, endMs: 1400), at: at(3150)))
        #expect(queue.dispatch("first", at: at(3200), quiet: .zero) { _, text, _ in sent.append(text) } != nil, "its words are still arriving")
        queue.dispatch("first", at: at(5800), quiet: .zero) { _, text, _ in sent.append(text) }
        #expect(sent == [prefix + " still"])
    }

    @Test func anAbsorbedDelegationKeepsTheWordsInTheOrderSaid() {
        let queue = VoiceRequestQueue()
        var sent: [String] = []
        queue.append(request("Type this:", endMs: 800, offsetMs: 1000))
        #expect(queue.absorb("second", offsetMs: 2600, fragments: [LiveTranscriptDelta(text: " second", startMs: 2000, endMs: 2400)], at: at(700)))
        #expect(queue.consume(LiveTranscriptDelta(text: " first", startMs: 1500, endMs: 1900), at: at(800)), "a late fragment of the joined delegation")
        queue.dispatch("first", at: at(4000), quiet: quiet(2000)) { _, text, _ in sent.append(text) }
        #expect(sent == ["Type this: first second"])
    }

    @Test func aRequestStillBeingSaidKeepsTheSessionOpen() {
        let queue = VoiceRequestQueue()
        queue.append(request(prefix, endMs: 1000, offsetMs: 1200))
        #expect(queue.absorb("second", offsetMs: 3400, fragments: [LiveTranscriptDelta(text: tail, startMs: 2500, endMs: 3200)], at: at(20000)))
        #expect(queue.dispatch("first", at: at(20100), quiet: .zero) { _, _, _ in } != nil)
        #expect(queue.waiting, "idle close must not drop dictation that is still arriving")
        queue.dispatch("first", at: at(30600), quiet: .zero) { _, _, _ in }
        #expect(!queue.waiting)
    }

    /// A TV keeps talking after "Open Safari": its words are never the request's, and they hold it \(EndOfSpeech.commandHold) at most.
    @Test func roomSpeechAfterAShortCommandNeverJoinsItOrHoldsItLong() {
        let queue = VoiceRequestQueue()
        var sent: [(String, String, Int)] = []
        queue.append(request("Open Safari", endMs: 500, offsetMs: 700))
        for ms in stride(from: 0, to: 30_000, by: 100) {
            if ms % 400 == 300 {
                let start = 1000 + ms / 400 * 400
                #expect(!queue.consume(LiveTranscriptDelta(text: " and in other news the market fell", startMs: start, endMs: start + 350), at: at(ms)))
            }
            queue.dispatch("first", at: at(ms), quiet: .zero) { _, text, aside in sent.append((text, aside, ms)) }
        }
        #expect(sent.map(\.0) == ["Open Safari"])
        #expect(sent.first.map { $0.2 <= 2100 } == true, "\(sent.map(\.2))")
    }

    @Test func someoneAnsweringAfterTheRequestIsNotPartOfIt() {
        let queue = VoiceRequestQueue()
        var sent: [String] = []
        queue.append(request("Open Safari", endMs: 500, offsetMs: 700))
        #expect(!queue.consume(LiveTranscriptDelta(text: " did you text mom about dinner", startMs: 1200, endMs: 2400), at: at(1000)))
        #expect(queue.dispatch("first", at: at(1500), quiet: quiet(100)) { _, text, _ in sent.append(text) } != nil)
        queue.dispatch("first", at: at(2100), quiet: .zero) { _, text, _ in sent.append(text) }
        #expect(sent == ["Open Safari"])
    }

    private func navigation(_ queue: VoiceRequestQueue) -> VoiceRequest {
        var request = VoiceRequest(id: "first", offsetMs: 1030, fragments: [LiveTranscriptDelta(text: "Switch to Boards", startMs: 0, endMs: 650),
                                                                         LiveTranscriptDelta(text: " and select", startMs: 650, endMs: 1030)],
                                   spokenThrough: [], readyAt: at(600))
        request.screenCommand = true
        queue.append(request)
        return request
    }

    private func spoken(_ text: String, from startMs: Int, through endMs: Int, words: Bool) -> [LiveTranscriptDelta] {
        let parts = words ? text.matches(of: #/\s*\S+/#).map { String($0.output) } : [text]
        let each = (endMs - startMs) / parts.count
        return parts.enumerated().map { LiveTranscriptDelta(text: $1, startMs: startMs + $0 * each, endMs: startMs + ($0 + 1) * each) }
    }

    /// Live delegated "Switch to Boards and select" early and never again: the words that went straight on from it are its
    /// object, chunked or word by word, sent once after a short command's pause.
    @Test(arguments: [false, true])
    func anEarlyDelegatedNavigationTakesTheTargetSaidStraightAfterIt(words: Bool) {
        let queue = VoiceRequestQueue()
        _ = navigation(queue)
        var sent: [(String, Bool)] = []
        let record: (VoiceRequest, String, String) -> Void = { request, text, _ in sent.append((text, request.incompleteNavigation)) }
        for (offset, delta) in (spoken(" the blue shape", from: 1030, through: 1590, words: words)
                                + spoken(" in the second row.", from: 1590, through: 2410, words: words)).enumerated() {
            let owned = Addressed.belongs(delta, to: 1030)
            #expect(queue.consume(delta, at: at(delta.endMs + 120)) == owned, "\(delta.text) stays room speech until sent")
            #expect(queue.dispatch("first", at: at(delta.endMs + 121 + offset), quiet: quiet(60), record) != nil)
        }
        #expect(queue.dispatch("first", at: at(2700), quiet: quiet(250), record) != nil, "still within a short command's pause")
        queue.dispatch("first", at: at(3200), quiet: quiet(700), record)
        #expect(sent.map(\.0) == ["Switch to Boards and select the blue shape in the second row."])
        #expect(sent.first?.1 == false)
        #expect(queue.adoptedThrough == 2410)
    }

    @Test(arguments: [
        (" actually no, switch to Notebook and select the blue one.", [Int]()), (" the blue one. What time is it?", []),
        (" the blue one and delete it.", []), (" the blue one, hey Remy", []), (" the blue one?", []), (" the blue one.", [1200]),
        (" \"the blue one\" into the note.", []), (" the blue one, uh, no wait", []),
    ])
    func wordsThatAreNotJustTheTargetLeaveTheNavigationAsking(_ tail: String, liveSpoke: [Int]) {
        for words in [false, true] {
            let queue = VoiceRequestQueue()
            _ = navigation(queue)
            var sent: [(String, Bool)] = []
            for delta in spoken(tail, from: 1400, through: 2600, words: words) {
                #expect(!queue.consume(delta, at: at(delta.endMs + 100), liveSpoke: liveSpoke), "\(delta.text)")
            }
            queue.dispatch("first", at: at(12_000), quiet: quiet(5000)) { request, text, _ in sent.append((text, request.incompleteNavigation)) }
            #expect(sent.map(\.0) == ["Switch to Boards and select"], "\(tail)")
            #expect(sent.first?.1 == true, "\(tail)")
            #expect(queue.adoptedThrough == nil)
        }
    }

    @Test func aTargetAfterTooLongAPauseIsNotTaken() {
        let queue = VoiceRequestQueue()
        _ = navigation(queue)
        var sent: [String] = []
        #expect(!queue.consume(LiveTranscriptDelta(text: " the blue one.", startMs: 1700, endMs: 2200), at: at(2300)))
        queue.dispatch("first", at: at(12_000), quiet: quiet(5000)) { _, text, _ in sent.append(text) }
        #expect(sent == ["Switch to Boards and select"])
    }

    @Test func liveDelegatingTheTargetAgainSendsItOnceWithItsWordsInOrder() {
        let queue = VoiceRequestQueue()
        _ = navigation(queue)
        var sent: [String] = []
        let first = LiveTranscriptDelta(text: " the blue shape", startMs: 1400, endMs: 1900)
        let second = LiveTranscriptDelta(text: " in the second row.", startMs: 1900, endMs: 2600)
        #expect(!queue.consume(first, at: at(2000)))
        #expect(!queue.consume(second, at: at(2700)))
        #expect(queue.absorb("again", offsetMs: 2600, fragments: [first, second], at: at(2750)))
        queue.dispatch("first", at: at(4000), quiet: quiet(1200)) { _, text, _ in sent.append(text) }
        #expect(sent == ["Switch to Boards and select the blue shape in the second row."])
        #expect(queue.adoptedThrough == nil, "Live delegated those words itself")
    }

    @Test func aDelegationAfterALongerPauseOrLiveSpeakingIsANewRequest() {
        let queue = VoiceRequestQueue()
        var sent: [String] = []
        queue.append(request(prefix, endMs: 1000, offsetMs: 1200))
        let late = LiveTranscriptDelta(text: " Open Mail", startMs: 3100, endMs: 3500)
        #expect(!queue.absorb("second", offsetMs: 3700, fragments: [late]), "2.1 s after its last word")
        let answered = LiveTranscriptDelta(text: " Open Mail", startMs: 1800, endMs: 2200)
        #expect(!queue.absorb("third", offsetMs: 2400, fragments: [answered], liveSpoke: [1500]), "Live spoke in between")
        #expect(!queue.absorb("fourth", offsetMs: 2400, fragments: [LiveTranscriptDelta(text: " hey Remy, open Mail", startMs: 1800, endMs: 2200)]))
        #expect(queue.append(VoiceRequest(id: "second", offsetMs: 3700, fragments: [late], spokenThrough: [], readyAt: at(2900))))
        queue.dispatch("first", at: at(2300), quiet: .zero) { _, text, _ in sent.append(text) }
        #expect(sent == [prefix], "a new request ends the one before it")
    }

    /// Live can delegate before the transcript of what it delegated arrives: those words are judged when they're in.
    @Test(arguments: [
        (" and retain the ending words", 2500, [Int](), ["Type into the fixture the first part of the sentence and retain the ending words"]),
        (" Hey Remy, what's the weather", 2500, [], ["Type into the fixture the first part of the sentence", "what's the weather"]),
        (" Open Mail", 3100, [], ["Type into the fixture the first part of the sentence", "Open Mail"]),
        (" Open Mail", 1800, [1500], ["Type into the fixture the first part of the sentence", "Open Mail"]),
    ])
    func aDelegationAheadOfItsWordsIsJudgedWhenTheyArrive(words: String, startMs: Int, liveSpoke: [Int], expected: [String]) {
        let queue = VoiceRequestQueue()
        var sent: [String] = []
        queue.append(request(prefix, endMs: 1000, offsetMs: 1200))
        #expect(queue.absorb("second", offsetMs: 3700, fragments: [], liveSpoke: liveSpoke, at: at(700)))
        #expect(queue.consume(LiveTranscriptDelta(text: words, startMs: startMs, endMs: startMs + 400), at: at(900)))
        queue.dispatch("first", at: at(4000), quiet: quiet(2000)) { _, text, _ in sent.append(text) }
        #expect(sent == expected)
        #expect(queue.consume(LiveTranscriptDelta(text: " late", startMs: startMs + 400, endMs: startMs + 600), at: at(4100)), "a late fragment of a sent delegation")
    }

    /// A short command waits for the words of a delegation it took in, whether they join it or go out on their own.
    @Test(arguments: [
        ([Int](), ["Open Safari and open a new tab"]),
        ([1050], ["Open Safari", "Open Mail and open a new tab"]),
    ])
    func aShortCommandWaitsForTheWordsOfADelegationItTookIn(liveSpoke: [Int], expected: [String]) {
        let queue = VoiceRequestQueue()
        var sent: [String] = []
        queue.append(request("Open Safari", endMs: 500, offsetMs: 700))
        #expect(queue.absorb("second", offsetMs: 2500, fragments: [], liveSpoke: liveSpoke, at: at(1000)))
        if !liveSpoke.isEmpty { #expect(queue.consume(LiveTranscriptDelta(text: " Open Mail", startMs: 1100, endMs: 1500), at: at(1100))) }
        #expect(queue.dispatch("first", at: at(1200), quiet: .zero) { _, text, _ in sent.append(text) } != nil, "its words may still trail")
        #expect(queue.consume(LiveTranscriptDelta(text: " and open a new tab", startMs: 1600, endMs: 2300), at: at(1400)))
        queue.dispatch("first", at: at(2000), quiet: quiet(600)) { _, text, _ in sent.append(text) }
        #expect(sent == expected)
    }
}
