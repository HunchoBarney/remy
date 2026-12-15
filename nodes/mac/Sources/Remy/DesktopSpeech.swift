import AppKit
import Foundation

struct DesktopSpeech {
    private var prepared: Set<String> = []
    private(set) var muted = false

    static func normalize(_ text: String) -> String {
        text.lowercased().replacingOccurrences(of: "’", with: "'")
            .split { !$0.isLetter && !$0.isNumber && $0 != "'" }.joined(separator: " ")
    }

    static func correction(_ text: String) -> Bool {
        let words = normalize(text)
        if ["no worries", "no problem", "no thanks", "no thank you"].contains(where: { words == $0 || words.hasPrefix($0 + " ") }) { return false }
        return ["actually", "no", "nope", "instead", "i meant", "not that", "the other", "wait", "hold on", "scratch that", "change that"]
            .contains { words == $0 || words.hasPrefix($0 + " ") }
    }

    static func stop(_ text: String) -> Bool {
        ["stop", "stop now", "please stop", "stop please", "stop that", "cancel", "cancel that", "never mind", "nevermind"]
            .contains(normalize(text))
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
