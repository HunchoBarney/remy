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
    static let shared = LocalConsent(ledger: .standard)
    /// How long a question stays open: the brain's own confirm lifetime (CONFIRM_TTL_MS).
    static let questionLifetime: Duration = .seconds(5 * 60)
    /// How long the person's yes stays good for its one step.
    static let yesLifetime: Duration = .seconds(30)
    /// How far back his own words count as asking for a text (JARA-116's "in this conversation").
    static let conversation: Duration = .seconds(10 * 60)
    /// Texts to his contacts that go without a question each hour; past this, a text asks (JARA-116).
    static let unaskedTextsPerHour = 10

    /// What a question needs (owner, KAR-353, 11-30): his yes, spoken or typed, is enough for sending email, messaging
    /// someone new or posting; paying, deleting and account or security changes take a tap on Approve (JARA-229).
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
    /// The questions open when each spoken request began, so a yes that ends after its question was replaced answers nothing.
    private var openWhenSpoken: [(run: String, tokens: Set<String>)] = []
    /// Where the texts that went without a question are kept, so a restart doesn't refill the hour; nil keeps them in memory.
    private let ledger: UserDefaults?
    private static let ledgerKey = "remy.unaskedTexts"
    /// The Mac's date, for the kept texts: a monotonic clock doesn't survive a restart.
    var date: () -> Date = Date.init

    init(ledger: UserDefaults? = nil) {
        self.ledger = ledger
        unaskedTexts = (ledger?.array(forKey: Self.ledgerKey) as? [Double] ?? []).map { (UUID().uuidString, Date(timeIntervalSince1970: $0), nil) }
    }
    /// What the person said or typed for each recent request, by its id. Only `trusted` words (typed, or spoken in a
    /// quiet room) can name a command (CodeSurfaces); any of them can ask for a text.
    private var words: [(run: String, text: String, spoken: Bool, trusted: Bool, at: ContinuousClock.Instant)] = []
    /// The texts that went without a question: the Mac's date (kept across restarts) and, in this process, the
    /// monotonic clock, so a date change alone never frees a place.
    private var unaskedTexts: [(id: String, at: Date, since: ContinuousClock.Instant?)] = []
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
        if let (token, _) = open.first(where: { $0.value.question == question && $0.value.step == step && $0.value.tier == tier }) {
            open[token]?.asked = now
            return token
        }
        let token = UUID().uuidString
        open[token] = Ask(question: question, step: step, asked: now, by: run, tier: tier)
        return token
    }

    /// What the person said or typed on this Mac, as request `run`. A clear
    /// yes approves the open question for that run, spoken or typed, unless
    /// the question takes a tap (owner, KAR-353; JARA-229). The
    /// same request said again while its question is open leaves it open;
    /// anything else is a new request, and drops every question. A fuller
    /// transcript of the same request replaces the first one's answer. Words
    /// spoken while the room wasn't `quiet` (another app playing sound, or
    /// Remy talking over them) could be a video or a call: they never name a
    /// command (KAR-308 voice rule).
    func heard(_ text: String, run: String, spoken: Bool = false, quiet: Bool = true) {
        remember(text, run: run, spoken: spoken, trusted: !spoken || quiet)
        guard Self.isYes(text) else { return repeatsAQuestion(text) ? () : clear() }
        approve(run: run, tap: false)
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

    /// Whether a text to `chat` may go without a question, and if so reserves one of this hour's
    /// `unaskedTextsPerHour` (JARA-116): one of his own requests in the last `conversation` asked to text that name
    /// as he said it, with a texting verb before it and no "not" or question anywhere in it. A send that doesn't go
    /// out gives its place back with `releaseUnaskedText`; one whose outcome is unknown keeps it.
    /// The request must open with the texting verb (after only filler like "can you" or "please") and name `chat` right
    /// after it, or after "to": "text Sam I'm late", "can you message Sam Lee", "send Sam a text". Returns the
    /// reservation, or nil when the text must ask.
    func reserveUnaskedText(to chat: String) -> String? {
        let now = now()
        let today = date()
        unaskedTexts = unaskedTexts.filter { entry in
            let byDate = abs(today.timeIntervalSince(entry.at)) < 3600 || (entry.at > today && entry.at.timeIntervalSince(today) < 86_400)
            return byDate || entry.since.map { now - $0 < .seconds(3600) } == true
        }
        let wanted = ContactsLookup.words(chat)
        guard !wanted.isEmpty, unaskedTexts.count < Self.unaskedTextsPerHour else { return nil }
        let asked = words.contains { entry in
            guard now - entry.at < Self.conversation, !entry.text.contains("?"), !Consequence.hasNegation(entry.text) else { return false }
            let said = ContactsLookup.words(entry.text)
            guard let verb = said.firstIndex(where: { !Self.filler.contains($0) }), Self.textVerbs.contains(said[verb]) else { return false }
            let name = said.count > verb + 1 && said[verb + 1] == "to" ? verb + 2 : verb + 1
            return said.count >= name + wanted.count && Array(said[name..<name + wanted.count]) == wanted
        }
        guard asked else { return nil }
        let id = UUID().uuidString
        unaskedTexts.append((id, today, now))
        saveLedger()
        return id
    }

    /// The text reserved as `id` didn't go out.
    func releaseUnaskedText(_ id: String) {
        unaskedTexts.removeAll { $0.id == id }
        saveLedger()
    }

    private func saveLedger() { ledger?.set(unaskedTexts.map(\.at.timeIntervalSince1970), forKey: Self.ledgerKey) }

    private static let filler: Set<String> = ["please", "can", "could", "would", "will", "you", "hey", "hi", "remy", "ok", "okay", "just", "now", "and",
                                              "also", "quickly", "go", "ahead"]

    private static let textVerbs: Set<String> = ["text", "message", "tell", "imessage", "msg", "send", "reply"]

    /// Live handed over spoken request `run`: the questions open now are the only ones its words can answer, whenever
    /// they are dispatched (a yes waits for its final transcript).
    func speechBegan(run: String) {
        if !openWhenSpoken.contains(where: { $0.run == run }) { openWhenSpoken = (openWhenSpoken + [(run, Set(open.keys))]).suffix(16) }
    }

    func stageSpeech(_ text: String, run: String) {
        speechBegan(run: run)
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
    func tapped(run: String) { approve(run: run, tap: true) }

    /// Whether `token` releases `step` for `run`: the question it was minted
    /// for, and a yes this Mac saw for that run, still fresh. A match spends it.
    func approves(_ token: String?, question: String, step: String, run: String?, tier: Tier = .spoken) -> Bool {
        guard let token, let run, let ask = open[token], ask.question == question, ask.step == step, ask.tier == tier,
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

    /// Only a tap releases a question that takes one; a spoken or typed yes leaves it open for his tap. A spoken yes
    /// that began before the open question was asked answers nothing (JARA-229).
    private func approve(run: String, tap: Bool) {
        let now = now()
        open = open.filter { now - $0.value.asked < Self.questionLifetime }
        guard open.count == 1, let only = open.keys.first else { return clear() }
        if !tap, open[only]?.tier == .tap { return }
        if !tap, let began = openWhenSpoken.last(where: { $0.run == run }), !began.tokens.contains(only) { return }
        open[only]?.yes = (run, now)
    }
}
