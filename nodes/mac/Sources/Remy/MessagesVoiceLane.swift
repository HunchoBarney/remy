import Foundation

/// Hands-free texting, start to finish on this Mac (KAR-479), and the only way Remy sends a text. “Text Sam saying …”
/// finds Sam's existing one-on-one chat, checks Remy can read that chat back, and asks once with the exact words, said
/// word for word by the Mac itself (KAR-449's question speaker). One spoken yes, begun after that question finished
/// playing here with nothing said over it, sends those words once to that chat. Remy says “Sent” only when Messages' history shows exactly one new outgoing row with exactly those words.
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
        /// The request that drafted it.
        let run: String
        var token: String?
        var playout: QuestionPlayout?
    }

    /// What became of a line Remy is about to say.
    enum Asking: Equatable {
        /// Not the waiting text's question: say it as usual.
        case other
        /// The Mac is saying the question itself; Live only needs to know it was asked.
        case asking
        /// The Mac couldn't say it, so the text is dropped and Remy says this instead.
        case unasked(String)
    }

    nonisolated static let plannerRefusal = "To send a text, say “Text”, the person’s name, “saying”, then the message. I’ll read it back and wait for your yes."

    private let consent: LocalConsent
    private let reader: MessagesReadback
    private let find: (String) async -> Found
    /// Sends the words to the chat once, asking `claim` at the last moment before anything starts: false sends nothing.
    private let send: (_ body: String, _ chat: String, _ claim: @escaping @Sendable () -> Bool) async -> Void
    var delivery = MessagesDelivery()
    /// Times the readback window.
    var clock: ReadbackClock = .continuous
    /// Says a question out loud on this Mac, word for word, and reports when its playout finished; false when it can't.
    var sayQuestion: (_ text: String, _ played: @escaping (QuestionPlayout) -> Void) -> Bool = { _, _ in false }
    /// Whether request `run` answers `playout`, the question request `asked` led to (`QuestionPlayout.approved`).
    var answered: (_ run: String, _ asked: String, _ playout: QuestionPlayout) -> Bool = { _, _, _ in false }
    /// Stops this question if the Mac is still saying it, so a dropped text isn't read out.
    var stopQuestion: (_ text: String) -> Void = { _ in }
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
        guard let token = waiting.token, let playout = waiting.playout, answered(run, waiting.run, playout),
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

    /// The line Remy is about to say for request `run`. When it's the waiting text's question, the Mac says it, and the
    /// question opens only once it has finished playing, so only a yes after that can send.
    func ask(_ line: String, run: String) -> Asking {
        guard let waiting = draft, waiting.token == nil, waiting.playout == nil, line == waiting.question else { return .other }
        let mine = generation
        let said = sayQuestion(line) { [weak self] playout in
            guard let self, mine == self.generation, var asked = self.draft, asked.step == waiting.step, asked.playout == nil else { return }
            asked.playout = playout
            asked.token = self.consent.ask(asked.question, step: asked.step, by: run, tier: .spoken)
            self.draft = asked
        }
        guard said else {
            forget()
            return .unasked("I can’t ask you out loud right now, so I didn’t send it. Ask me again in a moment.")
        }
        return .asking
    }

    /// Drops the text waiting for a yes and any lookup still running, and keeps an approved text that hasn't gone out
    /// yet from going out.
    func forget() {
        generation += 1
        if let draft {
            consent.drop(draft.token)
            if draft.playout == nil { stopQuestion(draft.question) }
        }
        draft = nil
        for grant in sends { grant.supersede() }
    }

    /// Stop: everything `forget` does, and a readback still running ends unconfirmed.
    func stop() {
        forget()
        for grant in sends { grant.stop() }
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
        draft = Draft(body: request.body, chat: chat, route: route, question: question, step: step, run: run)
        return question
    }

    private func deliver(_ waiting: Draft, grant: MessagesSendGrant) async -> String {
        await delivery.deliver(waiting.body, to: waiting.route, reader: reader, clock: clock, isCurrent: { grant.isCurrent }) {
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
