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
    private static let leads = ["can you", "could you", "would you", "please", "sorry", "no", "nope", "actually", "wait", "hang on", "hold on"]

    static func normalize(_ text: String) -> String {
        text.lowercased().replacingOccurrences(of: "’", with: "'")
            .split { !$0.isLetter && !$0.isNumber && $0 != "'" }.joined(separator: " ")
    }

    static func interruption(_ text: String) -> Interruption {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let first = trimmed.first, !"\"'“‘«".contains(first) else { return .none }
        let words = normalize(trimmed)
        let said = words.replacing(#/^(?:(?:um+|uh+|er+|ah+|hmm+|oh|okay|ok|please) )+/#, with: "")
        if said.wholeMatch(of: #/(?:(?:sorry|actually|wait|no|please) )*(?:stop|cancel|never mind|nevermind)(?: that)?(?: now| please)?/#) != nil { return .stop }
        if said.wholeMatch(of: #/(?:um+|uh+|er+|ah+|hmm+|oh|actually|sorry|oops|wait|hold on|hang on|excuse me|no|nope|i mean|i meant|instead|correction)/#) != nil { return .partial }
        let tail = said.replacing(#/^(?:(?:actually|sorry|oops|my mistake|my bad|excuse me|wait|hang on|hold on|no|nope|please|(?:can|could|would) you) )+/#, with: "")
        let starts = said.hasPrefix("no ") ? independent + reassurance : independent
        if starts.contains(where: { tail == $0 || tail.hasPrefix($0 + " ") || tail.hasPrefix($0 + "'") }) { return .none }
        if tail != said, starts.contains(where: { $0.hasPrefix(tail) }) || leads.contains(where: { $0.hasPrefix(tail) }) {
            return .partial
        }
        if tail.contains(#/^(?:i (?:mean|meant|wanted)|correction|scratch that|not that|the other|instead|make that|(?:change|switch|replace|correct) (?:it|that|this|(?:the|my) (?:selection|choice|target|one|answer|destination)))\b/#) { return .correction }
        if tail.contains(#/^(?:please )?(?:pick|use|choose|select|click|tap|switch to|change|make (?:it|that)|go with|try)\b/#),
           tail.contains(#/\b(?:instead|rather than|not the|the other)\b/#) || said.contains(#/^(?:sorry|oops|my mistake|my bad|excuse me)\b/#) { return .correction }
        if said.contains(#/^(?:actually|no|nope|wait|hold on|hang on)\b/#) { return .correction }
        return .none
    }

    static func correction(_ text: String) -> Bool { interruption(text) == .correction }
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
              let match = normalized.prefixMatch(of: #/(?i)^(?:(?:can|could|would) you )?(?:please )?(?:open|switch to|bring up|show) ([\p{L}\p{N}][\p{L}\p{N} ._-]{0,79}?),?\s+(?:and(?: then)?|then)\s+[\p{L}\p{N}]/#),
              !normalized.contains(#/(?i)\b(?:not|never|don['’]?t|unless|instead|stop|wait|actually|cancel|if|before|without)\b/#) else { return nil }
        return String(match.1).trimmingCharacters(in: .whitespaces)
    }

    static func navigation(_ text: String) -> Bool {
        guard text.count <= 160, !text.contains(where: { "\n:;\"“”".contains($0) }) else { return false }
        let words = normalize(text)
        guard !words.contains(#/\b(no|not|never|don'?t|without|wait|stop|unless|if|before|actually|instead|cancel|type|paste|write|enter|say|send|post|save|delete|buy|remove|publish|pay|share|submit|confirm|approve|allow|reply|order|accept|yes|password)\b/#),
              !words.contains(#/\b(and|then|or|to|the|a|an|in|at|of|on|that|with|from)$/#) else { return false }
        return words.wholeMatch(of: #/(?:(?:can|could|would) you )?(?:please )?(?:(?:open|show|switch to|bring up) [\p{L}\p{N} ]{1,45} (?:and(?: then)?|then) )?(?:select|choose|click|tap|highlight|scroll to|show me|look at) [\p{L}\p{N} ]{2,80}/#) != nil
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
