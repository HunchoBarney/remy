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

    @Test func aSkipIsDoneOnlyOnADifferentTrack() {
        let one = PlayerScript.State(playing: true, trackID: "spotify:track:1", track: "One", artist: "A")
        let two = PlayerScript.State(playing: true, trackID: "spotify:track:2", track: "Two", artist: "B")
        #expect(DoneCheck.skipped(before: one, after: two))
        #expect(!DoneCheck.skipped(before: one, after: one))
        #expect(!DoneCheck.skipped(before: one, after: nil))
        #expect(!DoneCheck.skipped(before: nil, after: two), "no earlier read to compare with")
    }
}
