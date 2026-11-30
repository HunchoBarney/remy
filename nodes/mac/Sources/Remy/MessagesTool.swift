import AppKit
import ApplicationServices
import Foundation
import os

/// Messages: read a chat, and send a text only after the person's yes. A
/// name means that person's one-on-one chat; a group chat only when the
/// person says group. No name ("text him") means the chat open in Messages.
/// A text to a person goes through Messages' own AppleScript, straight to
/// their one-on-one chat, found by the phone number or email Contacts has
/// for them; nothing on screen moves. When Messages can't be scripted (no
/// Automation permission, or its dictionary refuses the chat), the text goes
/// through the window instead: the chat is opened in the background, the
/// text set in its field, and Return pressed. When more than one person or
/// chat fits, or only a group does, it answers with a short question
/// instead of guessing. Reading the chat database would need Full Disk
/// Access, so reads use the window.
@MainActor
enum MessagesTool {
    static let names: Set<String> = ["messages_read", "messages_send"]
    private static let bundle = "com.apple.MobileSMS"
    private static let log = Logger(subsystem: "com.karanvirkang.remy", category: "messages")
    /// How long a send waits for a Messages that wasn't running to start, before it asks.
    private static let launchWait: Duration = .seconds(4)
    /// Whether a send may ask macOS for Automation of Messages the first
    /// time. The debug harness turns it off so a run never raises a prompt.
    static var asksForAutomation = true

    private struct Row { let element: AXUIElement; let title: String; let group: Bool }
    private enum Found { case chat(title: String, group: Bool, new: Bool), ask(String) }
    /// `exact`: the one contact whose name or nickname is exactly what he said (or who has that number or email), not a
    /// near or likely match and not a number or email new to him. Only an exact recipient can go without a question.
    private enum Recipient { case person(name: String, names: [String], handles: [String], exact: Bool), ask(String) }
    private enum Scripted { case sent, refused, unknown, stopped }

    /// A send to a named person asks first without waiting on Messages' window: Contacts names the person,
    /// and Messages only has to be running to say whether Remy may script it. Each phase's time goes to the
    /// log (KAR-353: a cold Messages, its window and the sidebar read took 15.7 s of a 32 s send).
    /// `confirm` asks with the question he hears and the send it stands for (the handles or chat, and the words), so his
    /// yes releases only that exact send. `reserveUnasked` lets a text to a contact he named himself go without a
    /// question, on the scripting route only (JARA-116); `releaseUnasked` gives the place back when nothing went out.
    /// `live` is false once the request was stopped or ended: nothing is sent or typed after that.
    static func run(_ tool: String, _ args: [String: JSONValue], confirm: (_ question: String, _ send: String) -> NodeResult?,
                    reserveUnasked: (String) -> String? = { _ in nil }, releaseUnasked: (String) -> Void = { _ in }, live: () -> Bool = { true },
                    script: (String, [String]) async -> AppIntegrations.ScriptOutcome,
                    pressReturn: (Int32, Int) async throws -> Void) async -> NodeResult {
        let started = ContinuousClock.now
        var phases: [String] = []
        var since = started
        let mark = { (phase: String) in
            phases.append("\(phase)=\((ContinuousClock.now - since).milliseconds)")
            since = .now
        }
        defer { log.notice("\(tool, privacy: .public) \(phases.joined(separator: " "), privacy: .public) total=\((ContinuousClock.now - started).milliseconds, privacy: .public)") }
        let asked = args["chat"]?.string?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let text = args["text"]?.string?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if tool == "messages_send", text.isEmpty { return .failed("What should the message say?") }
        if tool == "messages_send", !asked.isEmpty, args["group"]?.bool != true {
            let shown = runningWindow()
            let onScreen = shown.flatMap(openChat)
            let recent = shown.map { rows(in: $0).filter { !$0.group }.map(\.title) } ?? []
            mark("window")
            let scriptable = Task { await mayScript() }
            let found = await recipient(asked, onScreen: onScreen, recent: recent)
            mark("contacts")
            if case .person = found {} else { scriptable.cancel() }
            let done = await scripted(text, to: found, scriptable: { await scriptable.value }, unasked: { reserveUnasked(asked) }, release: releaseUnasked,
                                      live: live, confirm: confirm, script: script)
            mark("automation")
            if let done { return done }
        }
        guard let (pid, window) = await messagesWindow() else { return .failed("Messages didn't open a window.") }
        mark("open")
        let onScreen = openChat(window)
        guard let chat = asked.isEmpty ? onScreen : asked else {
            return .failed("Which chat? Say the person's name, or open their chat in Messages.")
        }
        let wantsGroup = args["group"]?.bool == true || (asked.isEmpty && isGroup(chat))
        if tool == "messages_send", !wantsGroup, asked.isEmpty {
            let found = await recipient(chat, onScreen: onScreen, recent: rows(in: window).filter { !$0.group }.map(\.title))
            mark("contacts")
            if let done = await scripted(text, to: found, scriptable: mayScript, unasked: { nil }, release: { _ in }, live: live,
                                         confirm: confirm, script: script) { return done }
        }
        let title: String, group: Bool, new: Bool
        switch await find(chat, group: wantsGroup, in: window) {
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
        guard let field = first(in: window, where: { identifier($0) == "messageBodyField" }) else {
            return .failed("I can't find the message field in the chat with \(who).")
        }
        let draft = string(field, kAXValueAttribute) ?? ""
        guard draft.isEmpty else { return .failed("There's already unsent text in the chat with \(who), so I left it alone.") }
        let question = new ? "Start a new chat with \(title) and send “\(text)”?"
            : person ? "Send “\(text)” to \(title), one-on-one, in Messages?" : "Send “\(text)” to \(who) in Messages?"
        if let stop = confirm(question, "window|\(title)|\(group)|\(new)|\(text)") { return stop }
        guard live() else { return .failed("This request was stopped, so nothing was sent.") }
        AXUIElementSetAttributeValue(field, kAXValueAttribute as CFString, text as CFTypeRef)
        guard string(field, kAXValueAttribute) == text else {
            AXUIElementSetAttributeValue(field, kAXValueAttribute as CFString, "" as CFTypeRef)
            return .failed("Messages didn't take the text, so nothing was sent.")
        }
        guard let windowID = windowNumber(pid: pid, window: window) else { return .failed("I can't find the Messages window to send from.") }
        guard live() else {
            AXUIElementSetAttributeValue(field, kAXValueAttribute as CFString, "" as CFTypeRef)
            return .failed("This request was stopped, so nothing was sent.")
        }
        do { try await pressReturn(pid, windowID) } catch { return .failed("Messages didn't take the Return key: \(error.localizedDescription)") }
        for _ in 0..<20 {
            try? await Task.sleep(for: .milliseconds(150))
            if (string(field, kAXValueAttribute) ?? "").isEmpty, transcript(window).suffix(3).contains(where: { $0.contains(text) }) {
                return NodeResult(text: "Sent “\(text)” to \(who).")
            }
        }
        return .failed("I pressed Return but can't see “\(text)” in the chat with \(who); check Messages.")
    }

    // MARK: the scripting route

    /// A text to the person Contacts found, through Messages' AppleScript: nil leaves it to the window (no person, or
    /// Messages can't be scripted), and `confirmed` names who it may go to. A contact he asked to text himself goes
    /// without a question (`unasked`, owner and JARA-116, KAR-353); anyone else waits for his yes.
    /// Approval never carries from this route to the window: if the script can't send, the window asks again for the chat it finds.
    private static func scripted(_ text: String, to found: Recipient?, scriptable: () async -> Bool, unasked: () -> String?, release: (String) -> Void,
                                 live: () -> Bool, confirm: (String, String) -> NodeResult?,
                                 script: (String, [String]) async -> AppIntegrations.ScriptOutcome) async -> NodeResult? {
        switch found {
        case .ask(let question)?: return .failed(question)
        case .person(let name, _, let handles, let exact)?:
            guard await scriptable() else { return nil }
            let reserved = exact ? unasked() : nil
            if reserved == nil, let stop = confirm("Send “\(text)” to \(name), one-on-one, in Messages?", "script|\(handles.joined(separator: ","))|\(text)") { return stop }
            switch await send(text, to: handles, live: live, script) {
            case .sent: return NodeResult(text: "Sent “\(text)” to \(name).")
            case .unknown: return .failed("Messages didn't say whether “\(text)” went to \(name), so check Messages before sending it again.")
            case .stopped:
                reserved.map(release)
                return .failed("This request was stopped, so nothing was sent.")
            case .refused:
                reserved.map(release)
                return nil
            }
        case nil: return nil
        }
    }

    /// The person a send goes to, with the numbers and emails Contacts has
    /// for them: a phone number or email as it is, the chat on screen when
    /// it's the one named, else exactly one contact with that name or
    /// nickname, else the contact whose name sounds like it, with Messages'
    /// recent one-on-one chats (`recent`, newest first) breaking near ties.
    /// Nil leaves it to the window (a group, a chat's own name).
    private static func recipient(_ chat: String, onScreen: String?, recent: [String]) async -> Recipient? {
        let shown = onScreen.flatMap { same($0, chat) ? $0 : nil }
        let name = shown ?? chat
        if isHandle(name) {
            let names = await ContactsLookup.names(reaching: name)
            return .person(name: names.first ?? name, names: names + [name], handles: [name], exact: !names.isEmpty)
        }
        if isGroup(name) { return nil }
        let people = await ContactsLookup.people(named: name, recent: recent, reachable: textable) ?? []
        if people.count > 1 { return .ask("Which one: \(ContactsLookup.choices(people.map(\.display)))?") }
        guard let person = people.first else { return nil }
        return .person(name: shown ?? person.display, names: person.names + (shown.map { [$0] } ?? []), handles: person.phones + person.emails,
                       exact: person.names.contains { ContactsLookup.sameName($0, chat) })
    }

    /// Whether Remy may send Apple Events to Messages. macOS answers only
    /// while Messages runs, so a Messages that isn't running is started in
    /// the background, for at most `launchWait`. When macOS hasn't asked
    /// yet, it asks in the background and this send takes the window:
    /// waiting on the person's answer would outlast the brain's call.
    private static func mayScript() async -> Bool {
        let target = NSAppleEventDescriptor(bundleIdentifier: bundle)
        var status = AEDeterminePermissionToAutomateTarget(target.aeDesc, typeWildCard, typeWildCard, false)
        if status == OSStatus(procNotFound), let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundle) {
            let configuration = NSWorkspace.OpenConfiguration()
            configuration.activates = false
            let deadline = ContinuousClock.now + launchWait
            NSWorkspace.shared.openApplication(at: url, configuration: configuration, completionHandler: nil)
            repeat {
                status = AEDeterminePermissionToAutomateTarget(target.aeDesc, typeWildCard, typeWildCard, false)
                if status != OSStatus(procNotFound) || Task.isCancelled { break }
                try? await Task.sleep(for: .milliseconds(100))
            } while ContinuousClock.now < deadline
        }
        guard !Task.isCancelled else { return false }
        if status == noErr { return true }
        guard status == OSStatus(errAEEventWouldRequireUserConsent), asksForAutomation else { return false }
        Task.detached {
            _ = AEDeterminePermissionToAutomateTarget(NSAppleEventDescriptor(bundleIdentifier: "com.apple.MobileSMS").aeDesc, typeWildCard, typeWildCard, true)
        }
        return false
    }

    static let chatIDsScript = """
        on run argv
            tell application id "com.apple.MobileSMS" to return id of every chat
        end run
        """

    /// Sends argv item 2 to the chat with id item 4, or with item 3 "participant"
    /// to the iMessage participant with handle item 4.
    static let sendScript = """
        on run argv
            tell application id "com.apple.MobileSMS"
                if item 3 of argv is "chat" then
                    send (item 2 of argv) to chat id (item 4 of argv)
                else
                    send (item 2 of argv) to participant (item 4 of argv) of (1st account whose service type = iMessage)
                end if
            end tell
            return "sent"
        end run
        """

    /// The person's existing one-on-one chat, else a new iMessage to their
    /// first handle. A script that errors never sent, so the window can try;
    /// one that ran out of time may have, so it isn't tried again.
    private static func send(_ text: String, to handles: [String], live: () -> Bool, _ script: (String, [String]) async -> AppIntegrations.ScriptOutcome) async -> Scripted {
        guard live() else { return .stopped }
        guard case .done(let list) = await script(chatIDsScript, []), let first = handles.first else { return .refused }
        var tries: [[String]] = []
        if let id = directChat(for: handles, among: list.components(separatedBy: ", ")) { tries.append([text, "chat", id]) }
        tries.append([text, "participant", participantHandle(first)])
        for arguments in tries {
            guard live() else { return .stopped }
            switch await script(sendScript, arguments) {
            case .done: return .sent
            case .timedOut: return .unknown
            case .failed: continue
            }
        }
        return .refused
    }

    /// The one-on-one chat id ("any;-;+15035550100") for one of these handles,
    /// iMessage before RCS before SMS.
    static func directChat(for handles: [String], among ids: [String]) -> String? {
        let rank = ["any": 0, "iMessage": 0, "RCS": 1, "SMS": 2]
        let parts = { (id: String) in id.split(separator: ";", maxSplits: 2, omittingEmptySubsequences: false).map(String.init) }
        return ids.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { id in let p = parts(id); return p.count == 3 && p[1] == "-" && handles.contains { sameHandle(p[2], $0) } }
            .min { rank[parts($0)[0]] ?? 3 < rank[parts($1)[0]] ?? 3 }
    }

    /// The same email ignoring case, or the same phone number however it's written.
    /// Two numbers that both carry a country code must match exactly.
    static func sameHandle(_ a: String, _ b: String) -> Bool {
        if a.contains("@") || b.contains("@") { return a.lowercased() == b.lowercased() }
        let x = participantHandle(a), y = participantHandle(b)
        guard x.filter(\.isNumber).count >= 7, y.filter(\.isNumber).count >= 7 else { return false }
        if x.hasPrefix("+"), y.hasPrefix("+") { return x == y }
        return x.count >= 10 && y.count >= 10 ? x.suffix(10) == y.suffix(10) : x == y
    }

    /// A handle as Messages addresses it: an email as it is; a phone number
    /// in digits, with +1 for a ten-digit North American number.
    static func participantHandle(_ handle: String) -> String {
        if handle.contains("@") { return handle }
        let digits = handle.filter(\.isNumber)
        if handle.trimmingCharacters(in: .whitespaces).hasPrefix("+") { return "+" + digits }
        if digits.count == 11, digits.hasPrefix("1") { return "+" + digits }
        return digits.count == 10 ? "+1" + digits : digits
    }

    /// A contact Messages can reach: one with a phone number or an email.
    private static let textable: @Sendable (ContactsLookup.Person) -> Bool = { !($0.phones + $0.emails).isEmpty }

    private static func isHandle(_ text: String) -> Bool {
        let handle = text.replacingOccurrences(of: " ", with: "")
        return handle.contains("@") || handle.range(of: #"^\+?[0-9()\-.]{7,}$"#, options: .regularExpression) != nil
    }

    /// A title is a person's one-on-one when it's a phone number or email, or
    /// exactly a contact's name. A group the person named looks like any
    /// other row in Messages, so anything else is only "the chat".
    private static func isPerson(_ title: String) async -> Bool {
        if title.contains("@") || !title.contains(where: \.isLetter) { return true }
        return (await ContactsLookup.people(named: title) ?? []).contains { $0.names.contains { ContactsLookup.sameName($0, title) } }
    }

    // MARK: finding the chat in the window

    /// In order: a phone number or email, the chat on screen, a chat with
    /// exactly that name in the list or the search, the contact with that
    /// name or nickname (opening or starting their one-on-one), then a chat
    /// with a close name.
    private static func find(_ chat: String, group wantsGroup: Bool, in window: AXUIElement) async -> Found {
        if isHandle(chat) {
            let handle = chat.replacingOccurrences(of: " ", with: "")
            let found = await open(handle: handle, as: [chat], in: window)
            guard case .ask = found, let title = openChat(window), !isGroup(title),
                  await ContactsLookup.names(reaching: handle).contains(where: { same(title, $0) }) else { return found }
            return .chat(title: title, group: false, new: transcript(window).isEmpty)
        }
        if let title = openChat(window), same(title, chat), wantsGroup || !isGroup(title) {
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
            let people = await ContactsLookup.people(named: chat, recent: rows.filter { !$0.group }.map(\.title), reachable: textable) ?? []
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
        return .ask("Nobody in Contacts or Messages sounds like \(chat).")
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
        // A Messages that has just launched can drop the first press or take
        // seconds to show the chat, so the press repeats while it waits.
        for attempt in 0..<50 {
            if attempt % 15 == 0 { AXUIElementPerformAction(row.element, kAXPressAction as CFString) }
            if let title = openChat(window), same(title, row.title) { return .chat(title: title, group: row.group, new: false) }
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
        for _ in 0..<40 {
            try? await Task.sleep(for: .milliseconds(100))
            if let title = openChat(window), !isGroup(title), (names + [handle]).contains(where: { same(title, $0) }) {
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

    /// The sidebar's rows (in ConversationList since macOS 26.2). A row's
    /// description is "title, preview, time"; a group without a name
    /// lists its people as "A,  B & C", with two spaces after each comma.
    private static func rows(in window: AXUIElement) -> [Row] {
        guard let sidebar = first(in: window, where: { identifier($0) == "ConversationList" })
                ?? first(in: window, where: { identifier($0) == "CKConversationListCollectionView" }) else { return [] }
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

    /// Messages' window when Messages already runs; nil rather than starting it.
    private static func runningWindow() -> AXUIElement? { windows().first }

    private static func windows() -> [AXUIElement] {
        guard let app = NSRunningApplication.runningApplications(withBundleIdentifier: bundle).first else { return [] }
        return elements(AXUIElementCreateApplication(app.processIdentifier), kAXWindowsAttribute)
    }

    /// The chat open in the window, by the window's title: the chat's full
    /// name. The header button above the transcript only reads the first
    /// name, with the shared location after it on macOS 26.
    private static func openChat(_ window: AXUIElement) -> String? {
        guard first(in: window, where: { identifier($0) == "ConversationTitle" }) != nil,
              let title = string(window, kAXTitleAttribute), !title.isEmpty else { return nil }
        return title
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
