import Testing
@testable import Remy

@MainActor
struct BrainLinkSettlementTests {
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
}
