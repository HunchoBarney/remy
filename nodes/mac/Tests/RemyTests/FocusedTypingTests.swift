import Foundation
import Testing
@testable import Remy

struct FocusedTypingTests {
    @MainActor @Test func browserComposerSkipsAXAndWaitsForVerification() async {
        var calls: [String] = []
        let result = await FocusedTyping.deliver(keysFirst: true, ax: {
            calls.append("ax"); return .sent
        }, keys: {
            calls.append("keys"); return .sent
        }, verify: {
            calls.append("verify"); return true
        })
        #expect(result == .verified)
        #expect(calls == ["keys", "verify"])
    }

    @MainActor @Test func onlyARefusedAXWriteSwitchesToKeystrokes() async {
        for attempt: FocusedTyping.Attempt in [.refused, .sent, .unknown] {
            var keys = 0
            let result = await FocusedTyping.deliver(keysFirst: false, ax: { attempt }, keys: {
                keys += 1
                return .unknown
            }, verify: { false })
            #expect(result == .unconfirmed)
            #expect(keys == (attempt == .refused ? 1 : 0))
        }
    }

    @MainActor @Test func uncertainKeystrokesAreVerifiedButNeverRepeated() async {
        var attempts = 0
        let result = await FocusedTyping.deliver(keysFirst: true, ax: {
            Issue.record("Keyboard route must not retry with AX")
            return .sent
        }, keys: {
            attempts += 1
            return .unknown
        }, verify: { true })
        #expect(result == .verified)
        #expect(attempts == 1)
    }

    @Test func axChecksTheWholeEditAndNotAnExistingSubstring() {
        #expect(FocusedTyping.inserted("there", before: "Hi !", after: "Hi there!", selection: NSRange(location: 3, length: 0)))
        #expect(FocusedTyping.inserted("there", before: "Hi friend!", after: "Hi there!", selection: NSRange(location: 3, length: 6)))
        #expect(!FocusedTyping.inserted("there", before: "Hi !", after: "Hi there!"), "the intended selection is unknown")
        #expect(!FocusedTyping.inserted("there", before: "there", after: "there"))
        #expect(!FocusedTyping.inserted("there", before: "there", after: "there!"))
        #expect(!FocusedTyping.inserted("there", before: "Hi !", after: "Hi ther!"))
        #expect(!FocusedTyping.inserted("there", before: nil, after: "there"))
    }

    @Test func ocrProvesOnlyAnExactVisibleEdit() {
        let beginning = NSRange(location: 0, length: 0)
        #expect(FocusedTyping.rendered("one two", before: [], after: ["one two"], beforeValue: "", afterValue: "one two", selection: beginning, placeholder: nil))
        #expect(!FocusedTyping.rendered("one two", before: [], after: ["one", "two"], beforeValue: "", afterValue: nil, selection: beginning, placeholder: nil))
        #expect(!FocusedTyping.rendered("one two", before: [], after: ["one"], beforeValue: "", afterValue: nil, selection: beginning, placeholder: nil))
        #expect(FocusedTyping.rendered("one two", before: ["Message"], after: ["one two"], beforeValue: "", afterValue: "one two", selection: beginning, placeholder: "Message"))
        #expect(!FocusedTyping.rendered("one two", before: ["Message"], after: ["one two"], beforeValue: nil, afterValue: nil, selection: nil, placeholder: "Message"))
        #expect(!FocusedTyping.rendered("one two", before: ["Message"], after: ["one two"], beforeValue: "", afterValue: "one two three", selection: beginning, placeholder: "Message"))
        #expect(!FocusedTyping.rendered("Message", before: ["Message"], after: ["Message"], beforeValue: nil, afterValue: nil, selection: nil, placeholder: "Message"))
        #expect(!FocusedTyping.rendered(" one two", before: [], after: ["one two"], beforeValue: "", afterValue: nil, selection: beginning, placeholder: nil))
        #expect(!FocusedTyping.rendered("one two ", before: [], after: ["one two"], beforeValue: "", afterValue: nil, selection: beginning, placeholder: nil))
        #expect(!FocusedTyping.rendered("one  two", before: [], after: ["one two"], beforeValue: "", afterValue: nil, selection: beginning, placeholder: nil))
        #expect(FocusedTyping.rendered("X", before: ["abc"], after: ["Xabc"], beforeValue: "abc", afterValue: "Xabc", selection: beginning, placeholder: nil))
        #expect(!FocusedTyping.rendered("X", before: ["abc"], after: ["abcX"], beforeValue: "abc", afterValue: "abcX", selection: beginning, placeholder: nil))
    }

    @Test func onlyAnAncestryThatReachesTheWindowProvesNative() {
        #expect(FocusedTyping.isNative(roles: ["AXTextField", "AXWindow"], reachedWindow: true))
        #expect(!FocusedTyping.isNative(roles: ["AXTextArea", "AXWebArea", "AXWindow"], reachedWindow: true))
        #expect(!FocusedTyping.isNative(roles: ["AXTextArea", "AXGroup"], reachedWindow: false))
    }

    @MainActor @Test func keystrokesKeepEveryGraphemeAndItsOrder() async {
        let text = String(repeating: "a👨‍👧 e\u{301}", count: 6)
        var chunks: [String] = []
        var prefixes: [String] = []
        let result = await FocusedTyping.sendKeys(text, canSend: { true }, post: { chunks.append($0); return true },
                                                 confirmPrefix: { prefixes.append($0); return chunks.joined() == $0 })
        #expect(result == .sent)
        #expect(chunks.count > 1)
        #expect(chunks.allSatisfy { $0.count == 1 && $0.utf16.count <= 16 })
        #expect(chunks.joined() == text)
        #expect(prefixes.count == chunks.count)
    }

    @MainActor @Test func focusOrPhysicalInputChangeStopsTheRemainingKeys() async {
        var sent: [String] = []
        let result = await FocusedTyping.sendKeys("0123456789abcdefghijklmnopqrstuvwxyz", canSend: { sent.isEmpty },
                                                  post: { sent.append($0); return true }, confirmPrefix: { _ in true })
        #expect(result == .interrupted)
        #expect(sent == ["0"])
    }

    @MainActor @Test func anUnverifiedChunkStopsTheRemainingKeys() async {
        var sent: [String] = []
        let result = await FocusedTyping.sendKeys("0123456789abcdefghijklmnopqrstuvwxyz", canSend: { true },
                                                  post: { sent.append($0); return true }, confirmPrefix: { _ in false })
        #expect(result == .interrupted)
        #expect(sent == ["0"])
    }

    @MainActor @Test func partialDeliveryStaysUnconfirmedEvenIfAReadbackCouldPass() async {
        let result = await FocusedTyping.deliver(keysFirst: true, ax: { .sent }, keys: { .interrupted }, verify: {
            Issue.record("An interrupted delivery cannot be promoted to success")
            return true
        })
        #expect(result == .unconfirmed)
    }

    @MainActor @Test func unsupportedGraphemeRefusesBeforeAnyKeystroke() async {
        let text = "safe prefix a" + String(repeating: "\u{301}", count: 20)
        let result = await FocusedTyping.sendKeys(text, canSend: { true }, post: { _ in
            Issue.record("No event should be posted for an unsupported payload")
            return true
        }, confirmPrefix: { _ in true })
        #expect(result == .unavailable)
    }
}
