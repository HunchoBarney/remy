import Foundation

/// Which step of reaching Remy's servers failed, and why. Only fixed words, status numbers and system error numbers:
/// never a token, an address, an account or what an error said.
struct LinkFailure: Hashable {
    enum Step: String {
        /// Reading this Mac's sign-in from the Keychain, or registering one.
        case signIn = "sign_in"
        /// Proving this Mac's device key. The link carries on without the proof.
        case deviceKey = "device_key"
        /// Opening the socket: the network, or the brain refusing it.
        case open
        /// The socket opened, but the brain never said it was ready.
        case ready
        /// A working connection dropped.
        case live
    }

    let step: Step
    let why: String
    var status: Int?
    var close: Int?
    var code: String?

    /// `unanswered`: the brain stopped answering pings, so this Mac closed the socket itself.
    init(step: Step, error: (any Error)? = nil, response: HTTPURLResponse? = nil, close: Int? = nil, unanswered: Bool = false) {
        self.step = step
        let refused = response.flatMap { $0.statusCode == 101 ? nil : $0 }
        status = refused?.statusCode
        self.close = unanswered || close == 0 ? nil : close
        if let error = error as NSError?, [NSURLErrorDomain, NSPOSIXErrorDomain].contains(error.domain) { code = "\(error.domain) \(error.code)" }
        why = if unanswered { "no_answer" }
            else if let refused { Self.reason(refused) }
            else if self.close != nil { "closed_by_server" }
            else { Self.reason(error) }
    }

    /// The step a socket had reached when it failed.
    static func step(connected: Bool, status: Int?) -> Step { connected ? .live : status == 101 ? .ready : .open }

    var fields: [String: Any] {
        var fields: [String: Any] = ["step": step.rawValue, "why": why]
        fields["status"] = status
        fields["close"] = close
        fields["code"] = code
        return fields
    }

    private static func reason(_ response: HTTPURLResponse) -> String {
        if let said = response.value(forHTTPHeaderField: "x-remy-refused"), let reason = ConnectionLog.reason(said) { return reason }
        return switch response.statusCode {
        case 401, 403: "sign_in_refused"
        case 429: "too_many_tries"
        case 500...: "server_error"
        default: "refused"
        }
    }

    private static func reason(_ error: (any Error)?) -> String {
        guard let error = error as NSError? else { return "unknown" }
        guard error.domain == NSURLErrorDomain else { return error.domain == NSPOSIXErrorDomain ? "connection_lost" : "unavailable" }
        return switch error.code {
        case NSURLErrorNotConnectedToInternet: "no_network"
        case NSURLErrorTimedOut: "timed_out"
        case NSURLErrorCannotFindHost, NSURLErrorDNSLookupFailed: "address_not_found"
        case NSURLErrorCannotConnectToHost: "server_unreachable"
        case NSURLErrorNetworkConnectionLost: "connection_lost"
        case NSURLErrorSecureConnectionFailed, NSURLErrorServerCertificateUntrusted, NSURLErrorServerCertificateHasBadDate,
             NSURLErrorServerCertificateHasUnknownRoot, NSURLErrorServerCertificateNotYetValid: "not_secure"
        default: "network_error"
        }
    }
}

/// How each connection went, one JSON line per event in ~/Library/Logs/Remy/connections.jsonl on this Mac only: reaching
/// Remy's servers, and each app sign-in Home or first run asked for.
@MainActor
final class ConnectionLog {
    typealias Write = (_ event: String, _ fields: [String: Any]) -> Void

    private let write: Write
    private let now: () -> ContinuousClock.Instant
    /// What already went wrong since the last connection. A long outage repeats one failure every 30 seconds; it is written once.
    private var seen: Set<LinkFailure> = []
    private var failures = 0
    private var trying: ContinuousClock.Instant?
    /// App sign-ins waiting for their page by request id, then for the app to show as connected by slug.
    private var pages: [String: (app: String, at: ContinuousClock.Instant)] = [:]
    private var signIns: [String: (key: String?, at: ContinuousClock.Instant)] = [:]
    /// Home stops waiting for a sign-in's page after the first, and nobody is still in the browser after the second.
    private static let pageLimit = Duration.seconds(90), signInLimit = Duration.seconds(15 * 60)
    /// Every reason a server may name. Any other text is only "other".
    nonisolated private static let reasons: Set<String> = [
        "sign_in_timeout", "app_service_refused_remy", "app_signed_out", "app_limited", "app_service_no_answer", "app_refused",
        "no_answer", "unavailable", "unknown", "ambiguous", "no_auth", "no_managed_auth", "outlook_connect_failed",
    ]

    init(write: @escaping Write = { RequestLog.connections.write($0, $1) }, now: @escaping () -> ContinuousClock.Instant = { .now }) {
        self.write = write
        self.now = now
    }

    nonisolated static func reason(_ text: String?) -> String? {
        text.map { reasons.contains($0) ? $0 : "other" }
    }

    /// An app's short name, or nil for anything that could be more than that.
    nonisolated static func word(_ text: String) -> String? {
        (1...64).contains(text.utf8.count) && text.utf8.allSatisfy { (97...122).contains($0) || (48...57).contains($0) || $0 == 95 || $0 == 45 } ? text : nil
    }

    func began() {
        trying = now()
        retire()
    }

    func reconnecting(_ cause: ReconnectCause, connected: Bool) {
        write("reconnect", ["cause": cause.rawValue, "connected": connected])
    }

    func failed(_ failure: LinkFailure) {
        retire()
        if failure.step != .deviceKey { failures += 1 }
        if seen.insert(failure).inserted { write("failed", failure.fields.merging(elapsed(trying)) { $1 }) }
        for (id, page) in pages { finish(id, page, "connection_lost") }
    }

    func connected() {
        write("connected", ["failures": failures].merging(elapsed(trying)) { $1 })
        seen.removeAll()
        failures = 0
    }

    /// A message on its way to the brain; only an app sign-in is noted.
    func sending(_ message: [String: Any]) {
        guard message["type"] as? String == "apps.connect", let id = message["id"] as? String,
              let app = (message["slug"] as? String).flatMap(Self.word) else { return }
        retire()
        pages[id] = (app, now())
        write("app", ["app": app, "step": "asked"])
    }

    func notSent(_ message: [String: Any]) {
        guard let id = message["id"] as? String, let page = pages[id] else { return }
        finish(id, page, "not_sent")
    }

    func heard(_ message: JSONValue) {
        retire()
        switch message["type"]?.string {
        case "apps.connect":
            guard let id = message["id"]?.string, let page = pages[id] else { return }
            guard message["error"]?.string == nil, message["url"]?.string != nil else {
                return finish(id, page, Self.reason(message["error"]?.string) ?? "no_page")
            }
            pages[id] = nil
            signIns[page.app] = (message["connection_key"]?.string, now())
            write("app", ["app": page.app, "step": "page_ready"].merging(elapsed(page.at)) { $1 })
        case "error":
            guard let id = message["id"]?.string, let page = pages[id] else { return }
            finish(id, page, Self.reason(message["code"]?.string) ?? "error")
        case "apps":
            for app in message["apps"]?.array ?? [] where app["status"]?.string == "connected" {
                guard let slug = app["slug"]?.string, let signIn = signIns[slug] else { continue }
                if let key = signIn.key,
                   !(app["accounts"]?.array ?? []).contains(where: { $0["key"]?.string == key && $0["status"]?.string == "connected" }) { continue }
                signIns[slug] = nil
                write("app", ["app": slug, "step": "connected"].merging(elapsed(signIn.at)) { $1 })
            }
        default: break
        }
    }

    /// Ends the sign-ins nobody is waiting for any more.
    private func retire() {
        for (id, page) in pages where now() - page.at > Self.pageLimit { finish(id, page, "timed_out") }
        for (app, signIn) in signIns where now() - signIn.at > Self.signInLimit {
            signIns[app] = nil
            write("app", ["app": app, "step": "not_finished"])
        }
    }

    private func finish(_ id: String, _ page: (app: String, at: ContinuousClock.Instant), _ why: String) {
        pages[id] = nil
        write("app", ["app": page.app, "step": "page_failed", "why": why].merging(elapsed(page.at)) { $1 })
    }

    private func elapsed(_ since: ContinuousClock.Instant?) -> [String: Any] {
        since.map { ["ms": (now() - $0).milliseconds] } ?? [:]
    }
}
