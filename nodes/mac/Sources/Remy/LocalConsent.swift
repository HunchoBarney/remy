import Foundation

/// The consent questions this Mac asked, and the yes the Mac itself saw.
///
/// Each question gets a random token bound to the exact step it stopped:
/// the tool, the app and the control, or the question's own words. The
/// brain keeps the token from the model and sends it back as `approval`
/// once the person answers, but that alone never approves anything: the
/// step goes ahead only when this Mac heard or saw the person's own yes, a
/// clear yes spoken or typed here or a tap on Approve, for the newest
/// question. That yes is good for one step, in the run it started, for
/// `yesLifetime`. Any other request from the person, or a no from the brain's
/// question, drops every open question.
@MainActor
final class LocalConsent {
    static let shared = LocalConsent()
    /// How long a question stays open: the brain's own confirm lifetime (CONFIRM_TTL_MS).
    static let questionLifetime: TimeInterval = 5 * 60
    /// How long the person's yes stays good for its one step.
    static let yesLifetime: TimeInterval = 30

    private struct Ask {
        let question: String
        let step: String
        let asked: Date
        var yes: (run: String, at: Date)?
    }
    private var open: [String: Ask] = [:]
    var now: () -> Date = Date.init

    /// Asks `question` before `step`: returns the token for it.
    func ask(_ question: String, step: String) -> String {
        let now = now()
        open = open.filter { now.timeIntervalSince($0.value.asked) < Self.questionLifetime }
        let token = UUID().uuidString
        open[token] = Ask(question: question, step: step, asked: now)
        return token
    }

    /// What the person said or typed on this Mac, as request `run`. A clear
    /// yes approves the newest open question for that run; anything else
    /// is a new request, and drops every question.
    func heard(_ text: String, run: String) {
        guard Self.isYes(text) else { return clear() }
        approveNewest(run: run)
    }

    /// The person tapped Approve on this Mac; request `run` carries the yes.
    func tapped(run: String) { approveNewest(run: run) }

    /// Whether `token` releases `step` for `run`: the question it was minted
    /// for, and a yes this Mac saw for that run, still fresh. A match spends it.
    func approves(_ token: String?, question: String, step: String, run: String?) -> Bool {
        guard let token, let run, let ask = open[token], ask.question == question, ask.step == step,
              let yes = ask.yes, yes.run == run, now().timeIntervalSince(yes.at) < Self.yesLifetime else { return false }
        open[token] = nil
        return true
    }

    /// The person said no, or the question expired: nothing asked so far can be approved.
    func clear() { open.removeAll() }

    static func isYes(_ text: String) -> Bool {
        [Consequence.send, .pay, .delete, .call].contains { $0.isClearYes(text) }
    }

    private func approveNewest(run: String) {
        let now = now()
        guard let newest = open.filter({ now.timeIntervalSince($0.value.asked) < Self.questionLifetime })
            .max(by: { $0.value.asked < $1.value.asked })?.key else { return }
        open[newest]?.yes = (run, now)
    }
}
