import Foundation
import Testing
@testable import Remy

/// KAR-479: what a spoken yes must show before it can send a text, on the microphone's clock. The request that drafted
/// the text reached the Mac at 1; the question played from 3 to 6.
struct MessagesApprovalTests {
    private let playout = QuestionPlayout(session: UUID(), began: 3, at: 6)

    private func heard(_ runs: [ClosedRange<TimeInterval>]) -> SpeechTimeline {
        var timeline = SpeechTimeline()
        for run in runs { timeline.heard(from: run.lowerBound, to: run.upperBound) }
        return timeline
    }

    @Test func aYesSaidAfterTheQuestionApproves() {
        #expect(playout.approved(arrived: 6.9, fence: 1, remySaid: 2.5, heard: heard([0...0.6, 6.4...6.7])))
    }

    /// JARA-116's case: “yes” said before the question began reaches the Mac late, behind unrelated speech after it.
    @Test func aYesSaidBeforeTheQuestionArrivingLateSendsNothing() {
        #expect(!playout.approved(arrived: 7.5, fence: 1, remySaid: 2.5, heard: heard([0...0.6, 1.8...2.1, 6.4...7.2])))
    }

    @Test func aYesWhoseWordsArrivedBeforeTheQuestionEndedSendsNothing() {
        #expect(!playout.approved(arrived: 5.9, fence: 1, remySaid: 2.5, heard: heard([0...0.6, 6.4...6.7])))
    }

    @Test func speechOverTheQuestionOrNoneAfterItSendsNothing() {
        #expect(!playout.approved(arrived: 6.9, fence: 1, remySaid: 2.5, heard: heard([0...0.6, 4...4.3, 6.4...6.7])))
        #expect(!playout.approved(arrived: 6.9, fence: 1, remySaid: 2.5, heard: heard([0...0.6])))
    }

    /// Subagent 4's case: Live asks something else after the question, and the yes answers that. JARA-310-B: so does
    /// a newer question the Mac says, even once the text's question finished.
    @Test func aYesAfterRemySaidSomethingElseSendsNothing() {
        #expect(!playout.approved(arrived: 9, fence: 1, remySaid: 7, heard: heard([0...0.6, 8...8.3])))
        #expect(!playout.approved(arrived: 9, fence: 1, remySaid: 6.2, heard: heard([0...0.6, 8...8.3])))
        #expect(!playout.approved(arrived: 6.9, fence: 1, remySaid: 3, heard: heard([0...0.6, 6.4...6.7])), "a line begun with it")
    }

    @Test func withoutAFenceOrAnArrivalNothingCounts() {
        let timeline = heard([0...0.6, 6.4...6.7])
        #expect(!playout.approved(arrived: nil, fence: 1, remySaid: nil, heard: timeline))
        #expect(!playout.approved(arrived: 6.9, fence: nil, remySaid: nil, heard: timeline))
        #expect(!playout.approved(arrived: 6.9, fence: 4, remySaid: nil, heard: timeline), "a fence after the question began")
    }
}
