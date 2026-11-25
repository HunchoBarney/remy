import AppKit
import ApplicationServices
import Foundation

/// Messages through its accessibility outline, in the background: open a
/// chat, read its last messages, and reply. A name means that person's
/// one-on-one chat; a group chat only when the person says group. When more
/// than one person or chat fits, or only a group does, it answers with a
/// short question instead of guessing. A reply always asks first, naming
/// the person and whether it's a one-on-one or a group, and is checked in
/// the transcript afterwards. Messages' AppleScript send is unreliable on
/// macOS 26, and reading the chat database would need Full Disk Access, so
/// this uses the window; Contacts finds someone with no chat yet.
@MainActor
enum MessagesTool {
    static let names: Set<String> = ["messages_read", "messages_send"]
    private static let bundle = "com.apple.MobileSMS"

    private struct Row { let element: AXUIElement; let title: String; let group: Bool }
    private enum Found { case chat(title: String, group: Bool, new: Bool), ask(String) }

    static func run(_ tool: String, _ args: [String: JSONValue], confirm: (String) -> NodeResult?,
                    pressReturn: (Int32, Int) async throws -> Void) async -> NodeResult {
        let chat = args["chat"]?.string?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard !chat.isEmpty else { return .failed("Which chat? Say the person's or group's name.") }
        guard let (pid, window) = await messagesWindow() else { return .failed("Messages didn't open a window.") }
        let title: String, group: Bool, new: Bool
        switch await find(chat, group: args["group"]?.bool == true, in: window) {
        case .ask(let question): return .failed(question)
        case .chat(let t, let g, let n): (title, group, new) = (t, g, n)
        }
        let person = group ? false : await isPerson(title)
        let who = group ? "the group \(title)" : person ? title : "the chat “\(title)”"
        if tool == "messages_read" {
            if new { return NodeResult(text: "There are no messages with \(who) yet.") }
            let count = min(max(args["count"]?.integer ?? 8, 1), 30)
            let messages = transcript(window)
            guard !messages.isEmpty else { return NodeResult(text: "The chat with \(who) has no messages I can read.") }
            return NodeResult(text: "Last messages with \(who)\(person ? " (one-on-one)" : ""), oldest first: " + messages.suffix(count).joined(separator: "; ") + ".")
        }
        let text = args["text"]?.string?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard !text.isEmpty else { return .failed("What should the message say?") }
        guard let field = first(in: window, where: { identifier($0) == "messageBodyField" }) else {
            return .failed("I can't find the message field in the chat with \(who).")
        }
        let draft = string(field, kAXValueAttribute) ?? ""
        guard draft.isEmpty else { return .failed("There's already unsent text in the chat with \(who), so I left it alone.") }
        let question = new ? "Start a new chat with \(title) and send “\(text)”?"
            : person ? "Send “\(text)” to \(title), one-on-one, in Messages?" : "Send “\(text)” to \(who) in Messages?"
        if let stop = confirm(question) { return stop }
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
                return NodeResult(text: "Sent “\(text)” to \(who).")
            }
        }
        return .failed("I pressed Return but can't see “\(text)” in the chat with \(who); check Messages.")
    }

    /// A title is a person's one-on-one when it's a phone number or email, or
    /// exactly a contact's name. A group the person named looks like any
    /// other row in Messages, so anything else is only "the chat".
    private static func isPerson(_ title: String) async -> Bool {
        if title.contains("@") || !title.contains(where: \.isLetter) { return true }
        return (await ContactsLookup.people(named: title) ?? []).contains { $0.names.contains { ContactsLookup.sameName($0, title) } }
    }

    // MARK: finding the chat

    /// In order: a phone number or email, the chat on screen, a chat with
    /// exactly that name in the list or the search, the contact with that
    /// name or nickname (opening or starting their one-on-one), then a chat
    /// with a close name.
    private static func find(_ chat: String, group wantsGroup: Bool, in window: AXUIElement) async -> Found {
        let handle = chat.replacingOccurrences(of: " ", with: "")
        if handle.contains("@") || handle.range(of: #"^\+?[0-9()\-.]{7,}$"#, options: .regularExpression) != nil {
            let found = await open(handle: handle, as: [chat], in: window)
            guard case .ask = found, let title = currentTitle(window), !isGroup(title),
                  await ContactsLookup.names(reaching: handle).contains(where: { same(title, $0) }) else { return found }
            return .chat(title: title, group: false, new: transcript(window).isEmpty)
        }
        if let title = currentTitle(window), same(title, chat), isGroup(title) == wantsGroup {
            return .chat(title: title, group: wantsGroup, new: transcript(window).isEmpty)
        }
        var rows = rows(in: window)
        if let found = await pick(chat, group: wantsGroup, loosely: false, from: rows, in: window) { return found }
        let search = first(in: window, where: { string($0, kAXSubroleAttribute) == "AXSearchField" })
        defer { if let search { AXUIElementSetAttributeValue(search, kAXValueAttribute as CFString, "" as CFTypeRef) } }
        if let search {
            AXUIElementSetAttributeValue(search, kAXValueAttribute as CFString, chat as CFTypeRef)
            let before = rows.map(\.title)
            for _ in 0..<8 {
                try? await Task.sleep(for: .milliseconds(200))
                rows = self.rows(in: window)
                if rows.map(\.title) != before { break }
            }
            if let found = await pick(chat, group: wantsGroup, loosely: false, from: rows, in: window) { return found }
        }
        if !wantsGroup {
            let people = (await ContactsLookup.people(named: chat) ?? []).filter { !($0.phones + $0.emails).isEmpty }
            if people.count > 1 { return .ask("Which one: \(ContactsLookup.choices(people.map(\.display)))?") }
            if let person = people.first {
                return await open(handle: (person.phones + person.emails)[0], as: person.names, in: window)
            }
        }
        if let found = await pick(chat, group: wantsGroup, loosely: true, from: rows, in: window) { return found }
        if wantsGroup { return .ask("I can't find a group chat called \(chat).") }
        if let group = rows.first(where: { $0.group && contains($0.title, chat) }) {
            return .ask("I can't find a one-on-one chat with \(chat), only the group \(group.title). Message the group, or someone else?")
        }
        return .ask("I can't find a chat or a contact called \(chat). What's their name in Contacts?")
    }

    /// Exactly one fitting chat opens; several ask which; none returns nil.
    /// Loosely takes close names, and for a group one of its members.
    private static func pick(_ chat: String, group wantsGroup: Bool, loosely: Bool, from rows: [Row], in window: AXUIElement) async -> Found? {
        let kind = rows.filter { $0.group == wantsGroup || (wantsGroup && same($0.title, chat)) }
        let fits = loosely ? kind.filter { close($0.title, chat) || (wantsGroup && contains($0.title, chat)) }
            : kind.filter { same($0.title, chat) }
        let titles = Array(Set(fits.map(\.title)))
        if titles.count > 1 { return .ask("Which \(wantsGroup ? "group" : "one"): \(ContactsLookup.choices(titles))?") }
        guard let row = fits.first else { return nil }
        AXUIElementPerformAction(row.element, kAXPressAction as CFString)
        for _ in 0..<20 {
            if let title = currentTitle(window), same(title, row.title) { return .chat(title: title, group: row.group, new: false) }
            try? await Task.sleep(for: .milliseconds(100))
        }
        return .ask("I pressed the chat with \(row.title), but Messages didn't open it.")
    }

    /// Opens a one-on-one chat by phone number or email, in the background;
    /// it counts only when the window switches to a chat with one of the names.
    private static func open(handle: String, as names: [String], in window: AXUIElement) async -> Found {
        guard let url = URL(string: "imessage:" + (handle.addingPercentEncoding(withAllowedCharacters: .urlUserAllowed) ?? handle)),
              let app = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundle) else { return .ask("Messages can't open \(handle).") }
        let configuration = NSWorkspace.OpenConfiguration()
        configuration.activates = false
        _ = try? await NSWorkspace.shared.open([url], withApplicationAt: app, configuration: configuration)
        for _ in 0..<20 {
            try? await Task.sleep(for: .milliseconds(100))
            if let title = currentTitle(window), !isGroup(title), (names + [handle]).contains(where: { same(title, $0) }) {
                var empty = transcript(window).isEmpty
                for _ in 0..<5 where empty {
                    try? await Task.sleep(for: .milliseconds(120))
                    empty = transcript(window).isEmpty
                }
                return .chat(title: title, group: false, new: empty)
            }
        }
        return .ask("Messages didn't open a chat with \(names.first ?? handle).")
    }

    // MARK: names

    /// A row's description is "title, preview, time"; a group without a name
    /// lists its people as "A,  B & C", with two spaces after each comma.
    private static func rows(in window: AXUIElement) -> [Row] {
        guard let sidebar = first(in: window, where: { identifier($0) == "CKConversationListCollectionView" }) else { return [] }
        return all(in: sidebar) { string($0, kAXRoleAttribute) == kAXStaticTextRole }.compactMap { element in
            guard let description = string(element, kAXDescriptionAttribute), !description.isEmpty else { return nil }
            let end = description.range(of: #", (?=\S)"#, options: .regularExpression)?.lowerBound ?? description.endIndex
            let title = String(description[..<end])
            return Row(element: element, title: title, group: title.contains(",  ") || title.contains(" & "))
        }
    }

    private static func isGroup(_ title: String) -> Bool { title.contains(", ") || title.contains(" & ") }

    private static func same(_ title: String, _ chat: String) -> Bool {
        if ContactsLookup.sameName(title, chat) { return true }
        let digits = { (text: String) in text.filter(\.isNumber) }
        let a = digits(title), b = digits(chat)
        return a.count >= 7 && b.count >= 7 && (a.hasSuffix(b) || b.hasSuffix(a)) && !title.contains(where: \.isLetter)
    }

    private static func close(_ title: String, _ chat: String) -> Bool { ContactsLookup.closeName(title, chat) }

    /// A group's member list contains the person's whole name.
    private static func contains(_ title: String, _ chat: String) -> Bool {
        title.replacingOccurrences(of: " & ", with: ", ").components(separatedBy: ",")
            .contains { ContactsLookup.sameName($0, chat) || ContactsLookup.closeName($0, chat) }
    }

    // MARK: the window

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

    /// The open chat's name: the window's title. On macOS 26 the title bar's
    /// ConversationTitle description adds more than the name, so it is only
    /// the fallback when the window has no chat title.
    private static func currentTitle(_ window: AXUIElement) -> String? {
        string(window, kAXTitleAttribute).flatMap { $0.isEmpty || $0 == "Messages" ? nil : $0 }
            ?? first(in: window, where: { identifier($0) == "ConversationTitle" }).flatMap { string($0, kAXDescriptionAttribute) }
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

    private static func all(in root: AXUIElement, depth: Int = 0, where matches: (AXUIElement) -> Bool) -> [AXUIElement] {
        guard depth < 10 else { return [] }
        return (matches(root) ? [root] : []) + elements(root, kAXChildrenAttribute).flatMap { all(in: $0, depth: depth + 1, where: matches) }
    }
}
