import Foundation
import Testing
@testable import Remy

/// KAR-479: what a spoken yes must show before it can send a text, on the microphone's clock. The request that drafted
/// the text reached the Mac at 1 and Live said “On it.” at 1.2; the question played from 3 to 6. A plain yes is said from
/// 6.4 to 6.8, its words start arriving at 7 and are all in by 7.1.
struct MessagesApprovalTests {
    private let playout = QuestionPlayout(session: UUID(), began: 3, at: 6)

    private func heard(_ runs: [ClosedRange<TimeInterval>]) -> SpeechTimeline {
        var timeline = SpeechTimeline()
        for run in runs { timeline.heard(from: run.lowerBound, to: run.upperBound) }
        return timeline
    }

    private func approves(arrived: TimeInterval? = 7, settled: TimeInterval? = 7.1, fence: TimeInterval? = 1,
                          remySaid: [TimeInterval] = [1.2, 2.9], asked: [TimeInterval] = [2.9],
                          heard runs: [ClosedRange<TimeInterval>] = [0...0.6, 6.4...6.8]) -> Bool {
        playout.approved(arrived: arrived, settled: settled, fence: fence, remySaid: remySaid, asked: asked, heard: heard(runs))
    }

    @Test func aPlainYesAfterTheQuestionApproves() {
        #expect(approves())
        #expect(approves(arrived: 6.9, settled: 8.2, heard: [0...0.6, 6.4...6.7, 7.4...7.8]), "“Yes… go ahead”")
    }

    /// Subagent 4: Live's “On it.” to the yes itself lands after the yes began, and doesn't undo it.
    @Test func remysOnItToTheYesStillApproves() {
        #expect(approves(remySaid: [1.2, 2.9, 6.9, 7.05]))
    }

    /// JARA-116's case: “yes” said before the question began reaches the Mac late, behind unrelated speech after it.
    @Test func aYesSaidBeforeTheQuestionArrivingLateSendsNothing() {
        #expect(!approves(arrived: 7.5, settled: 7.6, heard: [0...0.6, 1.8...2.1, 6.4...6.8]))
    }

    /// JARA-1's condition (a): the reply is longer than a yes, so a late yes isn't its words.
    @Test func aLongReplyWithALateYesTranscriptSendsNothing() {
        #expect(!approves(arrived: 8.6, settled: 8.7, heard: [0...0.6, 6.4...8.4]))
    }

    /// JARA-1's condition (b): the yes's words were all in before any reply ended, or long after it.
    @Test func aYesTranscriptNotJustAfterTheReplySendsNothing() {
        #expect(!approves(arrived: 6.7, settled: 6.75), "in before the reply ended")
        #expect(!approves(arrived: 10.5, settled: 10.6), "too long after it")
    }

    @Test func aYesWhoseWordsArrivedBeforeTheQuestionEndedSendsNothing() {
        #expect(!approves(arrived: 5.9))
    }

    @Test func speechOverTheQuestionOrNoneAfterItSendsNothing() {
        #expect(!approves(heard: [0...0.6, 4...4.3, 6.4...6.8]))
        #expect(!approves(heard: [0...0.6]))
    }

    /// Subagent 4's case: Live asks something else after the question, and the yes answers that, also after a cough.
    @Test func aYesAfterRemySaidSomethingElseSendsNothing() {
        #expect(!approves(remySaid: [1.2, 6.2]))
        #expect(!approves(remySaid: [1.2, 2.9, 3]), "a line begun with it")
        #expect(!approves(arrived: 8.2, settled: 8.6, remySaid: [1.2, 2.9, 6.6], heard: [0...0.6, 6.2...6.3, 7.8...8.1]),
                "a cough, Remy's other line, then a yes")
        #expect(!approves(arrived: 8.2, settled: 8.5, remySaid: [1.2, 2.9, 6.6], heard: [0...0.6, 6.2...6.3, 7.8...8.8]),
                "JARA-116: a reply still going when the words were in doesn't fall back to the cough")
    }

    /// JARA-116 at 41ca2049 and JARA-310-B: a newer question the Mac says retires this one, whenever it began.
    @Test func aNewerQuestionFromTheMacRetiresIt() {
        #expect(!approves(asked: [2.9, 6.6]))
        #expect(!approves(arrived: 8.2, settled: 8.6, asked: [2.9, 6.5], heard: [0...0.6, 6.2...6.3, 7.8...8.1]))
    }

    @Test func withoutAFenceOrAnArrivalNothingCounts() {
        #expect(!approves(arrived: nil))
        #expect(!approves(settled: nil))
        #expect(!approves(fence: nil))
        #expect(!approves(fence: 4), "a fence after the question began")
    }
}
