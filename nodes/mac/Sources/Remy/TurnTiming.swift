import Foundation

/// One spoken turn, from the person's words to Remy's answer, written as one
/// `turn` row in requests.jsonl. Moments are `ProcessInfo.systemUptime`
/// seconds; `speechEndMs` and `firstAudioMs` are on Live's audio clock
/// (milliseconds from the session's start), so their gap is free of
/// transcript and network delay.
struct TurnTiming {
    /// The wake phrase ended, the checker confirmed it, and whether the
    /// session was already prewarmed. Only a session's first turn has one.
    var wake: (phraseEnded: TimeInterval, confirmed: TimeInterval, warm: Bool)?
    /// session.started arrived and the relay began playing the capture in.
    var listening: TimeInterval?
    /// The end of the person's last words before Remy's first.
    var speechEndMs: Int?
    /// The start of Remy's first words this turn.
    var firstAudioMs: Int?
    var delegation: String?
    var delegated: TimeInterval?
    /// The first request for the delegation went to the brain.
    var requested: TimeInterval?
    /// The brain's reply arrived.
    var replied: TimeInterval?
    /// Remy began saying the reply.
    var replySpoken: TimeInterval?
    /// One entry per brain model call: input, cached, cache_write, output and ms.
    var brain: [[String: Int]] = []
    /// The Mac heard the request out and chose to run it or open Live.
    var macDecided: TimeInterval?
    /// It ran on the Mac with no session: when the person stopped speaking, and when it was done.
    var ranOnMac: (speechEnded: TimeInterval, done: TimeInterval)?

    /// Speech that got no answer is the room, not a turn.
    var row: [String: Any]? {
        guard firstAudioMs != nil || delegated != nil || ranOnMac != nil else { return nil }
        var row: [String: Any] = [:]
        func ms(_ from: TimeInterval?, _ to: TimeInterval?) -> Int? {
            guard let from, let to else { return nil }
            return Int(((to - from) * 1000).rounded())
        }
        if let wake {
            row["warm"] = wake.warm
            row["wake_confirm_ms"] = ms(wake.phraseEnded, wake.confirmed)
            if let span = ms(wake.phraseEnded, listening) { row["wake_session_ms"] = span }
        }
        if let span = ms(wake?.confirmed, macDecided) { row["mac_hear_ms"] = span }
        if let ranOnMac {
            row["on_mac"] = true
            if let span = ms(ranOnMac.speechEnded, ranOnMac.done) { row["speech_done_ms"] = span }
            if let span = ms(macDecided, ranOnMac.done) { row["mac_run_ms"] = span }
        }
        if let speechEndMs, let firstAudioMs { row["speech_audio_ms"] = firstAudioMs - speechEndMs }
        if let delegation { row["request"] = delegation }
        if let span = ms(delegated, requested) { row["delegation_request_ms"] = span }
        if let span = ms(delegated, replied) { row["delegation_reply_ms"] = span }
        if let span = ms(replied, replySpoken) { row["reply_speech_ms"] = span }
        if !brain.isEmpty {
            row["brain_calls"] = brain
            for key in ["input", "cached", "cache_write", "output"] { row["\(key)_tokens"] = brain.reduce(0) { $0 + ($1[key] ?? 0) } }
        }
        return row.isEmpty ? nil : row
    }
}

/// Follows a Live session's events into turns. Each call returns the row of
/// a turn it just finished, if any: a turn ends when the person speaks again
/// after Remy answered it, at its next delegation, or when the session ends.
struct TurnLog {
    private(set) var turn = TurnTiming()

    /// The checker confirmed "Hey Remy": a new session's first turn begins.
    mutating func woke(phraseEnded: TimeInterval, at now: TimeInterval, warm: Bool) -> [String: Any]? {
        let done = end()
        turn.wake = (phraseEnded, now, warm)
        return done
    }

    mutating func listening(at now: TimeInterval) {
        if turn.wake != nil, turn.listening == nil { turn.listening = now }
    }

    /// Live's input transcript can arrive after Remy's first words, so the
    /// audio clock decides: only speech that starts after Remy began answering
    /// is the person speaking again.
    mutating func heard(_ delta: LiveTranscriptDelta) -> [String: Any]? {
        let waiting = turn.delegated != nil && turn.replied == nil
        let again = turn.firstAudioMs.map { delta.startMs >= $0 } ?? false
        let done = again && !waiting ? end() : nil
        if turn.firstAudioMs.map({ delta.endMs <= $0 }) ?? true { turn.speechEndMs = max(turn.speechEndMs ?? 0, delta.endMs) }
        return done
    }

    mutating func spoke(_ delta: LiveTranscriptDelta, at now: TimeInterval) {
        if turn.firstAudioMs == nil { turn.firstAudioMs = delta.startMs }
        if turn.replied != nil, turn.replySpoken == nil { turn.replySpoken = now }
    }

    mutating func delegated(_ id: String, at now: TimeInterval) -> [String: Any]? {
        let done = turn.delegated != nil ? end() : nil
        turn.delegation = id
        turn.delegated = now
        return done
    }

    mutating func requested(_ id: String, at now: TimeInterval) {
        if turn.delegation == id, turn.requested == nil { turn.requested = now }
    }

    mutating func replied(_ id: String, brain: [[String: Int]], at now: TimeInterval) {
        guard turn.delegation == id, turn.replied == nil else { return }
        turn.replied = now
        turn.brain = brain
    }

    mutating func decidedOnMac(at now: TimeInterval) {
        if turn.wake != nil { turn.macDecided = now }
    }

    /// The request ran on the Mac with no session: its turn is over.
    mutating func ranOnMac(_ id: String, speechEnded: TimeInterval, at now: TimeInterval) -> [String: Any]? {
        turn.delegation = id
        turn.ranOnMac = (speechEnded, now)
        return end()
    }

    mutating func end() -> [String: Any]? {
        defer { turn = TurnTiming() }
        return turn.row
    }
}
