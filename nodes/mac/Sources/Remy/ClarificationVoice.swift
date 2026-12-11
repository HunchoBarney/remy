import Foundation

/// A question the brain asked with `clarification-reply-v1` (KAR-449): which item to delete, or which person to text.
/// The Mac says it itself, with a three-digit handle for this revision, so a reply can name the exact question it answers.
struct ClarificationPrompt: Equatable, Sendable {
    static let capability = "clarification-reply-v1"
    static let digits = 3
    let id: String
    let revision: Int
    let address: String
    let text: String

    struct Selection: Equatable, Sendable {
        let id: String
        let revision: Int

        var frame: [String: Any] { ["id": id, "revision": revision] }

        init(id: String, revision: Int) {
            self.id = id
            self.revision = revision
        }

        init?(_ message: JSONValue) {
            guard let id = message["id"]?.string, UUID(uuidString: id) != nil,
                  let revision = message["revision"]?.integer, revision > 0 else { return nil }
            self.init(id: id, revision: revision)
        }
    }

    init?(_ message: JSONValue) {
        guard let selection = Selection(message),
              let address = message["address"]?.string, address.utf8.count == Self.digits,
              address.utf8.allSatisfy({ (48...57).contains($0) }),
              let text = message["text"]?.string, !text.isEmpty else { return nil }
        id = selection.id
        revision = selection.revision
        self.address = address
        self.text = text
    }

    var selection: Selection { Selection(id: id, revision: revision) }
    var spokenText: String {
        text + " To answer, say: answer clarification " + address.map(String.init).joined(separator: " ") + ", then your answer."
    }
}

/// The one question a spoken reply can answer, and whether this reply came after the person heard all of it.
/// A reply selects the question only when it begins "answer clarification" with that revision's handle, the Mac
/// finished playing the question while the microphone was quiet, and speech began after that, in the same voice
/// session. Anything not addressed that way is an ordinary command; an addressed reply that fails is rejected,
/// never turned into a command.
struct ClarificationVoice {
    enum Input: Equatable {
        case command
        case rejected
        case reply(ClarificationPrompt.Selection, String)
    }

    private(set) var prompt: ClarificationPrompt?
    private var presented: QuestionPlayout?
    private var seenAddresses: Set<String> = []

    /// A new question replaces the last; a handle already used in this voice session is refused.
    mutating func offer(_ value: ClarificationPrompt) -> Bool {
        guard seenAddresses.insert(value.address).inserted else {
            clear()
            return false
        }
        prompt = value
        presented = nil
        return true
    }

    /// The Mac finished playing `selection`'s question at `moment`.
    mutating func clarificationPresented(_ selection: ClarificationPrompt.Selection, at moment: QuestionPlayout) {
        guard prompt?.selection == selection, presented == nil, moment.at > 0, moment.began <= moment.at else { return }
        presented = moment
    }

    mutating func classify(_ text: String, session: UUID, heard: SpeechTimeline) -> Input {
        guard let rest = Self.addressed(text) else { return .command }
        guard let prompt, let presented, presented.session == session, presented.answered(by: heard), let said = Self.handle(rest),
              said.handle == prompt.address, !said.answer.isEmpty else { return .rejected }
        clear()
        return .reply(prompt.selection, said.answer)
    }

    mutating func clear() {
        prompt = nil
        presented = nil
    }

    mutating func reset() {
        clear()
        seenAddresses = []
    }

    private static let numbers: [String: Character] = ["zero": "0", "oh": "0", "o": "0", "one": "1", "two": "2", "three": "3", "four": "4",
                                                       "five": "5", "six": "6", "seven": "7", "eight": "8", "nine": "9"]

    /// What follows "answer clarification", or nil when the words don't address a question.
    private static func addressed(_ text: String) -> Substring? {
        let words = text.split(whereSeparator: \.isWhitespace)
        guard words.count >= 2, words[0].trimmingCharacters(in: .punctuationCharacters).lowercased() == "answer",
              words[1].trimmingCharacters(in: .punctuationCharacters).lowercased() == "clarification" else { return nil }
        return text[words[1].endIndex...]
    }

    /// The handle's digits, said as digits or digit words, and the answer after them.
    private static func handle(_ rest: Substring) -> (handle: String, answer: String)? {
        var digits = ""
        var index = rest.startIndex
        while digits.count < ClarificationPrompt.digits {
            let skipped = rest[index...].drop { $0.isWhitespace || $0 == "," || $0 == "-" || $0 == ":" }
            guard let first = skipped.first else { return nil }
            if first.isASCII, first.isNumber {
                digits.append(first)
                index = skipped.index(after: skipped.startIndex)
                continue
            }
            let word = skipped.prefix { $0.isLetter }
            guard let digit = numbers[word.lowercased()] else { return nil }
            digits.append(digit)
            index = word.endIndex
        }
        let after = rest[index...].drop { $0.isWhitespace || $0 == "," || $0 == "-" || $0 == ":" }
        if let next = after.first, next.isASCII, next.isNumber { return nil }
        if numbers[after.prefix { $0.isLetter }.lowercased()] != nil { return nil }
        let answer = rest[index...].trimmingCharacters(in: .whitespacesAndNewlines.union(.punctuationCharacters))
        return (digits, answer)
    }
}
