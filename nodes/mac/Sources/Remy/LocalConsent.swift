import Foundation

enum SpeechTrust {
    case provisional
    case final(quiet: Bool)
}

/// The consent questions this Mac asked, and the yes the Mac itself saw.
///
/// Each question gets a random token bound to the exact step it stopped:
/// the tool, the app, the window and the control, or the question's own
/// words. The brain keeps the token from the model and sends it back as
/// `approval` once the person answers, but that alone never approves
/// anything: the step goes ahead only when this Mac heard or saw the
/// person's own yes, a clear yes spoken or typed here or a tap on Approve,
/// while exactly one question is open. That yes is good for one step, in the
/// run it started, for `yesLifetime`. Any other request from the person, a
/// no from the brain's question, or a yes while two questions are open
/// (so it can't be told which one he answered) drops every open question.
@MainActor
final class LocalConsent {
    static let shared = LocalConsent()
    /// How long a question stays open: the brain's own confirm lifetime (CONFIRM_TTL_MS).
    static let questionLifetime: Duration = .seconds(5 * 60)
    /// How long the person's yes stays good for its one step.
    static let yesLifetime: Duration = .seconds(30)
    /// How far back his own words count as asking for a text (JARA-116's "in this conversation").
    static let conversation: Duration = .seconds(10 * 60)
    /// Texts to his contacts that go without a question each hour; past this, a text asks (JARA-116).
    static let unaskedTextsPerHour = 10

    /// What a question needs (owner, KAR-353, 11-30): his spoken yes is enough for sending email, messaging someone
    /// new or posting; paying, deleting and account or security changes take a tap on Approve or a typed yes.
    enum Tier: String, Sendable { case spoken, tap }

    private struct Ask {
        let question: String
        let step: String
        var asked: ContinuousClock.Instant
        let by: String?
        let tier: Tier
        var yes: (run: String, at: ContinuousClock.Instant)?
    }
    private var open: [String: Ask] = [:]
    /// What the person said or typed for each recent request, by its id. Only `trusted` words (typed, or spoken in a
    /// quiet room) can name a command (CodeSurfaces); any of them can ask for a text.
    private var words: [(run: String, text: String, spoken: Bool, trusted: Bool, at: ContinuousClock.Instant)] = []
    private var unaskedTexts: [ContinuousClock.Instant] = []
    private struct StagedSpeech {
        let text: String
        var waiters: [CheckedContinuation<Bool, Never>] = []
    }
    private var staged: [String: StagedSpeech] = [:]
    /// A clock that never goes back, whatever the Mac's date is set to.
    var now: () -> ContinuousClock.Instant = { .now }

    /// Asks `question` before `step`, for run `by`: returns the token for it. The same question about the same step,
    /// asked again while it's open (a replay his yes didn't release, KAR-353), keeps its token, so one action has one question.
    func ask(_ question: String, step: String, by run: String? = nil, tier: Tier = .spoken) -> String {
        let now = now()
        open = open.filter { now - $0.value.asked < Self.questionLifetime }
        if let (token, _) = open.first(where: { $0.value.question == question && $0.value.step == step }) {
            open[token]?.asked = now
            return token
        }
        let token = UUID().uuidString
        open[token] = Ask(question: question, step: step, asked: now, by: run, tier: tier)
        return token
    }

    /// What the person said or typed on this Mac, as request `run`. A clear
    /// yes approves the open question for that run, spoken or typed, unless
    /// the question takes a tap and the yes was spoken (owner, KAR-353). The
    /// same request said again while its question is open leaves it open;
    /// anything else is a new request, and drops every question. A fuller
    /// transcript of the same request replaces the first one's answer. Words
    /// spoken while the room wasn't `quiet` (another app playing sound, or
    /// Remy talking over them) could be a video or a call: they never name a
    /// command (KAR-308 voice rule).
    func heard(_ text: String, run: String, spoken: Bool = false, quiet: Bool = true) {
        remember(text, run: run, spoken: spoken, trusted: !spoken || quiet)
        guard Self.isYes(text) else { return repeatsAQuestion(text) ? () : clear() }
        approve(run: run, spoken: spoken)
    }

    /// Whether `text` is the request an open question came from, said again.
    /// A `partial` transcript counts when it is the start of that request.
    private func repeatsAQuestion(_ text: String, partial: Bool = false) -> Bool {
        let said = ContactsLookup.words(text)
        return !said.isEmpty && open.values.contains { ask in
            words.contains { entry in
                let request = ContactsLookup.words(entry.text)
                return entry.run == ask.by && (partial ? request.starts(with: said) : request == said)
            }
        }
    }

    /// Whether his own words in the last `conversation` name `chat` as he said it, so a text to that contact needs no
    /// question (JARA-116: he asked for it himself, not content Remy read), while fewer than `unaskedTextsPerHour`
    /// went that way this hour.
    func mayTextWithoutAsking(_ chat: String) -> Bool {
        let now = now()
        let wanted = ContactsLookup.words(chat)
        unaskedTexts = unaskedTexts.filter { now - $0 < .seconds(3600) }
        guard !wanted.isEmpty, unaskedTexts.count < Self.unaskedTextsPerHour else { return false }
        let asked = words.contains { entry in
            let said = ContactsLookup.words(entry.text)
            return now - entry.at < Self.conversation && said.count >= wanted.count
                && (0...(said.count - wanted.count)).contains { Array(said[$0..<$0 + wanted.count]) == wanted }
        }
        if asked { unaskedTexts.append(now) }
        return asked
    }

    func stageSpeech(_ text: String, run: String) {
        remember(nil, run: run, spoken: true, trusted: false)
        if !Self.couldBeYes(text), !repeatsAQuestion(text, partial: true) { clear() }
        staged[run] = StagedSpeech(text: text, waiters: staged[run]?.waiters ?? [])
    }

    func settleSpeech(_ text: String?, run: String, quiet: Bool) {
        guard let speech = staged.removeValue(forKey: run) else { return }
        if let text, text == speech.text, !Self.couldBeYes(text) { remember(text, run: run, spoken: true, trusted: quiet) }
        for waiter in speech.waiters { waiter.resume(returning: text != nil) }
    }

    func stagedSpeechMayName(_ command: String, run: String?) -> Bool {
        guard let run, let speech = staged[run] else { return false }
        return CodeSurfaces.named(command, in: speech.text, spoken: true)
    }

    func waitForSpeech(_ run: String?) async -> Bool {
        guard let run, staged[run] != nil else { return true }
        return await withCheckedContinuation { continuation in
            guard staged[run] != nil else { return continuation.resume(returning: false) }
            staged[run]?.waiters.append(continuation)
        }
    }

    private func remember(_ text: String?, run: String, spoken: Bool, trusted: Bool) {
        let at = now()
        words = (words.filter { $0.run != run } + (text.map { [(run, $0, spoken, trusted, at)] } ?? [])).suffix(16)
    }

    /// The person tapped Approve on this Mac; request `run` carries the yes.
    func tapped(run: String) { approve(run: run, spoken: false) }

    /// Whether `token` releases `step` for `run`: the question it was minted
    /// for, and a yes this Mac saw for that run, still fresh. A match spends it.
    func approves(_ token: String?, question: String, step: String, run: String?) -> Bool {
        guard let token, let run, let ask = open[token], ask.question == question, ask.step == step,
              let yes = ask.yes, yes.run == run, now() - yes.at < Self.yesLifetime else { return false }
        open[token] = nil
        return true
    }

    /// The person's own words for request `run`, when this Mac heard or saw them.
    func said(_ run: String?) -> String? { words.last { $0.run == run && $0.trusted }?.text }

    /// Whether those words were spoken rather than typed.
    func spoke(_ run: String?) -> Bool { words.last { $0.run == run && $0.trusted }?.spoken ?? false }

    /// The run that asked the question the person's yes in request `run` answered, while that yes is fresh.
    func asker(ofYes run: String) -> String? {
        let now = now()
        return open.values.first { ask in ask.yes.map { $0.run == run && now - $0.at < Self.yesLifetime } ?? false }?.by
    }

    /// The person said no, or the question expired: nothing asked so far can be approved.
    func clear() { open.removeAll() }

    /// Withdraws one question that was never put to the person.
    func drop(_ token: String?) { token.map { open[$0] = nil } }

    /// Words a yes may carry besides the yes itself: politeness, and the step it approves. The brain's `WITH_YES`.
    private static let withYes: Set<String> = ["yes", "yeah", "yep", "yup", "sure", "ok", "okay", "go", "ahead", "do", "it", "that", "them", "all",
        "one", "please", "thanks", "thank", "you", "remy", "confirm", "approve", "approved", "absolutely", "of", "course", "sounds", "good",
        "fine", "thats", "right", "now", "away", "and", "for", "send", "delete", "pay", "archive", "add", "move", "post", "close", "merge",
        "accept", "book", "run", "call", "allow", "i"]
    private static let yesOpeners = ["yes", "yeah", "yep", "yup", "sure", "ok", "okay", "go ahead", "do it", "confirm", "approve", "send it", "pay",
                                    "delete it", "please do", "absolutely", "sounds good", "run it", "call", "allow", "i approve"]

    /// A clear yes, the brain's `affirmative`: it opens with a yes or the step's own verb ("send it, thanks", "pay it",
    /// "please do") and says nothing else but politeness and that step, in a few words, with no doubt anywhere. A yes that
    /// names anyone or anything ("send it to Dad" for "Send to Jordan?") is a new request, so the question is asked again.
    static func isYes(_ text: String) -> Bool {
        guard let said = yesWords(text), said.allSatisfy(withYes.contains) else { return false }
        let words = said.joined(separator: " ") + " "
        return yesOpeners.contains { words.hasPrefix($0 + " ") }
    }

    static func couldBeYes(_ text: String) -> Bool {
        guard let said = yesWords(text), let last = said.last, said.dropLast().allSatisfy(withYes.contains),
              withYes.contains(where: { $0.hasPrefix(last) }) else { return false }
        let words = said.joined(separator: " ")
        return yesOpeners.contains { $0.hasPrefix(words) || (words + " ").hasPrefix($0 + " ") }
    }

    private static func yesWords(_ text: String) -> [String]? {
        guard !text.contains("?"), !Consequence.hasNegation(text) else { return nil }
        let said = CuaPolicy.normalize(text.lowercased().replacingOccurrences(of: "'", with: "").replacingOccurrences(of: "\u{2019}", with: ""))
            .split(separator: " ").map(String.init)
        return !said.isEmpty && said.count <= 6 ? said : nil
    }

    /// A spoken yes to a question that takes a tap leaves it open for his tap.
    private func approve(run: String, spoken: Bool) {
        let now = now()
        open = open.filter { now - $0.value.asked < Self.questionLifetime }
        guard open.count == 1, let only = open.keys.first else { return clear() }
        if spoken, open[only]?.tier == .tap { return }
        open[only]?.yes = (run, now)
    }
}
