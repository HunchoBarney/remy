import Foundation

/// Requests to the brain that survive a dropped link without being replayed (docs/node-protocol.md,
/// "Reconnecting a request without replaying it"). A request made while the link is down waits for the next
/// connection, since the brain never saw it. When the connection echoes `request.receipts.v1`, each request is
/// reserved under a client UUID first, and after a reconnect the brain says what became of it: only `unsent`
/// goes out again, and an `unknown` request whose text went out is never resent.
/// The device passes every brain message through `handle` first and tells it when the link drops.
@MainActor
public final class RequestRelay {
    public static let capability = "request.receipts.v1"
    public static let disconnected = "Remy lost its connection before it could confirm the result. Check what happened before trying again."
    public static let notSent = "Remy couldn’t connect, so that request wasn’t sent. Try again in a moment."
    static let notTaken = "Remy couldn’t take that request just now, so it wasn’t sent. Try again in a moment."
    static let unconfirmed = "Remy couldn’t confirm whether that request ran. Check what happened before trying again."
    private static let missedFor: Duration = .seconds(1200)

    /// A request settled here, without the brain's reply. `done` when it ended without a problem.
    public var onSettle: ((_ id: String, _ text: String, _ done: Bool) -> Void)?
    public var holdFor: Duration = .seconds(20)
    public var receiptFor: Duration = .seconds(15)
    public var reconcileFor: Duration = .seconds(60)

    private let send: @MainActor ([String: Any]) -> Bool
    private let now: () -> ContinuousClock.Instant
    private var connected = false
    private var negotiated = false
    private var receipts = false
    private var askedForMissed = false
    private var missed: [(id: String, until: ContinuousClock.Instant)] = []
    private var probes: [(id: String, retried: Bool)] = []
    private var probeTask: Task<Void, Never>?
    /// Requests not yet answered, each with a token so a timer never settles a later request with the same id.
    private var open: [String: UUID] = [:]
    private var held: [String: [String: Any]] = [:]
    private var receiptOf: [String: Receipt] = [:]
    /// Local ids by the brain's run id and by client UUID.
    private var localOf: [String: String] = [:]
    /// The brain's run ids for the last finished receipt requests, so a later message naming one still finds it.
    private var finished: [(id: String, run: String)] = []

    private struct Receipt {
        let request: String
        var frame: [String: Any]?
        var run: String?
        var pending = true
        var lost = false
        var stopping = false
        var sent = false
        var dropped = false
    }

    /// `send`: puts one frame on the link now, false when the link is down.
    public convenience init(send: @escaping @MainActor ([String: Any]) -> Bool) {
        self.init(now: { .now }, send: send)
    }

    init(now: @escaping () -> ContinuousClock.Instant, send: @escaping @MainActor ([String: Any]) -> Bool) {
        self.now = now
        self.send = send
    }

    public func submit(_ id: String, _ frame: [String: Any]) {
        open[id] = UUID()
        go(id, frame)
    }

    private func go(_ id: String, _ frame: [String: Any]) {
        guard connected, negotiated else { return hold(id, frame) }
        guard receipts else {
            if !send(frame) { hold(id, frame) }
            return
        }
        let request = UUID().uuidString.lowercased()
        receiptOf[id] = Receipt(request: request, frame: frame.merging(["id": request]) { $1 })
        localOf[request] = id
        _ = send(["type": "request.reserve", "request": request])
        expectReceipt(id)
    }

    private func hold(_ id: String, _ frame: [String: Any]) {
        held[id] = frame
        let token = open[id]
        let wait = holdFor
        Task { [weak self] in
            try? await Task.sleep(for: wait)
            guard let self, held[id] != nil, open[id] == token else { return }
            settle(id, Self.notSent)
        }
    }

    private func expectReceipt(_ id: String) {
        let token = open[id]
        let wait = receiptFor
        Task { [weak self] in
            try? await Task.sleep(for: wait)
            guard let self, open[id] == token, let receipt = receiptOf[id], receipt.run == nil, !receipt.lost, !receipt.stopping,
                  connected, receipts else { return }
            _ = send(["type": "request.status", "request": receipt.request])
            lose(id, dropped: false)
        }
    }

    private func lose(_ id: String, dropped: Bool = true) {
        guard var receipt = receiptOf[id] else { return }
        receipt.lost = true
        receipt.dropped = dropped
        receipt.pending = false
        receiptOf[id] = receipt
        let token = open[id]
        let wait = reconcileFor
        Task { [weak self] in
            try? await Task.sleep(for: wait)
            guard let self, open[id] == token, let receipt = receiptOf[id], receipt.lost else { return }
            close(id, Self.uncertain(receipt))
        }
    }

    private static func uncertain(_ receipt: Receipt) -> String {
        guard receipt.sent else { return receipt.dropped ? notSent : notTaken }
        return receipt.dropped ? disconnected : unconfirmed
    }

    /// The link dropped or paused, and it comes back by itself: held requests keep waiting, requests under a receipt
    /// wait for the next connection to say what became of them, and any other request settles with today's warning.
    /// A receipt whose reply already came is kept only for a held approval, so a Stop can still reach it.
    public func disconnected() {
        connected = false
        negotiated = false
        receipts = false
        stopProbes()
        let now = now()
        missed.removeAll { $0.until <= now }
        for (id, receipt) in receiptOf where open[id] == nil {
            guard receipt.run != nil else {
                forget(id)
                continue
            }
            if receipt.stopping, !receipt.lost { lose(id) }
        }
        for id in Array(open.keys) where held[id] == nil {
            guard let receipt = receiptOf[id] else {
                missed.append((id, now.advanced(by: Self.missedFor)))
                missed = Array(missed.suffix(50))
                settle(id, Self.disconnected)
                continue
            }
            if !receipt.lost { lose(id) }
        }
    }

    /// Signed out: drops every request without a word, since the device says why itself.
    public func reset() {
        connected = false
        negotiated = false
        receipts = false
        stopProbes()
        missed = []
        open = [:]
        held = [:]
        receiptOf = [:]
        localOf = [:]
        finished = []
    }

    /// Stops a request this relay holds or sent under a receipt, by its client UUID, which works from a newer
    /// connection too; while the link is down the Stop waits for the next one. False for any other run, which the
    /// device stops as before.
    @discardableResult
    public func stop(_ id: String) -> Bool {
        if held.removeValue(forKey: id) != nil {
            Task { [weak self] in self?.settle(id, "Okay, I stopped.", done: true) }
            return true
        }
        guard var receipt = receiptOf[id] else { return false }
        receipt.stopping = true
        receipt.frame = nil
        receiptOf[id] = receipt
        if connected, receipts { _ = send(["type": "request.stop", "request": receipt.request]) } else if !receipt.lost { lose(id) }
        return true
    }

    /// Every request this relay can stop.
    public var stoppable: [String] { Array(held.keys) + Array(receiptOf.keys) }

    /// A brain message, with the brain's run ids and client UUIDs put back to the device's own request ids.
    /// Nil when the relay used it up (a receipt) or it answers a request nobody here knows.
    public func handle(_ message: JSONValue) -> JSONValue? {
        guard case .object(var fields) = message else { return message }
        let type = fields["type"]?.string
        if type == "request.receipt" {
            received(message)
            return nil
        }
        for key in ["id", "run"] {
            guard let run = fields[key]?.string, let id = localOf[run] ?? (key == "run" ? finished.last(where: { $0.run == run })?.id : nil) else { continue }
            fields[key] = .string(id)
        }
        if case .object(var item)? = fields["item"], let run = item["stop"]?.string, let id = localOf[run] ?? finished.last(where: { $0.run == run })?.id {
            item["stop"] = .string(id)
            fields["item"] = .object(item)
        }
        let id = fields["id"]?.string
        switch type {
        case "ready":
            connected = true
        case "features":
            negotiated = true
            let features = fields["types"]?.array ?? []
            receipts = features.contains(.string(Self.capability))
            if connected, !askedForMissed, features.contains(.string("request.resume.v1")) {
                startProbes()
            }
            resume()
        case "request.resumed":
            guard let id, probes.contains(where: { $0.id == id }) else { return nil }
            switch fields["state"]?.string {
            case "unknown":
                missed.removeAll { $0.id == id }
                finishProbe(id)
            case "running":
                if let index = missed.firstIndex(where: { $0.id == id }) {
                    missed[index].until = now().advanced(by: Self.missedFor)
                }
                finishProbe(id)
            default: break
            }
            return nil
        case "reply":
            guard let id, !id.hasPrefix("rr_") else { return nil }
            if let index = missed.firstIndex(where: { $0.id == id }) {
                missed.remove(at: index)
                finishProbe(id)
            } else if fields["resumed"]?.bool == true {
                return nil
            }
            open[id] = nil
            guard fields["state"]?.string != "confirm" else { break }
            if let receipt = receiptOf[id], let run = receipt.run { _ = send(["type": "request.result_ack", "request": receipt.request, "run": run]) }
            forget(id)
        case "ended":
            if let id {
                forget(id)
                open[id] = nil
            }
        default: break
        }
        return .object(fields)
    }

    private func startProbes() {
        askedForMissed = true
        let now = now()
        missed.removeAll { $0.until <= now }
        probes = missed.map { (id: $0.id, retried: false) }
        probeMissed()
        guard !probes.isEmpty else { return }
        probeTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(1))
                guard !Task.isCancelled, let self, !self.probes.isEmpty else { return }
                self.probeMissed()
            }
        }
    }

    func probeMissed() {
        let now = now()
        missed.removeAll { $0.until <= now }
        probes.removeAll { probe in !missed.contains(where: { $0.id == probe.id }) }
        guard let probe = probes.last else { return }
        if probe.retried {
            probes.removeLast()
            probes.insert((id: probe.id, retried: false), at: 0)
        } else {
            probes[probes.count - 1].retried = true
        }
        _ = send(["type": "request.resume", "id": probe.id])
    }

    private func finishProbe(_ id: String) {
        probes.removeAll { $0.id == id }
        if probes.isEmpty {
            probeTask?.cancel()
            probeTask = nil
        }
    }

    private func stopProbes() {
        askedForMissed = false
        probes = []
        probeTask?.cancel()
        probeTask = nil
    }

    private func resume() {
        for (id, receipt) in receiptOf where receipt.lost {
            guard receipts else {
                close(id, Self.disconnected)
                continue
            }
            _ = send(["type": receipt.stopping ? "request.stop" : "request.status", "request": receipt.request])
        }
        for (id, frame) in held {
            held[id] = nil
            go(id, frame)
        }
    }

    private func received(_ message: JSONValue) {
        guard let request = message["request"]?.string, let entry = receiptOf.first(where: { $0.value.request == request }) else { return }
        let id = entry.key
        var receipt = entry.value
        switch message["state"]?.string {
        case "reserved":
            guard receipt.pending || receipt.lost, !receipt.sent, !receipt.stopping, let frame = receipt.frame else { return }
            receipt.pending = false
            receipt.lost = false
            receipt.sent = true
            receiptOf[id] = receipt
            _ = send(frame)
            expectReceipt(id)
        case "accepted":
            guard let run = message["run"]?.string, receipt.run == nil || receipt.run == run else { return }
            if !receipt.stopping { receipt.lost = false }
            if receipt.run == nil {
                receipt.run = run
                localOf[run] = id
            }
            receipt.frame = nil
            receiptOf[id] = receipt
        case "unsent":
            guard receipt.lost, !receipt.stopping else { return }
            receipt.lost = false
            receipt.pending = true
            receipt.sent = false
            receiptOf[id] = receipt
            _ = send(["type": "request.reserve", "request": request])
            expectReceipt(id)
        case "completed":
            guard receipt.lost || receipt.stopping || receipt.run == nil else { return }
            if let run = message["run"]?.string { _ = send(["type": "request.result_ack", "request": request, "run": run]) }
            switch message["outcome"]?.string {
            case "done": close(id, "Remy finished that, but its reply was lost when the connection dropped.", done: true)
            case "stopped" where receipt.stopping: close(id, "Okay, I stopped.", done: true)
            case "stopped": close(id, "Remy lost its connection before it did anything, so nothing changed. Ask again when you’re ready.")
            default: close(id, "Remy couldn’t finish that, and the connection dropped before it could say why.")
            }
        case "unknown":
            guard receipt.lost || receipt.stopping || receipt.run == nil else { return }
            if receipt.stopping, receipt.sent {
                close(id, "Remy stopped anything more from happening, but a step may already have gone out. Check what happened.")
            } else if receipt.stopping {
                close(id, "Okay, I stopped.", done: true)
            } else {
                close(id, Self.uncertain(receipt))
            }
        default: break
        }
    }

    private func forget(_ id: String) {
        guard let receipt = receiptOf.removeValue(forKey: id) else { return }
        localOf[receipt.request] = nil
        guard let run = receipt.run else { return }
        localOf[run] = nil
        finished = Array((finished + [(id, run)]).suffix(50))
    }

    /// Settles a receipt's request, or, when its reply already came (a held approval), only forgets the receipt.
    private func close(_ id: String, _ text: String, done: Bool = false) {
        if open[id] == nil { forget(id) } else { settle(id, text, done: done) }
    }

    private func settle(_ id: String, _ text: String, done: Bool = false) {
        guard open.removeValue(forKey: id) != nil else { return }
        held[id] = nil
        forget(id)
        onSettle?(id, text, done)
    }
}
