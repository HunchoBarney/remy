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

    @Test func eachRunsSessionLandsOnItsSlotsColourAndReadsAsItsLabel() {
        for label in ["Standing desk", "Table", "Inbox", "Flights", "Electric bikes", "Re-order.v2", "", "A"] {
            for slot in 0..<8 {
                let run = AgentRun(id: "r", label: label, slot: slot)
                #expect(AgentRun.paletteIndex(run.session) == AgentRun.order[slot], "\(label) slot \(slot)")
                #expect(run.session.trimmingCharacters(in: .whitespaces) == (label.isEmpty ? "Agent" : label.map { "-_.".contains($0) ? " " : $0 }.reduce("") { $0 + String($1) }))
            }
        }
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
}
