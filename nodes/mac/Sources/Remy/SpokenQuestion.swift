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

    func requestStart(capture: TimeInterval?, firstOffsetMs: Int, startMs: Int, padding: TimeInterval, arrived: TimeInterval) -> TimeInterval? {
        guard let capture, firstOffsetMs >= 0, startMs >= firstOffsetMs, capture <= arrived else { return nil }
        let earliest = capture + max(0, Double(startMs - firstOffsetMs) / 1000 - padding)
        if earliest == capture { return capture }
        guard earliest <= arrived, runs.count < Self.kept || runs[0].lowerBound <= earliest,
              let speech = runs.first(where: { $0.upperBound >= earliest && $0.lowerBound <= arrived }) else { return nil }
        return min(earliest, speech.lowerBound)
    }
}

struct SpokenConfirmations {
    static let capability = "voice.confirmation.v1"
    struct Capture: Equatable {
        let id: String
        let began: TimeInterval
    }
    private var questions: [String: (expires: TimeInterval, remote: Bool)] = [:]
    private var changed: TimeInterval = 0

    mutating func receive(_ frame: JSONValue, at now: TimeInterval) {
        guard let id = frame["id"]?.string, !id.isEmpty else { return }
        if frame["type"]?.string == "confirm.cleared" {
            if questions.removeValue(forKey: id) != nil { changed = now }
            return
        }
        guard let milliseconds = frame["expires_at"]?.integer, frame["prompt"]?.string?.isEmpty == false else { return }
        let remaining = Date(timeIntervalSince1970: Double(milliseconds) / 1000).timeIntervalSinceNow
        questions = questions.filter { $0.value.expires > now }
        questions[id] = (now + remaining, frame["remote"]?.bool == true)
        changed = now
    }

    func capture(began: TimeInterval?, now: TimeInterval) -> Capture? {
        guard let began, changed < began, began <= now else { return nil }
        let live = questions.filter { $0.value.expires > began }
        guard live.count == 1, let only = live.first, !only.value.remote, only.value.expires > now else { return nil }
        return Capture(id: only.key, began: began)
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
