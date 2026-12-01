import AppKit
import Foundation
import Testing
@testable import Remy

struct FocusedTypingTests {
    @MainActor @Test func unsupportedAXSkipsTheSetterAndWaitsForVerification() async {
        var calls: [String] = []
        let result = await FocusedTyping.deliver(tryAX: false, ax: {
            calls.append("ax"); return .sent
        }, fallback: {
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
            let result = await FocusedTyping.deliver(tryAX: true, ax: { attempt }, fallback: {
                keys += 1
                return .unknown
            }, verify: { false })
            #expect(result == .unconfirmed)
            #expect(keys == (attempt == .refused ? 1 : 0))
        }
    }

    @MainActor @Test func uncertainKeystrokesAreVerifiedButNeverRepeated() async {
        var attempts = 0
        let result = await FocusedTyping.deliver(tryAX: false, ax: {
            Issue.record("Keyboard route must not retry with AX")
            return .sent
        }, fallback: {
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
        #expect(!FocusedTyping.rendered("X", before: ["aX"], after: ["XaX"], beforeValue: "aX", afterValue: "XaX", selection: beginning, placeholder: nil))
    }

    @Test func onlyAnAncestryThatReachesTheWindowProvesNative() {
        #expect(FocusedTyping.isNative(roles: ["AXTextField", "AXWindow"], reachedWindow: true))
        #expect(!FocusedTyping.isNative(roles: ["AXTextArea", "AXWebArea", "AXWindow"], reachedWindow: true))
        #expect(!FocusedTyping.isNative(roles: ["AXTextArea", "AXGroup"], reachedWindow: false))
    }

    @Test func pasteNeedsBothARecognizedActionAndItsExactShortcut() {
        #expect(FocusedTyping.isPasteItem(edit: "Edit", title: "Paste", identifier: nil, key: "V", modifiers: 0))
        #expect(FocusedTyping.isPasteItem(edit: "Édition", title: "Coller", identifier: nil, key: "v", modifiers: 0))
        #expect(!FocusedTyping.isPasteItem(edit: "Edit", title: "Archive", identifier: nil, key: "V", modifiers: 0))
        #expect(!FocusedTyping.isPasteItem(edit: "File", title: "Paste", identifier: nil, key: "V", modifiers: 0))
        #expect(!FocusedTyping.isPasteItem(edit: "Edit", title: "Paste", identifier: nil, key: "V", modifiers: 1))
        #expect(!FocusedTyping.isPasteItem(edit: "Edit", title: nil, identifier: nil, key: "V", modifiers: 0))
        #expect(!FocusedTyping.mayUsePasteChord(accessory: false, menuBarAbsent: true))
        #expect(!FocusedTyping.mayUsePasteChord(accessory: true, menuBarAbsent: false))
        #expect(FocusedTyping.mayUsePasteChord(accessory: true, menuBarAbsent: true))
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
        let result = await FocusedTyping.deliver(tryAX: false, ax: { .sent }, fallback: { .interrupted }, verify: {
            Issue.record("An interrupted delivery cannot be promoted to success")
            return true
        })
        #expect(result == .unconfirmed)
    }

    @MainActor @Test func aVerifiedPasteDoesNotRunAnotherMethodOrVerification() async {
        var pastes = 0
        let result = await FocusedTyping.deliver(tryAX: true, ax: { .refused }, fallback: {
            pastes += 1
            return .verified
        }, verify: {
            Issue.record("Paste was already verified while the clipboard was held")
            return false
        })
        #expect(result == .verified)
        #expect(pastes == 1)
    }

    @Test func refusesSecretLookingClipboardText() {
        #expect(FocusedTypingClipboard.ordinaryText("Scratch composer text"))
        #expect(!FocusedTypingClipboard.ordinaryText("password: example"))
        #expect(!FocusedTypingClipboard.ordinaryText("AbCdEfGh1234567"))
        #expect(!FocusedTypingClipboard.ordinaryText("https://example.invalid/?token=not-a-real-token"))
    }

    @MainActor @Test func concealedPasteRestoresOnlyIfItStillOwnsTheBoard() throws {
        let board = NSPasteboard.withUniqueName()
        defer { board.releaseGlobally() }
        board.clearContents()
        #expect(board.setString("Original clipboard", forType: .string))
        let first = try #require(FocusedTypingClipboard(board))
        #expect(first.install("Scratch phrase"))
        #expect(board.string(forType: .string) == "Scratch phrase")
        #expect(board.types?.contains(NSPasteboard.PasteboardType("org.nspasteboard.ConcealedType")) == true)
        first.restore()
        #expect(board.string(forType: .string) == "Original clipboard")
        let second = try #require(FocusedTypingClipboard(board))
        #expect(second.install("Scratch phrase"))
        board.clearContents()
        #expect(board.setString("Different clipboard", forType: .string))
        second.restore()
        #expect(board.string(forType: .string) == "Different clipboard")
    }

    @MainActor @Test func refusesAnAlreadyConcealedClipboard() {
        let board = NSPasteboard.withUniqueName()
        defer { board.releaseGlobally() }
        let item = NSPasteboardItem()
        #expect(item.setString("Scratch marker only", forType: .string))
        #expect(item.setData(Data(), forType: NSPasteboard.PasteboardType("org.nspasteboard.TransientType")))
        board.clearContents()
        #expect(board.writeObjects([item]))
        #expect(FocusedTypingClipboard(board) == nil)
        #expect(board.string(forType: .string) == "Scratch marker only")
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
