import Foundation

struct BrainCallTiming {
    static let tokenKeys = ["input", "cached", "cache_write", "output"]
    let counts: [String: Int]
    let tier: String?

    init?(wire: JSONValue) {
        guard let fields = wire.object else { return nil }
        let counts = fields.filter { $0.key == "ms" || Self.tokenKeys.contains($0.key) }
            .compactMapValues { value in value.integer.flatMap { $0 >= 0 ? $0 : nil } }
        guard !counts.isEmpty else { return nil }
        self.counts = counts
        tier = fields["tier"]?.string
    }

    var row: [String: Any] {
        var row: [String: Any] = counts.mapValues { $0 as Any }
        row["tier"] = tier
        if let input = counts["input"], input > 0, let cached = counts["cached"] {
            row["cache_miss"] = cached == 0
        }
        return row
    }
}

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
    var delegation: LiveDelegation?
    var delegated: TimeInterval?
    /// When the person's words ended, by the relay's own speech detector, as
    /// the delegation arrived: the start of the 3 s and 5 s targets (KAR-353).
    var speechEnded: TimeInterval?
    /// The first request for the delegation went to the brain.
    var requested: TimeInterval?
    /// The brain's reply arrived.
    var replied: TimeInterval?
    /// Remy began saying the reply.
    var replySpoken: TimeInterval?
    var brain: [BrainCallTiming] = []
    var overlap = false
    var cancelled = false
    var quiet = false
    /// The Mac heard the request out and chose to run it or open Live.
    var macDecided: TimeInterval?
    /// It ran on the Mac with no session: when the person stopped speaking, and when it was done.
    var ranOnMac: (id: String, speechEnded: TimeInterval, done: TimeInterval)?

    /// Speech that got no answer is the room, not a turn.
    var row: [String: Any]? {
        guard firstAudioMs != nil || delegated != nil || ranOnMac != nil else { return nil }
        var row: [String: Any] = [:]
        var spans: [String: Int] = [:]
        func ms(_ from: TimeInterval?, _ to: TimeInterval?) -> Int? {
            guard let from, let to, to >= from else { return nil }
            return Int(exactly: ((to - from) * 1000).rounded())
        }
        if let wake {
            row["warm"] = wake.warm
            spans["wake_confirm_ms"] = ms(wake.phraseEnded, wake.confirmed)
            spans["wake_session_ms"] = ms(wake.phraseEnded, listening)
        }
        spans["mac_hear_ms"] = ms(wake?.confirmed, macDecided)
        if let ranOnMac {
            row["on_mac"] = true
            spans["speech_done_ms"] = ms(ranOnMac.speechEnded, ranOnMac.done)
            spans["mac_run_ms"] = ms(macDecided, ranOnMac.done)
        }
        row["request"] = delegation?.id ?? ranOnMac?.id
        spans["delegation_request_ms"] = ms(delegated, requested)
        spans["delegation_reply_ms"] = ms(delegated, replied)
        spans["speech_delegation_ms"] = ms(speechEnded, delegated)
        spans["speech_reply_ms"] = ms(speechEnded, replied)
        spans["speech_answer_ms"] = ms(speechEnded, replySpoken)
        if overlap { row["overlap"] = true }
        if cancelled { row["cancelled"] = true }
        if overlap || cancelled {
            if !spans.isEmpty { row["non_sample_timing"] = spans }
        } else {
            for (key, span) in spans { row[key] = span }
            if let speechEndMs, let firstAudioMs, speechEndMs >= 0, firstAudioMs >= 0 {
                if firstAudioMs >= speechEndMs { row["speech_audio_ms"] = firstAudioMs - speechEndMs }
                else { row["speech_overlap"] = true }
            }
            row["reply_speech_ms"] = ms(replied, replySpoken)
        }
        if !brain.isEmpty {
            row["brain_calls"] = brain.map(\.row)
            for key in BrainCallTiming.tokenKeys { row["\(key)_tokens"] = brain.reduce(0) { $0 + ($1.counts[key] ?? 0) } }
        }
        return row.isEmpty ? nil : row
    }
}

/// Follows Live's speech in the current turn and retains older delegations
/// separately until their reply or cancellation.
struct TurnLog {
    private var turn = TurnTiming()
    private var pending: [String: TurnTiming] = [:]
    private var nextSpeechEndMs: Int?

    /// The checker confirmed "Hey Remy": a new session's first turn begins.
    mutating func woke(phraseEnded: TimeInterval, at now: TimeInterval, warm: Bool) -> [String: Any]? {
        let done = end()
        turn.wake = (phraseEnded, now, warm)
        return done
    }

    mutating func listening(at now: TimeInterval) {
        if turn.wake != nil, turn.listening == nil { turn.listening = now }
    }

    /// Attribute late input by the delegation's Live offset when available,
    /// otherwise by the start of Remy's answer on the same clock.
    mutating func heard(_ delta: LiveTranscriptDelta) -> [String: Any]? {
        guard delta.startMs >= 0, delta.endMs >= delta.startMs else { return nil }
        let again = turn.delegation.map { !Addressed.belongs(delta, to: $0.offsetMs) }
            ?? (turn.firstAudioMs.map { delta.startMs >= $0 } ?? false)
        if again, turn.delegation != nil, turn.replied == nil {
            nextSpeechEndMs = max(nextSpeechEndMs ?? 0, delta.endMs)
            return nil
        }
        let done = again ? end(carrySpeech: true) : nil
        turn.speechEndMs = max(turn.speechEndMs ?? 0, delta.endMs)
        return done
    }

    mutating func spoke(_ delta: LiveTranscriptDelta, at now: TimeInterval) {
        guard delta.startMs >= 0, delta.endMs >= delta.startMs, !turn.quiet, nextSpeechEndMs == nil else { return }
        if turn.firstAudioMs == nil { turn.firstAudioMs = delta.startMs }
        if turn.replied != nil, turn.replySpoken == nil { turn.replySpoken = now }
    }

    /// Words heard after the delegation turned out to continue its request (KAR-449): they end its speech, not the next.
    mutating func continued() {
        guard let next = nextSpeechEndMs else { return }
        turn.speechEndMs = max(turn.speechEndMs ?? 0, next)
        nextSpeechEndMs = nil
    }

    mutating func delegated(_ delegation: LiveDelegation, at now: TimeInterval, speechEnded: TimeInterval? = nil) -> [String: Any]? {
        guard turn.delegation?.id != delegation.id, pending[delegation.id] == nil else { return nil }
        let done = turn.delegation != nil ? end(carrySpeech: true) : nil
        turn.overlap = !pending.isEmpty
        for id in pending.keys { pending[id]?.overlap = true }
        turn.delegation = delegation
        turn.delegated = now
        turn.speechEnded = speechEnded.map { min($0, now) }
        return done
    }

    mutating func requested(_ id: String, at now: TimeInterval) {
        if turn.delegation?.id == id {
            if turn.requested == nil { turn.requested = now }
        } else if pending[id]?.requested == nil {
            pending[id]?.requested = now
        }
    }

    mutating func replied(_ id: String, brain: [BrainCallTiming], at now: TimeInterval, quiet: Bool = false) -> [String: Any]? {
        if turn.delegation?.id == id {
            guard turn.replied == nil else { return nil }
            turn.replied = now
            turn.brain = brain
            turn.quiet = quiet
            return nil
        }
        guard var finished = pending.removeValue(forKey: id) else { return nil }
        finished.replied = now
        finished.brain = brain
        return finished.row
    }

    mutating func cancel(_ id: String) -> [String: Any]? {
        if turn.delegation?.id == id {
            turn.cancelled = turn.replied == nil
            return end(carrySpeech: true)
        }
        guard var finished = pending.removeValue(forKey: id) else { return nil }
        finished.cancelled = true
        return finished.row
    }

    mutating func cancelUnsent() -> [[String: Any]] {
        var ids = pending.filter { $0.value.requested == nil }.map(\.key)
        if let id = turn.delegation?.id, turn.requested == nil, turn.replied == nil { ids.append(id) }
        return ids.compactMap { cancel($0) }
    }

    mutating func cancelAll() -> [[String: Any]] {
        var ids = Array(pending.keys)
        if let id = turn.delegation?.id { ids.append(id) }
        return ids.compactMap { cancel($0) }
    }

    mutating func decidedOnMac(at now: TimeInterval) {
        if turn.wake != nil { turn.macDecided = now }
    }

    /// The request ran on the Mac with no session: its turn is over.
    mutating func ranOnMac(_ id: String, speechEnded: TimeInterval, at now: TimeInterval) -> [String: Any]? {
        turn.ranOnMac = (id, speechEnded, now)
        return end()
    }

    mutating func end(carrySpeech: Bool = false) -> [String: Any]? {
        defer {
            turn = TurnTiming(speechEndMs: carrySpeech ? nextSpeechEndMs : nil)
            nextSpeechEndMs = nil
        }
        if let id = turn.delegation?.id, turn.replied == nil, !turn.cancelled {
            pending[id] = turn
            return nil
        }
        return turn.row
    }
}
