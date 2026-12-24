import Foundation

/// The Mac's half of the Brain's coding work (`runner.v1`). It passes frames between the Brain and the helper of the
/// account the connection belongs to, and saves, answers and repeats none: what gets lost here, the Brain or the
/// helper still has. The app moves the frames; none may reach the page or a log.
@MainActor
public final class BrainRunner {
    public nonisolated static let capability = "runner.v1"
    /// Names this opening of Remy. The helper goes on by itself with what another helper of the same one left, and with
    /// nothing that was cut off because Remy closed.
    nonisolated static let opening = UUID().uuidString

    /// What the helper is told about this Mac each time the link is up.
    public struct Terms: Sendable, Equatable {
        /// What he calls this Mac.
        public var name: String
        /// The Brain's runs may ask him to publish their work.
        public var publish: Bool
        /// He may have their pull requests merged from the Brain.
        public var merge: Bool

        public init(name: String, publish: Bool, merge: Bool) { (self.name, self.publish, self.merge) = (name, publish, merge) }
    }

    enum News: Sendable, Equatable {
        /// The link is up. What the helper sends names it, so nothing late goes out on the next one.
        case up(String)
        case frame(String)
        case down
    }

    /// The Remy account that is signed in here.
    public var account: () -> UUID? = { nil }
    /// The link is up for this account, whether or not its Code is open.
    public var arrived: (UUID) -> Void = { _ in }
    let terms: @MainActor () -> Terms
    private let send: ([String: Any]) -> Void
    /// The Brain takes this connection for one that runs its work.
    private var taken = false
    /// The first account known on this connection. It never speaks for another.
    private var owner: UUID?
    private(set) var link: String?
    /// The account the Brain has this Mac work for now.
    public var serving: UUID? { link == nil ? nil : owner }
    private var listeners: [UUID: (account: UUID, sink: AsyncStream<News>.Continuation)] = [:]

    public init(terms: @escaping @MainActor () -> Terms, send: @escaping ([String: Any]) -> Void) {
        self.terms = terms
        self.send = send
    }

    /// A connection said what it offers.
    public func connected(features: [String]) {
        taken = features.contains(Self.capability)
        if taken { accountChanged() } else { down() }
    }

    public func disconnected() {
        taken = false
        down()
        owner = nil
    }

    /// Someone signed in or out, or the Brain said who it is.
    public func accountChanged() {
        guard taken else { return }
        let now = account()
        if owner == nil { owner = now }
        guard let now, now == owner else { return down() }
        guard link == nil else { return }
        let link = UUID().uuidString
        self.link = link
        tell(.up(link))
        arrived(now)
    }

    /// Takes a frame about coding work. False for any other.
    public func receive(_ type: String, _ frame: Data) -> Bool {
        guard type.hasPrefix("runner.") else { return false }
        if link != nil { tell(.frame(String(decoding: frame, as: UTF8.self))) }
        return true
    }

    /// What the Brain says to this account's Code, beginning with a link that is up already.
    func listen(_ account: UUID) -> AsyncStream<News> {
        let (news, sink) = AsyncStream<News>.makeStream()
        let id = UUID()
        listeners[id] = (account, sink)
        sink.onTermination = { [weak self] _ in Task { @MainActor in self?.listeners[id] = nil } }
        if let link, owner == account { sink.yield(.up(link)) }
        return news
    }

    /// A frame from the helper. One for a link that is gone isn't sent.
    func send(_ text: String, link: String) {
        guard link == self.link, let frame = (try? JSONSerialization.jsonObject(with: Data(text.utf8))) as? [String: Any],
              (frame["type"] as? String)?.hasPrefix("runner.") == true else { return }
        send(frame)
    }

    private func down() {
        guard link != nil else { return }
        link = nil
        tell(.down)
    }

    private func tell(_ news: News) {
        for (account, sink) in listeners.values where account == owner { sink.yield(news) }
    }
}
