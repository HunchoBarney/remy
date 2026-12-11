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

    @Test func screenReadbackNeedsEveryTypedWordInOrderOneMoreTime() {
        #expect(FocusedTyping.seen("one two", before: [], after: ["one two"]))
        #expect(FocusedTyping.seen("one two three", before: ["Message #general"], after: ["one two", "three"]), "a wrapped composer")
        #expect(FocusedTyping.seen("Café, it’s ok?", before: [], after: ["cafe, it's", "OK?"]))
        #expect(FocusedTyping.seen("hi there", before: ["hi there"], after: ["hi there hi there"]))
        #expect(!FocusedTyping.seen("Café, ok?", before: [], after: ["cafe ok"]), "punctuation changed")
        #expect(!FocusedTyping.seen("hi there", before: [], after: ["hi there hi there"]), "typed twice")
        #expect(!FocusedTyping.seen("one two", before: [], after: ["one"]))
        #expect(!FocusedTyping.seen("one two", before: [], after: ["two one"]))
        #expect(!FocusedTyping.seen("one two", before: [], after: ["one tw0"]))
        #expect(!FocusedTyping.seen("hi there", before: ["hi there"], after: ["hi there"]), "already on screen")
        #expect(!FocusedTyping.seen("👍", before: [], after: ["👍"]), "nothing OCR can read")
    }

    @Test func axReadbackAcceptsWhatWebEditorsReport() {
        let end = NSRange(location: 0, length: 0)
        #expect(FocusedTyping.landed("hello there", before: "", after: "hello there\n", selection: end), "a contenteditable's trailing break")
        #expect(FocusedTyping.landed("hello  there", before: "", after: "hello \u{00A0}there", selection: end))
        #expect(FocusedTyping.landed("hello", before: "\u{200B}", after: "hello", selection: end))
        #expect(FocusedTyping.landed("there", before: "Hi !", after: "Hi there!", selection: nil), "no caret report")
        #expect(FocusedTyping.landed("there", before: "Hi !", after: "Hi there!", selection: NSRange(location: 0, length: 0)), "stale caret")
        #expect(FocusedTyping.landed("aa", before: "aaa", after: "aaaaa", selection: nil))
        #expect(!FocusedTyping.landed("there", before: "Hi !", after: "Hi ther!", selection: nil))
        #expect(!FocusedTyping.landed("there", before: "Hi !", after: "Hi there!!", selection: nil))
        #expect(!FocusedTyping.landed("there", before: "Hi !", after: "Ho there!", selection: nil), "a neighbour changed")
        #expect(!FocusedTyping.landed("there", before: "Hi !", after: "Hi there there!", selection: nil), "typed twice")
        #expect(!FocusedTyping.landed("there", before: "there", after: "there", selection: nil))
        #expect(!FocusedTyping.landed("there", before: nil, after: "there", selection: nil))
        #expect(!FocusedTyping.landed("there", before: "Hi", after: nil, selection: nil))
    }

    @Test func aSecondWriteThatShowsTwiceOrAlteredIsNeverConfirmed() {
        #expect(FocusedTyping.readback("hello", before: "", after: "hello", selection: NSRange(location: 0, length: 0)) == .landed)
        #expect(FocusedTyping.readback("hello", before: "", after: "​", selection: nil) == .unchanged)
        #expect(FocusedTyping.readback("hello", before: "", after: "hellohello", selection: nil) == .twice)
        #expect(FocusedTyping.readback("hello", before: "Hi ", after: "Hi hello hello", selection: nil) == .twice)
        #expect(FocusedTyping.readback("hello", before: "", after: "helo", selection: nil) == .altered)
        #expect(FocusedTyping.readback("hello", before: "x", after: "hello", selection: nil) == .altered)
        #expect(FocusedTyping.readback("hi there", before: ["Message"], after: ["hi there"]) == .landed)
        #expect(FocusedTyping.readback("hi there", before: ["Message"], after: ["hi there hi", "there"]) == .twice)
        #expect(FocusedTyping.readback("hi there", before: ["Message"], after: ["hi thera"]) == .altered)
        #expect(FocusedTyping.readback("hi there", before: ["Message"], after: ["Message"]) == .unchanged)
    }

    @MainActor @Test func aChangedReadbackAfterTheSecondWriteStaysUnconfirmed() async {
        var writes = 0
        var checks = 0
        let result = await FocusedTyping.deliver(tryAX: true, ax: { writes += 1; return .sent }, fallback: {
            writes += 1; return .unknown
        }, retry: {
            writes += 1; return .sent
        }, verify: { false }, untouched: { checks += 1; return checks == 1 })
        #expect(result == .unconfirmed)
        #expect(writes == 2)
    }

    @Test func aFieldThatTookNothingTwiceIsRefusedForTheRestOfTheTurn() {
        var unlanded = FocusedTyping.Unlanded<Int>()
        let said = "Nothing showed up in “Message” in Slack after pasting and then typing the keys, so it's still as it was."
        #expect(unlanded.refusal(for: 7, same: ==) == nil)
        unlanded.remember(7, said: said)
        #expect(unlanded.refusal(for: 7, same: ==) == said, "a third write into the same field is refused with the same failure")
        #expect(unlanded.refusal(for: 8, same: ==) == nil, "another field can still be typed in")
        unlanded.forget()
        #expect(unlanded.refusal(for: 7, same: ==) == nil, "the next request may try again")
    }

    @Test func twoWritesThatDidNotVerifyCloseTheFieldForTheTurn() {
        #expect(FocusedTyping.closesField(.notLanded, writes: 2))
        #expect(FocusedTyping.closesField(.unconfirmed, writes: 2), "words twice, altered or unconfirmed after the second write: no third")
        #expect(!FocusedTyping.closesField(.unconfirmed, writes: 1), "one uncertain write keeps the existing rule")
        #expect(!FocusedTyping.closesField(.verified, writes: 2))
        #expect(!FocusedTyping.closesField(.notTyped, writes: 0))
    }

    @MainActor @Test func nothingLandedRetriesOnceWithTheOtherMethod() async {
        var calls: [String] = []
        let result = await FocusedTyping.deliver(tryAX: true, ax: { calls.append("ax"); return .sent }, fallback: {
            calls.append("paste"); return .verified
        }, retry: {
            calls.append("keys"); return .sent
        }, verify: { calls.append("verify"); return false }, untouched: { calls.append("untouched"); return true })
        #expect(result == .verified)
        #expect(calls == ["ax", "verify", "untouched", "paste"])
    }

    @MainActor @Test func aReadbackThatChangedIsNeverRetried() async {
        var calls: [String] = []
        let result = await FocusedTyping.deliver(tryAX: false, ax: { .sent }, fallback: {
            calls.append("paste"); return .unknown
        }, retry: {
            calls.append("keys"); return .sent
        }, verify: { false }, untouched: { calls.append("untouched"); return false })
        #expect(result == .unconfirmed)
        #expect(calls == ["paste", "untouched"])
    }

    @MainActor @Test func neverMoreThanTwoWrites() async {
        var writes: [String] = []
        let result = await FocusedTyping.deliver(tryAX: true, ax: { writes.append("ax"); return .sent }, fallback: {
            writes.append("paste"); return .unknown
        }, retry: {
            writes.append("keys"); return .sent
        }, verify: { false }, untouched: { true })
        #expect(result == .notLanded)
        #expect(writes == ["ax", "paste"])
    }

    @MainActor @Test func twoUntouchedWritesSayNothingLanded() async {
        var writes: [String] = []
        let result = await FocusedTyping.deliver(tryAX: false, ax: { .sent }, fallback: {
            writes.append("paste"); return .unknown
        }, retry: {
            writes.append("keys"); return .sent
        }, verify: { false }, untouched: { true })
        #expect(result == .notLanded)
        #expect(writes == ["paste", "keys"])
    }

    @MainActor @Test func aMethodThatCouldNotStartIsNotAWrite() async {
        var calls: [String] = []
        let result = await FocusedTyping.deliver(tryAX: true, ax: { calls.append("ax"); return .refused }, fallback: {
            calls.append("paste"); return .unavailable
        }, retry: {
            calls.append("keys"); return .sent
        }, verify: { true })
        #expect(result == .verified)
        #expect(calls == ["ax", "paste", "keys"])
        let none = await FocusedTyping.deliver(tryAX: false, ax: { .sent }, fallback: { .unavailable }, verify: { true })
        #expect(none == .notTyped)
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

    @MainActor @Test func pasteKeepsAndRestoresARichClipboard() throws {
        let board = NSPasteboard.withUniqueName()
        defer { board.releaseGlobally() }
        let custom = NSPasteboard.PasteboardType("org.chromium.web-custom-data")
        let item = NSPasteboardItem()
        #expect(item.setString("Copied from a web page", forType: .string))
        #expect(item.setString("<b>Copied</b> from a web page", forType: .html))
        #expect(item.setData(Data([1, 2, 3]), forType: custom))
        let image = NSPasteboardItem()
        #expect(image.setData(Data([0x89, 0x50, 0x4E, 0x47]), forType: .png))
        board.clearContents()
        #expect(board.writeObjects([item, image]))
        let lease = try #require(FocusedTypingClipboard(board))
        #expect(lease.install("Scratch phrase"))
        #expect(board.string(forType: .string) == "Scratch phrase")
        #expect(lease.restore())
        let items = try #require(board.pasteboardItems)
        #expect(items.count == 2)
        #expect(items[0].string(forType: .html) == "<b>Copied</b> from a web page")
        #expect(items[0].data(forType: custom) == Data([1, 2, 3]))
        #expect(items[1].data(forType: .png) == Data([0x89, 0x50, 0x4E, 0x47]))
    }

    @MainActor @Test func pasteLeavesUnknownOrRichOnlyClipboardsAlone() {
        let board = NSPasteboard.withUniqueName()
        defer { board.releaseGlobally() }
        let unknown = NSPasteboardItem()
        #expect(unknown.setString("Scratch text", forType: .string))
        #expect(unknown.setData(Data([7]), forType: NSPasteboard.PasteboardType("com.example.private-format")))
        board.clearContents()
        #expect(board.writeObjects([unknown]))
        #expect(FocusedTypingClipboard(board) == nil)
        let richOnly = NSPasteboardItem()
        #expect(richOnly.setString("<p>password: example</p>", forType: .html))
        board.clearContents()
        #expect(board.writeObjects([richOnly]))
        #expect(FocusedTypingClipboard(board) == nil)
        #expect(board.string(forType: .html) == "<p>password: example</p>")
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
