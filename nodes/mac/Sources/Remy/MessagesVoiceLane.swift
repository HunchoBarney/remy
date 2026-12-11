import Foundation

/// Hands-free texting, start to finish on this Mac (KAR-479), and the only way Remy sends a text. “Text Sam saying …”
/// finds Sam's existing one-on-one chat, checks Remy can read that chat back, and asks once with the exact words. One
/// spoken yes, begun after Remy finished saying that question, words and name included, sends those words once to that
/// chat. Remy says “Sent” only when Messages' history shows exactly one new outgoing row with exactly those words.
/// Otherwise it says it couldn't confirm, and never sends again on its own. Any other request drops the waiting text and
/// any lookup still running, and keeps an approved text that hasn't gone out yet from going out. Stop does all that too,
/// and ends a readback in progress as unconfirmed.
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
        var token: String?
        var mark: SpeechMark?
    }

    /// Where Remy's own speech had got to in one conversation: how many pieces of it Live had transcribed.
    struct SpeechMark: Equatable {
        let conversation: Int
        let said: Int
    }

    nonisolated static let plannerRefusal = "To send a text, say “Text”, the person’s name, “saying”, then the message. I’ll read it back and wait for your yes."

    private let consent: LocalConsent
    private let reader: MessagesReadback
    private let find: (String) async -> Found
    /// Sends the words to the chat once, asking `claim` at the last moment before anything starts: false sends nothing.
    private let send: (_ body: String, _ chat: String, _ claim: @escaping @Sendable () -> Bool) async -> Void
    var delivery = MessagesDelivery()
    /// Where Remy's speech is now; nil when no conversation is open to say a question in.
    var speechMark: () -> SpeechMark? = { nil }
    /// What Remy said after `mark` and before request `run` began, when both are in that conversation and Remy wasn't
    /// speaking when the request began; nil otherwise.
    var saidBefore: (SpeechMark, String) -> String? = { _, _ in nil }
    private var draft: Draft?
    private var generation = 0
    private var sends: [MessagesSendGrant] = []

    init(consent: LocalConsent = .shared, reader: MessagesReadback = .messages,
         find: @escaping (String) async -> Found = MessagesVoiceLane.findChat,
         send: @escaping (String, String, @escaping @Sendable () -> Bool) async -> Void = MessagesVoiceLane.sendOnce) {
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
        guard let waiting = draft, Self.isNo(text) || LocalConsent.isYes(text) else {
            forget()
            return nil
        }
        if Self.isNo(text) {
            forget()
            return { "Okay, I won’t send it." }
        }
        draft = nil
        forget()
        consent.heard(text, run: run, spoken: true, quiet: quiet)
        guard let token = waiting.token, let mark = waiting.mark, let said = saidBefore(mark, run), Self.heard(waiting, in: said),
              consent.approves(token, question: waiting.question, step: waiting.step, run: run, tier: .spoken) else {
            consent.drop(waiting.token)
            return { "I didn’t send it. Ask me again when you’re ready." }
        }
        let grant = MessagesSendGrant()
        sends.append(grant)
        return {
            defer { self.sends.removeAll { $0 === grant } }
            return await self.deliver(waiting, grant: grant)
        }
    }

    /// The line Remy is about to say for request `run`. When it's the waiting text's question, the question opens now,
    /// marked where Remy's speech has got to, so only a yes begun after Remy said it can send.
    func presenting(_ line: String, run: String) {
        guard var waiting = draft, waiting.token == nil, line == waiting.question, let mark = speechMark() else { return }
        waiting.mark = mark
        waiting.token = consent.ask(waiting.question, step: waiting.step, by: run, tier: .spoken)
        draft = waiting
    }

    /// Drops the text waiting for a yes and any lookup still running, and keeps an approved text that hasn't gone out
    /// yet from going out.
    func forget() {
        generation += 1
        if let draft { consent.drop(draft.token) }
        draft = nil
        for grant in sends { grant.supersede() }
    }

    /// Stop: everything `forget` does, and a readback still running ends unconfirmed.
    func stop() {
        forget()
        for grant in sends { grant.stop() }
    }

    /// Whether what Remy said holds this one question, word for word: its exact text and who it's for, together.
    static func heard(_ question: String, in said: String) -> Bool {
        let question = spokenForm(question)
        return !question.isEmpty && spokenForm(said).contains(question)
    }

    private static func heard(_ waiting: Draft, in said: String) -> Bool {
        heard(waiting.question, in: said)
    }

    /// Letters and digits only, lowercased, one space between words, padded so a match is whole words.
    private static func spokenForm(_ text: String) -> String {
        let words = text.lowercased().split { !$0.isLetter && !$0.isNumber }
        return words.isEmpty ? "" : " " + words.joined(separator: " ") + " "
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
        guard mine == generation, !Task.isCancelled else { return nil }
        let question = "Send “\(request.body)” to \(chat.name) in Messages?"
        let step = "messages_verified|\(chat.id)|\(request.body)"
        draft = Draft(body: request.body, chat: chat, route: route, question: question, step: step)
        return question
    }

    private func deliver(_ waiting: Draft, grant: MessagesSendGrant) async -> String {
        await delivery.deliver(waiting.body, to: waiting.route, reader: reader, isCurrent: { grant.isCurrent }) {
            await self.dispatch(waiting, grant: grant)
        }.spoken
    }

    /// The writer claims the grant just before osascript starts, so Stop or a newer request until then sends nothing.
    /// Says whether it claimed it, and so may have sent.
    private func dispatch(_ waiting: Draft, grant: MessagesSendGrant) async -> Bool {
        guard !Task.isCancelled else { return false }
        await send(waiting.body, waiting.chat.id) { grant.dispatch() }
        return grant.dispatched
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
    static func sendOnce(_ body: String, _ chat: String, claim: @escaping @Sendable () -> Bool) async {
        _ = await AppIntegrations.runAppleScriptOutcome(MessagesTool.sendScript, arguments: [body, "chat", chat], launchIf: claim)
    }
}
