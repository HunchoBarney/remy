import Foundation
import Testing
@testable import Remy

/// KAR-435: a Mac action is done only when a fresh read of the same target matches what was asked. Near matches and
/// stale evidence never count.
struct DoneCheckTests {
    private let remyHome = DoneCheck.App(pid: 10, name: "Remy", bundle: "com.karanvirkang.remy")
    private let appleHome = DoneCheck.App(pid: 11, name: "Home", bundle: "com.apple.Home")

    @Test func theAppInFrontMustBeTheAskedOneNotOneThatSharesItsName() {
        #expect(DoneCheck.isAsked(appleHome, bundle: "com.apple.Home", name: "Home"))
        #expect(!DoneCheck.isAsked(DoneCheck.App(pid: 12, name: "Home", bundle: "com.example.home"), bundle: "com.apple.Home", name: "Home"))
        #expect(!DoneCheck.isAsked(remyHome, bundle: nil, name: "Home"))
        #expect(!DoneCheck.isAsked(DoneCheck.App(pid: 13, name: "Sticky Notes", bundle: nil), bundle: nil, name: "Notes"))
        #expect(!DoneCheck.isAsked(DoneCheck.App(pid: 14, name: "Homebrew", bundle: nil), bundle: nil, name: "Home"))
        #expect(DoneCheck.isAsked(DoneCheck.App(pid: 15, name: "safari", bundle: nil), bundle: nil, name: "Safari"))
        #expect(!DoneCheck.isAsked(nil, bundle: "com.apple.Home", name: "Home"))
        #expect(!DoneCheck.isAsked(DoneCheck.App(pid: 16, name: "", bundle: nil), bundle: nil, name: ""))
    }

    @Test func aKnownProcessIsTheOnlyMatchForIt() {
        let safari = DoneCheck.App(pid: 20, name: "Safari", bundle: "com.apple.Safari")
        #expect(DoneCheck.isAsked(safari, pid: 20, bundle: "com.apple.Safari", name: "Safari"))
        #expect(!DoneCheck.isAsked(safari, pid: 21, bundle: "com.apple.Safari", name: "Safari"))
    }

    @Test func aPageCountsOnlyWhenTheTabShowsItAfterTheAction() {
        let watch = URL(string: "https://www.youtube.com/watch?v=X5FuYnLtB6k")!
        let home = URL(string: "https://www.youtube.com/")!
        #expect(DoneCheck.pageArrived(before: home, after: watch, asked: watch))
        #expect(DoneCheck.pageArrived(before: nil, after: URL(string: "https://youtube.com/watch?v=X5FuYnLtB6k"), asked: watch))
        #expect(!DoneCheck.pageArrived(before: home, after: home, asked: watch), "the tab still shows the page from before")
        #expect(!DoneCheck.pageArrived(before: nil, after: URL(string: "https://www.google.com/"), asked: watch), "another site")
        #expect(!DoneCheck.pageArrived(before: home, after: nil, asked: watch), "nothing read")
        #expect(DoneCheck.pageArrived(before: home, after: URL(string: "https://www.youtube.com/watch?v=X5FuYnLtB6k&pp=1"), asked: watch),
                "a redirect on the same site after the tab changed")
        #expect(DoneCheck.pageArrived(before: URL(string: "https://www.google.com/"), after: URL(string: "https://accounts.example.com/"),
                                      asked: URL(string: "https://example.com/inbox")!) == false)
        #expect(DoneCheck.pageArrived(before: home, after: home, asked: home), "a bare site the tab already shows")
    }

    @Test func aScrollIsDoneOnlyWhenThePaneMoved() {
        #expect(DoneCheck.scroll(before: "bar:0.1", after: "bar:0.3", down: true) == .moved)
        #expect(DoneCheck.scroll(before: "Inbox:120|Draft:180", after: "Inbox:-200|Draft:-140", down: true) == .moved)
        #expect(DoneCheck.scroll(before: "bar:1.0", after: "bar:1.0", down: true) == .atEdge)
        #expect(DoneCheck.scroll(before: "bar:0.0", after: "bar:0.0", down: false) == .atEdge)
        #expect(DoneCheck.scroll(before: "bar:0.0", after: "bar:0.0", down: true) == .still)
        #expect(DoneCheck.scroll(before: "Inbox:120", after: "Inbox:120", down: true) == .still)
        #expect(DoneCheck.scroll(before: "", after: "", down: true) == .unread)
        #expect(DoneCheck.scroll(before: "bar:0.2", after: "", down: true) == .unread)
    }

    @MainActor @Test(arguments: [
        ("scroll to the bottom", 0.1, 0.3),
        ("scroll to the top", 0.9, 0.7),
        ("scroll to the bottom", 0.1, 0.9999),
        ("scroll to the top", 0.9, 1.0),
        ("scroll to the bottom", 0.5, 0.5),
        ("scroll to the top", 0.0, nil),
    ] as [(String, Double, Double?)])
    func aScrollToAnEdgeNeedsThatEdgeInTheFinalRead(_ phrase: String, before: Double, after: Double?) async {
        guard case .scroll(let direction, let amount) = LaneCommand.match(phrase, scrolling: false) else {
            Issue.record("Expected a local scroll for \(phrase)")
            return
        }
        let result = await DoneCheck.scrollToEdge(before: before, down: direction == "down", app: "Fixture") { after }
        #expect(!result.ok && result.unsure)
        #expect(result.error == "I couldn't confirm Fixture reached the \(amount).")
    }

    @MainActor @Test func aScrollToTheBottomWaitsForTheBarToArrive() async {
        var positions = [0.3, 1.0].makeIterator()
        let result = await DoneCheck.scrollToEdge(before: 0.1, down: true, app: "Fixture") { positions.next() }
        #expect(result.ok && !result.unsure)
        #expect(result.text == "Went to the bottom.")
        #expect(positions.next() == nil)
    }

    @MainActor @Test(arguments: ["B", nil] as [String?])
    func aScrollCannotBeConfirmedAfterFocusLeavesAndReturns(_ interruption: String?) async {
        var focus = ["A", interruption, "A"]
        let target = focus.removeFirst()
        let result = await DoneCheck.scrollToEdge(before: 1.0, down: true, app: "Fixture", samePane: {
            !focus.isEmpty && focus.removeFirst() == target
        }) { 1.0 }
        #expect(!result.ok && result.unsure)
        #expect(focus == ["A"])
    }

    @MainActor @Test func anUnreadableBarCanRecoverInTheSamePane() async {
        var positions: [Double?] = [nil, 1.0]
        let result = await DoneCheck.scrollToEdge(before: 0.3, down: true, app: "Fixture", samePane: { true }) {
            positions.isEmpty ? nil : positions.removeFirst()
        }
        #expect(result.ok && result.text == "Went to the bottom.")
    }

    @MainActor @Test func theTopAndAnAlreadyReachedEdgeAreConfirmed() async {
        let top = await DoneCheck.scrollToEdge(before: 0.9, down: false, app: "Fixture") { 0.0 }
        #expect(top.ok && top.text == "Went to the top.")
        let bottom = await DoneCheck.scrollToEdge(before: 1.0, down: true, app: "Fixture") { 1.0 }
        #expect(bottom.ok && bottom.text == "Fixture is already at the bottom.")
        let unknownStart = await DoneCheck.scrollToEdge(before: nil, down: true, app: "Fixture") { 1.0 }
        #expect(unknownStart.ok && unknownStart.text == "Fixture is at the bottom.")
    }

    @MainActor @Test func endChecksTheFocusedPaneInTheTargetWindowNotItsLargerNeighbor() async {
        let parent = ["row": "sidebar", "sidebar": "window", "editor": "main", "main": "window"]
        let roles = ["row": "AXRow", "sidebar": "AXScrollArea", "editor": "AXTextArea", "main": "AXScrollArea", "window": "AXWindow"]
        func pane(_ focus: String?, in window: String = "window") -> String? {
            Panes.focusedArea(from: focus, parent: { parent[$0] }, role: { roles[$0] }, isTargetWindow: { $0 == window })
        }
        let positions = ["sidebar": 0.3, "main": 1.0]
        let sidebar = pane("row")
        #expect(sidebar == "sidebar")
        #expect(pane("editor") == "main")
        #expect(pane("sidebar") == "sidebar")
        #expect(pane("sidebar", in: "otherWindow") == nil)
        #expect(pane("row", in: "otherWindow") == nil)
        #expect(pane(nil) == nil)
        let result = await DoneCheck.scrollToEdge(before: 0.1, down: true, app: "Fixture") { sidebar.flatMap { positions[$0] } }
        #expect(!result.ok && result.unsure)
    }

    @Test func aSkipIsDoneOnlyOnADifferentTrack() {
        let one = PlayerScript.State(playing: true, trackID: "spotify:track:1", track: "One", artist: "A")
        let two = PlayerScript.State(playing: true, trackID: "spotify:track:2", track: "Two", artist: "B")
        #expect(DoneCheck.skipped(before: one, after: two))
        #expect(!DoneCheck.skipped(before: one, after: one))
        #expect(!DoneCheck.skipped(before: one, after: nil))
        #expect(!DoneCheck.skipped(before: nil, after: two), "no earlier read to compare with")
    }
}
