import Foundation
import Testing
@testable import Remy

@MainActor
private final class Box<Value> {
    var value: Value
    init(_ value: Value) { self.value = value }
}

@MainActor
struct AgentRunsTests {
    /// cua-driver's session palette, as cursor-overlay/src/theme.rs lists it.
    private let palette = ["#B284FF", "#F784AA", "#60DAAE", "#F4B242", "#4CCCE0", "#DD71EC", "#E85262", "#B8DC36", "#507EEC"]

    @Test func slotsGetTheLogoColoursFirstThenFourMore() {
        #expect(AgentRun.order.map { palette[$0] } == ["#507EEC", "#B8DC36", "#F784AA", "#E85262", "#F4B242", "#60DAAE", "#B284FF", "#4CCCE0"])
        #expect(Set(AgentRun.order).count == AgentRun.order.count)
    }

    @Test func thePaletteIndexIsTheOneCuaDriverPicks() {
        #expect(AgentRun.paletteIndex("Standing desk") == 8)
        #expect(AgentRun.paletteIndex("Table") == 7)
        #expect(AgentRun.paletteIndex("Inbox") == 4)
        #expect(AgentRun.paletteIndex("Desk  ") == 6)
        #expect(AgentRun.paletteIndex("Flights\u{00A0} ") == 2)
        #expect(AgentRun.paletteIndex("desk-9") == 8)
        #expect(AgentRun.paletteIndex("booking-2") == 1)
        #expect(AgentRun.paletteIndex("draft-a") == 0)
    }

    @Test func eachRunsSessionLandsOnItsSlotsColourEvenUnderCuaDriversRuntimePrefix() {
        let prefix = "__cua_runtime_3f2a9c0e5b7d4e1fa6c8b0d2e4f60718:"
        for label in ["Standing desk", "Table", "Inbox", "Flights", "Electric bikes", "Re-order.v2", "", "A", "Book the 7.30 train to Edinburgh"] {
            for slot in 0..<8 {
                let run = AgentRun(id: "r", label: label, slot: slot)
                #expect(AgentRun.paletteIndex(prefix + run.session) == AgentRun.order[slot], "\(label) slot \(slot)")
                #expect(run.session.count <= 28, "the badge would cut the suffix off \(run.session)")
            }
        }
        #expect(AgentRun(id: "r", label: "Standing desk", slot: 0).session == "Standing desk-9")
        #expect(AgentRun(id: "r", label: "Re-order.v2", slot: 1).session == "Re order v2-8")
        #expect(AgentRun(id: "r", label: "", slot: 2).session == "Agent-2")
        #expect(AgentRun(id: "r", label: "Book the 7.30 train to Edinburgh", slot: 3).session == "Book the 7 30 train-7")
    }

    @Test func anAppBelongsToOneRunUntilThatRunEnds() {
        AppLocks.release("desk")
        AppLocks.release("table")
        #expect(AppLocks.claim(41, for: "desk"))
        #expect(AppLocks.claim(41, for: "desk"))
        #expect(!AppLocks.claim(41, for: "table"))
        #expect(AppLocks.claim(42, for: "table"))
        AppLocks.release("desk")
        #expect(AppLocks.owner(of: 41) == nil)
        #expect(AppLocks.claim(41, for: "table"))
        AppLocks.release("table")
        #expect(AppLocks.owner(of: 42) == nil)
    }

    private func status(of run: String, slot: Int) -> JSONValue {
        .object(["type": .string("status"), "id": .string(run), "state": .string("thinking"), "label": .string("Desk"), "slot": .number(Double(slot))])
    }

    @Test func aRunReplacedOnItsSlotFreesItsAppsForTheRunThatTookIt() async throws {
        let link = BrainLink(tools: NodeTools())
        let old = NodeTools(run: AgentRun(id: "replaced", label: "Desk", slot: 2))
        link.runs["replaced"] = old
        try old.claim(51)
        link.handle(status(of: "redirect", slot: 2))
        #expect(link.runs["replaced"] == nil)
        await link.ending?.value
        #expect(AppLocks.owner(of: 51) == nil)

        link.runs["redirect"] = NodeTools(run: AgentRun(id: "redirect", label: "Desk", slot: 2))
        link.handle(status(of: "replaced", slot: 2))
        #expect(link.runs["redirect"] != nil)
    }

    @Test func aRunTheBrainReplacedFreesItsAppsWhateverSlotTheNewerRunTakes() async throws {
        let link = BrainLink(tools: NodeTools())
        let old = NodeTools(run: AgentRun(id: "outgrown", label: "Desk", slot: 3))
        link.runs["outgrown"] = old
        var told: [String] = []
        link.onRunEnded = { told.append($0) }
        try old.claim(53)
        link.handle(.object(["type": .string("ended"), "id": .string("outgrown")]))
        #expect(link.runs["outgrown"] == nil)
        #expect(told == ["outgrown"])
        await link.ending?.value
        #expect(AppLocks.owner(of: 53) == nil)
    }

    @Test func aRunThatCarriesOnAnEndedRunsLabelAndSlotGetsItsOwnSessionInTheSameColour() {
        let first = AgentRun(id: "ask", label: "Desk", slot: 3)
        let yes = AgentRun(id: "yes", label: "Desk", slot: 3, taken: [first.session])
        #expect(yes.session != first.session)
        #expect(AgentRun.paletteIndex(yes.session) == AgentRun.order[3])
        #expect(first.session == "Desk-7")
        #expect(yes.session == "Desk-16")
    }

    @Test func aCallStillInFlightWhenItsRunEndsClaimsNoApp() async throws {
        let tools = NodeTools(run: AgentRun(id: "ended", label: "Inbox", slot: 1))
        await tools.finishRun()
        try tools.claim(52)
        #expect(AppLocks.owner(of: 52) == nil)
        await #expect(throws: RunEnded.self) { try await tools.cua() }
    }

    @Test func stopRejectsALateCallBeforeTheFirstToolRuns() async {
        let link = BrainLink(tools: NodeTools())
        link.recordRequest("early-stop")
        link.stopRun()
        var calls: [String] = []

        let stopped = await link.dispatchCall("test", [:], run: "early-stop", slot: 0, label: "Test") { _, _, _ in
            calls.append("stopped")
            return NodeResult(text: "invoked")
        }
        let other = await link.dispatchCall("test", [:], run: "other", slot: 0, label: "Test") { _, _, _ in
            calls.append("other")
            return NodeResult(text: "invoked")
        }

        #expect(!stopped.ok)
        #expect(link.runs["early-stop"] == nil)
        #expect(other.ok)
        #expect(calls == ["other"])
    }

    @Test(arguments: [false, true])
    func stopBetweenTheFirstCallAndItsTaskPreventsDispatch(stopAll: Bool) async {
        let tools = NodeTools()
        let link = BrainLink(tools: tools)
        let run = stopAll ? "before-stop-all" : "before-named-stop"
        var actions: [String] = []
        tools.showRemyView = { view, _ in
            actions.append(view.rawValue)
            return NodeResult(text: "Shown")
        }
        let (results, replies) = AsyncStream<Bool>.makeStream()
        link.frames = { frame in
            if frame["id"] as? String == "first-call", let ok = frame["ok"] as? Bool { replies.yield(ok) }
        }
        link.handle(.object(["type": .string("call"), "id": .string("first-call"), "run": .string(run),
                             "tool": .string("remy_show_view"), "args": .object(["view": .string("chat")])]))
        #expect(link.runs[run] == nil)
        if stopAll { link.stopRun() }
        else { link.handle(.object(["type": .string("run.stopped"), "id": .string(run)])) }

        var result = results.makeAsyncIterator()
        #expect(await result.next() == false)
        let late = await link.dispatchCall("type_text", [:], run: run, slot: 0, label: "Stopped") { _, _, _ in
            actions.append("write")
            return NodeResult(text: "Typed")
        }
        #expect(!late.ok)
        #expect(actions.isEmpty)
        #expect(link.runs[run] == nil)
    }

    @Test func aStopBroadcastOnlyRevokesRequestsKnownOnThisConnection() async {
        let link = BrainLink(tools: NodeTools())
        link.recordRequest("sent")
        for id in ["sent", "elsewhere"] {
            link.handle(.object(["type": .string("run.stopped"), "id": .string(id)]))
        }
        var writes: [String] = []
        for id in ["sent", "elsewhere"] {
            _ = await link.dispatchCall("type_text", [:], run: id, slot: 0, label: "Test") { _, _, _ in
                writes.append(id)
                return NodeResult(text: "Typed")
            }
        }
        #expect(writes == ["elsewhere"])
        link.disconnect(message: "Fixture disconnected")
        let fresh = await link.dispatchCall("test", [:], run: "sent", slot: 0, label: "Test") { _, _, _ in NodeResult(text: "New connection") }
        #expect(fresh.ok)
    }

    @Test func stopAfterSpeechSettlesStillInvalidatesTheCodeGate() async {
        let consent = LocalConsent()
        let link = BrainLink(tools: NodeTools())
        let id = "settled-stop"
        link.runs[id] = NodeTools(run: AgentRun(id: id, label: "Test", slot: 0), consent: consent)
        consent.stageSpeech("run git status", run: id)
        let (entries, entered) = AsyncStream<Bool>.makeStream()
        let waiting = Task {
            await link.dispatchCall("test", [:], run: id, slot: 0, label: "Test") { target, _, _ in
                entered.yield(true)
                if await target.canContinueAfterSpeechSettles() { return NodeResult(text: "code ran") }
                return .failed("Stopped")
            }
        }
        var entry = entries.makeAsyncIterator()
        _ = await entry.next()
        consent.settleSpeech("run git status", run: id, quiet: true)
        link.stopRun(id)
        let stopped = await waiting.value
        #expect(!stopped.ok)
        await link.ending?.value
    }

    @Test func aSecondAgentsStepWaitsItsTurnInsteadOfFailing() async {
        let turns = InputTurns()
        #expect(await turns.take(live: { true }))
        let order = Box<[String]>([])
        let second = Task { @MainActor in
            let got = await turns.take(live: { true })
            order.value.append("second")
            return got
        }
        while turns.waiting < 1 { await Task.yield() }
        let third = Task { @MainActor in
            let got = await turns.take(live: { true })
            order.value.append("third")
            return got
        }
        while turns.waiting < 2 { await Task.yield() }
        order.value.append("first")
        turns.end()
        #expect(await second.value)
        turns.end()
        #expect(await third.value)
        turns.end()
        #expect(order.value == ["first", "second", "third"])
        #expect(await turns.take(live: { true }))
        turns.end()
    }

    @Test func aStoppedAgentLeavesTheQueueAndAStuckTurnGivesUpBeforeTheBrainDoes() async {
        let turns = InputTurns()
        #expect(await turns.take(live: { true }))
        let live = Box(true)
        let stopped = Task { @MainActor in await turns.take(live: { live.value }) }
        while turns.waiting < 1 { await Task.yield() }
        live.value = false
        #expect(await stopped.value == false)
        #expect(turns.waiting == 0)
        let started = ContinuousClock.now
        #expect(await turns.take(patience: .milliseconds(200), live: { true }) == false)
        #expect(ContinuousClock.now - started < .seconds(5))
        #expect(InputTurns.patience < .seconds(30))
        turns.end()
        #expect(await turns.take(live: { true }))
        turns.end()
    }

    @Test func aStoppedRunKeepsItsAppUntilTheStepItWasOnEndsWithoutHoldingUpTheOthers() async {
        let link = BrainLink(tools: NodeTools())
        _ = await link.dispatchCall("test", [:], run: "going", slot: 1, label: "Desk") { _, _, _ in NodeResult(text: "ok") }
        let (gate, open) = AsyncStream<Void>.makeStream()
        let (entries, entered) = AsyncStream<Void>.makeStream()
        let batch = Task {
            await link.dispatchCall("run_steps", [:], run: "typing", slot: 0, label: "Notes") { target, _, _ in
                try? target.claim(61)
                entered.yield()
                for await _ in gate { break }
                return NodeResult(text: "run_steps: 3/3 steps ok")
            }
        }
        var entry = entries.makeAsyncIterator()
        _ = await entry.next()
        link.stopRun("typing")
        #expect(link.runs["typing"] == nil)
        for _ in 0..<50 { await Task.yield() }
        #expect(AppLocks.owner(of: 61) == "typing")

        let other = await link.dispatchCall("test", [:], run: "going", slot: 1, label: "Desk") { _, _, _ in NodeResult(text: "not held up") }
        #expect(other.text == "not held up")
        let fresh = await link.dispatchCall("test", [:], run: "fresh", slot: 0, label: "Notes") { target, _, _ in
            do {
                try target.claim(61)
                return NodeResult(text: "walked in")
            } catch {
                return .failed("busy")
            }
        }
        #expect(fresh.error == "busy")
        let elsewhere = await link.dispatchCall("test", [:], run: "fresh", slot: 0, label: "Notes") { _, _, _ in NodeResult(text: "another app at once") }
        #expect(elsewhere.ok)

        open.yield()
        _ = await batch.value
        await link.ending?.value
        #expect(AppLocks.owner(of: 61) == nil)
        link.stopRun()
        await link.ending?.value
    }

    @Test func aBatchWhoseReplyNeverCameKeepsItsAppsUntilCuaDriverHasStoppedActingOnIt() async {
        #expect(NodeTools.batchBound >= .seconds(70))
        let tools = NodeTools(run: AgentRun(id: "timed-out-batch", label: "Notes", slot: 2))
        try? tools.claim(62)
        tools.batchEnds = ContinuousClock.now + .seconds(60)
        let teardown = Task { await tools.finishRun() }
        for _ in 0..<5 { await Task.yield() }
        #expect(AppLocks.owner(of: 62) == "timed-out-batch")
        tools.batchEnds = nil
        await teardown.value
        #expect(AppLocks.owner(of: 62) == nil)
    }

    @Test func aTimedOutTypingStepKeepsItsAppsAsLongAsCuaDriverMayStillBeTypingIt() {
        let long = String(repeating: "a", count: 2_000)
        let click: JSONValue = .object(["tool": .string("click"), "args": .object([:])])
        #expect(NodeTools.actingBound("run_steps", ["steps": .array([click])]) == NodeTools.batchBound)
        let typed = NodeTools.actingBound("run_steps", ["steps": .array([click, .object(["tool": .string("type_text"), "args": .object(["text": .string(long)])])])])
        #expect(typed.map { $0 >= .seconds(60) + .milliseconds(2_000 * 38) } == true)
        let paced = NodeTools.actingBound("run_steps", ["steps": .array([.object(["type": .object(["text": .string(long), "delay_ms": .number(200)])])])])
        #expect(paced.map { $0 >= .seconds(160) } == true)
        #expect(NodeTools.actingBound("type_text", ["text": .string(long)]).map { $0 > .milliseconds(2_000 * 38) } == true)
        #expect(NodeTools.actingBound("click", [:]) == nil)
    }

    @Test func aStopFromTheBrainEndsAQueuedStepBeforeItStarts() async {
        let link = BrainLink(tools: NodeTools())
        link.runs["queued-stop"] = NodeTools(run: AgentRun(id: "queued-stop", label: "Packing list", slot: 1))
        #expect(await InputTurns.shared.take(live: { true }))
        let queued = Task { await link.dispatchCall("click", [:], run: "queued-stop", slot: 1, label: "Packing list") }
        while InputTurns.shared.waiting < 1 { await Task.yield() }
        link.handle(.object(["type": .string("run.stopped"), "id": .string("queued-stop")]))
        let result = await queued.value
        InputTurns.shared.end()
        #expect(!result.ok)
        #expect(result.error == "This request was stopped or ended.")
        #expect(link.runs["queued-stop"] == nil)
        let late = await link.dispatchCall("click", [:], run: "queued-stop", slot: 1, label: "Packing list") { _, _, _ in NodeResult(text: "ran") }
        #expect(!late.ok)
        await link.ending?.value
    }

    @Test func anotherRunsAppIsRefusedNamingTheRunThatHoldsIt() throws {
        let desk = NodeTools(run: AgentRun(id: "desk-app", label: "Desk", slot: 0))
        let table = NodeTools(run: AgentRun(id: "table-app", label: "Table", slot: 1))
        let pid = ProcessInfo.processInfo.processIdentifier
        try desk.claim(pid)
        let taken = #expect(throws: AppTaken.self) { try table.claim(pid) }
        #expect(taken?.run == "desk-app")
        let busy = NodeResult(ok: false, error: taken?.errorDescription, busy: (taken?.app ?? "", "desk-app")).json["busy"] as? [String: String]
        #expect(busy?["run"] == "desk-app")
        try NodeTools().claim(pid)
        AppLocks.release("desk-app")
        try table.claim(pid)
        AppLocks.release("table-app")
    }

    @Test func aRunMayUseOnlyElementTokensFromItsOwnWindowReads() {
        let run = NodeTools(run: AgentRun(id: "c", label: "Notes", slot: 0))
        #expect(run.foreignToken(["element_token": .string("s00000002:1")])?.ok == false)
        #expect(run.foreignToken(["window_id": .number(45)]) == nil)
        #expect(NodeTools().foreignToken(["element_token": .string("s00000002:1")]) == nil)
    }

    @Test func tokensFromARunStepsObserveReadAndTheNewestReadAreTheRunsOwn() throws {
        let run = NodeTools(run: AgentRun(id: "observe", label: "Notes", slot: 0))
        let batch: JSONValue = .object(["observation": .object(["state": .object(["snapshot_id": .string("s00000009")])])])
        #expect(run.foreignToken(["element_token": .string("s00000009:3")])?.ok == false)
        run.remember(try #require(NodeTools.windowRead("run_steps", batch)), pid: nil, window: nil)
        #expect(run.foreignToken(["element_token": .string("s00000009:3")]) == nil)
        for read in 0...5000 { run.remember(.object(["snapshot_id": .string("r\(read)")]), pid: nil, window: nil) }
        #expect(run.foreignToken(["element_token": .string("r5000:1")]) == nil)
    }

    @Test func aTokenWhoseElementHadNoFrameStillNamesItsReadsApp() throws {
        let desk = NodeTools(run: AgentRun(id: "desk-token", label: "Desk", slot: 0))
        let table = NodeTools(run: AgentRun(id: "table-token", label: "Table", slot: 1))
        let pid = ProcessInfo.processInfo.processIdentifier
        defer { AppLocks.release("desk-token") }
        try desk.claim(pid)
        let read: JSONValue = .object(["snapshot_id": .string("s00000031"), "elements": .array([.object(["element_token": .string("s00000031:2"), "title": .string("Send")])])])
        table.remember(read, pid: Int(pid), window: 7)
        #expect(table.foreignToken(["element_token": .string("s00000031:2")]) == nil)
        #expect(throws: AppTaken.self) { try table.claimTargets(["element_token": .string("s00000031:2")]) }
    }

    @Test func aBatchReachesNoOtherRunsAppThroughItsChecksObserveOrAWindowTitle() throws {
        let desk = NodeTools(run: AgentRun(id: "desk-batch", label: "Desk", slot: 0))
        let table = NodeTools(run: AgentRun(id: "table-batch", label: "Table", slot: 1))
        let pid = JSONValue.number(Double(ProcessInfo.processInfo.processIdentifier))
        try desk.claimTargets(["pid": pid])
        #expect(throws: AppTaken.self) { try table.claimTargets(["wait_for": .object(["pid": pid])]) }
        #expect(throws: AppTaken.self) { try table.claimTargets(["expect": .array([.object(["pid": pid])])]) }
        #expect(throws: AppTaken.self) { try table.claimTargets(["observe": .object(["pid": pid])]) }
        #expect(throws: WindowWithoutApp.self) { try table.claimTargets(["window": .string("Untitled")]) }
        #expect(throws: WindowWithoutApp.self) { try table.claimTargets(["wait_for": .object(["window": .string("Untitled")])]) }
        try NodeTools().claimTargets(["window": .string("Untitled"), "pid": pid])
        AppLocks.release("desk-batch")
        try table.claimTargets(["observe": .object(["pid": pid]), "window": .string("Untitled"), "pid": pid])
        AppLocks.release("table-batch")
    }

    private func currentButton(_ tools: NodeTools, pid: Int32, target: JSONValue) -> JSONValue {
        let token = JSONValue.string("s00000001:1")
        let row = JSONValue.object([
            "element_token": token, "role": .string("AXButton"), "label": .string("Details"),
            "frame": .object(["x": .number(10), "y": .number(20), "w": .number(50), "h": .number(20)])
        ])
        tools.remember(.object(["snapshot_id": .string("s00000001"), "elements": .array([row])]), pid: Int(pid), window: target["window_id"]?.integer)
        return .object(["target": target, "element_token": token])
    }

    @Test func aTypedWindowHonorsTheSameAppLockDirectlyAndInBothBatchForms() async throws {
        let desk = NodeTools(run: AgentRun(id: "desk-window", label: "Desk", slot: 0))
        let table = NodeTools(run: AgentRun(id: "table-window", label: "Table", slot: 1))
        defer { AppLocks.release("desk-window"); AppLocks.release("table-window") }
        let pid: Int32 = 1_500_000_011
        let flat: [String: JSONValue] = ["pid": .number(Double(pid)), "window_id": .number(456)]
        let target = JSONValue.object(flat.merging(["kind": .string("window")]) { $1 })
        let typed: [String: JSONValue] = ["target": target, "x": .number(10), "y": .number(20)]
        let button = currentButton(table, pid: pid, target: target)
        let scroll = JSONValue.object(typed.merging(["direction": .string("down")]) { $1 })
        let calls: [(String, [String: JSONValue])] = [
            ("click", typed),
            ("run_steps", ["steps": .array([.object(["tool": .string("click"), "args": button])])]),
            ("run_steps", ["steps": .array([.object(["click": button])])]),
            ("run_steps", ["steps": .array([.object(["tool": .string("scroll"), "args": scroll])])]),
            ("run_steps", ["steps": .array([.object(["scroll": scroll])])]),
        ]
        var sent: [JSONValue] = []
        func record(_ tool: String, _ args: [String: JSONValue]) -> NodeResult {
            sent.append(.object([tool: .object(args.filter { $0.key != "session" })]))
            return NodeResult()
        }
        try desk.claimTargets(flat)
        for (tool, args) in calls {
            await #expect(throws: AppTaken.self) { try await table.passthrough(tool, args, approval: nil, dispatch: record) }
        }
        #expect(sent.isEmpty)
        #expect(AppLocks.owner(of: pid) == "desk-window")
        AppLocks.release("desk-window")
        for (tool, args) in calls {
            let result = try await table.passthrough(tool, args, approval: nil, dispatch: record)
            #expect(result.ok)
            #expect(AppLocks.owner(of: pid) == "table-window")
            #expect(throws: AppTaken.self) { try desk.claimTargets(flat) }
            AppLocks.release("table-window")
        }
        #expect(sent == calls.map { .object([$0.0: .object($0.1)]) })
        for point: JSONValue in [.object(["tool": .string("click"), "args": .object(typed)]), .object(["click": .object(typed)])] {
            let result = try await table.passthrough("run_steps", ["steps": .array([point])], approval: nil, dispatch: record)
            #expect(!result.ok && result.resultCode == "batch_needs_target")
            #expect(AppLocks.owner(of: pid) == nil)
        }
        #expect(sent.count == calls.count)
    }

    @Test func aTypedWindowCannotMixIdentitiesOrBorrowAnotherAppsToken() async throws {
        let tools = NodeTools(run: AgentRun(id: "window-mismatch", label: "Desk", slot: 0))
        let peer = NodeTools(run: AgentRun(id: "window-peer", label: "Table", slot: 1))
        defer { AppLocks.release("window-mismatch"); AppLocks.release("window-peer") }
        let target: JSONValue = .object(["kind": .string("window"), "pid": .number(1_500_000_002), "window_id": .number(23)])
        tools.remember(.object(["snapshot_id": .string("other")]), pid: 1_500_000_003, window: 24)
        for args: [String: JSONValue] in [
            ["target": target, "element_token": .string("other:1")],
            ["target": target, "pid": .number(1_500_000_003), "x": .number(10), "y": .number(20)],
            ["target": .object(["kind": .string("window"), "pid": .number(Double(1 << 40)), "window_id": .number(23)])],
        ] {
            for (tool, request): (String, [String: JSONValue]) in [
                ("click", args),
                ("run_steps", ["steps": .array([.object(["tool": .string("click"), "args": .object(args)])])]),
                ("run_steps", ["steps": .array([.object(["click": .object(args)])])]),
            ] {
                let result = try await tools.passthrough(tool, request, approval: nil) { _, _ in
                    Issue.record("Dispatched a conflicting or invalid window")
                    return NodeResult()
                }
                #expect(!result.ok)
                #expect(result.resultCode != "batch_needs_target")
                #expect(throws: Never.self) { try peer.claim(1_500_000_002) }
                AppLocks.release("window-peer")
                AppLocks.release("window-mismatch")
            }
        }
    }

    @Test func aTypedWindowInARefusedBatchDoesNotReserveTheApp() async throws {
        let first = NodeTools(run: AgentRun(id: "window-first", label: "First", slot: 0))
        let second = NodeTools(run: AgentRun(id: "window-second", label: "Second", slot: 1))
        defer { AppLocks.release("window-first"); AppLocks.release("window-second") }
        let pid: Int32 = 1_500_000_012
        let flat: [String: JSONValue] = ["pid": .number(Double(pid)), "window_id": .number(456)]
        let target = JSONValue.object(flat.merging(["kind": .string("window")]) { $1 })
        let click = currentButton(first, pid: pid, target: target)
        for step: JSONValue in [.object(["tool": .string("click"), "args": click]), .object(["click": click])] {
            let previous: JSONValue = .object(["scroll": .object(flat.merging(["direction": .string("down")]) { $1 })])
            for request: [String: JSONValue] in [
                flat.merging(["steps": .array([step])]) { $1 },
                ["steps": .array([previous, step])],
                ["steps": .array([step]), "observe": .bool(true)],
                ["steps": .array([step]), "observe": .object([:])],
            ] {
                let result = try await first.passthrough("run_steps", request, approval: nil) { _, _ in
                    Issue.record("Left an incompatible window for the driver to reject")
                    return .failed("No action ran")
                }
                #expect(!result.ok)
                #expect(result.resultCode != "batch_needs_target")
                #expect(AppLocks.owner(of: pid) == nil)
                #expect(throws: Never.self) { try second.claimTargets(flat) }
                AppLocks.release("window-first")
                AppLocks.release("window-second")
            }
            let explicit: [String: JSONValue] = ["steps": .array([step]), "observe": .object(flat)]
            let allowed = try await first.passthrough("run_steps", explicit, approval: nil) { _, args in
                #expect(args["observe"] == .object(flat))
                return NodeResult()
            }
            #expect(allowed.ok)
            #expect(AppLocks.owner(of: pid) == "window-first")
            AppLocks.release("window-first")
        }
    }

    @Test func aTypedWindowDoesNotImplicitlyTargetBatchChecks() async throws {
        let first = NodeTools(run: AgentRun(id: "check-first", label: "First", slot: 0))
        let second = NodeTools(run: AgentRun(id: "check-second", label: "Second", slot: 1))
        defer { AppLocks.release("check-first"); AppLocks.release("check-second") }
        let pid: Int32 = 1_500_000_013
        let window: [String: JSONValue] = ["pid": .number(Double(pid)), "window_id": .number(456)]
        let target = JSONValue.object(window.merging(["kind": .string("window")]) { $1 })
        let point: [String: JSONValue] = ["x": .number(10), "y": .number(20)]
        let wheel = point.merging(["direction": .string("down")]) { $1 }
        let scroll = JSONValue.object(wheel.merging(["target": target]) { $1 })
        let flat = JSONValue.object(["scroll": .object(wheel.merging(window) { $1 })])
        let check: [String: JSONValue] = ["role": .string("button")]
        let addressed = JSONValue.object(check.merging(window) { $1 })
        let noWindow = JSONValue.object(["scroll": .object(wheel.merging(["window": .null]) { $1 })])
        for action: [String: JSONValue] in [["tool": .string("scroll"), "args": scroll], ["scroll": scroll]] {
            let step = JSONValue.object(action)
            let titleOnly = check.merging(["window": .string("Untitled")]) { $1 }
            let addressedTitle = JSONValue.object(titleOnly.merging(["pid": .number(Double(pid))]) { $1 })
            let titled = JSONValue.object(action.merging(["expect": .object(titleOnly)]) { $1 })
            func laterScroll(_ fields: [String: JSONValue]) -> JSONValue {
                let args = JSONValue.object(wheel.merging(fields) { $1 })
                return action["tool"] == nil ? .object(["scroll": args]) : .object(["tool": .string("scroll"), "args": args])
            }
            let laterTitle = laterScroll(["window": .string("Untitled")])
            let laterWithPID = laterScroll(["window": .string("Untitled"), "pid": .number(Double(pid))])
            for request: [String: JSONValue] in [
                ["steps": .array([titled])],
                ["steps": .array([step, laterTitle]), "observe": .bool(true)],
            ] {
                await #expect(throws: WindowWithoutApp.self) {
                    try await first.passthrough("run_steps", request, approval: nil) { _, _ in
                        Issue.record("Dispatched a title-only target")
                        return NodeResult()
                    }
                }
                #expect(AppLocks.owner(of: pid) == nil)
                let afterTitle = try? await second.passthrough("click", point.merging(window) { $1 }, approval: nil) { _, _ in
                    NodeResult(text: "Recorded")
                }
                #expect(afterTitle?.text == "Recorded")
                AppLocks.release("check-first")
                AppLocks.release("check-second")
            }
            for request: [String: JSONValue] in [
                ["steps": .array([.object(action.merging(["wait_for": .object(check)]) { $1 })])],
                ["steps": .array([.object(action.merging(["expect": .object(check)]) { $1 })])],
                ["steps": .array([step, .object(["wait_for": .object(check)])])],
                ["steps": .array([step, .object(["expect": .array([addressed, .object(check)])])])],
                ["steps": .array([step, noWindow]), "observe": .bool(true)],
                ["steps": .array([step]), "observe": .object(["pid": .number(Double(pid)), "window_id": .null])],
            ] {
                let result = try await first.passthrough("run_steps", request, approval: nil) { _, _ in
                    Issue.record("Dispatched a batch without an independent check window")
                    return NodeResult()
                }
                #expect(!result.ok)
                #expect(result.resultCode != "batch_needs_target")
                #expect(AppLocks.owner(of: pid) == nil)
                let next = try await second.passthrough("click", point.merging(window) { $1 }, approval: nil) { _, _ in
                    NodeResult(text: "Recorded")
                }
                #expect(next.text == "Recorded")
                #expect(AppLocks.owner(of: pid) == "check-second")
                AppLocks.release("check-first")
                AppLocks.release("check-second")
            }
            for request: [String: JSONValue] in [
                ["steps": .array([step, .object(["wait_for": addressed])])],
                ["steps": .array([.object(action.merging(["expect": addressed]) { $1 })])],
                ["steps": .array([.object(action.merging(["expect": addressedTitle]) { $1 })])],
                ["steps": .array([step, laterWithPID]), "observe": .bool(true)],
                ["steps": .array([step, .object(["expect": .array([addressed])])])],
                ["steps": .array([step, flat]), "observe": .bool(true)],
                ["steps": .array([step]), "observe": .bool(false)],
                ["steps": .array([flat, .object(["expect": .object(check)])]), "observe": .bool(true)],
            ] {
                let result = try await first.passthrough("run_steps", request, approval: nil) { _, args in
                    #expect(args["steps"] == request["steps"])
                    #expect(args["observe"] == request["observe"])
                    return NodeResult(text: "Recorded")
                }
                #expect(result.ok && result.text == "Recorded")
                #expect(AppLocks.owner(of: pid) == "check-first")
                AppLocks.release("check-first")
            }
        }
    }

    @Test func aWindowIdOrPidNoAppCanHaveClaimsNothing() throws {
        #expect(AppLocks.app(ofWindow: -1) == nil)
        #expect(AppLocks.app(ofWindow: 1 << 40) == nil)
        let run = NodeTools(run: AgentRun(id: "bad-ids", label: "Desk", slot: 0))
        try run.claimTargets(["window_id": .number(-1)])
        try run.claimTargets(["pid": .number(Double(1 << 40))])
        AppLocks.release("bad-ids")
    }
}
