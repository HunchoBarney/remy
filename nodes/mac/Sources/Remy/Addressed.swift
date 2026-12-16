import Foundation
import os

/// Splits what Live heard before a delegation into the request (the words
/// said to Remy) and the aside (what was said in the room before them: a phone
/// call, people talking, a TV). Only the request is acted on or remembered;
/// the aside goes to the brain as labelled background for that one request.
enum Addressed {
    private static let log = Logger(subsystem: "com.karanvirkang.remy", category: "voice")
    /// This much silence before the request's words starts a new utterance.
    static let pauseMs = 4000
    /// At most this much of the aside goes along, its end kept.
    static let asideLimit = 400
    /// Words starting this soon after the delegation's offset still belong to it, as in the old app's DelegationBridge.
    static let settleMs = 300
    /// A request of a word or two that starts this soon after a command verb the cut left in the aside
    /// ("Minimize" while Remy was still talking, then "Cappy", KAR-353) takes the verb back.
    static let verbGapMs = 1500
    /// The verbs that can be taken back: a fragment of their own, and only ones that are easy to undo, so room speech
    /// can never supply a close or a quit.
    static let joinableVerbs: Set<String> = ["minimize", "hide", "open", "show"]

    /// `fragments`: the input transcript since the last delegation, in order.
    /// `liveSpoke`: the end of each of Live's output fragments, on the same clock.
    /// Speech that starts `settleMs` or more after `offsetMs` belongs to the next request.
    static func split(_ fragments: [LiveTranscriptDelta], offsetMs: Int, liveSpoke: [Int]) -> (request: String, aside: String) {
        let said = request(fragments, offsetMs: offsetMs, liveSpoke: liveSpoke)
        return (said.request, said.aside)
    }

    /// `split`, with when the fragment holding the request's first word started: a yes in it was said no earlier than this.
    static func request(_ fragments: [LiveTranscriptDelta], offsetMs: Int, liveSpoke: [Int]) -> (request: String, aside: String, startMs: Int?) {
        let before = fragments.filter { belongs($0, to: offsetMs) }
        guard !before.isEmpty else { return ("", "", nil) }
        let cut = cut(before, liveSpoke: liveSpoke)
        var aside = before.filter { $0.startMs < cut }.map(\.text).joined()
        var spoken = before.filter { $0.startMs >= cut }
        var request = spoken.map(\.text).joined()
        if (1...2).contains(request.split(whereSeparator: \.isWhitespace).count), let lead = before.last(where: { $0.startMs < cut }),
           let next = before.first(where: { $0.startMs >= cut }), next.startMs - lead.endMs <= verbGapMs {
            let trim = CharacterSet.whitespacesAndNewlines.union(.punctuationCharacters)
            let verb = lead.text.trimmingCharacters(in: trim).lowercased()
            let earlier = before.filter { $0.startMs < lead.startMs }.map(\.text).joined()
            let said = earlier.trimmingCharacters(in: trim).lowercased()
            let refused: Set<String> = ["dont", "not", "never", "no", "stop", "avoid", "without", "cant", "cannot", "wont", "shouldnt", "wouldnt",
                                        "couldnt", "mustnt", "didnt", "doesnt", "isnt", "arent", "neednt"]
            let clause = said.replacingOccurrences(of: "\u{2019}", with: "'").split(whereSeparator: { "!?;".contains($0) }).last ?? ""
            let words = clause.split(whereSeparator: \.isWhitespace).map { $0.trimmingCharacters(in: trim) }
            if Self.joinableVerbs.contains(verb), !words.contains(where: { $0.hasSuffix("n't") || refused.contains($0.replacingOccurrences(of: "'", with: "")) }) {
                log.notice("addressed_joined_verb \(verb, privacy: .public)")
                aside = earlier
                request = lead.text.trimmingCharacters(in: .whitespacesAndNewlines) + " " + request.trimmingCharacters(in: .whitespacesAndNewlines)
                spoken.insert(lead, at: 0)
            }
        }
        if let name = request.ranges(of: #/(?i)\b(?:hey|hi|ok|okay)[,\s]+remy\b[,.!?]*/#).last {
            aside += request[..<name.lowerBound]
            request = String(request[name.upperBound...])
        }
        let said = request.trimmingCharacters(in: .whitespacesAndNewlines)
        if said.isEmpty { return (before.map(\.text).joined().trimmingCharacters(in: .whitespacesAndNewlines), "", before[0].startMs) }
        let first = spoken.indices.last { spoken[$0...].map(\.text).joined().trimmingCharacters(in: .whitespacesAndNewlines).count >= said.count }
        return (said, String(aside.trimmingCharacters(in: .whitespacesAndNewlines).suffix(asideLimit)), spoken[first ?? 0].startMs)
    }

    static func belongs(_ fragment: LiveTranscriptDelta, to offsetMs: Int) -> Bool { fragment.startMs < offsetMs + settleMs }

    /// Where the request starts among `before`: after the last pause, or after Live last spoke.
    private static func cut(_ before: [LiveTranscriptDelta], liveSpoke: [Int]) -> Int {
        guard let last = before.last else { return Int.min }
        var cut = Int.min
        if let spoke = liveSpoke.filter({ $0 <= last.startMs }).max(), let first = before.first(where: { $0.endMs > spoke }) {
            cut = first.startMs
        }
        for (earlier, later) in zip(before, before.dropFirst()) where later.startMs - earlier.endMs >= pauseMs {
            cut = max(cut, later.startMs)
        }
        return cut
    }

}

/// When a request heard through Live is finished (KAR-449). Live delegates on its own guess that the person stopped,
/// which a natural pause in dictation or a correction can fool. A short command keeps today's timing while the
/// microphone feeding Live is quiet; one that still hears sound gives its words `transcriptLag` to arrive. Dictation, or a
/// request whose words kept coming after its delegation, waits for that microphone to stay quiet through a natural pause.
enum EndOfSpeech {
    /// A request of this many words, or this much speech, is dictation: it waits out a natural pause.
    static let dictationWords = 8
    static let dictationSpanMs = 3000
    /// This much quiet on the microphone ends dictation.
    static let dictationPause: Duration = .seconds(2)
    /// This much quiet ends a short request that kept going after its delegation.
    static let commandPause: Duration = .milliseconds(600)
    /// A transcript fragment can trail the words it holds by this much.
    static let transcriptLag: Duration = .milliseconds(600)
    /// Words Live hasn't delegated (a TV, someone else, more of the request) hold a request at most this long past its
    /// own last word, waiting for Live to delegate them: a short command, then dictation.
    static let commandHold: Duration = .milliseconds(1500)
    static let dictationHold: Duration = .seconds(8)
    /// No request waits longer than this after its delegation was due.
    static let longest: Duration = .seconds(30)
    static let recheck: Duration = .milliseconds(100)

    /// Whether a natural pause may still be inside the request: words the person is composing (what to type, send or
    /// search for), a change still missing its value, or a sentence left hanging on a joining word or mark.
    static func composes(_ text: String) -> Bool {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let last = trimmed.last, !"\"“”:,;-–—…".contains(last), !trimmed.contains(where: { "\"“”".contains($0) }) else { return true }
        let words = DesktopSpeech.normalize(trimmed)
        if words.contains(#/\b(?:type|typing|write|writing|dictate|jot|note|text|texting|message|email|e mail|mail|reply|respond|tell|say|saying|says|send|compose|draft|remind|post|tweet|caption|search|google|look up|enter|fill in|called|named|titled|subject|paste|spell|spelled|read)\b/#) { return true }
        if words.contains(#/\b(?:change|set|rename|move|replace|update|convert|resize|turn)\b(?!.*\b(?:to|into|with|as|by|on|off|up|down)\b)/#) { return true }
        return words.contains(#/\b(?:and|or|but|so|then|to|the|a|an|of|in|on|at|for|with|from|into|onto|by|about|as|that|which|who|whose|where|when|because|if|than|my|your|his|her|their|our|its|this|these|those|is|are|was|were|be|um|uh|er|hmm|like|please|also|plus|maybe|i|we|it|not|no)$/#)
    }
}

struct VoiceRequest {
    let id: String
    let offsetMs: Int
    var fragments: [LiveTranscriptDelta]
    let spokenThrough: [Int]
    let readyAt: ContinuousClock.Instant
    /// A later delegation Live made while this request still waited (KAR-449), with its words so far.
    struct Continued {
        let id: String
        let offsetMs: Int
        let liveSpoke: [Int]
        var fragments: [LiveTranscriptDelta]
    }
    /// Later delegations taken in while it waited: the person may have gone on after a pause. Only Live's own delegation
    /// adds words; speech it didn't delegate stays room speech for the next aside. Each is judged with all its words
    /// when the request is sent (`resolved`), since a delegation can arrive before its transcript.
    var continued: [Continued] = []
    /// When the newest of its own words arrived after the delegation.
    var heardAt: ContinuousClock.Instant?
    /// When words after the delegation that aren't its own (yet) last arrived: Live may still delegate them to it.
    var tailAt: ContinuousClock.Instant?
    /// Live delegated a request of its own after this one: this one is over.
    var superseded = false
    var screenCommand = false
    var awaitingTarget = false
    var screenRepair = false
    /// Words Live didn't delegate that went straight on from a navigation left waiting for its object (Live delegated
    /// "Switch to Boards and select" before "the blue shape in the second row."), and whether anything else was heard after it.
    var adopted: [LiveTranscriptDelta] = []
    var adoptionBroken = false
    /// The adopted words, when all of them, and nothing heard after them, complete the one plain navigation Live delegated
    /// (`DesktopSpeech.completes`); nothing otherwise, and nothing once Live delegated again.
    var target: [LiveTranscriptDelta] {
        guard screenCommand, awaitingTarget, !adoptionBroken, !superseded, tailAt == nil, continued.isEmpty, !adopted.isEmpty else { return [] }
        let said = Addressed.split(fragments, offsetMs: offsetMs, liveSpoke: spokenThrough)
        guard said.aside.isEmpty, DesktopSpeech.completes(said.request, with: adopted.map(\.text).joined()) else { return [] }
        return adopted
    }
    var incompleteNavigation: Bool {
        screenCommand && (DesktopSpeech.unfinishedNavigation(split.request) || (awaitingTarget && tailAt != nil))
    }
    var firstCheck: ContinuousClock.Instant { screenCommand ? readyAt - .milliseconds(Addressed.settleMs) : readyAt }
    /// Every fragment the request's words came from, continuation included.
    var heard: [LiveTranscriptDelta] { fragments + continuation }
    /// The words of the later delegations that go on from it.
    var continuation: [LiveTranscriptDelta] { continued.isEmpty ? target : resolved.joined }

    /// The later delegations' words that go on from this request (`continues`), in order, and the rest as requests of
    /// their own, sent after it: a new utterance, a pause past dictation's, Live speaking first, or "Hey Remy".
    var resolved: (joined: [LiveTranscriptDelta], apart: [VoiceRequest]) {
        var joined: [LiveTranscriptDelta] = []
        var apart: [VoiceRequest] = []
        for part in continued {
            let words = part.fragments.sorted { $0.startMs < $1.startMs }
            if apart.isEmpty, Self.continues(words, after: fragments + joined, offsetMs: part.offsetMs, liveSpoke: part.liveSpoke) {
                joined += words
            } else {
                apart.append(VoiceRequest(id: part.id, offsetMs: part.offsetMs, fragments: words, spokenThrough: part.liveSpoke, readyAt: readyAt))
            }
        }
        return (joined, apart)
    }

    var split: (request: String, aside: String) {
        let said = Addressed.split(fragments, offsetMs: offsetMs, liveSpoke: spokenThrough)
        guard !continuation.isEmpty else { return said }
        return ((said.request + continuation.map(\.text).joined()).trimmingCharacters(in: .whitespacesAndNewlines), said.aside)
    }

    /// Long enough to be dictation, whose natural pauses are longer than a command's, and still composing or unfinished
    /// (`EndOfSpeech.composes`): a complete long command ends like a short one.
    var isDictation: Bool {
        let said = Addressed.request(fragments, offsetMs: offsetMs, liveSpoke: spokenThrough)
        let text = said.request + continuation.map(\.text).joined()
        let words = text.split(whereSeparator: \.isWhitespace).count
        let end = (fragments.filter { Addressed.belongs($0, to: offsetMs) } + continuation).map(\.endMs).max()
        let long = if words < EndOfSpeech.dictationWords, let start = said.startMs, let end { end - start >= EndOfSpeech.dictationSpanMs }
            else { words >= EndOfSpeech.dictationWords }
        return long && EndOfSpeech.composes(text)
    }

    /// Whether a later delegation's words go on from the words before them: said within a natural pause of the last,
    /// with nothing of Live's in between and nothing the split would cut off as a new utterance. No words yet: nothing
    /// to join or to send.
    static func continues(_ words: [LiveTranscriptDelta], after earlier: [LiveTranscriptDelta], offsetMs later: Int, liveSpoke: [Int]) -> Bool {
        guard let first = words.map(\.startMs).min() else { return true }
        let said = Addressed.request(words, offsetMs: later, liveSpoke: liveSpoke)
        let raw = words.filter { Addressed.belongs($0, to: later) }.map(\.text).joined().trimmingCharacters(in: .whitespacesAndNewlines)
        guard said.aside.isEmpty, said.request == raw, let last = earlier.map(\.endMs).max(),
              !liveSpoke.contains(where: { last < $0 && $0 <= first }) else { return false }
        return first - last <= Int(EndOfSpeech.dictationPause / .milliseconds(1))
    }

    /// Whether the person finished. `quiet`: how long the microphone feeding Live has heard no speech; nil when unknown.
    func finished(at now: ContinuousClock.Instant, quiet: Duration?) -> Bool {
        if !superseded, !target.isEmpty {
            guard now >= firstCheck else { return false }
            let since = now - (heardAt ?? readyAt)
            return since >= EndOfSpeech.commandHold || (since >= .milliseconds(Addressed.settleMs) && (quiet ?? .zero) >= EndOfSpeech.commandPause)
        }
        if !superseded && incompleteNavigation {
            let elapsed = now - (heardAt.map { max($0, readyAt) } ?? readyAt)
            return now - readyAt >= EndOfSpeech.longest || elapsed >= EndOfSpeech.dictationHold
                || (elapsed >= EndOfSpeech.commandHold && (quiet ?? .zero) >= EndOfSpeech.transcriptLag)
        }
        let navigation = screenCommand && !superseded && tailAt == nil && split.aside.isEmpty
            && (continued.isEmpty || (awaitingTarget && resolved.apart.isEmpty))
            && (DesktopSpeech.navigation(split.request) || (screenRepair && DesktopSpeech.navigationRepair(split.request)))
        if navigation, let quiet, quiet >= .milliseconds(350), now >= firstCheck,
           heardAt.map({ now - $0 >= .milliseconds(Addressed.settleMs) }) ?? true { return true }
        guard now >= readyAt else { return false }
        if superseded { return true }
        let quiet = quiet ?? .seconds(3600)
        if awaitingTarget, quiet < EndOfSpeech.commandPause, now - readyAt < EndOfSpeech.dictationHold { return false }
        let dictation = !navigation && isDictation
        if !dictation && continued.isEmpty && tailAt == nil {
            return quiet >= EndOfSpeech.commandPause || now - readyAt >= EndOfSpeech.transcriptLag
        }
        let own = max(heardAt ?? readyAt, readyAt)
        if now - own >= (dictation ? EndOfSpeech.dictationHold : EndOfSpeech.commandHold) || now - readyAt >= EndOfSpeech.longest { return true }
        let pause = dictation ? EndOfSpeech.dictationPause : EndOfSpeech.commandPause
        let latest = [heardAt, tailAt].compactMap { $0 }.max()
        let caughtUp = latest.map { now - $0 >= EndOfSpeech.transcriptLag } ?? true
        let noWords = now - (latest ?? readyAt) >= pause + EndOfSpeech.transcriptLag
        return (quiet >= pause && caughtUp) || noWords
    }

    /// The questions open both when the fragment holding the settled request's first word arrived (`openWhenHeard`, keyed
    /// by each fragment's start) and when Live delegated it (`delegated`); none when that fragment's arrival wasn't seen.
    /// Arrival trails speech, so a card opened between the two is the one case left open, as on main, which bound a yes to
    /// whatever was open when it was heard.
    func openAtStart(_ openWhenHeard: [Int: Set<String>], delegated: Set<String>) -> Set<String> {
        Addressed.request(fragments, offsetMs: offsetMs, liveSpoke: spokenThrough).startMs.flatMap { openWhenHeard[$0] }?.intersection(delegated) ?? []
    }

    func confirmation(in heard: [Int: SpokenConfirmations.Capture]) -> SpokenConfirmations.Capture? {
        Addressed.request(fragments, offsetMs: offsetMs, liveSpoke: spokenThrough).startMs.flatMap { heard[$0] }
    }

    func finalized(at now: ContinuousClock.Instant) -> (request: String, aside: String)? {
        now >= readyAt ? split : nil
    }
}

@MainActor
final class VoiceRequestQueue {
    private var pending: [VoiceRequest] = []
    private var cancelled: Set<String> = []
    private var admitted: Set<String> = []
    private var closedThrough: Int?
    private var lastSpokenThrough: Int?
    /// Where the words of the requests already sent end, on Live's clock.
    var spokenThrough: Int? { lastSpokenThrough }
    private var clipped: LiveTranscriptDelta?
    /// Where the undelegated words the last sent request took in (`VoiceRequest.target`) end: a delegation of only those
    /// words, made after it was sent, is Live repeating it.
    private(set) var adoptedThrough: Int?
    var awaitingCue: Bool { clipped != nil }

    /// A request is still waiting for the person to finish.
    var waiting: Bool { !pending.isEmpty }
    var preview: VoiceRequest? {
        guard pending.count == 1, let request = pending.first, !cancelled.contains(request.id), !request.superseded else { return nil }
        return request
    }

    @discardableResult
    func append(_ request: VoiceRequest) -> Bool {
        guard admitted.insert(request.id).inserted else { return false }
        for index in pending.indices { pending[index].superseded = true }
        var next = request
        next.awaitingTarget = request.incompleteNavigation
        pending.append(next)
        return true
    }

    /// A transcript fragment: its request's (true), or (false) not yet anyone's, which stays room speech until Live
    /// delegates it. Words after a waiting request's delegation keep that request waiting a little for that delegation.
    func consume(_ delta: LiveTranscriptDelta, at now: ContinuousClock.Instant = .now, interruptible: Bool = false,
                 liveSpoke: [Int] = [], update: ((VoiceRequest) -> Void)? = nil) -> Bool {
        remainder(delta, at: now, interruptible: interruptible, liveSpoke: liveSpoke, update: update) == nil
    }

    /// Words no request owns yet come back as room speech. Words that go straight on from a navigation left waiting for its
    /// object are also kept as that request's possible target (`VoiceRequest.target`), still room speech until it is sent.
    func remainder(_ fragment: LiveTranscriptDelta, at now: ContinuousClock.Instant = .now, interruptible: Bool,
                   liveSpoke: [Int] = [], update: ((VoiceRequest) -> Void)? = nil) -> LiveTranscriptDelta? {
        var delta = fragment
        if let closedThrough, Addressed.belongs(fragment, to: closedThrough) || clipped != nil {
            let fenced = Addressed.belongs(fragment, to: closedThrough)
            let prefix = clipped
            clipped = nil
            if interruptible, let lastSpokenThrough, fragment.startMs >= lastSpokenThrough {
                if let prefix, fragment.startMs >= prefix.startMs, fragment.endMs > prefix.endMs,
                   fragment.startMs - prefix.endMs <= Addressed.settleMs {
                    delta = LiveTranscriptDelta(text: prefix.text + fragment.text, startMs: prefix.startMs, endMs: fragment.endMs)
                }
                if DesktopSpeech.interruption(delta.text) != .none {
                    self.closedThrough = lastSpokenThrough - Addressed.settleMs
                } else if fenced {
                    if DesktopSpeech.cuePrefix(delta.text) { clipped = delta }
                    return nil
                } else { delta = fragment }
            } else if fenced { return nil }
        }
        if let index = pending.firstIndex(where: { Addressed.belongs(delta, to: $0.offsetMs) }) {
            if interruptible, pending.count == 1, !pending[index].fragments.isEmpty, delta.startMs >= pending[index].offsetMs {
                if pending[index].incompleteNavigation, DesktopSpeech.normalize(delta.text).contains(#/^(?:hey|hi|ok|okay)\b/#) { return delta }
                if DesktopSpeech.stop(delta.text), !pending[index].isDictation || pending[index].incompleteNavigation
                    || (pending[index].screenCommand && DesktopSpeech.navigation(pending[index].split.request)) { return delta }
            }
            if !cancelled.contains(pending[index].id) {
                pending[index].fragments.append(delta)
                pending[index].heardAt = now
                if !pending[index].awaitingTarget { pending[index].awaitingTarget = pending[index].incompleteNavigation }
                if interruptible, !pending[index].superseded { update?(pending[index]) }
            }
            return nil
        }
        if let index = pending.firstIndex(where: { $0.continued.contains { Addressed.belongs(delta, to: $0.offsetMs) } }) {
            if !cancelled.contains(pending[index].id), let part = pending[index].continued.firstIndex(where: { Addressed.belongs(delta, to: $0.offsetMs) }) {
                pending[index].continued[part].fragments.append(delta)
                pending[index].heardAt = now
            }
            return nil
        }
        if let index = pending.lastIndex(where: { !cancelled.contains($0.id) && !$0.superseded }) {
            let request = pending[index]
            let last = (request.fragments + request.adopted).map(\.endMs).max()
            if request.screenCommand, request.awaitingTarget, !request.adoptionBroken, request.tailAt == nil, request.continued.isEmpty,
               let last, delta.startMs >= last - Addressed.settleMs, delta.startMs - last <= Int(EndOfSpeech.commandPause / .milliseconds(1)),
               !liveSpoke.contains(where: { last < $0 && $0 <= delta.startMs }) {
                pending[index].adopted.append(delta)
                pending[index].heardAt = now
            } else {
                pending[index].adoptionBroken = pending[index].awaitingTarget
                pending[index].tailAt = now
            }
        }
        return delta
    }

    /// Live delegated again while a request still waited for the person to finish: taken in unless the words it has
    /// already fail `VoiceRequest.continues`. It joins the request when sent if all its words go on from it, and is
    /// sent as its own request right after it otherwise.
    func absorb(_ id: String, offsetMs: Int, fragments: [LiveTranscriptDelta], liveSpoke: [Int] = [],
                at now: ContinuousClock.Instant = .now) -> Bool {
        guard !admitted.contains(id), let index = pending.lastIndex(where: { !cancelled.contains($0.id) && !$0.superseded }) else { return false }
        let offset = pending[index].offsetMs
        let late = fragments.filter { Addressed.belongs($0, to: offset) }
        let more = fragments.filter { !Addressed.belongs($0, to: offset) }
        let before = pending[index].fragments + pending[index].resolved.joined
        guard VoiceRequest.continues(late + more, after: before, offsetMs: offsetMs, liveSpoke: liveSpoke) else { return false }
        admitted.insert(id)
        pending[index].adopted.removeAll()
        pending[index].fragments = (pending[index].fragments + late).sorted { $0.startMs < $1.startMs }
        pending[index].continued.append(.init(id: id, offsetMs: offsetMs, liveSpoke: liveSpoke, fragments: more))
        if pending[index].awaitingTarget { pending[index].tailAt = nil }
        pending[index].heardAt = now
        return true
    }

    @discardableResult
    func cancel(_ id: String) -> Bool {
        guard pending.contains(where: { $0.id == id }) else { return false }
        cancelled.insert(id)
        return true
    }

    func reset() {
        pending.removeAll()
        cancelled.removeAll()
        closedThrough = nil
        lastSpokenThrough = nil
        clipped = nil
        adoptedThrough = nil
    }

    /// Sends request `id` once the person finished (`VoiceRequest.finished`). Returns when to ask again while it waits.
    @discardableResult
    func dispatch(_ id: String, at now: ContinuousClock.Instant, quiet: Duration? = nil,
                  _ send: (VoiceRequest, String, String) -> Void) -> ContinuousClock.Instant? {
        guard let index = pending.firstIndex(where: { $0.id == id }) else { return nil }
        let stopped = cancelled.contains(id)
        guard (stopped && now >= pending[index].readyAt) || pending[index].finished(at: now, quiet: quiet) else {
            return max(now + EndOfSpeech.recheck, pending[index].firstCheck)
        }
        let request = pending.remove(at: index)
        clipped = nil
        closedThrough = max(closedThrough ?? request.offsetMs, request.continued.map(\.offsetMs).max() ?? request.offsetMs)
        lastSpokenThrough = max(lastSpokenThrough ?? 0, closedThrough ?? 0, request.heard.map(\.endMs).max() ?? 0)
        adoptedThrough = request.continued.isEmpty ? request.target.map(\.endMs).max() : nil
        if cancelled.remove(id) == nil {
            for each in [request] + request.resolved.apart {
                let split = each.split
                send(each, split.request, split.aside)
            }
        }
        return nil
    }
}
