import Foundation

extension QuestionPlayout {
    /// The longest reply, in voiced seconds, that can be a yes, and how soon after it ends its words must reach the Mac.
    static let longestYes: TimeInterval = 1.5
    static let yesSettles: TimeInterval = 3

    /// Whether a spoken request approves the Messages question that finished playing here (KAR-479), on the
    /// microphone's clock. The microphone heard nothing from `fence`, when the request that drafted the text was
    /// delegated, until the question finished, then speech. The request's words first reached the Mac (`arrived`) after
    /// the question finished, and all of them (`settled`) within `yesSettles` after the reply ended. The reply is the last
    /// speech begun before they were all in; it must have ended by then and be at most `longestYes`, so the word is that
    /// reply's. Remy began no other line (`remySaid`) from the question's start until the reply began, so its own “On it.”
    /// to the yes comes after; and the Mac asked no other question (`asked`) once this one began, however late. A yes said
    /// before the question can reach the Mac late, and a yes can answer something Remy said after the question: both
    /// become “didn’t send”, never a send. Without a fence or an arrival nothing counts.
    func approved(arrived: TimeInterval?, settled: TimeInterval?, fence: TimeInterval?, remySaid: [TimeInterval],
                  asked: [TimeInterval], heard: SpeechTimeline) -> Bool {
        guard let arrived, let settled, let fence, fence <= began, arrived > at, heard.silent(from: fence, through: at),
              answered(by: heard), !asked.contains(where: { $0 >= began }),
              let reply = heard.runs.last(where: { $0.lowerBound > at && $0.lowerBound < settled }) else { return false }
        guard reply.upperBound < settled, reply.upperBound - reply.lowerBound <= Self.longestYes,
              settled - reply.upperBound <= Self.yesSettles else { return false }
        return !remySaid.contains { $0 >= began && $0 < reply.lowerBound }
    }
}
