import Foundation
import OSLog
import Synchronization

/// Crash reporting at $0. MetricKit hands Diagnostics crash, hang, CPU and
/// disk-write diagnostics; while "Send Crash Reports" is on (the default,
/// switched off in the menu) each one is wrapped in an envelope, queued on
/// disk and POSTed to the jarvis-keys endpoint this build names in
/// Info.plist (`RemyCrashReportsURL`), which keeps it in R2 for 90 days,
/// with this Mac's install token as its bearer. With no endpoint, the switch
/// off or no token yet, nothing leaves the Mac.
///
/// MetricKit's gaps, named rather than papered over with an SDK: its call
/// stacks are unsymbolicated (the release dSYM symbolicates them offline),
/// it reports only this process (cua-driver is a separate process), and
/// macOS delivers a crash on the next launch.
final class CrashReportUploader: @unchecked Sendable {
    static let consentKey = "crashReports.consent"
    static let installKey = "crashReports.installID"
    static let infoKey = "RemyCrashReportsURL"
    static let schema = 1
    /// Keys MetricKit can fill with app-supplied text (an Objective-C
    /// exception's message, its format string and its arguments). Dropped
    /// before upload.
    static let scrubbedKeys: Set<String> = ["composedMessage", "formatString", "arguments"]
    /// A home folder in system-written text such as `virtualMemoryRegionInfo`
    /// and `terminationReason`, which can name files and so the account.
    private static let homeFolder = try? NSRegularExpression(pattern: "/Users/[^/\n]+")
    /// What the endpoint answers for a report it will never take.
    static let rejected: Set<Int> = [400, 413, 415, 422]

    let endpoint: URL
    private let outbox: URL
    private let defaults: UserDefaults
    private let keep: Int
    private let token: @Sendable () -> String?
    private let send: @Sendable (URLRequest) async throws -> (Data, URLResponse)
    private let flushing = Atomic<Bool>(false)
    private let flushes = Mutex<[UUID: Task<Int, Never>]>([:])
    private let lastConsent: Atomic<Bool>
    private var consentObserver: NSObjectProtocol?
    private static let log = Logger(subsystem: "com.karanvirkang.remy", category: "crash-reports")

    /// `token` is the install token already in the Keychain. It never
    /// registers one, so a report waits for the app's own registration.
    init(endpoint: URL, outbox: URL, token: @escaping @Sendable () -> String?,
         defaults: UserDefaults = .standard, keep: Int = 20,
         send: @escaping @Sendable (URLRequest) async throws -> (Data, URLResponse) = { try await URLSession.shared.data(for: $0) }) {
        self.endpoint = endpoint
        self.outbox = outbox
        self.defaults = defaults
        self.keep = keep
        self.token = token
        self.send = send
        lastConsent = Atomic(defaults.bool(forKey: Self.consentKey))
        consentObserver = NotificationCenter.default.addObserver(
            forName: UserDefaults.didChangeNotification, object: defaults, queue: nil) { [weak self] _ in
            self?.consentChanged()
        }
    }

    deinit {
        if let consentObserver { NotificationCenter.default.removeObserver(consentObserver) }
    }

    /// Turning reports off deletes the queue at once and cancels a flush in
    /// flight, including its request; nothing waits for the next launch.
    private func consentChanged() {
        let now = consented
        guard lastConsent.exchange(now, ordering: .acquiringAndReleasing), !now else { return }
        flushes.withLock { $0.values.forEach { $0.cancel() } }
        for url in queued() { try? FileManager.default.removeItem(at: url) }
    }

    /// Starts `flush()` off the main thread. Turning consent off cancels it.
    @discardableResult
    func startFlush() -> Task<Int, Never> {
        let id = UUID()
        return flushes.withLock { tasks in
            let task = Task.detached(priority: .utility) { [self] in
                let accepted = await flush()
                flushes.withLock { _ = $0.removeValue(forKey: id) }
                return accepted
            }
            tasks[id] = task
            return task
        }
    }

    /// The endpoint this build reports to: https only, else none.
    static func endpoint(info: [String: Any]?) -> URL? {
        guard let raw = (info?[infoKey] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
              let url = URL(string: raw), url.scheme == "https", url.host != nil else { return nil }
        return url
    }

    var consented: Bool { defaults.bool(forKey: Self.consentKey) }

    /// Queues one MetricKit payload when the person said yes.
    func enqueue(_ payload: Data, kind: String, info: [String: Any] = Bundle.main.infoDictionary ?? [:]) {
        guard consented, let body = envelope(payload: payload, kind: kind, info: info) else { return }
        try? FileManager.default.createDirectory(at: outbox, withIntermediateDirectories: true)
        let name = "\(kind)-\(Int(Date().timeIntervalSince1970 * 1000))-\(UUID().uuidString.prefix(8)).json"
        try? body.write(to: outbox.appendingPathComponent(name), options: .atomic)
        for url in queued().dropFirst(keep) { try? FileManager.default.removeItem(at: url) }
    }

    /// Sends what is queued, newest first, with the install token as the
    /// bearer. A 2xx settles a report, and so does a 400, 413, 415 or 422,
    /// which won't succeed on retry. Anything else (a network error, 401,
    /// 403, 429, 5xx) keeps it for a later flush. With no token the queue
    /// waits rather than going out anonymously. Without consent the queue is
    /// emptied instead, and consent turned off or the task cancelled mid-way
    /// stops before the next report. Returns how many reports were accepted.
    @discardableResult
    func flush() async -> Int {
        guard flushing.compareExchange(expected: false, desired: true, ordering: .acquiring).exchanged else { return 0 }
        defer { flushing.store(false, ordering: .releasing) }
        guard consented else {
            for url in queued() { try? FileManager.default.removeItem(at: url) }
            return 0
        }
        let reports = queued()
        guard !reports.isEmpty else { return 0 }
        guard let bearer = token() else {
            Self.log.info("crash reports wait for this Mac's install token")
            return 0
        }
        var accepted = 0
        for url in reports {
            guard consented, !Task.isCancelled else { break }
            guard let body = try? Data(contentsOf: url) else { continue }
            var request = URLRequest(url: endpoint, timeoutInterval: 30)
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.setValue("Bearer \(bearer)", forHTTPHeaderField: "Authorization")
            request.httpBody = body
            do {
                let (_, response) = try await send(request)
                guard consented, !Task.isCancelled else { break }
                let status = (response as? HTTPURLResponse)?.statusCode ?? 0
                if (200..<300).contains(status) { accepted += 1 }
                guard (200..<300).contains(status) || Self.rejected.contains(status) else { break }
                try? FileManager.default.removeItem(at: url)
            } catch {
                Self.log.info("crash report upload deferred: \(error.localizedDescription, privacy: .public)")
                break
            }
        }
        return accepted
    }

    /// Newest first.
    func queued() -> [URL] {
        let urls = (try? FileManager.default.contentsOfDirectory(at: outbox, includingPropertiesForKeys: nil)) ?? []
        return urls.filter { $0.pathExtension == "json" }.sorted { $0.lastPathComponent > $1.lastPathComponent }
    }

    /// The upload body, schema 1 of jarvis-keys' `POST /v1/crash-reports`.
    /// The install id is random, minted on first report and dropped when
    /// reports are turned off. The bearer token already tells the service
    /// which install sent a report, so the Worker rate-limits by it.
    func envelope(payload: Data, kind: String, info: [String: Any]) -> Data? {
        guard let diagnostic = try? JSONSerialization.jsonObject(with: payload) else { return nil }
        let install = defaults.string(forKey: Self.installKey) ?? {
            let id = UUID().uuidString.lowercased()
            defaults.set(id, forKey: Self.installKey)
            return id
        }()
        #if arch(arm64)
        let arch = "arm64"
        #else
        let arch = "x86_64"
        #endif
        let body: [String: Any] = [
            "schema": Self.schema,
            "kind": kind,
            "install": install,
            "app": [
                "bundle": info["CFBundleIdentifier"] as? String ?? "",
                "version": info["CFBundleShortVersionString"] as? String ?? "",
                "build": info["CFBundleVersion"] as? String ?? "",
            ],
            "os": ProcessInfo.processInfo.operatingSystemVersionString,
            "arch": arch,
            "sentAt": ISO8601DateFormatter().string(from: Date()),
            "payload": Self.scrub(diagnostic),
        ]
        return try? JSONSerialization.data(withJSONObject: body, options: [.sortedKeys])
    }

    static func scrub(_ value: Any) -> Any {
        if let object = value as? [String: Any] {
            return object.filter { !scrubbedKeys.contains($0.key) }.mapValues(scrub)
        }
        if let array = value as? [Any] { return array.map(scrub) }
        if let text = value as? String { return redactingHomeFolders(text) }
        return value
    }

    /// Replaces a home folder (`/Users/<name>`, or this Mac's home wherever
    /// it lives) with `~`.
    static func redactingHomeFolders(_ text: String, home: String = NSHomeDirectory()) -> String {
        var text = text
        if home.count > 1 { text = text.replacingOccurrences(of: home + "/", with: "~/") }
        return homeFolder?.stringByReplacingMatches(in: text, range: NSRange(text.startIndex..., in: text), withTemplate: "~") ?? "[redacted]"
    }
}
