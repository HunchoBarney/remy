import AppKit
import ApplicationServices
import Foundation

/// Messages through its accessibility outline, in the background: open a
/// chat by name (or by phone number or email for a new one), read its last
/// messages, and reply. A reply always asks the person first with the exact
/// words and the chat, and is checked in the transcript afterwards.
/// Messages' AppleScript send is unreliable on macOS 26, and reading the
/// chat database would need Full Disk Access, so this uses the window.
@MainActor
enum MessagesTool {
    static let names: Set<String> = ["messages_read", "messages_send"]
    private static let bundle = "com.apple.MobileSMS"
    /// The title each asked-for chat opened as, so a follow-up finds it on screen at once.
    private static var opened: [String: String] = [:]

    static func run(_ tool: String, _ args: [String: JSONValue], confirm: (String) -> NodeResult?,
                    pressReturn: (Int32, Int) async throws -> Void) async -> NodeResult {
        let chat = args["chat"]?.string?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard !chat.isEmpty else { return .failed("Which chat? Say the person's or group's name.") }
        guard let (pid, window) = await messagesWindow() else { return .failed("Messages didn't open a window.") }
        guard let title = await open(chat, in: window) else {
            return .failed("There's no Messages chat with “\(chat)” in the list or the search.")
        }
        if tool == "messages_read" {
            let count = min(max(args["count"]?.integer ?? 8, 1), 30)
            let messages = transcript(window)
            guard !messages.isEmpty else { return NodeResult(text: "The chat with \(title) has no messages I can read.") }
            return NodeResult(text: "Last messages with \(title), oldest first: " + messages.suffix(count).joined(separator: "; ") + ".")
        }
        let text = args["text"]?.string?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard !text.isEmpty else { return .failed("What should the message say?") }
        guard let field = first(in: window, where: { identifier($0) == "messageBodyField" }) else {
            return .failed("I can't find the message field in \(title).")
        }
        let draft = string(field, kAXValueAttribute) ?? ""
        guard draft.isEmpty else { return .failed("There's already unsent text in the chat with \(title), so I left it alone.") }
        if let stop = confirm("Send “\(text)” to \(title) in Messages?") { return stop }
        AXUIElementSetAttributeValue(field, kAXValueAttribute as CFString, text as CFTypeRef)
        guard string(field, kAXValueAttribute) == text else {
            AXUIElementSetAttributeValue(field, kAXValueAttribute as CFString, "" as CFTypeRef)
            return .failed("Messages didn't take the text, so nothing was sent.")
        }
        guard let windowID = windowNumber(pid: pid, window: window) else { return .failed("I can't find the Messages window to send from.") }
        do { try await pressReturn(pid, windowID) } catch { return .failed("Messages didn't take the Return key: \(error.localizedDescription)") }
        for _ in 0..<20 {
            try? await Task.sleep(for: .milliseconds(150))
            if (string(field, kAXValueAttribute) ?? "").isEmpty, transcript(window).suffix(3).contains(where: { $0.contains(text) }) {
                return NodeResult(text: "Sent “\(text)” to \(title).")
            }
        }
        return .failed("I pressed Return but can't see “\(text)” in the chat with \(title); check Messages.")
    }

    /// Messages' window, opening Messages in the background if it isn't running.
    private static func messagesWindow() async -> (Int32, AXUIElement)? {
        if NSRunningApplication.runningApplications(withBundleIdentifier: bundle).isEmpty || windows().isEmpty {
            guard let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundle) else { return nil }
            let configuration = NSWorkspace.OpenConfiguration()
            configuration.activates = false
            _ = try? await NSWorkspace.shared.openApplication(at: url, configuration: configuration)
        }
        for _ in 0..<30 {
            if let app = NSRunningApplication.runningApplications(withBundleIdentifier: bundle).first, let window = windows().first {
                return (app.processIdentifier, window)
            }
            try? await Task.sleep(for: .milliseconds(150))
        }
        return nil
    }

    private static func windows() -> [AXUIElement] {
        guard let app = NSRunningApplication.runningApplications(withBundleIdentifier: bundle).first else { return [] }
        return elements(AXUIElementCreateApplication(app.processIdentifier), kAXWindowsAttribute)
    }

    /// Opens the chat and returns its title: the chat on screen, a row in the
    /// list, a search, or for a phone number or email, a new conversation.
    private static func open(_ chat: String, in window: AXUIElement) async -> String? {
        let key = chat.lowercased()
        if let title = currentTitle(window), matches(title, chat) || opened[key] == title { return title }
        let handle = chat.replacingOccurrences(of: " ", with: "")
        let isHandle = handle.contains("@") || handle.range(of: #"^\+?[0-9()\-.]{7,}$"#, options: .regularExpression) != nil
        if !isHandle, let row = row(named: chat, in: window), let title = await press(row, expecting: chat, in: window) {
            opened[key] = title
            return title
        }
        if !isHandle, let search = first(in: window, where: { string($0, kAXSubroleAttribute) == "AXSearchField" }) {
            AXUIElementSetAttributeValue(search, kAXValueAttribute as CFString, chat as CFTypeRef)
            defer { AXUIElementSetAttributeValue(search, kAXValueAttribute as CFString, "" as CFTypeRef) }
            for _ in 0..<10 {
                try? await Task.sleep(for: .milliseconds(200))
                if let row = row(named: chat, in: window), let title = await press(row, expecting: chat, in: window) {
                    opened[key] = title
                    return title
                }
            }
        }
        guard isHandle, let url = URL(string: "imessage:" + (handle.addingPercentEncoding(withAllowedCharacters: .urlUserAllowed) ?? handle)),
              let app = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundle) else { return nil }
        let before = currentTitle(window)
        let configuration = NSWorkspace.OpenConfiguration()
        configuration.activates = false
        _ = try? await NSWorkspace.shared.open([url], withApplicationAt: app, configuration: configuration)
        for _ in 0..<20 {
            try? await Task.sleep(for: .milliseconds(100))
            if let title = currentTitle(window), !title.isEmpty, title != before || opened[key] == title {
                opened[key] = title
                return title
            }
        }
        return nil
    }

    private static func press(_ row: AXUIElement, expecting chat: String, in window: AXUIElement) async -> String? {
        AXUIElementPerformAction(row, kAXPressAction as CFString)
        for _ in 0..<20 {
            if let title = currentTitle(window), matches(title, chat) { return title }
            try? await Task.sleep(for: .milliseconds(100))
        }
        return currentTitle(window)
    }

    /// A conversation row whose name (the first part of its description) is the chat.
    private static func row(named chat: String, in window: AXUIElement) -> AXUIElement? {
        guard let list = first(in: window, where: { identifier($0) == "ConversationList" }) else { return nil }
        return elements(list, kAXChildrenAttribute).first { row in
            let parts = (string(row, kAXDescriptionAttribute) ?? "").components(separatedBy: ", ")
            return parts.prefix(2).contains { matches($0, chat) }
        }
    }

    private static func currentTitle(_ window: AXUIElement) -> String? {
        first(in: window, where: { identifier($0) == "ConversationTitle" }).flatMap { string($0, kAXDescriptionAttribute) }
    }

    private static func matches(_ title: String, _ chat: String) -> Bool {
        let plain = { (text: String) in
            text.folding(options: [.caseInsensitive, .diacriticInsensitive], locale: nil).filter { !$0.isWhitespace && !"()-.".contains($0) }
        }
        let a = plain(title), b = plain(chat)
        guard !b.isEmpty else { return false }
        if a == b { return true }
        let number = { (text: String) in text.count >= 7 && text.allSatisfy { $0.isNumber || $0 == "+" } }
        return number(a) && number(b) && (a.hasSuffix(b) || b.hasSuffix(a))
    }

    /// Each bubble's description (sender, words, time) in order, with the transcript's time stamps.
    private static func transcript(_ window: AXUIElement) -> [String] {
        guard let view = first(in: window, where: { identifier($0) == "TranscriptCollectionView" }) else { return [] }
        return elements(view, kAXChildrenAttribute).compactMap { item in
            if let text = string(item, kAXDescriptionAttribute), !text.isEmpty { return text }
            return elements(item, kAXChildrenAttribute).compactMap { string($0, kAXDescriptionAttribute) }.first { !$0.isEmpty }
        }
    }

    private static func windowNumber(pid: Int32, window: AXUIElement) -> Int? {
        var position = CGPoint.zero
        if let value = attribute(window, kAXPositionAttribute) { AXValueGetValue(value as! AXValue, .cgPoint, &position) }
        let windows = CGWindowListCopyWindowInfo([.optionAll], kCGNullWindowID) as? [[CFString: Any]] ?? []
        let mine = windows.filter { ($0[kCGWindowOwnerPID] as? Int32) == pid && ($0[kCGWindowLayer] as? Int) == 0 }
        let placed = mine.first { window in
            guard let bounds = window[kCGWindowBounds] as? NSDictionary, let frame = CGRect(dictionaryRepresentation: bounds) else { return false }
            return abs(frame.minX - position.x) < 2 && abs(frame.minY - position.y) < 2
        }
        return (placed ?? mine.first)?[kCGWindowNumber] as? Int
    }

    // MARK: accessibility reads

    private static func attribute(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
        var value: CFTypeRef?
        return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value : nil
    }

    private static func string(_ element: AXUIElement, _ name: String) -> String? { attribute(element, name) as? String }
    private static func identifier(_ element: AXUIElement) -> String? { string(element, kAXIdentifierAttribute) }
    private static func elements(_ element: AXUIElement, _ name: String) -> [AXUIElement] { attribute(element, name) as? [AXUIElement] ?? [] }

    private static func first(in root: AXUIElement, depth: Int = 0, where matches: (AXUIElement) -> Bool) -> AXUIElement? {
        if matches(root) { return root }
        guard depth < 12 else { return nil }
        for child in elements(root, kAXChildrenAttribute) {
            if identifier(child) == "TranscriptCollectionView", !matches(child) { continue }
            if let found = first(in: child, depth: depth + 1, where: matches) { return found }
        }
        return nil
    }
}
