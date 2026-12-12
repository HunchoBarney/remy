import Foundation
import Testing
@testable import Remy

@MainActor
struct BackgroundTypingTests {
    private let input: [String: JSONValue] = ["element_token": .string("fixture:1"), "text": .string("requested")]

    private func target() -> NodeTools {
        let tools = NodeTools()
        let field: JSONValue = .object([
            "element_token": .string("fixture:1"), "role": .string("AXTextArea"),
            "frame": .object(["x": .number(20), "y": .number(30), "w": .number(60), "h": .number(20)])
        ])
        tools.remember(.object(["snapshot_id": .string("fixture"), "elements": .array([field])]), pid: 41, window: 7)
        return tools
    }

    private func capture(_ args: [String: JSONValue]) -> JSONValue {
        #expect(args["pid"] == .number(41))
        #expect(args["window_id"] == .number(7))
        return .object([
            "window_bounds": .object(["x": .number(10), "y": .number(10), "width": .number(300), "height": .number(200)]),
            "screenshot_width": .number(600), "screenshot_height": .number(400)
        ])
    }

    @Test func noCaptureDoesNotClickOrPaste() async throws {
        let result = try await target().typeAtField(input, capture: { _ in nil }, secure: { _, _ in false }) { tool, _ in
            Issue.record("Unexpected input: \(tool)")
            return NodeResult()
        }
        #expect(result == nil)
    }

    @Test(arguments: [false, true])
    func stopBeforeOrDuringCapturePreventsFurtherReadsAndInput(_ duringCapture: Bool) async {
        let tools = target()
        if !duringCapture { tools.invalidate() }
        var captures = 0
        await #expect(throws: RunEnded.self) {
            try await tools.typeAtField(input, capture: { args in
                captures += 1
                tools.invalidate()
                return capture(args)
            }, secure: { _, _ in
                Issue.record("Unexpected field read after Stop")
                return false
            }) { tool, _ in
                Issue.record("Unexpected input after Stop: \(tool)")
                return NodeResult()
            }
        }
        #expect(captures == (duringCapture ? 1 : 0))
    }

    @Test func aSecureFieldStillRefusesBeforeInput() async throws {
        let result = try await target().typeAtField(input, capture: capture, secure: { _, _ in true }) { tool, _ in
            Issue.record("Unexpected input: \(tool)")
            return NodeResult()
        }
        #expect(result?.ok == false)
        #expect(result?.unsure == false)
    }

    @Test(arguments: ["original", "new copy", nil] as [String?])
    func refusedPixelTypingNeverBorrowsTheClipboard(_ copy: String?) async throws {
        var clipboard: String? = "original"
        var inserted: String?
        var calls: [String] = []
        let result = try await target().typeAtField(input, capture: capture, secure: { _, _ in false }) { tool, _ in
            calls.append(tool)
            if tool == "type_text" {
                clipboard = copy
                throw DriverConnectionError.toolRefused(tool: tool, code: "window_not_key", detail: "")
            }
            if tool == "hotkey" { inserted = clipboard }
            return NodeResult()
        }
        #expect(calls == ["type_text"])
        #expect(clipboard == copy)
        #expect(inserted == nil)
        #expect(result?.ok == false)
        #expect(result?.unsure == true)
    }

    @Test func aLostReplyAfterTypingIsNeverReplayed() async throws {
        var writes: [String] = []
        let result = try await target().typeAtField(input, capture: capture, secure: { _, _ in false }) { tool, _ in
            writes.append(tool)
            throw DriverConnectionError.timedOut
        }
        #expect(writes == ["type_text"])
        #expect(result?.ok == false)
        #expect(result?.unsure == true)
    }

    @Test(arguments: ["confirmed", "unverifiable", nil] as [String?])
    func onlyAReadBackPixelEditCanSucceed(_ effect: String?) async throws {
        var calls: [String] = []
        let result = try await target().typeAtField(input, capture: capture, secure: { _, _ in false }) { tool, args in
            calls.append(tool)
            #expect(args["pid"] == .number(41))
            #expect(args["window_id"] == .number(7))
            #expect(args["x"] == .number(80))
            #expect(args["y"] == .number(60))
            #expect(args["text"] == .string("requested"))
            #expect(args["element_token"] == nil)
            return NodeResult(text: "Driver reply", effect: effect)
        }
        #expect(calls == ["type_text"])
        #expect(result?.ok == (effect == "confirmed"))
        #expect(result?.unsure == (effect != "confirmed"))
    }
}
