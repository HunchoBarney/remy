import AppKit
import Foundation

struct DesktopSpeech {
    private var prepared: Set<String> = []
    private(set) var muted = false
    private var holding = false
    private var transcriptAt: TimeInterval?
    private var settledAt: TimeInterval?

    enum Interruption { case stop, correction, partial, none }

    private static let independent = [
        "to interrupt", "separate", "separately", "unrelated", "another thing", "another request", "another question",
        "new task", "new question", "while you", "also", "what", "why", "how", "who", "when", "where", "which",
        "tell me", "explain", "read me", "read aloud", "the word", "quote", "say", "type", "dictate", "do not",
        "don't", "never", "i wanted to ask", "i meant to ask", "i have a question", "do you know", "help me understand",
    ]
    private static let reassurance = ["worries", "problem", "thanks", "thank you", "matter", "one", "way", "need to", "rush", "trouble"]
    private static let functionWords: Set<Substring> = ["i", "me", "my", "you", "your", "we", "us", "it", "its", "they", "them", "he", "him",
        "she", "her", "one", "ones", "is", "are", "and", "or", "in", "on", "of", "to", "at", "for", "which", "what", "that", "this"]
    private static let leads = ["can you", "could you", "would you", "please", "sorry", "no", "nope", "actually", "wait", "hang on", "hold on"]

    static func normalize(_ text: String) -> String {
        text.lowercased().replacingOccurrences(of: "’", with: "'")
            .split { !$0.isLetter && !$0.isNumber && $0 != "'" }.joined(separator: " ")
    }

    static func interruption(_ text: String, prior: String? = nil) -> Interruption {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let first = trimmed.first, !"\"'“‘«".contains(first) else { return .none }
        let words = normalize(trimmed)
        let said = words.replacing(#/^(?:(?:um+|uh+|er+|ah+|hmm+|oh|okay|ok|please) )+/#, with: "")
        if said.wholeMatch(of: #/(?:(?:sorry|actually|wait|no|please) )*(?:stop|cancel|never mind|nevermind)(?: that)?(?: now| please)?/#) != nil { return .stop }
        if said.wholeMatch(of: #/(?:um+|uh+|er+|ah+|hmm+|oh|actually|sorry|oops|wait|hold on|hang on|excuse me|no|nope|i mean|i meant|i wanted|instead|correction)/#) != nil { return .partial }
        let tail = said.replacing(#/^(?:(?:actually|sorry|oops|my mistake|my bad|excuse me|wait|hang on|hold on|no|nope|please|(?:can|could|would) you) )+/#, with: "")
        let starts = said.hasPrefix("no ") ? independent + reassurance : independent
        if starts.contains(where: { tail == $0 || tail.hasPrefix($0 + " ") || tail.hasPrefix($0 + "'") }) { return .none }
        if tail != said || tail.hasPrefix("i "), starts.contains(where: { $0.hasPrefix(tail) }) || leads.contains(where: { $0.hasPrefix(tail) }) {
            return .partial
        }
        if asks(tail, questioned: trimmed.hasSuffix("?")) { return .none }
        if !trimmed.hasSuffix("?"), let restatement = restatement(tail, prior: prior, ended: ".!".contains(trimmed.last ?? " ")) { return restatement }
        if tail.contains(#/^(?:i (?:mean|meant|wanted)|correction|scratch that|not that|the other|instead|make that|(?:change|switch|replace|correct) (?:it|that|this|(?:the|my) (?:selection|choice|target|one|answer|destination)))\b/#) { return .correction }
        if tail.contains(#/^(?:please )?(?:pick|use|choose|select|click|tap|switch to|change|make (?:it|that)|go with|try)\b/#),
           tail.contains(#/\b(?:instead|rather than|not the|the other)\b/#) || said.contains(#/^(?:sorry|oops|my mistake|my bad|excuse me)\b/#) { return .correction }
        if !".!?".contains(trimmed.last ?? " "), tail.wholeMatch(of: #/(?:is|are|was|were|am|do|does|did|has|have|had|should|can|could|will|would|shall|may|might)(?: \S+)?/#) != nil {
            return .partial
        }
        if said.contains(#/^(?:actually|no|nope|wait|hold on|hang on)\b/#) { return .correction }
        return .none
    }

    /// An aside asked about the task ("Wait, is that the red one?", "Actually, does it matter?") rather than a change to it.
    /// A request phrased as a question ("could you use the red one instead?") or naming an alternative still corrects.
    static func asks(_ tail: String, questioned: Bool) -> Bool {
        guard !tail.contains(#/\b(?:instead|rather|not the|the other)\b/#) else { return false }
        if tail.contains(#/^(?:is|are|was|were|am|does|did|has|have|had|should|isn't|aren't|wasn't|weren't|doesn't|didn't|hasn't|haven't) (?:it|that|this|there|they|those|these|he|she|you|we|i|the|a|an|my|your|our|their|any)\b/#) { return true }
        return questioned && tail.contains(#/^(?:do (?:you|i|we|they)|(?:can|could|will|would|shall|may|might) (?!you\b)\w)/#)
    }

    private static func restatement(_ words: String, prior: String?, ended: Bool) -> Interruption? {
        let explicit = words.contains(#/^(?:(?:the|my|our) (?:one|choice|selection|target|item|option|answer|destination)(?: (?:i|we) (?:want|wanted|mean|meant|need|prefer))? (?:is|was|should be|needs to be|must be)|(?:this|that|it) (?:should|must|ought to|needs to|has to) be)\b/#)
        let pointing = words.prefixMatch(of: #/^(?:it is|it's|that is|that's|this is) /#)
        if let pointing {
            let focus = words[pointing.range.upperBound...]
            guard !focus.contains(#/^(?:not|a|an|about|when|whether|why|how|time for|going to)\b/#),
                  !focus.contains(#/^\w+ing (?:in|at|for|to|on|by|with)\b/#) else { return nil }
        }
        let inverted = explicit || pointing != nil ? nil : words.prefixMatch(of: #/^((?:[\p{L}\p{N}]+ ){0,5}[\p{L}\p{N}]+?)(?:'s| is| was| should be| needs to be| must be| has to be) (?:(?:the|my|our) (?:(?:right|correct) )?(?:one|choice|selection|target|item|option)(?: (?:i|we) (?:want|wanted|mean|meant|need|needed|prefer))?|what (?:i|we) (?:want|wanted|mean|meant|need|needed))\b/#)
        guard explicit || pointing != nil || inverted != nil else { return nil }
        if pointing != nil, words.contains(#/\b(?:that|which) (?:needs to|has to|should|must) be (?:selected|chosen|picked|highlighted|opened|clicked|edited|changed)\b/#),
           prior.map({ normalize($0).contains(#/\b(?:select|pick|choose|highlight|open|click|edit|change)\b/#) }) ?? true { return .correction }
        guard let contrast = words.firstMatch(of: #/ (?:not|rather than|instead of) (.+)/#) else {
            guard ended else { return .partial }
            guard let prior, let stated = inverted.map({ $0.1 }) ?? (explicit ? words.firstMatch(of: #/ (?:is|was|should be|needs to be|must be|ought to be|has to be) (.+)/#)?.1 : nil) else { return nil }
            let earlier = Set(normalize(prior).split(separator: " "))
            let named = String(stated).split(separator: " ").filter { !["the", "a", "an", "that", "this", "my", "one", "please", "now"].contains($0) }
            return named.isEmpty || named.allSatisfy(earlier.contains) ? nil : .correction
        }
        let rejected = String(contrast.1).replacing(#/^(?:(?:the|that|my|a|an) )+/#, with: "")
        guard let noun = rejected.split(separator: " ").first, !["a", "an", "the", "that", "my"].contains(noun) else { return .partial }
        if let prior {
            let earlier = normalize(prior).split(separator: " ").filter { !functionWords.contains($0) }
            if !earlier.contains(noun) {
                if noun.count == rejected.count, earlier.contains(where: { $0.hasPrefix(noun) }) { return .partial }
                return Interruption.none
            }
        }
        return .correction
    }

    static func correction(_ text: String, prior: String? = nil) -> Bool { interruption(text, prior: prior) == .correction || continues(text) }

    /// Words that only qualify what was just asked ("… in the second window", "… named Q3"), so they go on from a request
    /// already sent rather than start one. "Then …", "and also …" or a new verb are their own request.
    static func continues(_ text: String) -> Bool {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let first = trimmed.first, first.isLetter, trimmed.count <= 120, !trimmed.hasSuffix("?") else { return false }
        let words = normalize(trimmed)
        guard words.split(separator: " ").count <= 12, !words.contains(#/\b(?:stop|cancel|never mind|then|also|and then|instead)\b/#) else { return false }
        return words.prefixMatch(of: #/(?:in|on|at|into|onto|inside|under|below|above|beside|next to|near|from|of|with|without|for|by|named|called|labeled|labelled|titled|that says|which|where|whose)\b/#) != nil
    }
    static func stop(_ text: String) -> Bool { interruption(text) == .stop }

    static func cuePrefix(_ text: String) -> Bool {
        guard text.utf8.count <= 40, let first = text.trimmingCharacters(in: .whitespacesAndNewlines).first,
              !"\"'“‘«".contains(first) else { return false }
        let prefix = normalize(text)
        return !prefix.isEmpty && ["stop", "please stop", "cancel", "never mind", "nevermind", "actually", "sorry", "wait",
                                  "no", "nope", "instead", "i mean", "i meant", "oops", "not that", "make that", "the other",
                                  "hold on", "hang on", "change that", "scratch that", "correction"].contains { $0.hasPrefix(prefix) }
    }

    mutating func heard(_ intent: Interruption, at now: TimeInterval) {
        holding = true
        transcriptAt = now
        settledAt = intent == .partial ? nil : now + Double(Addressed.settleMs) / 1000
    }

    mutating func holdInput(now: TimeInterval, waiting: Bool) -> Bool? {
        if muted {
            holding = true
            return true
        }
        guard holding, !waiting, let settledAt, now >= settledAt else { return nil }
        holding = false
        return false
    }

    static func sessionCommand(_ text: String) -> Bool? {
        switch normalize(text) {
        case "start a live screen session", "start live screen session", "start live screen mode", "start a screen session": return true
        case "end the screen session", "end screen session", "stop watching my screen", "stop live screen mode", "end live screen mode": return false
        default: return nil
        }
    }

    static func opening(_ text: String) -> String? {
        let normalized = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard normalized.count <= 400,
              let match = normalized.prefixMatch(of: #/(?i)^(?:(?:can|could|would) you )?(?:please )?(?:open|switch (?:over )?to|bring up|show) ([\p{L}\p{N}][\p{L}\p{N} ._-]{0,79}?),?\s+(?:and(?: then)?|then)\s+[\p{L}\p{N}]/#),
              !normalized.contains(#/(?i)\b(?:not|never|don['’]?t|unless|instead|stop|wait|actually|cancel|if|before|without)\b/#) else { return nil }
        return String(match.1).trimmingCharacters(in: .whitespaces)
    }

    static func navigation(_ text: String) -> Bool {
        guard text.count <= 160, !text.contains(where: { "\n:;\"“”".contains($0) }) else { return false }
        let words = normalize(text)
        guard !words.contains(#/\b(no|not|never|don'?t|without|wait|stop|unless|if|before|actually|instead|cancel|type|paste|write|enter|say|send|post|save|delete|buy|remove|publish|pay|share|submit|confirm|approve|allow|reply|order|accept|yes|password)\b/#),
              !words.contains(#/\b(and|then|or|to|the|a|an|in|at|of|on|that|with|from)$/#) else { return false }
        return words.wholeMatch(of: #/(?:(?:can|could|would) you )?(?:please )?(?:(?:open|show|switch (?:over )?to|bring up) [\p{L}\p{N} ]{1,65} (?:and(?: then)?|then) )?(?:select|pick|choose|click|tap|highlight|scroll to|show me|look at) [\p{L}\p{N} ]{2,80}/#) != nil
    }

    static func unfinishedNavigation(_ text: String) -> Bool {
        guard text.count <= 200, !text.contains(where: { "\n:;\"“”".contains($0) }), !text.contains(#/ A[.!?]?$/#) else { return false }
        let words = normalize(text)
        return words.wholeMatch(of: #/(?:(?:can|could|would) you )?(?:please )?(?:open|show|switch (?:over )?to|bring up) [\p{L}\p{N} ]{1,80} (?:and(?: then)?|then)(?: (?:please )?(?:select|choose|pick|click|tap|press|highlight|scroll to|look at|show me)(?: (?:on|the|a|an|this|that|next)){0,2})?/#) != nil
    }

    /// Whether `words`, heard straight after a navigation Live delegated while it still waited for its object, are only that object: one plain
    /// statement naming a target ("the blue shape in the second row."), with no question, quote, address, joined or new
    /// request, and the two together one plain navigation.
    static func completes(_ request: String, with words: String) -> Bool {
        let said = words.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !said.isEmpty, said.count <= 100, !said.dropLast().contains(where: { ".!?;:".contains($0) }), !said.hasSuffix("?") else { return false }
        let tail = normalize(said)
        guard (1...10).contains(tail.split(separator: " ").count),
              !tail.contains(#/\b(?:remy|hey|hi|ok|okay|open|close|quit|switch|show|bring|launch|go|and|then|also|or|but|please|can|could|would|what|why|how|who|when|where|which|is|are|was|were|do|does|did|i|me|you|it|that|this|um|uh|er|hmm|like)\b/#) else { return false }
        return navigation(request.trimmingCharacters(in: .whitespacesAndNewlines) + " " + said)
    }

    static func navigationRepair(_ text: String) -> Bool {
        guard text.count <= 150, !text.contains(where: { "\n:;\"“”".contains($0) }) else { return false }
        let words = normalize(text)
        guard !words.contains(#/\b(?:send|post|say|yes|type|paste|write|enter|save|delete|remove|buy|pay|share|order|publish|submit|confirm|approve|accept|allow|password|unless|if|before|without|cancel|stop)\b/#),
              !words.contains(#/\b(?:and|then|or|to|the|a|an|in|at|of|on|that|with|from|not|than|instead|rather)$/#),
              words.contains(#/ (?:not|rather than|instead of) \S+/#) else { return false }
        return correction(text)
    }

    mutating func prepare(_ request: VoiceRequest, quiet: Bool, questions: Bool) -> String? {
        guard quiet, !questions, !request.superseded, !prepared.contains(request.id),
              request.split.aside.isEmpty, let name = Self.opening(request.split.request) else { return nil }
        prepared.insert(request.id)
        return name
    }

    mutating func playback(_ timeline: SpeechTimeline, now: TimeInterval) -> Bool? {
        guard let run = timeline.runs.last else { return nil }
        let age = now - run.upperBound
        let speaking = run.upperBound - run.lowerBound >= 0.04 && age < (muted ? 0.2 : 0.08)
        guard speaking != muted else { return nil }
        if speaking, now - (transcriptAt ?? -.infinity) > 0.1 { settledAt = nil }
        muted = speaking
        return !speaking
    }

    @MainActor static func focus(_ name: String) async -> Bool {
        let candidates = AppNames.running.filter { $0.localizedName?.caseInsensitiveCompare(name) == .orderedSame }
        guard candidates.count == 1, let app = candidates.first, let bundle = app.bundleIdentifier,
              !NodeTools.passwordManagers.contains(bundle), !NodeTools.namesRemy(name),
              !["com.apple.systempreferences", "com.apple.MobileSMS"].contains(bundle),
              CuaPolicy.neverReason(text: name) == nil, !CodeSurfaces.isRunnable(name), CodeSurfaces.kind(of: bundle) == nil,
              AppLocks.owner(of: app.processIdentifier) == nil, !MissionControl.isOpen, !app.isTerminated,
              DoneCheck.showsWindow(app.processIdentifier), NodeTools.mayObserveFocus(app.processIdentifier), !Task.isCancelled else { return false }
        if !app.isActive && !app.activate() { return false }
        return await DoneCheck.settles(within: .milliseconds(450)) {
            !Task.isCancelled && DoneCheck.front?.pid == app.processIdentifier && DoneCheck.showsWindow(app.processIdentifier)
        }
    }
}
