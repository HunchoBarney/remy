import Testing
@testable import Remy

@MainActor
struct BackCheckTests {
    private struct Target: Equatable {
        var pid = 47
        var window = 62
        var tab = 1
    }

    private typealias View = BackCheck.View<Target>
    private let issues = View(target: Target(), title: "Capy", page: "https://test.invalid/issues", pageTitle: "Issues",
                              back: "https://test.invalid/thread/1")
    private let thread = View(target: Target(), title: "Capy", page: "https://test.invalid/thread/1", pageTitle: "Thread",
                              forward: "https://test.invalid/issues")

    /// A window whose reads follow a script: the first is the view before any
    /// press, then one per read after it; the last one stays. The Back button,
    /// when there is one, replaces what later reads see.
    @MainActor
    private final class Window {
        var views: [View?]
        let button: View??
        var pressFails = false
        var key = BackCheck.Key.attempted
        var presses = 0, buttonPresses = 0

        init(_ views: [View?], button: View?? = .none) {
            self.views = views
            self.button = button
        }

        func read() -> View? {
            let view = views[0]
            if views.count > 1 { views.removeFirst() }
            return view
        }

        func run() async throws -> NodeResult {
            let outcome = try await BackCheck.goBack(
                read: { self.read() },
                press: { _ in
                    self.presses += 1
                    if self.pressFails { throw CuaFailed() }
                    return self.key
                },
                pressOther: { _ in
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
        #expect(LaneCommand.match("go back", scrolling: false) == .back)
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
        window.key = .notSent
        let result = try await window.run()
        #expect(result.ok && result.text == "Went back in Capy.")
        #expect(window.presses == 1 && window.buttonPresses == 1)
    }

    @Test func stillUnchangedAfterTheBackButtonSaysItCouldNotAndPressesNothingMore() async throws {
        let window = Window([issues, issues], button: .some(issues))
        window.key = .notSent
        let result = try await window.run()
        #expect(!result.ok && result.unsure && result.error == "I couldn't go back; Capy still shows the same view.")
        #expect(window.presses == 1 && window.buttonPresses == 1)
    }

    @Test func aTitleThatStaysTheSameIsNotProofTheFirstPressMissed() async throws {
        let music = View(title: "Music")
        let window = Window([music, music], button: .some(View(title: "Music")))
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
        let window = Window([View(title: "Capy"), issues], button: .some(thread))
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
            _ = try await BackCheck.goBack(read: { view }, press: { _ in throw RunEnded() },
                                           pressOther: { _ in Issue.record("pressed the Back button"); return false },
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
            }, press: { _ in .notSent }, pressOther: { _ in Issue.record("pressed the Back button"); return true },
            reads: 1, pause: .milliseconds(1))
        }
        await #expect(throws: CancellationError.self) { _ = try await run.value }
    }

    @Test func comparingViews() {
        #expect(BackCheck.compare(issues, thread) == .wentBack)
        #expect(BackCheck.compare(issues, issues) == .unchanged)
        #expect(BackCheck.compare(View(title: "Downloads"), View(title: "Documents")) == .unreadable)
        #expect(BackCheck.compare(issues, View(title: "Capy", page: thread.page)) == .unreadable)
        #expect(BackCheck.compare(issues, View(title: "Capy", page: issues.page)) == .unreadable)
        #expect(BackCheck.compare(View(), View()) == .unreadable)
        #expect(BackCheck.compare(View(title: "Music"), View(title: "Music")) == .unreadable)
        #expect(BackCheck.compare(View(title: "Capy", pageTitle: "Capy"), View(title: "Capy", pageTitle: "Capy")) == .unreadable)
        #expect(BackCheck.compare(nil, issues) == .unreadable)
        #expect(BackCheck.compare(issues, nil) == .unreadable)
    }

    @Test func anUnrelatedChangeNeverClaimsSuccessOrPressesAgain() async throws {
        var badge = issues
        badge.title = "Capy (1)"
        var retitled = issues
        retitled.pageTitle = "Issues (1)"
        var unrelated = thread
        unrelated.page = "https://test.invalid/thread/2"
        var directNavigation = thread
        directNavigation.forward = nil
        var wrongForward = thread
        wrongForward.forward = "https://test.invalid/home"
        for after in [badge, retitled, unrelated, directNavigation, wrongForward] {
            let window = Window([issues, after], button: .some(thread))
            let result = try await window.run()
            #expect(!result.ok && result.unsure && result.text == nil)
            #expect(result.error?.hasPrefix("I couldn't confirm") == true)
            #expect(window.presses == 1 && window.buttonPresses == 0)
        }
    }

    @Test func theSameHistoryInAnotherTargetCannotVerifyEvenIfTheOriginalReturns() async throws {
        for target in [Target(pid: 48), Target(window: 63), Target(tab: 2), nil] {
            var elsewhere = thread
            elsewhere.target = target
            let window = Window([issues, elsewhere, thread], button: .some(thread))
            let result = try await window.run()
            #expect(!result.ok && result.unsure && result.text == nil)
            #expect(window.presses == 1 && window.buttonPresses == 0)
        }
    }

    @Test func thePredecessorComesFromTheOriginalTabNotARecognizedDestination() async throws {
        var leaving = issues
        leaving.back = "https://test.invalid/activity"
        var activity = thread
        activity.page = leaving.back
        let unrelated = Window([leaving, thread, activity])
        let wrong = try await unrelated.run()
        #expect(!wrong.ok && wrong.unsure && wrong.text == nil)
        let returned = try await Window([leaving, activity]).run()
        #expect(returned.ok && returned.text == "Went back in Capy.")
    }

    @Test func anAmbiguousHistoryLoopCannotProveDirection() {
        var leaving = issues
        leaving.forward = thread.page
        #expect(BackCheck.compare(leaving, thread) == .unreadable)
        leaving.forward = issues.page
        #expect(BackCheck.compare(leaving, thread) == .unreadable)
        var arrived = thread
        arrived.back = issues.page
        #expect(BackCheck.compare(issues, arrived) == .unreadable)
    }

    @Test func missingOrIndistinguishableHistoryStillSendsOneShortcutWithoutGuessing() async throws {
        for previous in [nil, "", issues.page] {
            var unknown = issues
            unknown.back = previous
            let window = Window([unknown, thread], button: .some(thread))
            let result = try await window.run()
            #expect(!result.ok && result.unsure && result.text == nil)
            #expect(window.presses == 1 && window.buttonPresses == 0)
        }
    }

    @Test func aPossiblePostNeverGetsAnotherBackEvenIfTheReadsStayTheSame() async throws {
        let window = Window([issues, issues], button: .some(thread))
        let result = try await window.run()
        #expect(!result.ok && result.unsure && result.text == nil)
        #expect(window.presses == 1 && window.buttonPresses == 0)
    }

    @Test func aLostReadFollowedByTheOriginalPageCannotAuthorizeTheButton() async throws {
        let window = Window([issues, nil, issues], button: .some(thread))
        window.key = .notSent
        let result = try await window.run()
        #expect(!result.ok && result.unsure && result.text == nil)
        #expect(window.presses == 1 && window.buttonPresses == 0)
    }

    @Test func onlyAControlLabelledBackCounts() {
        for label in ["Back", "back", "Go back", "‹ Back", "< Back", "← Back", " Back "] { #expect(BackCheck.isBackLabel(label), "\(label)") }
        let others: [String?] = ["Back to top", "Feedback", "Background", "Go back to Issues", "Forward", "", nil]
        for label in others { #expect(!BackCheck.isBackLabel(label), "\(label ?? "nil")") }
        #expect(BackCheck.isForwardLabel("Go Forward"))
        #expect(BackCheck.isForwardLabel("Forward"))
        #expect(!BackCheck.isForwardLabel("Forward message"))
    }
}
