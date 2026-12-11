import Testing
@testable import Remy

/// Local Back says it went back only when the same window reads a different
/// view, and never presses Back twice when the first press might have landed.
@MainActor
struct BackCheckTests {
    private let issues = BackCheck.View(title: "Capy", page: "https://capy.ai/issues", pageTitle: "Issues")
    private let thread = BackCheck.View(title: "Capy", page: "https://capy.ai/thread/1", pageTitle: "Thread")

    /// A window whose reads follow a script: the first is the view before any
    /// press, then one per read after it; the last one stays. The Back button,
    /// when there is one, replaces what later reads see.
    @MainActor
    private final class Window {
        var views: [BackCheck.View?]
        let button: BackCheck.View??
        var pressFails = false
        var presses = 0, buttonPresses = 0

        init(_ views: [BackCheck.View?], button: BackCheck.View?? = .none) {
            self.views = views
            self.button = button
        }

        func read() -> BackCheck.View? {
            let view = views[0]
            if views.count > 1 { views.removeFirst() }
            return view
        }

        func run() async throws -> NodeResult {
            let outcome = try await BackCheck.goBack(
                read: { self.read() },
                press: {
                    self.presses += 1
                    if self.pressFails { throw CuaFailed() }
                },
                pressOther: {
                    guard case .some(let after) = self.button else { return false }
                    self.buttonPresses += 1
                    self.views = [after]
                    return true
                },
                reads: 3, pause: .milliseconds(1))
            return BackCheck.result(outcome, app: "Capy")
        }
    }

    private struct CuaFailed: Error {}

    @Test func aDifferentViewOnTheSameWindowIsWentBack() async throws {
        let window = Window([issues, thread])
        let result = try await window.run()
        #expect(result.ok && result.text == "Went back in Capy.")
        #expect(window.presses == 1 && window.buttonPresses == 0)
    }

    @Test func aViewThatChangesLateWithinTheWaitIsWentBack() async throws {
        let window = Window([issues, issues, nil, thread], button: .some(thread))
        let result = try await window.run()
        #expect(result.ok && result.text == "Went back in Capy.")
        #expect(window.buttonPresses == 0)
    }

    @Test func anUnchangedViewWithNoBackButtonSaysItCouldNotGoBack() async throws {
        let window = Window([issues, issues])
        let result = try await window.run()
        #expect(!result.ok && result.unsure && result.text == nil)
        #expect(result.error == "I couldn't go back; Capy still shows the same view.")
        #expect(window.presses == 1 && window.buttonPresses == 0)
    }

    @Test func anUnchangedViewTriesTheAppsBackButtonOnceAndVerifiesIt() async throws {
        let window = Window([issues, issues], button: .some(thread))
        let result = try await window.run()
        #expect(result.ok && result.text == "Went back in Capy.")
        #expect(window.presses == 1 && window.buttonPresses == 1)
    }

    @Test func stillUnchangedAfterTheBackButtonSaysItCouldNotAndPressesNothingMore() async throws {
        let window = Window([issues, issues], button: .some(issues))
        let result = try await window.run()
        #expect(!result.ok && result.unsure && result.error == "I couldn't go back; Capy still shows the same view.")
        #expect(window.presses == 1 && window.buttonPresses == 1)
    }

    @Test func aTitleThatStaysTheSameIsNotProofTheFirstPressMissed() async throws {
        let music = BackCheck.View(title: "Music")
        let window = Window([music, music], button: .some(BackCheck.View(title: "Music")))
        let result = try await window.run()
        #expect(!result.ok && result.unsure && result.error == "I couldn't confirm Capy went back, so I didn't press Back again.")
        #expect(window.presses == 1 && window.buttonPresses == 0)
    }

    @Test func anUnreadableViewBeforeBackNeverSaysWentBackOrPressesAgain() async throws {
        let window = Window([nil, thread], button: .some(thread))
        let result = try await window.run()
        #expect(!result.ok && result.unsure)
        #expect(result.error == "I couldn't confirm Capy went back, so I didn't press Back again.")
        #expect(window.presses == 1 && window.buttonPresses == 0)
    }

    @Test func anUnreadableViewAfterBackNeverSaysWentBackOrPressesAgain() async throws {
        let window = Window([issues, nil], button: .some(thread))
        let result = try await window.run()
        #expect(!result.ok && result.unsure && result.error == "I couldn't confirm Capy went back, so I didn't press Back again.")
        #expect(window.presses == 1 && window.buttonPresses == 0)
    }

    @Test func aWebAreaThatOnlyAppearsAfterBackIsNotProofEitherWay() async throws {
        let window = Window([BackCheck.View(title: "Capy"), issues], button: .some(thread))
        let result = try await window.run()
        #expect(!result.ok && result.unsure && result.error?.hasPrefix("I couldn't confirm") == true)
        #expect(window.buttonPresses == 0)
    }

    @Test func aFailedHistoryCommandIsCheckedButNeverFollowedByTheButton() async throws {
        let unchanged = Window([issues, issues], button: .some(thread))
        unchanged.pressFails = true
        let result = try await unchanged.run()
        #expect(!result.ok && result.unsure && result.error?.hasPrefix("I couldn't confirm") == true)
        #expect(unchanged.presses == 1 && unchanged.buttonPresses == 0)

        let landed = Window([issues, thread])
        landed.pressFails = true
        #expect(try await landed.run().text == "Went back in Capy.")
    }

    @Test func anEndedRunStopsWithoutAVerdict() async {
        let view = issues
        await #expect(throws: RunEnded.self) {
            _ = try await BackCheck.goBack(read: { view }, press: { throw RunEnded() },
                                           pressOther: { Issue.record("pressed the Back button"); return false },
                                           reads: 2, pause: .milliseconds(1))
        }
    }

    @Test func aRequestStoppedDuringTheLastReadNeverPressesTheButton() async {
        let view = issues
        let run = Task { @MainActor in
            var reads = 0
            return try await BackCheck.goBack(read: {
                reads += 1
                if reads == 2 { withUnsafeCurrentTask { $0?.cancel() } }
                return view
            }, press: {}, pressOther: { Issue.record("pressed the Back button"); return true },
            reads: 1, pause: .milliseconds(1))
        }
        await #expect(throws: CancellationError.self) { _ = try await run.value }
    }

    @Test func comparingViews() {
        #expect(BackCheck.compare(issues, thread) == .wentBack)
        #expect(BackCheck.compare(issues, issues) == .unchanged)
        #expect(BackCheck.compare(BackCheck.View(title: "Downloads"), BackCheck.View(title: "Documents")) == .wentBack)
        #expect(BackCheck.compare(issues, BackCheck.View(title: "Capy", page: "https://capy.ai/thread/1")) == .wentBack)
        #expect(BackCheck.compare(issues, BackCheck.View(title: "Capy", page: "https://capy.ai/issues")) == .unreadable)
        #expect(BackCheck.compare(BackCheck.View(), BackCheck.View()) == .unreadable)
        #expect(BackCheck.compare(BackCheck.View(title: "Music"), BackCheck.View(title: "Music")) == .unreadable)
        #expect(BackCheck.compare(BackCheck.View(title: "Capy", pageTitle: "Capy"), BackCheck.View(title: "Capy", pageTitle: "Capy")) == .unreadable)
        #expect(BackCheck.compare(nil, issues) == .unreadable)
        #expect(BackCheck.compare(issues, nil) == .unreadable)
    }

    @Test func onlyAControlLabelledBackCounts() {
        for label in ["Back", "back", "Go back", "‹ Back", "< Back", "← Back", " Back "] { #expect(BackCheck.isBackLabel(label), "\(label)") }
        let others: [String?] = ["Back to top", "Feedback", "Background", "Go back to Issues", "Forward", "", nil]
        for label in others { #expect(!BackCheck.isBackLabel(label), "\(label ?? "nil")") }
    }
}
