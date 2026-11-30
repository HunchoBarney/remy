import Foundation

enum FocusedTyping {
    enum Attempt: Equatable { case refused, sent, unknown, interrupted, unavailable }
    enum Outcome: Equatable { case verified, notTyped, unconfirmed }

    @MainActor
    static func deliver(
        keysFirst: Bool, ax: () -> Attempt, keys: () async -> Attempt,
        verify: () async -> Bool
    ) async -> Outcome {
        var attempt: Attempt
        if keysFirst {
            attempt = await keys()
        } else {
            attempt = ax()
            if attempt == .refused { attempt = await keys() }
        }
        switch attempt {
        case .refused, .unavailable: return .notTyped
        case .interrupted: return .unconfirmed
        case .sent, .unknown: return await verify() ? .verified : .unconfirmed
        }
    }

    static func inserted(_ text: String, before: String?, after: String?, selection: NSRange? = nil) -> Bool {
        guard let before, let after, before != after, !text.isEmpty, let selection,
              selection.location >= 0, selection.length >= 0, selection.location <= before.utf16.count,
              selection.length <= before.utf16.count - selection.location, let range = Range(selection, in: before) else { return false }
        return before.replacingCharacters(in: range, with: text) == after
    }

    @MainActor
    static func sendKeys(
        _ text: String, canSend: () -> Bool, post: (String) -> Bool, confirmPrefix: (String) async -> Bool
    ) async -> Attempt {
        guard !text.isEmpty, text.allSatisfy({ $0.utf16.count <= 16 }) else { return .unavailable }
        var start = text.startIndex
        while start < text.endIndex {
            var end = start
            var units = 0
            var endOfVisibleText: String.Index?
            while end < text.endIndex, units + text[end].utf16.count <= 16 {
                let character = text[end]
                units += character.utf16.count
                text.formIndex(after: &end)
                if !character.isWhitespace { endOfVisibleText = end }
            }
            if end < text.endIndex, let endOfVisibleText { end = endOfVisibleText }
            guard canSend(), post(String(text[start..<end])) else {
                return start == text.startIndex ? .unavailable : .interrupted
            }
            if end < text.endIndex, !(await confirmPrefix(String(text[..<end]))) { return .interrupted }
            start = end
        }
        return .sent
    }

    static func rendered(
        _ text: String, before: [String], after: [String], beforeValue: String?, afterValue: String?,
        selection: NSRange?, placeholder: String?
    ) -> Bool {
        guard after.count == 1, let new = after.first, before != after, !text.isEmpty,
              text.first?.isWhitespace == false, text.last?.isWhitespace == false,
              !text.contains("  "), !text.contains(where: { $0.isWhitespace && $0 != " " }) else { return false }
        let startedAtPlaceholder = placeholder.map { before == [$0] } == true
        if before.isEmpty || startedAtPlaceholder {
            return (beforeValue == "" || (beforeValue == nil && startedAtPlaceholder))
                && (afterValue == nil || afterValue == beforeValue || afterValue == text) && new == text
        }
        guard before.count == 1, let old = before.first, beforeValue == old, afterValue == new, let selection else { return false }
        return inserted(text, before: old, after: new, selection: selection)
    }
}
