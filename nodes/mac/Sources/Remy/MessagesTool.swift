import AppKit
import ApplicationServices
import Foundation
import os

/// Messages: read a chat, and send a text only after the person's yes. A
/// name means that person's one-on-one chat; a group chat only when the
/// person says group. No name ("text him") means the chat open in Messages.
/// A text to a person goes through Messages' own AppleScript, straight to
/// their one-on-one chat, found by the phone number or email Contacts has
/// for them; nothing on screen moves. Screen-driven sending is disabled. When more than one person or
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
    enum Recipient { case person(name: String, names: [String], handles: [String]), ask(String) }
    /// Texts the script route couldn't send, by handles and words, and when. The window asked about them instead, so
    /// his yes to that question replays the send straight to the window, not back into the script's question.
    private static var refused: [String: ContinuousClock.Instant] = [:]

    /// A send to a named person asks first without waiting on Messages' window: Contacts names the person,
    /// and Messages only has to be running to say whether Remy may script it. Each phase's time goes to the
    /// log (KAR-353: a cold Messages, its window and the sidebar read took 15.7 s of a 32 s send).
    /// `confirm` asks with the question he hears and the send it stands for (the handles or chat, and the words), so his
    /// yes releases only that exact send.
    /// `live` is false once the request was stopped or ended: nothing is sent or typed after that.
    static func run(_ tool: String, _ args: [String: JSONValue], confirm: (_ question: String, _ send: String) -> NodeResult?,
                    live: () -> Bool = { true },
                    script: (String, [String]) async -> AppIntegrations.ScriptOutcome) async -> NodeResult {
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
        if tool == "messages_send" {
            guard !asked.isEmpty, args["group"]?.bool != true else { return .failed(MacCuaReleaseCut.refusal) }
            let shown = runningWindow()
            let onScreen = shown.flatMap(openChat)
            let recent = shown.map { rows(in: $0).filter { !$0.group }.map(\.title) } ?? []
            mark("window")
            let scriptable = Task { await mayScript() }
            let found = await recipient(asked, onScreen: onScreen, recent: recent)
            mark("contacts")
            if case .person = found {} else { scriptable.cancel() }
            let done = await scripted(text, to: found, scriptable: { await scriptable.value }, live: live, confirm: confirm, script: script)
            mark("automation")
            return done ?? .failed(MacCuaReleaseCut.refusal)
        }
        guard let window = runningWindow(), let title = openChat(window) else {
            return .failed("Open the Messages chat you want me to read.")
        }
        guard asked.isEmpty || same(title, asked) else {
            return .failed("I can only read the chat that's open. Open the chat you want me to read.")
        }
        let group = isGroup(title)
        guard args["group"]?.bool != true || group else {
            return .failed("Open the group chat you want me to read.")
        }
        let person = group ? false : await isPerson(title)
        guard openChat(window) == title else { return .failed("The open chat changed, so I didn't read it.") }
        let who = group ? "the group \(title)" : person ? title : "the chat “\(title)”"
        let count = min(max(args["count"]?.integer ?? 8, 1), 30)
        let messages = transcript(window)
        guard !messages.isEmpty else { return NodeResult(text: "The chat with \(who) has no messages I can read.") }
        return NodeResult(text: "Last messages with \(who)\(person ? " (one-on-one)" : ""), oldest first: " + messages.suffix(count).joined(separator: "; ") + ".")
    }

    // MARK: the scripting route

    /// A text to the person Contacts found, through Messages' AppleScript: nil means the route cannot send. His yes releases these words to this contact's own numbers and
    /// emails, and the Mac picks which one (their existing one-on-one chat, else their first handle), so a chat list that
    /// fills in between the question and his yes keeps one question. Approval never carries from this route to the
    /// window: if the script can't send, the window asks again for the chat it finds.
    static func scripted(_ text: String, to found: Recipient?, scriptable: () async -> Bool, live: () -> Bool,
                         confirm: (String, String) -> NodeResult?,
                         script: (String, [String]) async -> AppIntegrations.ScriptOutcome) async -> NodeResult? {
        switch found {
        case .ask(let question)?: return .failed(question)
        case .person(let name, _, let handles)?:
            let key = "\(handles.joined(separator: ","))|\(text)"
            refused = refused.filter { ContinuousClock.now - $0.value < LocalConsent.questionLifetime }
            if refused[key] != nil { return nil }
            guard await scriptable() else {
                refused[key] = .now
                return nil
            }
            guard live() else { return .failed("This request was stopped, so nothing was sent.") }
            guard let first = handles.first else { return nil }
            var chats: [String] = []
            if case .done(let list) = await script(chatIDsScript, []) { chats = list.components(separatedBy: ", ") }
            let target = directChat(for: handles, among: chats).map { ["chat", $0] } ?? ["participant", participantHandle(first)]
            if let stop = confirm("Send “\(text)” to \(name), one-on-one, in Messages?", "script|\(handles.joined(separator: ","))|\(text)") { return stop }
            guard live() else { return .failed("This request was stopped, so nothing was sent.") }
            switch await script(sendScript, [text] + target) {
            case .done: return NodeResult(text: "Sent “\(text)” to \(name).")
            case .timedOut: return .failed("Messages didn't say whether “\(text)” went to \(name), so check Messages before sending it again.")
            case .failed:
                refused[key] = .now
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
            return .person(name: names.first ?? name, names: names + [name], handles: [name])
        }
        if isGroup(name) { return nil }
        let people = await ContactsLookup.people(named: name, recent: recent, reachable: textable) ?? []
        if people.count > 1 { return .ask("Which one: \(ContactsLookup.choices(people.map(\.display)))?") }
        guard let person = people.first else { return nil }
        return .person(name: shown ?? person.display, names: person.names + (shown.map { [$0] } ?? []), handles: person.phones + person.emails)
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

    /// The one-on-one chat id ("any;-;+15035550100") for one of these handles,
    /// iMessage before RCS before SMS.
    static func directChat(for handles: [String], among ids: [String]) -> String? {
        let rank = ["any": 0, "iMessage": 0, "RCS": 1, "SMS": 2]
        let parts = { (id: String) in id.split(separator: ";", maxSplits: 2, omittingEmptySubsequences: false).map(String.init) }
        return ids.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { id in let p = parts(id); return p.count == 3 && p[1] == "-" && handles.contains { sameHandle(p[2], $0) } }
            .min { rank[parts($0)[0]] ?? 3 < rank[parts($1)[0]] ?? 3 }
    }

    /// The same email ignoring case, or the same full phone number however it's written (JARA-116): both must come to
    /// the same number with its country code, where a number without one counts only as a ten-digit North American one.
    /// Never a match on the last digits alone.
    static func sameHandle(_ a: String, _ b: String) -> Bool {
        if a.contains("@") || b.contains("@") { return a.lowercased() == b.lowercased() }
        let x = participantHandle(a)
        return x.hasPrefix("+") && x.filter(\.isNumber).count >= 8 && x == participantHandle(b)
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
