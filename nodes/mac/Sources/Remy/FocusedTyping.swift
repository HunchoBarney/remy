import Foundation

enum FocusedTyping {
    enum Attempt: Equatable { case refused, sent, unknown, unavailable }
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
        case .sent, .unknown: return await verify() ? .verified : .unconfirmed
        }
    }

    static func inserted(_ text: String, before: String?, after: String?, selection: NSRange? = nil) -> Bool {
        guard let before, let after, before != after, !text.isEmpty else { return false }
        if let selection {
            guard selection.location >= 0, selection.length >= 0, selection.location <= before.utf16.count,
                  selection.length <= before.utf16.count - selection.location, let range = Range(selection, in: before) else { return false }
            return before.replacingCharacters(in: range, with: text) == after
        }
        guard after.utf16.count == before.utf16.count + text.utf16.count else { return false }
        var start = after.startIndex
        while let range = after.range(of: text, range: start..<after.endIndex) {
            if String(after[..<range.lowerBound]) + after[range.upperBound...] == before { return true }
            start = after.index(after: range.lowerBound)
        }
        return false
    }

    @MainActor
    static func sendKeys(_ text: String, canSend: () -> Bool, send: (String) async throws -> Void) async -> Attempt {
        var sent = false
        var start = text.startIndex
        while start < text.endIndex {
            guard canSend() else { return sent ? .unknown : .unavailable }
            let end = text.index(start, offsetBy: 32, limitedBy: text.endIndex) ?? text.endIndex
            do { try await send(String(text[start..<end])) } catch { return .unknown }
            sent = true
            start = end
        }
        return .sent
    }

    static func rendered(_ text: String, before: [String], after: [String], placeholder: String? = nil) -> Bool {
        let joined: ([String]) -> String = { $0.joined(separator: " ").split(whereSeparator: \.isWhitespace).joined(separator: " ") }
        let text = joined([text]), before = joined(before), after = joined(after)
        guard !text.isEmpty, before != after else { return false }
        if before.isEmpty || placeholder.map({ joined([$0]) == before }) == true { return after == text }
        return inserted(text, before: before, after: after)
            || inserted(text + " ", before: before, after: after)
            || inserted(" " + text, before: before, after: after)
    }
}
