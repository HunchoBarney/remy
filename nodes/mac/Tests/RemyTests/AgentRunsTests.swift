import Foundation
import Testing
@testable import Remy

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

    @Test func aWindowBelongsToOneRunUntilThatRunEnds() {
        WindowLocks.release("desk")
        WindowLocks.release("table")
        #expect(WindowLocks.claim(41, for: "desk"))
        #expect(WindowLocks.claim(41, for: "desk"))
        #expect(!WindowLocks.claim(41, for: "table"))
        #expect(WindowLocks.claim(42, for: "table"))
        WindowLocks.release("desk")
        #expect(WindowLocks.owner(of: 41) == nil)
        #expect(WindowLocks.claim(41, for: "table"))
        WindowLocks.release("table")
        #expect(WindowLocks.owner(of: 42) == nil)
    }

    private func status(of run: String, slot: Int) -> JSONValue {
        .object(["type": .string("status"), "id": .string(run), "state": .string("thinking"), "label": .string("Desk"), "slot": .number(Double(slot))])
    }

    @Test func aRunReplacedOnItsSlotFreesItsWindowsForTheRunThatTookIt() async throws {
        let link = BrainLink(tools: NodeTools())
        let old = NodeTools(run: AgentRun(id: "replaced", label: "Desk", slot: 2))
        link.runs["replaced"] = old
        try old.claim(51)
        link.handle(status(of: "redirect", slot: 2))
        #expect(link.runs["replaced"] == nil)
        await link.ending?.value
        #expect(WindowLocks.owner(of: 51) == nil)

        link.runs["redirect"] = NodeTools(run: AgentRun(id: "redirect", label: "Desk", slot: 2))
        link.handle(status(of: "replaced", slot: 2))
        #expect(link.runs["redirect"] != nil)
    }

    @Test func aRunThatCarriesOnAnEndedRunsLabelAndSlotGetsItsOwnSessionInTheSameColour() {
        let first = AgentRun(id: "ask", label: "Desk", slot: 3)
        let yes = AgentRun(id: "yes", label: "Desk", slot: 3, taken: [first.session])
        #expect(yes.session != first.session)
        #expect(AgentRun.paletteIndex(yes.session) == AgentRun.order[3])
        #expect(first.session == "Desk-7")
        #expect(yes.session == "Desk-16")
    }

    @Test func aCallStillInFlightWhenItsRunEndsClaimsNoWindow() async throws {
        let tools = NodeTools(run: AgentRun(id: "ended", label: "Inbox", slot: 1))
        await tools.finishRun()
        try tools.claim(52)
        #expect(WindowLocks.owner(of: 52) == nil)
        await #expect(throws: RunEnded.self) { try await tools.cua() }
    }
}
