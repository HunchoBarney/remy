import Foundation

/// Speech the microphone feeding Live heard, as runs on the systemUptime clock: the same clock the Mac's own
/// playout of a question is timed on, so the two can be ordered without Live's clock or transcript arrival.
struct SpeechTimeline: Equatable, Sendable {
    /// Speech this close together is one run; a run that ended this recently still covers the moment after it.
    static let joinGap: TimeInterval = 0.25
    static let kept = 64
    private(set) var runs: [ClosedRange<TimeInterval>] = []

    mutating func heard(from start: TimeInterval, to end: TimeInterval) {
        guard end >= start else { return }
        if let last = runs.last, start - last.upperBound <= Self.joinGap {
            runs[runs.count - 1] = last.lowerBound...max(last.upperBound, end)
        } else {
            runs.append(start...end)
            if runs.count > Self.kept { runs.removeFirst(runs.count - Self.kept) }
        }
    }

    /// No speech at `moment`, including the tail of a run that only just ended.
    func quiet(at moment: TimeInterval) -> Bool { silent(from: moment, through: moment) }

    /// No speech at any moment from `start` through `end`.
    func silent(from start: TimeInterval, through end: TimeInterval) -> Bool {
        !runs.contains { $0.lowerBound <= end && start <= $0.upperBound + Self.joinGap }
    }

    /// When speech first began after `moment`.
    func onset(after moment: TimeInterval) -> TimeInterval? {
        runs.first { $0.lowerBound > moment }?.lowerBound
    }
}

/// The Mac's own playout of one question (KAR-449), on the systemUptime clock `SpeechTimeline` uses, in one voice
/// session. A spoken answer is bound to the question that finished playing only when `answered(by:)` holds; the
/// clarification reply and the Messages spoken approval both use it.
struct QuestionPlayout: Equatable, Sendable {
    let session: UUID
    let began: TimeInterval
    let at: TimeInterval

    /// No speech while the question played, and speech began after it finished: the person heard all of it before
    /// answering. Talking over it, or no speech since, is not an answer.
    func answered(by heard: SpeechTimeline) -> Bool {
        began <= at && heard.silent(from: began, through: at) && heard.onset(after: at) != nil
    }
}
