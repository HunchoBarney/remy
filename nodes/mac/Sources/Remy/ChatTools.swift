import Contacts
import EventKit
import Foundation
import os

/// Typed Chat's own Mac tools while Remy is app-only: Calendar, Reminders, Mail, and reading Messages, with no voice and
/// no Mac control. They go straight to EventKit, Mail's AppleScript and Messages' own history, so nothing here starts
/// cua-driver, reads the screen or needs Accessibility. Only `names` run, whatever the brain asks. macOS asks for each
/// permission the first time a request needs it, never at launch. Sending an email and moving or deleting an event each
/// wait for a tap on the card in Remy's window.
///
/// Sending a text isn't here: the only send Remy can confirm is the hands-free one (MessagesVoiceLane, KAR-479).
@MainActor
final class ChatTools {
    /// Offered in the app-only hello; the brain echoes it when it will use these tools (docs/node-protocol.md).
    nonisolated static let capability = "app-only.tools.v1"
    static let names = ["calendar_events", "new_event", "move_event", "delete_event", "reminders", "add_reminder", "complete_reminder",
                        "mail_inbox", "mail_search", "mail_read", "mail_draft", "mail_reply", "mail_send", "messages_read"]
    private static let stopped = "This request was stopped."

    let consent: LocalConsent
    var integrations = AppIntegrations.live
    var openStore: (EKEntityType) async -> EKEventStore? = { await AppIntegrations.store(for: $0) }
    var script: @Sendable (_ source: String, _ arguments: [String], _ timeout: Duration) async -> AppIntegrations.ScriptOutcome = {
        await AppIntegrations.runAppleScriptOutcome($0, arguments: $1, timeout: $2)
    }
    var mailAccess: () -> Automation.Status = { Automation.status(of: "com.apple.mail") }
    var mailContacts: (String) async -> [ContactsLookup.Person] = MailTool.emailContacts
    var contactsRefused: () -> Bool = { [.denied, .restricted].contains(CNContactStore.authorizationStatus(for: .contacts)) }
    var reader = MessagesReadback.messages
    var recipient: (String) async -> MessagesTool.Recipient? = { await MessagesTool.recipient($0, onScreen: nil, recent: []) }
    /// How long one call may take, under the brain's own 30 s, so a step the brain has given up on never starts here.
    var budget: Duration = .seconds(25)
    /// The question behind each card, by the card's id. The brain names it, so two asked at once never mix.
    private var cards: [String: String] = [:]
    private var going: [UUID: (run: String?, task: Task<NodeResult, Never>)] = [:]

    init(consent: LocalConsent = .shared) { self.consent = consent }

    static var offer: [[String: Any]] { names.map { name -> [String: Any] in ["name": name, "description": "", "input_schema": ["type": "object"]] } }

    func run(_ tool: String, _ args: [String: JSONValue], run: String?) async -> NodeResult {
        guard Self.names.contains(tool) else {
            return .failed(tool == "messages_send" ? "Remy can't send a text from Chat yet." : "Chat can't use that on this Mac.")
        }
        let id = UUID()
        let task = Task { await perform(tool, args, run: run) }
        going[id] = (run, task)
        defer { going[id] = nil }
        return await withTaskCancellationHandler { await task.value } onCancel: { task.cancel() }
    }

    /// Stops what one request is doing here. Its call still answers, so the brain knows how the step ended.
    func stop(_ run: String) {
        for call in going.values where call.run == run { call.task.cancel() }
    }

    private func perform(_ tool: String, _ args: [String: JSONValue], run: String?) async -> NodeResult {
        guard !Task.isCancelled else { return .failed(Self.stopped) }
        var args = args
        let approval = args.removeValue(forKey: "approval")?.string
        for key in ["agent", "private", "approved"] { args[key] = nil }
        let until = ContinuousClock.now + budget
        let ask = { [weak self] (question: String, step: Any) -> NodeResult? in
            guard let self else { return .failed(Self.stopped) }
            return self.confirm(question, step: "\(tool)|\(NodeTools.digest(step))", approval: approval, run: run)
        }
        if MailTool.names.contains(tool) { return await mail(tool, args, until: until, ask: ask) }
        if tool == "messages_read" { return await messages(args) }
        return await planner(tool, args, until: until, ask: ask)
    }

    /// Asks before `step`, and only a tap on the card for exactly this question and step lets it go ahead, once.
    func confirm(_ question: String, step: String, approval: String?, run: String?) -> NodeResult? {
        if consent.approves(approval, question: question, step: step, run: run, tier: .tap) { return nil }
        let token = consent.askForCard(question, step: step, by: run, token: approval)
        return NodeResult(ok: false, consent: question, consentToken: token, consentTier: LocalConsent.Tier.tap.rawValue)
    }

    /// The brain put `card` in the window, or put it back after a reconnect. A card for something else has no `question`.
    func shown(_ card: String?, question: String?) {
        cards = cards.filter { consent.openTokens.contains($0.value) }
        if let card, let question { cards[card] = question }
    }

    /// The brain took `card` away, so its question can't be approved any more. Any other stays for its own card.
    func cleared(_ card: String?) {
        if let card { consent.drop(cards.removeValue(forKey: card)) }
    }

    /// He tapped Approve or Cancel on `card`; request `run` carries the yes. The card stays known after a yes, so he can
    /// tap again when the first tap never reached the brain; the step itself spends the question.
    func answered(_ card: String, yes: Bool, run: String) {
        guard yes else { return cleared(card) }
        if let question = cards[card] { consent.tapped(run: run, on: question) }
    }

    private static func refused(_ app: String, pane: String) -> String {
        "Remy isn't allowed to use \(app). Turn Remy on in System Settings → Privacy & Security → \(pane), then ask again."
    }

    // MARK: Calendar and Reminders

    private func planner(_ tool: String, _ args: [String: JSONValue], until: ContinuousClock.Instant,
                         ask: @escaping (String, Any) -> NodeResult?) async -> NodeResult {
        let reminders = RemindersTool.names.contains(tool)
        let app = reminders ? "Reminders" : "Calendar"
        let store = await openStore(reminders ? .reminder : .event)
        guard !Task.isCancelled else { return .failed(Self.stopped) }
        guard let store else { return .failed(Self.refused(app, pane: reminders ? "Reminders" : "Calendars")) }
        guard ContinuousClock.now < until else { return .failed("Remy can use \(app) now, but that took too long, so nothing was changed. Ask again.") }
        if reminders { return await RemindersTool.run(tool, args, integrations, loadStore: { store }) }
        if tool == "new_event" { return await CalendarTool.add(args, integrations) }
        return await CalendarTool.run(tool, args, loadStore: { store }, confirmMove: { ask($0, $1) }) { ask($0, args) }
    }

    // MARK: Mail

    private enum Scripted { case idle, answered, wrote, late, unsure }

    private func mail(_ tool: String, _ args: [String: JSONValue], until: ContinuousClock.Instant,
                      ask: @escaping (String, Any) -> NodeResult?) async -> NodeResult {
        if tool == "mail_draft", let to = args["to"]?.string, !to.isEmpty, !to.contains("@"), contactsRefused() {
            return .failed(Self.refused("Contacts", pane: "Contacts") + " Or give me \(to)'s email address.")
        }
        let ended = OSAllocatedUnfairLock(initialState: Scripted.idle)
        let script = script
        let writing = [AppIntegrations.mailDraftScript, MailTool.replyScript, MailTool.sendScript]
        var scripted = integrations
        scripted.script = { source, arguments in
            ended.withLock { if $0 == .idle { $0 = .answered } }
            let writes = writing.contains(source)
            let left = until - ContinuousClock.now
            let outcome = left > .zero ? await script(source, arguments, left) : nil
            switch outcome {
            case .done(let output)?:
                if writes { ended.withLock { $0 = .wrote } }
                return output
            case .failed?: return nil
            case .timedOut?: ended.withLock { if writes { $0 = .unsure } else if $0 == .answered { $0 = .late } }
            case nil: ended.withLock { if $0 == .answered { $0 = .late } }
            }
            return nil
        }
        let result = await MailTool.run(tool, args, scripted, localContacts: mailContacts) { ask($0, $1) }
        guard !result.ok, result.consent == nil else { return result }
        let how = ended.withLock { $0 }
        if how != .wrote && how != .idle {
            switch mailAccess() {
            case .denied: return .failed(Self.refused("Mail", pane: "Automation"))
            case .notAsked: return .failed("macOS needs to ask whether Remy may control Mail, and nothing was done yet. Ask again and choose Allow.")
            case .granted, .unknown: break
            }
        }
        switch how {
        case .unsure: return .unsure("Mail didn't say whether that went through. Check Mail before trying again.")
        case .late where Task.isCancelled: return .failed(Self.stopped)
        case .late: return .failed("Mail took too long to answer, so nothing was changed. Check that Mail is open and not busy, then ask again.")
        case .idle, .answered, .wrote: return result
        }
    }

    // MARK: Messages

    /// A chat's last messages from Messages' own history, read-only. Messages is never opened, so nothing is marked read.
    private func messages(_ args: [String: JSONValue]) async -> NodeResult {
        let asked = args["chat"]?.string?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard !asked.isEmpty else { return .failed("Which chat? Ask for the person's name, or the group's.") }
        let group = args["group"]?.bool == true
        let count = min(max(args["count"]?.integer ?? 8, 1), 30)
        let reader = reader
        do {
            let chats = try await Task.detached { try reader.chats() }.value
            var who = asked
            let found: [MessagesReadback.Chat]
            if group {
                let named = chats.filter { $0.group && !$0.name.isEmpty }
                let same = named.filter { ContactsLookup.sameName($0.name, asked) }
                found = same.isEmpty ? named.filter { ContactsLookup.closeName($0.name, asked) } : same
                let names = Set(found.map(\.name)).sorted()
                guard let name = names.first else { return .failed("I can't find a group chat called \(asked). I can only find a group by the name it has in Messages.") }
                guard names.count == 1 else { return .failed("Which group: \(ContactsLookup.choices(names))?") }
                // Messages can keep one group in several rows; the same name with other people in it is another group.
                guard Set(found.map(\.handle)).count == 1 else {
                    return .failed("More than one group is called \(name), and I can't tell which you mean. Open it in Messages to read it.")
                }
                who = name
            } else {
                switch await recipient(asked) {
                case .ask(let question)?: return .failed(question)
                case nil:
                    return .failed(contactsRefused() ? Self.refused("Contacts", pane: "Contacts") + " Or give me their phone number."
                        : "I can't find \(asked) in Contacts. Is there a phone number or email for them?")
                case .person(let name, _, let handles)?:
                    who = name
                    found = chats.filter { chat in !chat.group && handles.contains { MessagesTool.sameHandle(chat.handle, $0) || chat.handle == $0 } }
                }
            }
            guard !Task.isCancelled else { return .failed(Self.stopped) }
            let rows = found.map(\.row)
            let lines = try await Task.detached { try reader.recent(in: rows, count: count) }.value
            guard !lines.isEmpty else { return NodeResult(text: "There are no messages with \(who) on this Mac.") }
            var senders: [String: String] = [:]
            var said: [String] = []
            for line in lines {
                var sender = line.mine ? "You" : who
                if group, !line.mine {
                    if senders[line.handle] == nil { senders[line.handle] = await ContactsLookup.names(reaching: line.handle).first ?? line.handle }
                    sender = senders[line.handle] ?? line.handle
                }
                let text = line.text?.replacingOccurrences(of: "\u{FFFC}", with: "[attachment]") ?? "[something Remy can't read]"
                said.append("\(sender), \(CalendarTool.when(line.date, allDay: false)): \(text.prefix(1000))")
            }
            return NodeResult(text: "Last messages with \(group ? "the group \(who)" : who), oldest first: " + said.joined(separator: "; ") + ".")
        } catch MessagesReadback.Failure.accessDenied {
            return .failed("Remy isn't allowed to read Messages. Turn Remy on in System Settings → Privacy & Security → Full Disk Access, quit and reopen Remy, then ask again.")
        } catch {
            return .failed("I couldn't read Messages' history on this Mac just now. Try again in a moment.")
        }
    }
}
