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

/// One approved send's standing (KAR-479). Stop revokes it outright. Anything newer the person asks revokes it only until
/// it has gone to Messages, since after that only the readback can say what happened. The writer claims it as it sends.
final class MessagesSendGrant: @unchecked Sendable {
    private let lock = NSLock()
    private var stopped = false
    private var superseded = false
    private var sent = false

    func stop() { locked { stopped = true } }
    func supersede() { locked { superseded = true } }
    var isCurrent: Bool { locked { !stopped && (sent || !superseded) } }
    /// Whether the writer claimed it, so a text may have gone out.
    var dispatched: Bool { locked { sent } }

    /// Claims the one send: false once it's revoked or already claimed. The claim is the committed-send boundary. The
    /// writer makes it just before osascript starts, and after it Stop can only end the readback as unconfirmed.
    func dispatch() -> Bool {
        locked {
            guard !stopped, !superseded, !sent else { return false }
            sent = true
            return true
        }
    }

    private func locked<T>(_ body: () -> T) -> T {
        lock.lock()
        defer { lock.unlock() }
        return body()
    }
}

/// The time a readback is judged by: how long since it began, a sleep, and the date its rows must fall around. Tests swap
/// in time they move themselves.
struct ReadbackClock: Sendable {
    let now: @Sendable () -> Duration
    let sleep: @Sendable (Duration) async throws -> Void
    var date: @Sendable () -> Date = { Date() }

    static var continuous: ReadbackClock {
        let origin = ContinuousClock.now
        return ReadbackClock(now: { ContinuousClock.now - origin }, sleep: { try await Task.sleep(for: $0) })
    }
}

/// One send, read back (KAR-479). It marks Messages' newest row, sends once, then looks for exactly one new outgoing row
/// in the chat with exactly the approved text, watching the whole `window`. A look that first finds that row, marked
/// sent, has to finish inside the window, and a look that starts after both the window and `settle` since then has to
/// find it still the only one. Anything else is unconfirmed, and nothing here ever sends twice. Without a readable
/// database it doesn't send at all.
struct MessagesDelivery {
    var window: Duration = .seconds(3)
    var settle: Duration = .seconds(1)
    var poll: Duration = .milliseconds(200)

    /// `send` says whether it sent: it may find its grant revoked at the last moment and not. `clock` times the window.
    func deliver(_ body: String, to route: MessagesReadback.Route, reader: MessagesReadback,
                 clock: ReadbackClock = .continuous, isCurrent: @Sendable () -> Bool,
                 send: @Sendable () async -> Bool) async -> MessagesOutcome {
        let mark: MessagesReadback.Mark
        let from = Self.stamp(clock.date()) - 1_000_000_000
        let through = from + Self.nanoseconds(window + settle) + 3_000_000_000
        do {
            mark = try reader.watermark(route)
        } catch MessagesReadback.Failure.accessDenied {
            return .accessDenied
        } catch {
            return .notSent
        }
        return await deliver(clock: clock, isCurrent: isCurrent, send: send) {
            try reader.snapshot(after: mark, route: route, body: body, from: from, through: through)
        }
    }

    /// The send and its readback, given `look`: one read of the chat's rows after the mark.
    func deliver(clock: ReadbackClock = .continuous, isCurrent: @Sendable () -> Bool, send: @Sendable () async -> Bool,
                 look: @Sendable () throws -> MessagesReadback.Snapshot) async -> MessagesOutcome {
        do {
            guard try look() == .none else { return .notSent }
        } catch MessagesReadback.Failure.accessDenied {
            return .accessDenied
        } catch {
            return .notSent
        }
        guard isCurrent(), !Task.isCancelled else { return .notSent }
        let deadline = clock.now() + window
        guard await send() else { return .notSent }
        var seen: (row: Int64, at: Duration)?
        do {
            while true {
                guard isCurrent(), !Task.isCancelled else { return .unconfirmed }
                let started = clock.now()
                let found = try look()
                let finished = clock.now()
                switch found {
                case .uncertain: return .unconfirmed
                case .one(let row):
                    if let seen {
                        guard seen.row == row else { return .unconfirmed }
                        if started >= deadline, started - seen.at >= settle {
                            return isCurrent() && !Task.isCancelled ? .confirmed : .unconfirmed
                        }
                    } else {
                        guard finished < deadline else { return .unconfirmed }
                        seen = (row, finished)
                    }
                case .none, .pending:
                    guard seen == nil, finished < deadline else { return .unconfirmed }
                }
                let until = seen.map { max(deadline, $0.at + settle) } ?? deadline
                try await clock.sleep(min(poll, max(.zero, until - clock.now())))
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
