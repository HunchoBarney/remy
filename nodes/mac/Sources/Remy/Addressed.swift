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
        let before = fragments.filter { belongs($0, to: offsetMs) }
        guard !before.isEmpty else { return ("", "") }
        let cut = cut(before, liveSpoke: liveSpoke)
        var aside = before.filter { $0.startMs < cut }.map(\.text).joined()
        var request = before.filter { $0.startMs >= cut }.map(\.text).joined()
        if (1...2).contains(request.split(whereSeparator: \.isWhitespace).count), let lead = before.last(where: { $0.startMs < cut }),
           let next = before.first(where: { $0.startMs >= cut }), next.startMs - lead.endMs <= verbGapMs {
            let trim = CharacterSet.whitespacesAndNewlines.union(.punctuationCharacters)
            let verb = lead.text.trimmingCharacters(in: trim).lowercased()
            let earlier = before.filter { $0.startMs < lead.startMs }.map(\.text).joined()
            let said = earlier.trimmingCharacters(in: trim).lowercased()
            let refused: Set<String> = ["dont", "not", "never", "no", "stop", "avoid", "without", "cant", "cannot", "wont", "shouldnt", "wouldnt",
                                        "couldnt", "mustnt", "didnt", "doesnt", "isnt", "arent", "neednt"]
            let words = lastClause(said.replacingOccurrences(of: "\u{2019}", with: "'")).split(whereSeparator: \.isWhitespace).map { $0.trimmingCharacters(in: trim) }
            if Self.joinableVerbs.contains(verb), !words.contains(where: { $0.hasSuffix("n't") || refused.contains($0.replacingOccurrences(of: "'", with: "")) }) {
                log.notice("addressed_joined_verb \(verb, privacy: .public)")
                aside = earlier
                request = lead.text.trimmingCharacters(in: .whitespacesAndNewlines) + " " + request.trimmingCharacters(in: .whitespacesAndNewlines)
            }
        }
        if let name = request.ranges(of: #/(?i)\b(?:hey|hi|ok|okay)[,\s]+remy\b[,.!?]*/#).last {
            aside += request[..<name.lowerBound]
            request = String(request[name.upperBound...])
        }
        let said = request.trimmingCharacters(in: .whitespacesAndNewlines)
        if said.isEmpty { return (before.map(\.text).joined().trimmingCharacters(in: .whitespacesAndNewlines), "") }
        return (said, String(aside.trimmingCharacters(in: .whitespacesAndNewlines).suffix(asideLimit)))
    }

    static func belongs(_ fragment: LiveTranscriptDelta, to offsetMs: Int) -> Bool { fragment.startMs < offsetMs + settleMs }

    /// Words whose period sits inside a name or a phrase ("Dr. Lee", "St. Louis"), so it doesn't end a clause.
    static let abbreviations: Set<String> = ["dr", "mr", "mrs", "ms", "mx", "st", "jr", "sr", "prof", "rev", "fr", "gen", "col", "lt", "sgt",
                                             "capt", "gov", "sen", "rep", "hon", "mt", "ft", "ave", "vs", "etc", "inc", "ltd", "co", "corp",
                                             "dept", "approx", "est"]

    /// The last clause of `text`: after its last `!`, `?` or `;`, or a period that plainly ends a sentence. A period
    /// after an abbreviation, an initial or a dotted word ("e.g.") may sit inside a name, so a refusal before it stays in the clause.
    private static func lastClause(_ text: String) -> Substring {
        var start = text.startIndex
        for index in text.indices where "!?;.".contains(text[index]) {
            if text[index] == "." {
                let word = (text[..<index].split(whereSeparator: \.isWhitespace).last ?? "").trimmingCharacters(in: .punctuationCharacters).lowercased()
                if word.count < 2 || word.contains(".") || abbreviations.contains(word) { continue }
            }
            start = text.index(after: index)
        }
        return text[start...]
    }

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

    /// When the request's first fragment started: a yes in it was said no earlier than this.
    static func requestStart(_ before: [LiveTranscriptDelta], liveSpoke: [Int]) -> Int? {
        let cut = cut(before, liveSpoke: liveSpoke)
        return before.first { $0.startMs >= cut }?.startMs
    }
}

struct VoiceRequest {
    let id: String
    let offsetMs: Int
    var fragments: [LiveTranscriptDelta]
    let spokenThrough: [Int]
    let readyAt: ContinuousClock.Instant
    var deferUntilSettled = false

    var split: (request: String, aside: String) { Addressed.split(fragments, offsetMs: offsetMs, liveSpoke: spokenThrough) }

    /// The questions open when the settled request's first words were heard, from `openWhenHeard` (keyed by each
    /// fragment's start); none when that wasn't seen.
    func openAtStart(_ openWhenHeard: [Int: Set<String>]) -> Set<String> {
        Addressed.requestStart(fragments.filter { Addressed.belongs($0, to: offsetMs) }, liveSpoke: spokenThrough).flatMap { openWhenHeard[$0] } ?? []
    }

    func finalized(at now: ContinuousClock.Instant) -> (request: String, aside: String)? {
        now >= readyAt ? split : nil
    }
}

@MainActor
final class VoiceRequestQueue {
    private var pending: [VoiceRequest] = []
    private var cancelled: Set<String> = []
    private var sentEarly: Set<String> = []
    private var closedThrough: Int?

    func append(_ request: VoiceRequest) { pending.append(request) }

    func dispatchEarly(_ id: String, fragments: Int? = nil, deferIf: (String) -> Bool = { _ in false }, _ send: (String, String) -> Void) {
        guard !cancelled.contains(id), !sentEarly.contains(id), let index = pending.firstIndex(where: { $0.id == id }),
              !pending[index].deferUntilSettled, fragments == nil || fragments == pending[index].fragments.count else { return }
        let split = pending[index].split
        guard !split.request.isEmpty, !LocalConsent.couldBeYes(split.request) else { return }
        if deferIf(split.request) {
            pending[index].deferUntilSettled = true
            return
        }
        sentEarly.insert(id)
        send(split.request, split.aside)
    }

    func consume(_ delta: LiveTranscriptDelta, appended: (String, Int) -> Void = { _, _ in }) -> Bool {
        if let closedThrough, Addressed.belongs(delta, to: closedThrough) { return true }
        guard let index = pending.firstIndex(where: { Addressed.belongs(delta, to: $0.offsetMs) }) else { return false }
        let id = pending[index].id
        if !cancelled.contains(id) {
            pending[index].fragments.append(delta)
            if !sentEarly.contains(id) { appended(id, pending[index].fragments.count) }
        }
        return true
    }

    @discardableResult
    func cancel(_ id: String) -> Bool {
        guard pending.contains(where: { $0.id == id }) else { return false }
        cancelled.insert(id)
        return true
    }

    @discardableResult
    func reset() -> Set<String> {
        let interrupted = sentEarly
        pending.removeAll()
        cancelled.removeAll()
        sentEarly.removeAll()
        closedThrough = nil
        return interrupted
    }

    func dispatch(_ id: String, at now: ContinuousClock.Instant, _ send: (VoiceRequest, String, String, Bool) -> Void) {
        guard let index = pending.firstIndex(where: { $0.id == id }), now >= pending[index].readyAt else { return }
        let request = pending.remove(at: index)
        closedThrough = max(closedThrough ?? request.offsetMs, request.offsetMs)
        let alreadySent = sentEarly.remove(id) != nil
        if cancelled.remove(id) == nil, let split = request.finalized(at: now) {
            send(request, split.request, split.aside, alreadySent)
        }
    }
}
