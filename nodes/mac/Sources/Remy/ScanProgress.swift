import Foundation
import Observation

/// The brain's connection scan (KAR-432): after Gmail or Google Calendar connects, it reads the recent mail and the
/// calendar ahead and reports progress as `scan` frames. Onboarding reads this store; Home gets the same frames as web
/// messages. A pushed terminal frame may carry a count-only `speak`; a `scan.status` reply (it carries an `id`) never speaks.
@MainActor
@Observable
final class ScanProgress {
    struct Scan: Equatable {
        enum State: String { case running, partial, done, failed }
        let id: String
        let source: String
        let state: State
        let read: Int
        let found: Int
        let windowDays: Int
        let startedAt: Date
        let connectedAt: Date
        let deadlineAt: Date
        let firstOfferAt: Date?
        let retry: Bool
        /// Settled scans: offers found by picker type (travel, event, bill, renewal, delivery, appointment, invite, reply, promise).
        let foundBy: [String: Int]

        init?(_ frame: [String: JSONValue]) {
            guard frame["type"]?.string == "scan", let id = frame["scan"]?.string, !id.isEmpty, let source = frame["source"]?.string,
                  let state = frame["state"]?.string.flatMap(State.init(rawValue:)), let started = frame["started_at"]?.integer,
                  let connected = frame["connected_at"]?.integer, let deadline = frame["deadline_at"]?.integer else { return nil }
            let date = { (ms: Int) in Date(timeIntervalSince1970: Double(ms) / 1000) }
            self.id = id
            self.source = source
            self.state = state
            read = max(0, frame["read"]?.integer ?? 0)
            found = max(0, frame["found"]?.integer ?? 0)
            windowDays = max(0, frame["window_days"]?.integer ?? 0)
            startedAt = date(started)
            connectedAt = date(connected)
            deadlineAt = date(deadline)
            firstOfferAt = frame["first_offer_at"]?.integer.map(date)
            retry = frame["retry"]?.bool == true
            foundBy = (frame["found_by"]?.object ?? [:]).compactMapValues { $0.integer.flatMap { $0 > 0 ? $0 : nil } }
        }
    }

    private(set) var latest: Scan?
    private struct Retry {
        let request: String
        let scan: String
        var refusal: String?
    }
    private var retried: Retry?
    var retryRefusal: String? { retried?.refusal }
    /// Sends to the brain; the default drops the message, for tests and the harness.
    @ObservationIgnored var send: (_ message: [String: Any]) -> Void = { _ in }
    /// The count-only line for on-device speech, once per scan, from a pushed terminal frame only.
    @ObservationIgnored var onSpeak: ((String) -> Void)?
    @ObservationIgnored private var spoken: Set<String> = []

    /// Takes a `scan` frame; false for anything else.
    @discardableResult
    func fromBrain(_ message: JSONValue) -> Bool {
        guard let frame = message.object, let scan = Scan(frame) else { return false }
        if let latest, latest.id != scan.id, latest.startedAt > scan.startedAt { return true }
        if let retried, retried.scan != scan.id || !scan.retry || frame["id"]?.string == retried.request {
            retireRetry()
        }
        latest = scan
        let pushed = frame["id"] == nil
        if pushed, scan.state != .running, !spoken.contains(scan.id), let speak = frame["speak"]?.object,
           speak["mode"]?.string == "count", let text = speak["text"]?.string, !text.isEmpty {
            spoken.insert(scan.id)
            onSpeak?(text)
        }
        return true
    }

    /// Asks the brain where the latest scan stands, after a reconnect.
    func status() {
        send(["type": "scan.status", "id": "scan-status-" + UUID().uuidString])
    }

    /// Runs a partial or failed scan again; the brain refuses one that isn't the latest or isn't retryable.
    func retry() {
        guard let latest, latest.retry else { return }
        let request = "scan-retry-" + UUID().uuidString
        retried = Retry(request: request, scan: latest.id)
        send(["type": "scan.retry", "id": request, "scan": latest.id])
    }

    func refuseRetry(_ request: String, reason: String) {
        guard retried?.request == request, retried?.refusal == nil else { return }
        retried?.refusal = reason
    }

    func retireRetry() {
        retried = nil
    }

    /// Sign-out or a different account: nothing from the old scan carries over.
    func reset() {
        retireRetry()
        latest = nil
        spoken = []
    }
}
