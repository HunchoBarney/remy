import Foundation

enum BackCheck {
    struct View<Target: Equatable>: Equatable {
        var target: Target?
        var title: String?
        var page: String?
        var pageTitle: String?
        var back: String?
        var forward: String?

        var hasDistinctPredecessor: Bool {
            guard target != nil, let page, !page.isEmpty, let back, !back.isEmpty else { return false }
            return page != back && forward != back && forward != page
        }
    }

    enum Outcome: Equatable, Sendable { case wentBack, unchanged, unreadable }
    enum Key { case attempted, notSent }

    static func compare<T>(_ before: View<T>?, _ after: View<T>?) -> Outcome {
        guard let before, before.hasDistinctPredecessor, let after, after.target == before.target else { return .unreadable }
        if after.page == before.back, after.forward == before.page, after.back != before.page { return .wentBack }
        return before == after ? .unchanged : .unreadable
    }

    @MainActor
    private static func watch<T>(from before: View<T>, reads: Int, pause: Duration,
                                 read: @MainActor () async throws -> View<T>?) async throws -> Outcome {
        var unchanged = reads > 0
        for _ in 0..<reads {
            try await Task.sleep(for: pause)
            let after = try await read()
            try Task.checkCancellation()
            guard before.hasDistinctPredecessor else { return .unreadable }
            if let after, after.target != before.target { return .unreadable }
            switch compare(before, after) {
            case .wentBack: return .wentBack
            case .unchanged: break
            case .unreadable:
                if let page = after?.page, page != before.page, page != before.back { return .unreadable }
                unchanged = false
            }
        }
        return unchanged ? .unchanged : .unreadable
    }

    @MainActor
    static func goBack<T>(read: @MainActor () async throws -> View<T>?, press: @MainActor (View<T>?) async throws -> Key,
                          pressOther: @MainActor (View<T>) throws -> Bool,
                          reads: Int = 16, pause: Duration = .milliseconds(125)) async throws -> Outcome {
        let before = try await read()
        try Task.checkCancellation()
        let key: Key?
        do { key = try await press(before) }
        catch let error as RunEnded { throw error }
        catch let error as CancellationError { throw error }
        catch { key = nil }
        guard let before else { return .unreadable }
        let outcome = try await watch(from: before, reads: reads, pause: pause, read: read)
        guard let key else { return outcome == .wentBack ? .wentBack : .unreadable }
        guard key == .notSent else { return outcome }
        guard outcome == .unchanged else { return .unreadable }
        try Task.checkCancellation()
        guard try pressOther(before) else { return .unreadable }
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

    static func isForwardLabel(_ label: String?) -> Bool {
        guard let label else { return false }
        let plain = label.lowercased().trimmingCharacters(in: .whitespacesAndNewlines)
        return plain == "forward" || plain == "go forward"
    }
}
