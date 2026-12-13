import Foundation
import Testing
@testable import Remy

@MainActor
struct BatchPressTests {
    private let window: [String: JSONValue] = ["pid": .number(7001), "window_id": .number(71)]
    private let preview: JSONValue = .object(["role": .string("button"), "name": .string("Preview")])
    private let token: JSONValue = .object(["element_token": .string("s00000001:2")])

    private func read(_ tools: NodeTools, _ id: String = "s00000001", label: String = "Preview") {
        let button: JSONValue = .object([
            "element_token": .string("\(id):2"), "role": .string("AXButton"), "label": .string(label),
            "frame": .object(["x": .number(20), "y": .number(80), "w": .number(90), "h": .number(30)])
        ])
        tools.remember(.object(["snapshot_id": .string(id), "elements": .array([button])]), pid: 7001, window: 71)
    }

    @Test func aLaterPressOrWaitStopsBeforeTheFirstStep() {
        let tools = NodeTools(consent: LocalConsent())
        read(tools)
        let details: JSONValue = .object(["click": .object(["name": .string("Details")])])
        let wait: JSONValue = .object(["wait_for": preview])
        let click: JSONValue = .object(["click": token])
        let steps: [[JSONValue]] = [
            [details, .object(["tool": .string("click"), "args": preview])],
            [click, click], [wait, click], [.object(["wait_for": preview, "press": token])],
            [click, .object(["space": .object([:])])],
            [click, .object(["hotkey": .object(["keys": .string("cmd+return")])])],
            [click, .object(["key": .object(["key": .string("return"), "element_token": .string("s00000001:2")])])],
            [click, .object(["drag": .object(["to_x": .number(10), "to_y": .number(50)])])],
        ]
        for target in [window, ["app": JSONValue.string("Sample Forms")]] {
            for sequence in steps {
                let stop = tools.batchPressRefusal(target.merging(["steps": .array(sequence)]) { $1 })
                #expect(stop?.resultCode == "batch_needs_target")
                #expect(stop?.ok == false)
                #expect(stop?.consent == nil)
            }
        }
        #expect(!tools.asked)
    }

    @Test func aOneStepSelectorCannotRefindAnExtendedLabelOrAnotherWindow() {
        let tools = NodeTools(consent: LocalConsent())
        read(tools, label: "Preview and Submit")
        for step: JSONValue in [
            .object(["click": preview]), .object(["press": preview]),
            .object(["tool": .string("double_click"), "args": preview]),
            .object(["click": .object(["x": .number(30), "y": .number(90)])]),
        ] {
            let stop = tools.batchPressRefusal(window.merging(["steps": .array([step])]) { $1 })
            #expect(stop?.resultCode == "batch_needs_target")
        }
        let click: JSONValue = .array([.object(["click": token])])
        #expect(tools.batchPressRefusal(["window_id": .number(72), "steps": click]) != nil)
        #expect(tools.batchPressRefusal(["app": .string("Sample Forms"), "steps": click]) != nil)
        read(tools, "s00000002")
        #expect(tools.batchPressRefusal(["steps": click]) != nil)
    }

    @Test func currentTokenAndNavigationStillReachTheirNormalChecks() {
        let tools = NodeTools(consent: LocalConsent())
        let click: JSONValue = .object(["click": token])
        let arrow: JSONValue = .object(["tool": .string("press_key"), "args": .object(["key": .string("down")])])
        let scroll: JSONValue = .object(["scroll": .object(["dy": .number(40)])])
        #expect(tools.batchPressRefusal(["steps": .array([click])]) != nil)
        for label in ["Preview", "Preview and Submit", "Preview and Restart"] {
            read(tools, label: label)
            for steps in [[click], [click, arrow], [arrow, scroll, arrow], [.object(["wait_for": preview]), arrow]] {
                let batch = window.merging(["steps": .array(steps), "observe": .object([:])]) { $1 }
                #expect(tools.batchPressRefusal(batch) == nil)
            }
            #expect(tools.stepLabel("click", token.object ?? [:], pid: 7001) == label)
        }
    }
}
