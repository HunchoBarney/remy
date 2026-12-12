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
                              back: .destination("https://test.invalid/thread/1"), forward: .disabled)
    private let thread = View(target: Target(), title: "Capy", page: "https://test.invalid/thread/1", pageTitle: "Thread",
                              back: .disabled, forward: .destination("https://test.invalid/issues"))

    /// A window whose reads follow a script: the first is the view before any
    /// press, then one per read after it; the last one stays. The Back button,
    /// when there is one, replaces what later reads see.
    @MainActor
    private final class Window {
        var views: [View?]
        var initial: View?
        let button: View??
        var pressError: DriverConnectionError?
        var reads = 0, presses = 0, buttonPresses = 0

        init(_ views: [View?], button: View?? = .none) {
            self.views = views
            self.initial = views[0]
            self.button = button
        }

        func read() -> View? {
            reads += 1
            let view = views[0]
            if views.count > 1 { views.removeFirst() }
            return view
        }

        func run() async throws -> NodeResult {
            let outcome = try await BackCheck.goBack(
                initial: initial,
                read: { self.read() },
                press: {
                    self.presses += 1
                    if let error = self.pressError { throw error }
                },
                prepareButton: { _ in
                    guard case .some(let after) = self.button else { return nil }
                    return {
                        self.buttonPresses += 1
                        self.views = [after]
                        return true
                    }
                },
                reads: 3, clock: StepClock().readback)
            return BackCheck.result(outcome, app: "Capy")
        }
    }

    private let notSent = DriverConnectionError.toolRefused(tool: "press_key", code: "window_not_key", detail: "fixture")

    @Test func aPasswordManagerStopsBeforeInspectingTheWindowOrActing() async {
        let window = Window([issues, thread], button: .some(thread))
        func run(_ bundle: String?) async -> NodeResult {
            await BackCheck.inForegroundApp(bundle: bundle) {
                (try? await window.run()) ?? .failed("Fixture failed")
            }
        }
        for bundle in ["com.apple.Passwords", "com.bitwarden.desktop", nil] {
            let result = await run(bundle)
            #expect(!result.ok && result.unsure)
            #expect(window.reads == 0 && window.presses == 0 && window.buttonPresses == 0)
        }
        let normal = await run("invalid.test.Browser")
        #expect(normal.ok && window.reads == 2 && window.presses == 1 && window.buttonPresses == 0)
    }

    @Test func aDifferentViewOnTheSameWindowIsWentBack() async throws {
        #expect(LaneCommand.match("go back", scrolling: false) == .back)
        #expect(LaneCommand.match("go back in my other tab", scrolling: false) != .back)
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
        window.pressError = notSent
        let result = try await window.run()
        #expect(result.ok && result.text == "Went back in Capy.")
        #expect(window.presses == 1 && window.buttonPresses == 1)
    }

    @Test func stillUnchangedAfterTheBackButtonSaysItCouldNotAndPressesNothingMore() async throws {
        let window = Window([issues, issues], button: .some(issues))
        window.pressError = notSent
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
        #expect(window.presses == 0 && window.buttonPresses == 0)
    }

    @Test func anAmbiguousOrChangedPreflightCannotSendBack() async throws {
        var otherTab = issues
        otherTab.target = Target(tab: 2)
        for current in [nil, otherTab, thread] {
            let window = Window([current], button: .some(thread))
            window.initial = issues
            let result = try await window.run()
            #expect(!result.ok && result.unsure)
            #expect(window.presses == 0 && window.buttonPresses == 0)
        }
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
        let errors: [DriverConnectionError] = [
            .timedOut, .closed, .malformed, .refused("window_not_key"),
            .toolRefused(tool: "press_key", code: "delivery_failed", detail: "fixture"),
            .toolRefused(tool: "another_tool", code: "window_not_key", detail: "fixture"),
        ]
        for error in errors {
            let unchanged = Window([issues, issues], button: .some(thread))
            unchanged.pressError = error
            let result = try await unchanged.run()
            #expect(!result.ok && result.unsure && result.error?.hasPrefix("I couldn't confirm") == true)
            #expect(unchanged.presses == 1 && unchanged.buttonPresses == 0)
        }

        let landed = Window([issues, thread])
        landed.pressError = .timedOut
        #expect(try await landed.run().text == "Went back in Capy.")
    }

    @Test func anEndedRunStopsWithoutAVerdict() async {
        let view = issues
        await #expect(throws: RunEnded.self) {
            _ = try await BackCheck.goBack(initial: view, read: { view }, press: { throw RunEnded() },
                                           prepareButton: { _ in Issue.record("prepared the Back button"); return nil },
                                           reads: 2, clock: StepClock().readback)
        }
    }

    @Test func aRequestStoppedDuringTheLastReadNeverPressesTheButton() async {
        let view = issues
        let refusal = notSent
        let run = Task { @MainActor in
            var reads = 0
            return try await BackCheck.goBack(initial: view, read: {
                reads += 1
                if reads == 2 { withUnsafeCurrentTask { $0?.cancel() } }
                return view
            }, press: { throw refusal }, prepareButton: { _ in Issue.record("prepared the Back button"); return nil },
            reads: 1, clock: StepClock().readback)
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
        directNavigation.forward = .disabled
        var wrongForward = thread
        wrongForward.forward = .destination("https://test.invalid/home")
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

    @Test func switchingTabsDuringAReadEndsVerificationEvenIfTheOriginalReturns() async throws {
        var reads = 0
        let outcome = try await BackCheck.goBack(initial: issues, read: {
            reads += 1
            if reads == 2 { throw BackCheck.TargetChanged() }
            return reads == 1 ? issues : thread
        }, press: {}, prepareButton: { _ in Issue.record("prepared a button after losing the tab"); return nil },
        reads: 3, clock: StepClock().readback)
        #expect(outcome == .unreadable)
        #expect(reads == 2)
    }

    @Test func aReadFinishingOutsideTheWindowCannotConfirmOrAuthorizeAnotherAction() async throws {
        for refused in [false, true] {
            let clock = StepClock()
            var reads = 0
            let outcome = try await BackCheck.goBack(initial: issues, read: {
                reads += 1
                if reads == 1 { return issues }
                clock.advance(by: .seconds(2))
                return refused ? issues : thread
            }, press: {
                if refused { throw notSent }
            }, prepareButton: { _ in Issue.record("prepared a button after expiry"); return nil },
            reads: 1, clock: clock.readback)
            #expect(outcome == .unreadable)
            #expect(reads == 2)
        }
    }

    @Test func theFinalButtonReadCannotOutliveTheUnchangedWatch() async throws {
        let clock = StepClock()
        var checks = 0, buttons = 0
        let result = try await BackCheck.goBack(initial: issues, read: { issues }, press: { throw notSent },
                                                prepareButton: { _ in
            checks += 1
            clock.advance(by: .seconds(2))
            return { buttons += 1; return true }
        }, reads: 1, clock: clock.readback)
        #expect(checks == 1 && buttons == 0)
        #expect(result == .unreadable)
    }

    @Test func onlyAToolbarInsideTheSelectedContentCanSupplyHistoryOrABackButton() async throws {
        let window = BackCheck.Scope<Int>()
        let outside = window.child(enteringTab: false, under: 1)
        let content = outside.child(enteringTab: true, under: 1)
        let inside = content.child(enteringTab: false, under: 2)
        #expect(outside.toolbar == nil && !outside.inTab)
        #expect(content.toolbar == nil && content.inTab)
        #expect(inside.toolbar == 2 && inside.inTab)
        #expect(inside.child(enteringTab: false, under: nil).toolbar == 2)
        #expect(inside.child(enteringTab: true, under: nil).toolbar == nil)
        for (back, forward) in [(outside, inside), (inside, outside), (content, content)] {
            var mixed = issues
            if back.toolbar == nil { mixed.back = .unknown }
            if forward.toolbar == nil { mixed.forward = .unknown }
            #expect(BackCheck.compare(mixed, thread) == .unreadable)
            let refused = Window([mixed, mixed], button: .some(thread))
            refused.pressError = notSent
            let result = try await refused.run()
            #expect(!result.ok && result.unsure && refused.buttonPresses == 0)
        }
    }

    @Test func thePredecessorComesFromTheOriginalTabNotARecognizedDestination() async throws {
        var leaving = issues
        leaving.back = .destination("https://test.invalid/activity")
        var activity = thread
        activity.page = "https://test.invalid/activity"
        let unrelated = Window([leaving, thread, activity])
        let wrong = try await unrelated.run()
        #expect(!wrong.ok && wrong.unsure && wrong.text == nil)
        let returned = try await Window([leaving, activity]).run()
        #expect(returned.ok && returned.text == "Went back in Capy.")
    }

    @Test func anAmbiguousHistoryLoopCannotProveDirection() {
        var leaving = issues
        leaving.forward = issues.back
        #expect(BackCheck.compare(leaving, thread) == .unreadable)
        leaving.forward = thread.forward
        #expect(BackCheck.compare(leaving, thread) == .unreadable)
        var arrived = thread
        arrived.back = thread.forward
        #expect(BackCheck.compare(issues, arrived) == .unreadable)
    }

    @Test func unreadableNeighborsCannotRuleOutForwardOnARepeatingHistory() async throws {
        let hidden = BackCheck.Neighbor(enabled: true, url: nil)
        #expect(hidden == .unknown)
        #expect(BackCheck.Neighbor(enabled: nil, url: issues.page) == .unknown)
        #expect(BackCheck.Neighbor(enabled: false, url: nil) == .disabled)
        var leaving = issues
        leaving.forward = hidden
        var arrived = thread
        arrived.back = hidden
        for pair in [(leaving, arrived), (leaving, thread), (issues, arrived)] {
            let window = Window([pair.0, pair.1, thread], button: .some(thread))
            let result = try await window.run()
            #expect(!result.ok && result.unsure && result.text == nil)
            #expect(window.presses == 1 && window.buttonPresses == 0)
        }
    }

    @Test func aDisabledControlWithADestinationCannotRuleOutAHistoryLoop() async throws {
        var leaving = issues
        leaving.forward = .init(enabled: false, url: thread.page)
        var arrived = thread
        arrived.back = .init(enabled: false, url: issues.page)
        #expect(BackCheck.compare(leaving, thread) == .unreadable)
        #expect(BackCheck.compare(issues, arrived) == .unreadable)
        let refused = Window([leaving], button: .some(thread))
        refused.pressError = notSent
        let result = try await refused.run()
        #expect(!result.ok && result.unsure && refused.buttonPresses == 0)
    }

    @Test func relativeOrEquivalentNeighborsCannotProveDirectionOrAuthorizeFallback() async throws {
        let aliases = [
            (" ", "%20"),
            ("/thread/1", "/issues"),
            ("https://TEST.INVALID/thread/1", "https://TEST.INVALID/issues"),
            ("https://test.invalid:443/thread/1", "https://test.invalid:443/issues"),
            ("https://test.invalid/a/../thread/1", "https://test.invalid/b/../issues"),
            ("https://test.invalid/%74hread/1", "https://test.invalid/%69ssues"),
            ("https://test.invalid/a%2Fb/../thread/1", "https://test.invalid/a%2fb/../issues"),
            ("https://test.invalid/%FF/../thread/1", "https://test.invalid/%FF/../issues"),
        ]
        for (previous, current) in aliases {
            var leaving = issues
            leaving.forward = .init(enabled: true, url: previous)
            var arrived = thread
            arrived.back = .init(enabled: true, url: current)
            #expect(BackCheck.compare(leaving, thread) == .unreadable)
            #expect(BackCheck.compare(issues, arrived) == .unreadable)
            let movedForward = try await Window([leaving, arrived]).run()
            #expect(!movedForward.ok && movedForward.unsure)
            let refused = Window([leaving, leaving], button: .some(thread))
            refused.pressError = notSent
            let result = try await refused.run()
            #expect(!result.ok && result.unsure && refused.buttonPresses == 0)
        }
    }

    @Test func ambiguousEncodingsAndUnsupportedPortsAreNotHistoryEvidence() {
        for url in ["https://test.invalid/a%2Fb/../thread", "https://test.invalid/a%5Cb/../thread",
                    "https://test.invalid/%FF/../thread", "ftp://test.invalid:21/thread", "wss://test.invalid:443/thread"] {
            #expect(BackCheck.Neighbor(enabled: true, url: url) == .unknown)
        }
        let ordinary = "https://test.invalid:8443/a%20b"
        #expect(BackCheck.Neighbor(enabled: true, url: ordinary) == .destination(ordinary))
    }

    @Test func normalizationCanRejectAnAliasButNeverSupplyAPositiveMatch() {
        var leaving = issues
        leaving.back = .destination("https://TEST.INVALID/issues")
        #expect(leaving.predecessor == nil)
        leaving.back = .destination("https://TEST.INVALID/thread/1")
        #expect(BackCheck.compare(leaving, thread) == .unreadable)
        leaving = issues
        leaving.forward = .destination("https://test.invalid/later")
        var arrived = thread
        arrived.back = .destination("https://test.invalid/earlier")
        #expect(BackCheck.compare(leaving, arrived) == .wentBack)
    }

    @Test func numericHostsAndInvalidPortsCannotEstablishDistinctHistory() async throws {
        for (host, alternate) in [("[::1]", "[0:0:0:0:0:0:0:1]"), ("127.0.0.1", "127.1"),
                                  ("test.invalid", "test.invalid:65536"), ("test.invalid", "test.invalid:9999999999999999999999999")] {
            let source = "http://\(host)/issues", previous = "http://\(host)/thread"
            let leaving = View(target: Target(), page: source, back: .destination(previous),
                               forward: .init(enabled: true, url: "http://\(alternate)/thread"))
            let arrived = View(target: Target(), page: previous,
                               back: .init(enabled: true, url: "http://\(alternate)/issues"), forward: .destination(source))
            #expect(leaving.forward == .unknown && arrived.back == .unknown)
            let advanced = try await Window([leaving, arrived]).run()
            #expect(!advanced.ok && advanced.unsure)
            let refused = Window([leaving, leaving], button: .some(arrived))
            refused.pressError = notSent
            let result = try await refused.run()
            #expect(!result.ok && result.unsure && refused.buttonPresses == 0)
        }
    }

    @Test func missingOrIndistinguishableHistoryStillSendsOneShortcutWithoutGuessing() async throws {
        for previous in [nil, "", issues.page] {
            var unknown = issues
            unknown.back = .init(enabled: true, url: previous)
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
        window.pressError = notSent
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
