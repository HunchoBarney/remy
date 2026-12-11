import Foundation

/// Hands-free texting, start to finish on this Mac (KAR-479), and the only way Remy sends a text. “Text Sam saying …”
/// finds Sam's existing one-on-one chat, checks Remy can read that chat back, and asks once with the exact words. One
/// spoken yes to that question, begun after it was asked, sends those words once to that chat. Remy says “Sent” only
/// when Messages' history shows exactly one new outgoing row with exactly those words. Otherwise it says it couldn't
/// confirm, and never sends again on its own. Any other request drops the waiting text.
@MainActor
final class MessagesVoiceLane {
    struct Chat: Equatable {
        let name: String
        let id: String
    }

    enum Found: Equatable {
        case chat(Chat)
        case say(String)
    }

    private struct Draft {
        let body: String
        let chat: Chat
        let route: MessagesReadback.Route
        let question: String
        let step: String
        let token: String
    }

    nonisolated static let plannerRefusal = "To send a text, say “Text”, the person’s name, “saying”, then the message. I’ll read it back and wait for your yes."

    private let consent: LocalConsent
    private let reader: MessagesReadback
    private let find: (String) async -> Found
    private let send: (String, String) async -> Void
    var delivery = MessagesDelivery()
    private var draft: Draft?
    private var generation = 0
    private var stops = 0

    init(consent: LocalConsent = .shared, reader: MessagesReadback = .messages,
         find: @escaping (String) async -> Found = MessagesVoiceLane.findChat,
         send: @escaping (String, String) async -> Void = MessagesVoiceLane.sendOnce) {
        self.consent = consent
        self.reader = reader
        self.find = find
        self.send = send
    }

    /// This settled spoken request's work when it belongs here: a new text, or the yes or no to the one waiting. The
    /// work's line is what Remy says, nil for nothing. Any other request drops the waiting text and returns nil.
    func take(_ text: String, run: String, quiet: Bool) -> (() async -> String?)? {
        if let request = MessagesRequest.parse(text) {
            forget()
            consent.heard(text, run: run, spoken: true, quiet: quiet)
            let mine = generation
            return { await self.prepare(request, run: run, generation: mine) }
        }
        guard let waiting = draft else {
            forget()
            return nil
        }
        if Self.isNo(text) {
            forget()
            return { "Okay, I won’t send it." }
        }
        guard LocalConsent.isYes(text) else {
            forget()
            return nil
        }
        draft = nil
        generation += 1
        consent.heard(text, run: run, spoken: true, quiet: quiet)
        guard consent.approves(waiting.token, question: waiting.question, step: waiting.step, run: run, tier: .spoken) else {
            consent.drop(waiting.token)
            return { "I didn’t send it. Ask me again when you’re ready." }
        }
        let stopped = stops
        return { await self.deliver(waiting, while: { stopped == self.stops }) }
    }

    /// Drops the text waiting for a yes, if any.
    func forget() {
        generation += 1
        if let draft { consent.drop(draft.token) }
        draft = nil
    }

    /// Stop: drops the text waiting for a yes and any lookup, and a send already made reads back as unconfirmed.
    func stop() {
        forget()
        stops += 1
    }

    private func prepare(_ request: MessagesRequest, run: String, generation mine: Int) async -> String? {
        let found = await find(request.recipient)
        guard mine == generation, !Task.isCancelled else { return nil }
        guard case .chat(let chat) = found else {
            if case .say(let line) = found { return line }
            return nil
        }
        let route: MessagesReadback.Route?
        do {
            route = try reader.route(chat: chat.id)
        } catch MessagesReadback.Failure.accessDenied {
            return MessagesOutcome.accessDenied.spoken
        } catch {
            return MessagesOutcome.notSent.spoken
        }
        guard let route, let handle = Self.handle(of: chat.id), MessagesTool.sameHandle(route.handle, handle) || route.handle == handle else {
            return "I can’t check your chat with \(chat.name) in Messages, so I didn’t send it."
        }
        guard mine == generation else { return nil }
        let question = "Send “\(request.body)” to \(chat.name) in Messages?"
        let step = "messages_verified|\(chat.id)|\(request.body)"
        let token = consent.ask(question, step: step, by: run, tier: .spoken)
        draft = Draft(body: request.body, chat: chat, route: route, question: question, step: step, token: token)
        return question
    }

    private func deliver(_ waiting: Draft, while current: @escaping () -> Bool) async -> String {
        await delivery.deliver(waiting.body, to: waiting.route, reader: reader, isCurrent: { current() && !Task.isCancelled }) {
            await self.send(waiting.body, waiting.chat.id)
        }.spoken
    }

    /// The other person's handle in a one-on-one chat id (“any;-;+15035550100”).
    private static func handle(of chat: String) -> String? {
        let parts = chat.split(separator: ";", maxSplits: 2, omittingEmptySubsequences: false)
        guard parts.count == 3, parts[1] == "-", !parts[2].isEmpty else { return nil }
        return String(parts[2])
    }

    static func isNo(_ text: String) -> Bool {
        text.contains(#/(?i)^\s*(?:no|nope|don'?t|do not|cancel|never mind|stop)(?:\s+(?:thanks|thank you|send it|it))?[\s.!]*$/#)
    }

    /// The one-on-one chat Messages already has with the one contact this name means.
    static func findChat(_ name: String) async -> Found {
        switch await MessagesTool.recipient(name, onScreen: nil, recent: []) {
        case .ask(let question)?: return .say(question)
        case nil: return .say("I can’t find \(name) in your contacts.")
        case .person(let display, _, let handles)?:
            guard await MessagesTool.mayScript() else {
                return .say("Remy needs permission to use Messages. Allow it in System Settings, then Privacy & Security, then Automation, and ask me again.")
            }
            guard case .done(let list) = await AppIntegrations.runAppleScriptOutcome(MessagesTool.chatIDsScript) else {
                return .say("Messages didn’t answer, so I didn’t send anything.")
            }
            guard let chat = MessagesTool.directChat(for: handles, among: list.components(separatedBy: ", ")) else {
                return .say("You don’t have a chat with \(display) in Messages yet. Start one in Messages, then ask me again.")
            }
            return .chat(Chat(name: display, id: chat))
        }
    }

    /// The one send: these words to that chat, through Messages' own AppleScript. What the script says back isn't
    /// trusted; the readback decides.
    static func sendOnce(_ body: String, _ chat: String) async {
        _ = await AppIntegrations.runAppleScriptOutcome(MessagesTool.sendScript, arguments: [body, "chat", chat])
    }
}
