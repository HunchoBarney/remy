import Foundation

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

    private struct Ask {
        let question: String
        let step: String
        let asked: ContinuousClock.Instant
        let by: String?
        var yes: (run: String, at: ContinuousClock.Instant)?
    }
    private var open: [String: Ask] = [:]
    /// What the person said or typed for each recent request, by its id: the only words that can name a command (CodeSurfaces).
    private var words: [(run: String, text: String, spoken: Bool)] = []
    /// A clock that never goes back, whatever the Mac's date is set to.
    var now: () -> ContinuousClock.Instant = { .now }

    /// Asks `question` before `step`, for run `by`: returns the token for it.
    func ask(_ question: String, step: String, by run: String? = nil) -> String {
        let now = now()
        open = open.filter { now - $0.value.asked < Self.questionLifetime }
        let token = UUID().uuidString
        open[token] = Ask(question: question, step: step, asked: now, by: run)
        return token
    }

    /// What the person said or typed on this Mac, as request `run`. A clear
    /// yes approves the open question for that run; anything else is a new
    /// request, and drops every question. A fuller transcript of the same
    /// request replaces the first one's answer. Words spoken while the room
    /// wasn't `quiet` (another app playing sound, or Remy talking over them)
    /// could be a video or a call: they never name a command, and their yes
    /// approves nothing and leaves the question open (KAR-308 voice rule).
    /// A fuller transcript that wasn't quiet takes back the yes its first part gave.
    func heard(_ text: String, run: String, spoken: Bool = false, quiet: Bool = true) {
        let trusted = !spoken || quiet
        words = (words.filter { $0.run != run } + (trusted ? [(run, text, spoken)] : [])).suffix(16)
        guard Self.isYes(text) else { return clear() }
        guard trusted else {
            for (token, ask) in open where ask.yes?.run == run { open[token]?.yes = nil }
            return
        }
        approve(run: run)
    }

    /// The person tapped Approve on this Mac; request `run` carries the yes.
    func tapped(run: String) { approve(run: run) }

    /// Whether `token` releases `step` for `run`: the question it was minted
    /// for, and a yes this Mac saw for that run, still fresh. A match spends it.
    func approves(_ token: String?, question: String, step: String, run: String?) -> Bool {
        guard let token, let run, let ask = open[token], ask.question == question, ask.step == step,
              let yes = ask.yes, yes.run == run, now() - yes.at < Self.yesLifetime else { return false }
        open[token] = nil
        return true
    }

    /// The person's own words for request `run`, when this Mac heard or saw them.
    func said(_ run: String?) -> String? { words.last { $0.run == run }?.text }

    /// Whether those words were spoken rather than typed.
    func spoke(_ run: String?) -> Bool { words.last { $0.run == run }?.spoken ?? false }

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
        "accept", "book", "run", "call", "allow"]

    /// A clear yes, the brain's `affirmative`: it opens with a yes or the step's own verb ("send it, thanks", "pay it",
    /// "please do") and says nothing else but politeness and that step, in a few words, with no doubt anywhere. A yes that
    /// names anyone or anything ("send it to Dad" for "Send to Jordan?") is a new request, so the question is asked again.
    static func isYes(_ text: String) -> Bool {
        guard !text.contains("?"), !Consequence.hasNegation(text) else { return false }
        let said = CuaPolicy.normalize(text.lowercased().replacingOccurrences(of: "'", with: "").replacingOccurrences(of: "\u{2019}", with: ""))
            .split(separator: " ").map(String.init)
        let words = " " + said.joined(separator: " ") + " "
        return !said.isEmpty && said.count <= 6 && said.allSatisfy(withYes.contains)
            && ["yes", "yeah", "yep", "yup", "sure", "ok", "okay", "go ahead", "do it", "confirm", "approve", "send it", "pay", "delete it",
                "please do", "absolutely", "sounds good", "run it", "call", "allow"].contains { words.hasPrefix(" \($0) ") }
    }

    private func approve(run: String) {
        let now = now()
        open = open.filter { now - $0.value.asked < Self.questionLifetime }
        guard open.count == 1, let only = open.keys.first else { return clear() }
        open[only]?.yes = (run, now)
    }
}
