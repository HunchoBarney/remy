import AppKit
import Testing
@testable import Remy

@MainActor
struct HomeAttentionTests {
    typealias Attention = HomeWindow.Attention

    @Test func keyOnlyInFrontOfTheActiveApp() {
        let front = Attention(key: true, appActive: true, ordered: true, occlusionVisible: true, miniaturized: false)
        #expect(front.key && front.visible)
        let otherApp = Attention(key: true, appActive: false, ordered: true, occlusionVisible: true, miniaturized: false)
        #expect(!otherApp.key && otherApp.visible)
        let otherWindow = Attention(key: false, appActive: true, ordered: true, occlusionVisible: true, miniaturized: false)
        #expect(!otherWindow.key && otherWindow.visible)
    }

    @Test func hiddenWhenOccludedMinimizedOrOrderedOut() {
        for (ordered, occlusionVisible, miniaturized) in [(true, false, false), (true, true, true), (false, true, false)] {
            let state = Attention(key: true, appActive: true, ordered: ordered, occlusionVisible: occlusionVisible, miniaturized: miniaturized)
            #expect(!state.visible)
            #expect(!state.key)
        }
    }

    @Test func nothingIsSentBeforeThePageSaysHello() {
        let window = HomeWindow(appOnly: true)
        var sent: [Attention] = []
        window.sendAttention = { _, attention in sent.append(attention) }
        window.updateAttention(appActive: true)
        window.windowDidResignKey(Notification(name: NSWindow.didResignKeyNotification))
        #expect(sent.isEmpty)
    }
}
