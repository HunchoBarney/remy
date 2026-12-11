import Foundation

/// A spoken text request: “Text Sam saying See you at six.” The recipient is the words between the verb and
/// “saying”; the message is everything after the first “saying”, exactly as the settled request has it, punctuation
/// included. Anything else isn't one, and isn't guessed at.
struct MessagesRequest: Equatable {
    let recipient: String
    let body: String

    private static let leads = ["send a text message to ", "send a message to ", "send a text to ", "text ", "message "]
    private static let address = #/(?i)^\s*(?:hey\s+)?remy[\s,.!]+/#

    static func parse(_ said: String) -> MessagesRequest? {
        var text = Substring(said)
        if let wake = text.prefixMatch(of: address) { text = text[wake.range.upperBound...] }
        if let please = text.range(of: "please ", options: [.caseInsensitive, .anchored]) { text = text[please.upperBound...] }
        guard let lead = leads.lazy.compactMap({ text.range(of: $0, options: [.caseInsensitive, .anchored]) }).first,
              let separator = text.range(of: " saying ", options: .caseInsensitive, range: lead.upperBound..<text.endIndex) else { return nil }
        let recipient = text[lead.upperBound..<separator.lowerBound].trimmingCharacters(in: CharacterSet.whitespaces.union(CharacterSet(charactersIn: ",")))
        let body = String(text[separator.upperBound...])
        guard !recipient.isEmpty, recipient.split(separator: " ").count <= 4,
              !recipient.contains(where: { ".?!:;\"“”".contains($0) }),
              !body.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              body.utf8.count <= MessagesReadback.maxBodyBytes else { return nil }
        return MessagesRequest(recipient: recipient, body: body)
    }
}

/// How a send ended, as Remy says it. Only a readback of exactly one new outgoing row is “Sent.”
enum MessagesOutcome: Equatable {
    case confirmed, unconfirmed, notSent, accessDenied

    var spoken: String {
        switch self {
        case .confirmed: "Sent."
        case .unconfirmed: "I couldn’t confirm it sent. Check Messages before you send it again."
        case .notSent: "I couldn’t check Messages, so I didn’t send it."
        case .accessDenied: "I didn’t send it. To check that a text went out, Remy needs Full Disk Access: open System Settings, "
            + "then Privacy & Security, then Full Disk Access, and turn on Remy. Then ask me again."
        }
    }
}

/// One send, read back (KAR-479). It marks Messages' newest row, sends once, then looks for exactly one new outgoing row
/// in the chat with exactly the approved text, watching the whole `window`. That row has to be marked sent within the
/// window, and still be the only one at its end and `settle` after it was first seen. Anything else is unconfirmed, and
/// nothing here ever sends twice. Without a readable database it doesn't send at all.
struct MessagesDelivery {
    var window: Duration = .seconds(3)
    var settle: Duration = .seconds(1)
    var poll: Duration = .milliseconds(200)

    @MainActor
    func deliver(_ body: String, to route: MessagesReadback.Route, reader: MessagesReadback, isCurrent: () -> Bool,
                 send: () async -> Void) async -> MessagesOutcome {
        let mark: MessagesReadback.Mark
        let from = Self.stamp(Date()) - 1_000_000_000
        let through = from + Self.nanoseconds(window + settle) + 3_000_000_000
        do {
            mark = try reader.watermark(route)
            guard try reader.snapshot(after: mark, route: route, body: body, from: from, through: through) == .none else { return .notSent }
        } catch MessagesReadback.Failure.accessDenied {
            return .accessDenied
        } catch {
            return .notSent
        }
        guard isCurrent(), !Task.isCancelled else { return .notSent }
        let deadline = ContinuousClock.now + window
        await send()
        var seen: (row: Int64, at: ContinuousClock.Instant)?
        do {
            while true {
                guard isCurrent(), !Task.isCancelled else { return .unconfirmed }
                let found = try reader.snapshot(after: mark, route: route, body: body, from: from, through: through)
                let now = ContinuousClock.now
                switch found {
                case .uncertain: return .unconfirmed
                case .one(let row):
                    if let seen {
                        guard seen.row == row else { return .unconfirmed }
                        if now >= deadline, now - seen.at >= settle {
                            return isCurrent() && !Task.isCancelled ? .confirmed : .unconfirmed
                        }
                    } else {
                        guard now < deadline else { return .unconfirmed }
                        seen = (row, now)
                    }
                case .none, .pending:
                    guard seen == nil, now < deadline else { return .unconfirmed }
                }
                let until = seen.map { max(deadline, $0.at + settle) } ?? deadline
                try await Task.sleep(for: min(poll, max(.zero, until - ContinuousClock.now)))
            }
        } catch {
            return .unconfirmed
        }
    }

    /// Messages' own clock: nanoseconds since 1 January 2001.
    static func stamp(_ date: Date) -> Int64 { Int64(date.timeIntervalSinceReferenceDate * 1_000_000_000) }

    private static func nanoseconds(_ duration: Duration) -> Int64 {
        duration.components.seconds * 1_000_000_000 + duration.components.attoseconds / 1_000_000_000
    }
}
