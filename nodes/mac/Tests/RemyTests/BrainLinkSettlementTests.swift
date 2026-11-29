import os
import Testing
@testable import Remy

@MainActor
struct BrainLinkSettlementTests {
    @Test func pauseSendsStopBeforeClosingTheSocket() throws {
        let closed = OSAllocatedUnfairLock(initialState: 0)
        var sent: String?
        var complete: (@Sendable (Error?) -> Void)?
        BrainLink.closeAfterStop(send: { frame, done in
            sent = frame
            complete = done
        }, close: { closed.withLock { $0 += 1 } })

        #expect(sent == #"{"type":"stop"}"#)
        #expect(closed.withLock { $0 } == 0)
        let finish = try #require(complete)
        finish(nil)
        #expect(closed.withLock { $0 } == 1)
    }

    @Test func pauseClosesEvenIfTheStopSendNeverCompletes() async {
        let (closes, closed) = AsyncStream<Bool>.makeStream()
        BrainLink.closeAfterStop(send: { _, _ in }, close: {
            closed.yield(true)
            closed.finish()
        }, grace: .zero)

        var events = closes.makeAsyncIterator()
        #expect(await events.next() == true)
    }

    @Test func pauseSettlesUnansweredRequestsOnceWithoutServerHistory() {
        let link = BrainLink(tools: NodeTools())
        var events: [String] = []
        link.onReplyWithoutHistory = { events.append("local:\($0)") }
        link.onReply = { id, message, state, _, _, _ in
            events.append("\(id):\(state):\(message)")
        }

        link.recordRequest("pending")
        link.stop(pausing: true)
        link.stop(pausing: true)

        #expect(events == ["local:pending", "pending:error:Remy paused before this request finished."])
        #expect(!link.connected)
    }

    @Test func aServerEndedRequestIsNotSettledAgainOnDisconnect() {
        let link = BrainLink(tools: NodeTools())
        var ended: [String] = []
        var replies: [String] = []
        link.onRunEnded = { ended.append($0) }
        link.onReply = { id, _, _, _, _, _ in replies.append(id) }

        link.recordRequest("replaced")
        link.handle(.object(["type": .string("ended"), "id": .string("replaced")]))
        link.stop()

        #expect(ended == ["replaced"])
        #expect(replies.isEmpty)
    }

    @Test func pauseSettlesAStopThatTheServerHasNotAnswered() {
        let link = BrainLink(tools: NodeTools())
        var replies: [String] = []
        link.onReply = { id, _, _, _, _, _ in replies.append(id) }

        link.recordRequest("still-stopping")
        link.stopRun("still-stopping")
        #expect(replies.isEmpty)
        link.stop(pausing: true)

        #expect(replies == ["still-stopping"])
    }
}
