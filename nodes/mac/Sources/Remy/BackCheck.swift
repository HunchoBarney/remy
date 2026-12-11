import Foundation

/// Back, checked. Remy reads what the window shows, presses Back once, and
/// reads it again: it says it went back only when the same window shows a
/// different view. When the view stays the same it tries the app's own Back
/// button once, if the window has exactly one, and then says plainly that it
/// couldn't. When it can't read the view it says so. It never presses Back
/// again after a press that might have landed.
enum BackCheck {
    /// What one window shows, as accessibility reports it: the window's
    /// title, and the page and page title of its web area when it has one.
    /// Nil fields are ones the app didn't report.
    struct View: Equatable, Sendable {
        var title: String?
        var page: String?
        var pageTitle: String?
    }

    enum Outcome: Equatable, Sendable { case wentBack, unchanged, unreadable }

    /// A field that differs means a different view. Matching fields mean the
    /// same view only when both reads report the same fields, the page among
    /// them: a field that appears or disappears (a web area still loading)
    /// proves nothing, and neither do titles alone, which many apps keep
    /// across views (Music, a web app with one title).
    static func compare(_ before: View?, _ after: View?) -> Outcome {
        guard let before, let after else { return .unreadable }
        let pairs = [(before.title, after.title), (before.page, after.page), (before.pageTitle, after.pageTitle)]
        if pairs.contains(where: { pair in pair.0 != nil && pair.1 != nil && pair.0 != pair.1 }) { return .wentBack }
        guard before.page != nil, pairs.allSatisfy({ pair in (pair.0 == nil) == (pair.1 == nil) }) else { return .unreadable }
        return .unchanged
    }

    /// Reads after a press until the view changes or `reads` reads pass; the last read decides otherwise.
    @MainActor
    static func watch(from before: View, reads: Int, pause: Duration, read: () async -> View?) async throws -> Outcome {
        var last = Outcome.unreadable
        for _ in 0..<reads {
            try await Task.sleep(for: pause)
            last = compare(before, await read())
            if last == .wentBack { return last }
        }
        return last
    }

    /// `press` is the app's history command (⌘[), `pressOther` its own Back
    /// button, which reports false when it pressed nothing. Each runs at most
    /// once, and the button only after the view read unchanged.
    @MainActor
    static func goBack(read: () async -> View?, press: () async throws -> Void, pressOther: () async throws -> Bool,
                       reads: Int = 16, pause: Duration = .milliseconds(125)) async throws -> Outcome {
        let before = await read()
        var sent = true
        do { try await press() } catch let error as RunEnded { throw error } catch let error as CancellationError { throw error } catch { sent = false }
        guard let before else { return .unreadable }
        let outcome = try await watch(from: before, reads: reads, pause: pause, read: read)
        guard sent else { return outcome == .wentBack ? .wentBack : .unreadable }
        guard outcome == .unchanged else { return outcome }
        try Task.checkCancellation()
        guard try await pressOther() else { return outcome }
        return try await watch(from: before, reads: reads, pause: pause, read: read)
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
}
