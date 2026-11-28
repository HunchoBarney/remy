import Foundation

// Home's data contract (nodes/mac/Home/src/bridge/types.ts), the parts the
// phone shows. Times are milliseconds since 1970, as the brain sends them.

public struct Person: Decodable, Equatable, Sendable, Hashable {
    public let name: String
    public let handle: String?
    public let email: String?
    public let avatar: String?
    public let you: Bool?
}

public struct ThreadMessage: Decodable, Equatable, Sendable, Hashable {
    public let from: Person
    public let at: Double
    public let text: String
    public let app: String
}

public struct FeedItem: Decodable, Equatable, Sendable, Identifiable, Hashable {
    public enum Kind: String, Decodable, Sendable { case reply, mention, review, assigned, due, invite, waiting, promised, other }
    public let id: String
    public let app: String
    public let kind: Kind
    public let from: Person?
    public let title: String
    public let snippet: String?
    public let at: Double
    public let dueAt: Double?
    public let url: String?
    public let why: String?
    public let draft: String?
    public let maybeSent: Bool?
    public let rank: Int?
    public let chip: String?
    public let thread: [ThreadMessage]?

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        app = try c.decode(String.self, forKey: .app)
        kind = (try? c.decode(Kind.self, forKey: .kind)) ?? .other
        from = try? c.decodeIfPresent(Person.self, forKey: .from)
        title = try c.decode(String.self, forKey: .title)
        snippet = try? c.decodeIfPresent(String.self, forKey: .snippet)
        at = try c.decode(Double.self, forKey: .at)
        dueAt = try? c.decodeIfPresent(Double.self, forKey: .dueAt)
        url = try? c.decodeIfPresent(String.self, forKey: .url)
        why = try? c.decodeIfPresent(String.self, forKey: .why)
        draft = try? c.decodeIfPresent(String.self, forKey: .draft)
        maybeSent = try? c.decodeIfPresent(Bool.self, forKey: .maybeSent)
        rank = try? c.decodeIfPresent(Int.self, forKey: .rank)
        chip = try? c.decodeIfPresent(String.self, forKey: .chip)
        thread = try? c.decodeIfPresent([ThreadMessage].self, forKey: .thread)
    }

    enum CodingKeys: String, CodingKey { case id, app, kind, from, title, snippet, at, dueAt, url, why, draft, maybeSent, rank, chip, thread }

    /// What the item wants from him, as Home says it.
    public var verb: String {
        switch kind {
        case .reply: "Waiting on your reply"
        case .mention: "Mentioned you"
        case .review: "Review requested"
        case .assigned: "Assigned to you"
        case .due: "Due"
        case .invite: "Invite"
        case .waiting: "No reply yet"
        case .promised: "You said you would"
        case .other: ""
        }
    }

    /// Whether Remy can write and send a reply to it from the feed.
    public var answerable: Bool { [.reply, .mention, .waiting, .promised].contains(kind) }
}

/// A question the brain holds a step on: the yes for a send, a delete, a pay.
/// A step on another device (`remote`) carries the challenge his approval key signs.
public struct Confirm: Decodable, Equatable, Sendable, Identifiable {
    public enum Kind: String, Decodable, Sendable { case send, delete, pay, other }
    public struct Approval: Decodable, Equatable, Sendable {
        public let nonce: String
        public let expires: JSONValue
        public let target: String
        public let action: String
    }
    public let id: String
    public let prompt: String
    public let app: String?
    public let kind: Kind
    public let expiresAt: Double
    public let remote: Bool
    public let device: String?
    public let approval: Approval?

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        prompt = try c.decode(String.self, forKey: .prompt)
        app = try? c.decodeIfPresent(String.self, forKey: .app)
        kind = (try? c.decode(Kind.self, forKey: .kind)) ?? .other
        expiresAt = try c.decode(Double.self, forKey: .expiresAt)
        remote = (try? c.decodeIfPresent(Bool.self, forKey: .remote)) ?? false
        device = try? c.decodeIfPresent(String.self, forKey: .device)
        approval = try? c.decodeIfPresent(Approval.self, forKey: .approval)
    }

    enum CodingKeys: String, CodingKey { case id, prompt, app, kind, expiresAt, remote, device, approval }

    public var expires: Date { Date(timeIntervalSince1970: expiresAt / 1000) }
}

public extension Double {
    /// Brain milliseconds as a date.
    var brainDate: Date { Date(timeIntervalSince1970: self / 1000) }
}
