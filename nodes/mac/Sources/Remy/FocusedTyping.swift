import Foundation
import IOKit

enum FocusedTyping {
    enum Attempt: Equatable { case refused, sent, verified, unknown, interrupted, unavailable }
    enum Outcome: Equatable { case verified, notTyped, notLanded, unconfirmed }
    enum Readback: Equatable { case landed, unchanged, twice, altered }

    /// After two writes into a field that didn't verify, or a run that proved nothing landed, the field is closed for the turn.
    static func closesField(_ outcome: Outcome, writes: Int) -> Bool {
        outcome == .notLanded || (outcome == .unconfirmed && writes > 1)
    }

    /// Fields closed by `closesField` in this turn, with what Remy said: typing there again in the turn gets the same answer.
    struct Unlanded<Field> {
        private var fields: [(field: Field, said: String)] = []

        mutating func remember(_ field: Field, said: String) { fields.append((field, said)) }

        func refusal(for field: Field, same: (Field, Field) -> Bool) -> String? {
            fields.first { same($0.field, field) }?.said
        }

        mutating func forget() { fields.removeAll() }
    }

    static func lastPhysicalInput(_ service: io_service_t) -> ClosedRange<TimeInterval>? {
        let start = ProcessInfo.processInfo.systemUptime
        let value = IORegistryEntryCreateCFProperty(service, "HIDIdleTime" as CFString, kCFAllocatorDefault, 0)?.takeRetainedValue()
        guard let idle = (value as? NSNumber)?.doubleValue, idle.isFinite, idle >= 0 else { return nil }
        let elapsed = idle / 1_000_000_000
        return (start - elapsed)...(ProcessInfo.processInfo.systemUptime - elapsed)
    }

    static func isNative(roles: [String], reachedWindow: Bool) -> Bool {
        reachedWindow && !roles.contains("AXWebArea")
    }

    private static let pasteTitles: [String: Set<String>] = [
        "Edit": ["Paste"], "Édition": ["Coller"], "Bearbeiten": ["Einsetzen", "Einfügen"], "Editar": ["Pegar", "Colar"],
        "Modifica": ["Incolla"], "編集": ["ペースト"], "编辑": ["粘贴"], "編輯": ["貼上"], "편집": ["붙여넣기"],
    ]

    static func isEditMenu(_ title: String) -> Bool { pasteTitles[title] != nil }

    static func isPasteItem(edit: String, title: String?, identifier: String?, key: String?, modifiers: Int?) -> Bool {
        guard key?.lowercased() == "v", modifiers == 0, let titles = pasteTitles[edit] else { return false }
        return identifier == "paste:" || title.map { titles.contains($0) } == true
    }

    static func mayUsePasteChord(accessory: Bool, menuBarAbsent: Bool) -> Bool { accessory && menuBarAbsent }

    /// Tries AX (when offered), then the fallback, then the retry, stopping at the first verified write.
    /// A method that didn't start costs nothing; after a write that didn't verify, another method runs only
    /// when `untouched` proves nothing landed, and only once.
    @MainActor
    static func deliver(
        tryAX: Bool, ax: @MainActor () -> Attempt, fallback: @MainActor () async -> Attempt,
        retry: @MainActor () async -> Attempt = { .unavailable },
        verify: @MainActor () async -> Bool, untouched: @MainActor () async -> Bool = { false }
    ) async -> Outcome {
        var wrote = false
        for step in tryAX ? 0..<3 : 1..<3 {
            let attempt: Attempt
            switch step {
            case 0: attempt = ax()
            case 1: attempt = await fallback()
            default: attempt = await retry()
            }
            switch attempt {
            case .refused, .unavailable: continue
            case .verified: return .verified
            case .interrupted: return .unconfirmed
            case .sent, .unknown:
                if await verify() { return .verified }
                guard await untouched() else { return .unconfirmed }
                if wrote { return .notLanded }
                wrote = true
            }
        }
        return wrote ? .notLanded : .notTyped
    }

    /// What a web or native editor reports, without the characters editors add on their own:
    /// zero-width marks, object placeholders, non-breaking spaces and a trailing line break.
    static func normalized(_ text: String) -> String {
        var scalars = String.UnicodeScalarView()
        for scalar in text.replacingOccurrences(of: "\r\n", with: "\n").unicodeScalars {
            switch scalar {
            case "\u{200B}", "\u{2060}", "\u{FEFF}", "\u{FFFC}": continue
            case "\u{00A0}", "\u{202F}": scalars.append(" ")
            default: scalars.append(scalar)
            }
        }
        var out = String(scalars)
        while out.last?.isNewline == true { out.removeLast() }
        return out
    }

    /// The field now holds exactly what it held plus the typed text: at the selection, or, when an editor's
    /// caret report is stale or missing, at one place with everything around it unchanged.
    static func landed(_ text: String, before: String?, after: String?, selection: NSRange?) -> Bool {
        guard let before, let after, !text.isEmpty else { return false }
        if inserted(text, before: before, after: after, selection: selection) { return true }
        let old = Array(normalized(before)), new = Array(normalized(after)), typed = Array(normalized(text))
        guard !typed.isEmpty, old != new else { return false }
        if let selection, let range = selectionRange(selection, in: before),
           Array(normalized(before.replacingCharacters(in: range, with: text))) == new { return true }
        guard new.count == old.count + typed.count else { return false }
        var prefix = 0
        while prefix < old.count, old[prefix] == new[prefix] { prefix += 1 }
        var suffix = 0
        while suffix < old.count, old[old.count - 1 - suffix] == new[new.count - 1 - suffix] { suffix += 1 }
        let first = old.count - suffix
        guard first <= prefix else { return false }
        return (first...prefix).contains { Array(new[$0..<$0 + typed.count]) == typed }
    }

    static func words(_ text: String) -> [String] {
        text.folding(options: [.caseInsensitive, .diacriticInsensitive, .widthInsensitive], locale: nil)
            .split(whereSeparator: { !$0.isLetter && !$0.isNumber }).map(String.init)
    }

    /// Screen text as OCR reads it, compared without case, accents, curly quotes, dash styles or line wrapping.
    static func shown(_ lines: [String]) -> String {
        let folded = lines.joined(separator: " ")
            .folding(options: [.caseInsensitive, .diacriticInsensitive, .widthInsensitive], locale: nil)
        let plain = String(folded.map { character -> Character in
            switch character {
            case "‘", "’", "‚", "′": "'"
            case "“", "”", "„", "″": "\""
            case "–", "—", "−": "-"
            default: character
            }
        })
        return plain.split(whereSeparator: \.isWhitespace).joined(separator: " ")
    }

    static func occurrences(of part: String, in text: String) -> Int {
        guard !part.isEmpty else { return 0 }
        var found = 0
        var from = text.startIndex
        while let range = text.range(of: part, range: from..<text.endIndex) {
            found += 1
            from = text.index(after: range.lowerBound)
        }
        return found
    }

    /// The field shows exactly the typed text, punctuation included, exactly once more than before.
    static func seen(_ text: String, before: [String], after: [String]) -> Bool {
        let typed = shown([text])
        guard !words(text).isEmpty else { return false }
        return occurrences(of: typed, in: shown(after)) == occurrences(of: typed, in: shown(before)) + 1
    }

    /// What the field's own text shows after a write: the typed text once, nothing, the typed text twice or more, or another change.
    static func readback(_ text: String, before: String, after: String, selection: NSRange?) -> Readback {
        if landed(text, before: before, after: after, selection: selection) { return .landed }
        let old = normalized(before), new = normalized(after), typed = normalized(text)
        if old == new { return .unchanged }
        return occurrences(of: typed, in: new) >= occurrences(of: typed, in: old) + 2 ? .twice : .altered
    }

    /// The same, from the screen when the field's text can't be read.
    static func readback(_ text: String, before: [String], after: [String]) -> Readback {
        if seen(text, before: before, after: after) { return .landed }
        let old = shown(before), new = shown(after), typed = shown([text])
        if old == new { return .unchanged }
        return !words(text).isEmpty && occurrences(of: typed, in: new) >= occurrences(of: typed, in: old) + 2 ? .twice : .altered
    }

    static func inserted(_ text: String, before: String?, after: String?, selection: NSRange? = nil) -> Bool {
        guard let before, let after, before != after, !text.isEmpty, let selection,
              let range = selectionRange(selection, in: before) else { return false }
        return before.replacingCharacters(in: range, with: text) == after
    }

    static func selectionRange(_ selection: NSRange, in before: String) -> Range<String.Index>? {
        guard
              selection.location >= 0, selection.length >= 0, selection.location <= before.utf16.count,
              selection.length <= before.utf16.count - selection.location else { return nil }
        return Range(selection, in: before)
    }

    @MainActor
    static func sendKeys(
        _ text: String, canSend: @MainActor () -> Bool, post: @MainActor (String) -> Bool,
        confirmPrefix: @MainActor (String) async -> Bool
    ) async -> Attempt {
        guard !text.isEmpty, text.allSatisfy({ $0.utf16.count <= 16 }) else { return .unavailable }
        var prefix = ""
        for character in text {
            guard canSend(), post(String(character)) else { return prefix.isEmpty ? .unavailable : .interrupted }
            prefix.append(character)
            guard await confirmPrefix(prefix) else { return .interrupted }
        }
        return .sent
    }
}
