import Foundation

enum BackCheck {
    struct Scope<Bar> {
        private(set) var inTab = false
        private(set) var toolbar: Bar?

        func child(enteringTab: Bool, under bar: Bar?) -> Self {
            if enteringTab { return Self(inTab: true) }
            if inTab, let bar { return Self(inTab: true, toolbar: bar) }
            return self
        }
    }

    struct TargetChanged: Error {}

    @MainActor
    static func inForegroundApp(bundle: String?, run: @MainActor () async -> NodeResult) async -> NodeResult {
        guard let bundle, !bundle.isEmpty, !NodeTools.passwordManagers.contains(bundle) else {
            return .unsure("I couldn't identify a safe app for Back.")
        }
        return await run()
    }

    private static func addressKey(_ text: String) -> String? {
        guard var parts = URLComponents(string: text, encodingInvalidCharacters: false),
              let scheme = parts.scheme?.lowercased(), let host = parts.host?.lowercased(), !host.isEmpty,
              let hostRange = parts.rangeOfHost, let source = parts.string,
              parts.user == nil, parts.password == nil else { return nil }
        let name = host.hasSuffix(".") ? String(host.dropLast()) : host
        let labels = name.split(separator: ".", omittingEmptySubsequences: false)
        guard name.utf8.count <= 253, labels.last?.first?.isLetter == true,
              labels.allSatisfy({ label in
                  (1...63).contains(label.utf8.count) && label.first != "-" && label.last != "-"
                      && label.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-") }
              }) else { return nil }
        if source[hostRange.upperBound...].hasPrefix(":") {
            guard scheme == "https" || scheme == "http", let port = parts.port, (1...65535).contains(port) else { return nil }
            parts.port = port
        }
        let encodedPath = parts.percentEncodedPath
        guard let path = encodedPath.removingPercentEncoding,
              !encodedPath.lowercased().contains("%2f"), !path.contains("\\") else { return nil }
        parts.scheme = scheme
        parts.host = name
        if (scheme == "https" && parts.port == 443) || (scheme == "http" && parts.port == 80) { parts.port = nil }
        parts.path = path.isEmpty ? "/" : path
        return parts.url?.standardized.absoluteString.removingPercentEncoding
    }

    enum Neighbor: Equatable {
        case unknown, disabled, destination(String)

        init(enabled: Bool?, url: String?) {
            if enabled == false { self = url == nil ? .disabled : .unknown }
            else if enabled == true, let url, addressKey(url) != nil { self = .destination(url) }
            else { self = .unknown }
        }

        func excludes(_ page: String, _ other: String) -> Bool {
            switch self {
            case .unknown: false
            case .disabled: true
            case .destination(let url):
                addressKey(url).map { $0 != addressKey(page) && $0 != addressKey(other) } ?? false
            }
        }
    }

    struct View<Target: Equatable>: Equatable {
        var target: Target?
        var title: String?
        var page: String?
        var pageTitle: String?
        var back: Neighbor = .unknown
        var forward: Neighbor = .unknown

        var predecessor: String? {
            guard target != nil, let page, case .destination(let previous) = back,
                  let source = addressKey(page), let destination = addressKey(previous), source != destination,
                  forward.excludes(page, previous) else { return nil }
            return previous
        }
    }

    enum Outcome: Equatable, Sendable { case wentBack, unchanged, unreadable }
    private enum Key { case attempted, notSent, unknown }

    static func compare<T>(_ before: View<T>?, _ after: View<T>?) -> Outcome {
        guard let before, let current = before.page, let previous = before.predecessor,
              let after, after.target == before.target else { return .unreadable }
        if after.page == previous, after.forward == .destination(current), after.back.excludes(current, previous) { return .wentBack }
        return before == after ? .unchanged : .unreadable
    }

    @MainActor
    private static func watch<T>(from before: View<T>, reads: Int, clock: ReadbackClock, until deadline: Duration,
                                 read: @MainActor () async throws -> View<T>?) async throws -> Outcome {
        var unchanged = reads > 0
        for _ in 0..<reads {
            try await clock.sleep(.milliseconds(125))
            guard clock.now() < deadline else { return .unreadable }
            let after: View<T>?
            do { after = try await read() }
            catch is TargetChanged { return .unreadable }
            try Task.checkCancellation()
            guard clock.now() < deadline, before.predecessor != nil else { return .unreadable }
            if let after, after.target != before.target { return .unreadable }
            switch compare(before, after) {
            case .wentBack: return .wentBack
            case .unchanged: break
            case .unreadable:
                if let page = after?.page, page != before.page { return .unreadable }
                unchanged = false
            }
        }
        return unchanged ? .unchanged : .unreadable
    }

    @MainActor
    static func goBack<T>(initial: View<T>?, read: @MainActor () async throws -> View<T>?, press: @MainActor () async throws -> Void,
                          prepareButton: @MainActor (View<T>) throws -> (@MainActor () -> Bool)?,
                          reads: Int = 8, clock: ReadbackClock = .continuous) async throws -> Outcome {
        guard let initial, let before = try await read(), before == initial else { return .unreadable }
        try Task.checkCancellation()
        let key: Key
        do {
            try await press()
            key = .attempted
        }
        catch DriverConnectionError.toolRefused("press_key", "window_not_key", _) { key = .notSent }
        catch let error as RunEnded { throw error }
        catch let error as CancellationError { throw error }
        catch { key = .unknown }
        let deadline = clock.now() + .seconds(2)
        let outcome = try await watch(from: before, reads: reads, clock: clock, until: deadline, read: read)
        switch key {
        case .attempted: return outcome
        case .unknown: return outcome == .wentBack ? .wentBack : .unreadable
        case .notSent:
            guard outcome == .unchanged, clock.now() < deadline, let pressButton = try prepareButton(before) else { return .unreadable }
            try Task.checkCancellation()
            guard clock.now() < deadline, pressButton() else { return .unreadable }
            return try await watch(from: before, reads: reads, clock: clock, until: clock.now() + .seconds(2), read: read)
        }
    }

    /// What Remy says. Every failure is unsure, so neither Live nor the brain presses Back again.
    static func result(_ outcome: Outcome, app: String) -> NodeResult {
        switch outcome {
        case .wentBack: NodeResult(text: "Went back in \(app).")
        case .unchanged: .unsure("I couldn't go back; \(app) still shows the same view.")
        case .unreadable: .unsure("I couldn't confirm \(app) went back, so I didn't press Back again.")
        }
    }

    /// A control labelled as Back: "Back" or "Go back", with or without an arrow in front.
    static func isBackLabel(_ label: String?) -> Bool {
        guard let label else { return false }
        let plain = label.lowercased()
            .trimmingCharacters(in: CharacterSet(charactersIn: "<‹←⟵◀︎◀ ").union(.whitespacesAndNewlines))
        return plain == "back" || plain == "go back"
    }

    static func isForwardLabel(_ label: String?) -> Bool {
        guard let label else { return false }
        let plain = label.lowercased().trimmingCharacters(in: .whitespacesAndNewlines)
        return plain == "forward" || plain == "go forward"
    }
}
