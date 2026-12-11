import Foundation

extension QuestionPlayout {
    /// Whether a spoken request approves the Messages question that finished playing here (KAR-479), on the
    /// microphone's clock. Its words first reached the Mac (`arrived`) after the question finished. The microphone heard
    /// nothing from `fence`, when the request that drafted the text was delegated, until the question finished, and
    /// speech began after it. Remy said nothing else once the question began (`remySaid`, its last line). A yes said before
    /// the question can reach the Mac late, behind later speech, and a yes can answer something Remy said after the
    /// question: both become “didn’t send”, never a send. Without a fence or an arrival nothing counts.
    func approved(arrived: TimeInterval?, fence: TimeInterval?, remySaid: TimeInterval?, heard: SpeechTimeline) -> Bool {
        guard let arrived, let fence, fence <= began, arrived > at else { return false }
        if let remySaid, remySaid >= began { return false }
        return heard.silent(from: fence, through: at) && answered(by: heard)
    }
}
