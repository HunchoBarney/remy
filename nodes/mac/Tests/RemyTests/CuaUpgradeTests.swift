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
        #expect(throws: DriverConnectionError.self) {
            try tools.bindRead("click", ["element_token": token, "x": .number(7), "y": .number(8)])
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

    @Test func tokenCreatingReadsRequestAndRetainStructuredRows() throws {
        for args: [String: JSONValue] in [[:], ["since": .string("latest")], ["full_output": .bool(false)], ["tree_format": .string("markdown")]] {
            #expect(CuaConnection.argumentsForTool("get_window_state", args)["tree_format"] == .string("both"))
        }
        #expect(CuaConnection.argumentsForTool("get_window_state", [:])["full_output"] == .bool(true))
        let reread = CuaConnection.argumentsForTool("get_window_state", ["since": .string("latest"), "max_elements": .number(40)])
        #expect(reread["since"] == nil)
        #expect(reread["max_elements"] == .number(40))
        #expect(reread["full_output"] == nil)
        let tools = NodeTools()
        sawWindow(tools)
        #expect(try tools.bindRead("click", ["element_token": token])["ui_tree_revision"] == .number(42))
    }

    @Test func screenshotRefreshOfAnExistingSnapshotDoesNotEraseItsTokensOrRevision() throws {
        let tools = NodeTools()
        sawWindow(tools)
        tools.remember(.object([
            "pid": .number(17), "window_id": .number(19), "snapshot_id": .string("s00000001"),
            "screenshot_width": .number(320), "elements": .array([]),
        ]), pid: 17, window: 19)
        #expect(try tools.bindRead("click", ["element_token": token])["ui_tree_revision"] == .number(42))
    }

    @Test func executingACheckUsesAPrivateReadSessionWithoutRewritingTheAction() async throws {
        let tools = NodeTools()
        sawWindow(tools)
        let plan = try tools.boundBatch(["steps": .array([.object([
            "tool": .string("click"), "args": .object(["element_token": token]),
            "wait_for": .object(["text": .string("ready")]),
        ])])])
        let step = try #require(plan.steps.first)
        let wait = try #require(step["wait_for"])
        var observed: [String: JSONValue]?
        try await NodeTools.runBatchCheck("wait_for", wait, target: plan.target) { args in
            observed = args
            return CuaToolResult(structured: .object(["ok": .bool(true)]), content: [])
        }
        let request = try #require(observed)
        #expect(request["session"] == nil)
        #expect(request["steps"]?.array?.first?["tool"] == nil)
        #expect(request["steps"]?.array?.first?["wait_for"]?["window_id"] == .number(19))
        #expect(step["args"]?["element_token"] == token)
        #expect(step["args"]?["ui_tree_revision"] == .number(42))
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

    @Test func typedRefusalsKeepTheirCodesAndNeverRetryAnInput() {
        for code in ["session_ended", "session_owned_by_other_transport", "target_changed", "stale_revision"] {
            let reply = JSONValue.object([
                "isError": .bool(true),
                "structuredContent": .object(["status": .string("refused"), "refusal": .object([
                    "code": .string(code), "message": .string("New wording with private content"),
                ])]),
            ])
            let expected = DriverConnectionError.toolRefused(tool: "click", code: code, detail: "New wording with private content")
            #expect(throws: expected) { try CuaConnection.decodeToolResult("click", arguments: [:], value: reply) }
            #expect(!CuaConnection.transientReadFault(expected))
        }
        #expect(!CuaConnection.isReadOnly("run_steps", arguments: [:]))
        #expect(!CuaConnection.isReadOnly("click", arguments: [:]))
    }

    @Test func unknownEffectsTakePrecedenceOverARefusalCode() {
        let reply = JSONValue.object(["isError": .bool(true), "structuredContent": .object([
            "effect": .string("indeterminate"), "refusal": .object(["code": .string("background_unavailable")]),
        ])])
        #expect(throws: CuaUncertainOutcome.self) {
            try CuaConnection.decodeToolResult("type_text", arguments: [:], value: reply)
        }
    }
}
