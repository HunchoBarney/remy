import Foundation

@MainActor
final class BuddyConfirmation {
    struct Question {
        let id: String
        let prompt: String
        let expires: Date
    }

    var current: Question? {
        guard let question, question.expires > .now else { return nil }
        return question
    }
    var onChange: (() -> Void)?
    private var question: Question?
    private var expiry: Task<Void, Never>?
    private var answering = false

    func fromBrain(_ message: JSONValue) {
        guard let id = message["id"]?.string, !id.isEmpty else { return }
        switch message["type"]?.string {
        case "confirm":
            guard message["remote"]?.bool != true, let prompt = message["prompt"]?.string, !prompt.isEmpty,
                  let millis = message["expires_at"]?.integer else { return }
            let expires = Date(timeIntervalSince1970: Double(millis) / 1000)
            let remaining = expires.timeIntervalSinceNow
            guard remaining > 0 else { return clear(id: id) }
            if question?.id != id { answering = false }
            question = Question(id: id, prompt: prompt, expires: expires)
            expiry?.cancel()
            expiry = Task { [weak self] in
                do { try await Task.sleep(for: .seconds(remaining)) } catch { return }
                self?.clear(id: id)
            }
            onChange?()
        case "confirm.cleared":
            switch message["outcome"]?.string {
            case "yes", "no", "expired", "refused", "approval_key_required": clear(id: id)
            default: break
            }
        default: break
        }
    }

    func beginAnswer(id: String) -> Bool {
        guard !answering, current?.id == id else { return false }
        answering = true
        return true
    }

    func answerFailed(id: String) {
        if current?.id == id { answering = false }
    }

    func clear(id: String? = nil) {
        guard let question, id == nil || id == question.id else { return }
        self.question = nil
        expiry?.cancel()
        expiry = nil
        answering = false
        onChange?()
    }
}
