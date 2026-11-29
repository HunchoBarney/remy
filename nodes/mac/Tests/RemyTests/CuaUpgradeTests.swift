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

    @Test(arguments: [false, true])
    func batchDoesNotRebindOrReplayWritesWhenACheckAdvancesTheRevision(changed: Bool) async throws {
        let tools = NodeTools()
        sawWindow(tools)
        let plan = try tools.boundBatch(["steps": .array([
            .object(["click": .object(["element_token": token]),
                     "expect": .object(["text": .string("ready")])]),
            .object(["click": .object(["element_token": token])]),
        ])])
        var calls: [String] = []
        var revision = 42
        var delivered = 0
        let result = try await tools.executeBatch(plan) { name, args, _ in
            calls.append(name)
            #expect(CuaWindowBinding(args) == plan.target)
            let reply: JSONValue
            switch name {
            case "run_steps":
                #expect(args["session"] == nil)
                #expect(args["steps"]?.array?.first?["expect"]?.array?.first?["window_id"] == .number(19))
                if changed { revision = 43 }
                reply = .object(["structuredContent": .object(["ok": .bool(true)])])
            case "get_window_state":
                #expect(args["session"] == .string("remy"))
                #expect(args["include_screenshot"] == .bool(false))
                reply = .object([
                    "structuredContent": .object(["pid": .number(17), "window_id": .number(19), "ui_tree_revision": .number(43)]),
                    "content": .array([.object(["type": .string("text"), "text": .string("new tree")])]),
                ])
            default:
                #expect(name == "click")
                #expect(args["session"] == .string("remy"))
                #expect(args["element_token"] == token)
                #expect(args["ui_tree_revision"] == .number(42))
                if args["ui_tree_revision"]?.integer == revision {
                    delivered += 1
                    reply = .object(["structuredContent": .object(["effect": .string("confirmed")])])
                } else {
                    reply = .object(["isError": .bool(true), "structuredContent": .object([
                        "status": .string("refused"), "refusal": .object(["code": .string("stale_revision")]),
                    ])])
                }
            }
            return try CuaConnection.decodeToolResult(name, arguments: args, value: reply)
        }
        #expect(calls == (changed ? ["click", "run_steps", "click", "get_window_state"] : ["click", "run_steps", "click"]))
        #expect(delivered == (changed ? 1 : 2))
        #expect(result.ok == !changed)
        #expect(result.errorCode == (changed ? "stale_revision" : nil))
        #expect(result.effect == (changed ? "partial" : nil))
        if changed {
            #expect(result.text == "new tree")
            #expect(result.error?.contains("1 action(s) already returned successfully") == true)
            #expect(result.error?.contains("Do not repeat the batch") == true)
        }
    }

    @Test func batchReportsNewWindowWithoutChangingItsTarget() async throws {
        let tools = NodeTools()
        sawWindow(tools)
        let plan = try tools.boundBatch([
            "steps": .array([.object(["click": .object(["element_token": token])])]),
            "observe": .bool(true),
        ])
        var calls: [String] = []
        let result = try await tools.executeBatch(plan) { name, args, _ in
            calls.append(name)
            #expect(CuaWindowBinding(args) == plan.target)
            if name == "click" {
                return CuaToolResult(structured: .object(["new_windows": .array([
                    .object(["pid": .number(23), "window_id": .number(25), "title": .string("Private title")]),
                    .object(["pid": .number(17), "window_id": .number(19)]),
                    .object(["window_id": .number(26)]),
                ])]), content: [])
            }
            return CuaToolResult(structured: .object(["pid": .number(17), "window_id": .number(19)]), content: [])
        }
        #expect(calls == ["click", "get_window_state"])
        #expect(result.text == "run_steps: 1/1 steps ok\n1. click ok; possible new window: pid=23 window_id=25\nobservation: get_window_state ok (below)")
    }

    @Test func batchMarksLostWriteReplyWithoutRetrying() async throws {
        let tools = NodeTools()
        sawWindow(tools)
        let click = JSONValue.object(["click": .object(["element_token": token])])
        let plan = try tools.boundBatch(["steps": .array([click, click])])
        var calls: [String] = []
        let result = try await tools.executeBatch(plan) { name, _, _ in
            calls.append(name)
            throw DriverConnectionError.timedOut
        }
        #expect(calls == ["click"])
        #expect(!result.ok)
        #expect(result.effect == "indeterminate")
    }

    @Test func batchDoesNotWriteAfterAWaitConsumesItsDeadline() async throws {
        let tools = NodeTools()
        sawWindow(tools)
        let click = JSONValue.object(["element_token": token])
        let plan = try tools.boundBatch(["steps": .array([
            .object(["click": click]),
            .object(["click": click, "wait_for": .object(["text": .string("ready")])]),
        ])])
        var now = ContinuousClock.now
        let deadline = now + .seconds(25)
        var calls: [String] = []
        let result = try await tools.executeBatch(plan, deadline: deadline, now: { now }) { name, _, timeout in
            calls.append(name)
            if name == "click" {
                #expect(timeout == 25)
                now += .seconds(23)
            } else {
                #expect(timeout == 2)
                now = deadline
            }
            return CuaToolResult(structured: .object(["ok": .bool(true)]), content: [])
        }
        #expect(calls == ["click", "run_steps"])
        #expect(!result.ok)
        #expect(result.effect == "partial")
        #expect(result.error?.contains("Step 2 failed") == true)
    }

    @Test func aSecureSubroleWithNoFrameBlocksDirectAndBatchedTypingBeforeDispatch() async {
        let tools = NodeTools()
        tools.remember(.object([
            "pid": .number(17), "window_id": .number(19), "snapshot_id": .string("s00000001"), "ui_tree_revision": .number(42),
            "elements": .array([.object(["element_token": token, "role": .string("AXTextField"),
                "subrole": .string("AXSecureTextField"), "title": .string("Entry")])]),
        ]), pid: 17, window: 19)
        let input: [String: JSONValue] = ["element_token": token, "text": .string("fixture")]
        let direct = await tools.run("type_text", input)
        let batch = await tools.run("run_steps", ["steps": .array([.object(["type_text": .object(input)])])])
        #expect(!direct.ok && direct.error == "Refused: I never type passwords.")
        #expect(!batch.ok && batch.error == direct.error)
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
