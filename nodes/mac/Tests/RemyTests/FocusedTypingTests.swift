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
        #expect(FocusedTyping.inserted("there", before: "Hi !", after: "Hi there!"))
        #expect(!FocusedTyping.inserted("there", before: "there", after: "there"))
        #expect(!FocusedTyping.inserted("there", before: "there", after: "there!"))
        #expect(!FocusedTyping.inserted("there", before: "Hi !", after: "Hi ther!"))
        #expect(!FocusedTyping.inserted("there", before: nil, after: "there"))
    }

    @Test func ocrChecksTheDeltaAndToleratesLineWrapping() {
        #expect(FocusedTyping.rendered("one two three", before: [], after: ["one two", "three"]))
        #expect(FocusedTyping.rendered("two three", before: ["one"], after: ["one two", "three"]))
        #expect(!FocusedTyping.rendered("one two", before: ["one two"], after: ["one two"]))
        #expect(!FocusedTyping.rendered("one two", before: [], after: ["one"]))
        #expect(!FocusedTyping.rendered("one two", before: [], after: ["one two three"]))
        #expect(FocusedTyping.rendered("one two", before: ["Message"], after: ["one two"], placeholder: "Message"))
        #expect(!FocusedTyping.rendered("Message", before: ["Message"], after: ["Message"], placeholder: "Message"))
    }

    @MainActor @Test func keystrokeChunksKeepEveryGraphemeAndItsOrder() async {
        let text = String(repeating: "a👨‍👧 e\u{301}", count: 35)
        var chunks: [String] = []
        let result = await FocusedTyping.sendKeys(text, canSend: { true }, send: { chunks.append($0) })
        #expect(result == .sent)
        #expect(chunks.count > 1)
        #expect(chunks.allSatisfy { $0.count <= 32 })
        #expect(chunks.joined() == text)
    }

    @MainActor @Test func focusOrPhysicalInputChangeStopsTheRemainingKeys() async {
        let text = String(repeating: "a", count: 65)
        var sent: [String] = []
        let result = await FocusedTyping.sendKeys(text, canSend: { sent.isEmpty }, send: { sent.append($0) })
        #expect(result == .unknown)
        #expect(sent == [String(repeating: "a", count: 32)])
    }
}
