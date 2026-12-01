import Foundation
import IOKit

enum FocusedTyping {
    static let experimentalKeysPreference = "experimentalFocusedTypingKeys"
    enum Attempt: Equatable { case refused, sent, verified, unknown, interrupted, unavailable }
    enum Outcome: Equatable { case verified, notTyped, unconfirmed }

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

    @MainActor
    static func deliver(
        tryAX: Bool, ax: @MainActor () -> Attempt, fallback: @MainActor () async -> Attempt,
        verify: @MainActor () async -> Bool
    ) async -> Outcome {
        var attempt = tryAX ? ax() : .refused
        if attempt == .refused { attempt = await fallback() }
        switch attempt {
        case .refused, .unavailable: return .notTyped
        case .verified: return .verified
        case .interrupted: return .unconfirmed
        case .sent, .unknown: return await verify() ? .verified : .unconfirmed
        }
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

    static func rendered(
        _ text: String, before: [String], after: [String], beforeValue: String?, afterValue: String?,
        selection: NSRange?, placeholder: String?
    ) -> Bool {
        guard after.count == 1, let new = after.first, before != after, !text.isEmpty,
              !before.joined(separator: " ").contains(text),
              text.first?.isWhitespace == false, text.last?.isWhitespace == false,
              !text.contains("  "), !text.contains(where: { $0.isWhitespace && $0 != " " }) else { return false }
        if before.isEmpty || placeholder.map({ before == [$0] }) == true {
            return beforeValue == "" && afterValue == text && new == text
        }
        guard before.count == 1, let old = before.first, beforeValue == old, afterValue == new, let selection else { return false }
        return inserted(text, before: old, after: new, selection: selection)
    }
}
