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
