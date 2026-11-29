import Testing
@testable import Remy

@MainActor
struct CuaUpgradeTests {
    private let token = JSONValue.string("s00000001:2")

    private func sawWindow(_ tools: NodeTools, session: String = "remy", socket: String? = nil) {
        tools.remember(.object([
            "pid": .number(17), "window_id": .number(19), "snapshot_id": .string("s00000001"),
            "ui_tree_revision": .number(42),
            "elements": .array([.object(["element_token": token, "title": .string("Send")])]),
        ]), pid: 17, window: 19, readSession: session, socket: socket)
    }

    @Test func bindsAnElementAndItsRevisionToItsOriginalWindow() throws {
        let tools = NodeTools()
        sawWindow(tools)
        let args = try tools.bindRead("click", ["element_token": token])
        #expect(args["pid"] == .number(17))
        #expect(args["window_id"] == .number(19))
        #expect(args["ui_tree_revision"] == .number(42))
        #expect(throws: DriverConnectionError.self) {
            try tools.bindRead("click", ["element_token": token, "window_id": .number(20)])
        }
        #expect(throws: DriverConnectionError.self) {
            try tools.bindRead("click", ["element_token": token, "ui_tree_revision": .number(43)])
        }
        #expect(throws: DriverConnectionError.self) {
            try tools.bindRead("click", ["element_token": .string("s00000001:3")])
        }
    }

    @Test func neverBorrowsARevisionFromAnotherSessionOrTarget() throws {
        let tools = NodeTools()
        sawWindow(tools, session: "gaze", socket: "test-socket")
        #expect(try tools.bindRead("click", ["element_token": token])["ui_tree_revision"] == nil)
        #expect(throws: DriverConnectionError.self) {
            try tools.bindRead("click", ["pid": .number(17), "window_id": .number(19), "ui_tree_revision": .number(42)])
        }
    }

    @Test func tokenBatchBindsInheritedStepsAndObservationToTheSameWindow() throws {
        let tools = NodeTools()
        sawWindow(tools)
        let plan = try tools.boundBatch([
            "steps": .array([
                .object(["tool": .string("click"), "args": .object(["element_token": token])]),
                .object(["press_key": .object(["key": .string("esc")])]),
            ]),
            "observe": .object(["query": .string("result")]),
        ])
        #expect(plan.steps.first?["args"]?["ui_tree_revision"] == .number(42))
        #expect(plan.steps.last?["args"]?["window_id"] == .number(19))
        #expect(plan.observe?["pid"] == .number(17))
        #expect(plan.observe?["window_id"] == .number(19))
    }

    @Test func rejectsFlatOrDynamicActionsAndCrossWindowTargetsBeforeAnyDispatch() throws {
        let tools = NodeTools()
        sawWindow(tools)
        let click: JSONValue = .object(["tool": .string("click"), "args": .object(["element_token": token])])
        for foreign in [
            ["pid": .number(17), "window_id": .number(20), "steps": .array([click])],
            ["steps": .array([click]), "observe": .object(["window_id": .number(20)])],
            ["steps": .array([.object(["tool": .string("click"), "element_token": token])])],
            ["pid": .number(17), "window_id": .number(19), "steps": .array([.object(["click": .object(["name": .string("Send")])])])],
            ["steps": .array([click, .object(["wait_for": .object(["text": .string("done"), "window_id": .number(20)])])])],
        ] as [[String: JSONValue]] {
            #expect(throws: DriverConnectionError.self) { try tools.boundBatch(foreign) }
        }
    }

    @Test func nestedConsequentialClickStopsForMacConsentWithoutAConnection() async {
        let tools = NodeTools(run: AgentRun(id: "cua-upgrade-test", label: "Test", slot: 0), consent: LocalConsent())
        sawWindow(tools, session: tools.run!.session)
        defer { AppLocks.release("cua-upgrade-test") }
        let result = await tools.run("run_steps", [
            "steps": .array([.object(["tool": .string("click"), "args": .object(["element_token": token])])]),
        ])
        #expect(!result.ok)
        #expect(result.consentToken != nil)
    }
}
