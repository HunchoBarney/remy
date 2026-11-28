import Testing
@testable import Remy

@MainActor
struct HomeLinkTests {
    private func home() -> HomeLink { HomeLink(brain: BrainLink(tools: NodeTools(consent: LocalConsent()))) }

    private func turns(_ home: HomeLink, who: String, text: String) -> Int {
        home.made.filter { ($0["turn"] as? [String: Any]).map { $0["who"] as? String == who && $0["text"] as? String == text } == true }.count
    }

    @Test func remembersTheCurrentSocketFeaturesWhileHomeIsClosed() {
        let home = home()
        home.fromBrain(.object(["type": .string("features"), "types": .array([.string("usage.get"), .string("billing.test")])]))
        home.fromBrain(.object(["type": .string("ready")]))
        #expect(home.features == ["usage.get", "billing.test"])
        home.connected(false)
        #expect(home.features == nil)
    }

    @Test func aCommandThatWorkedOnTheMacShowsOnce() {
        let home = home()
        home.ranOnMac(id: "mac-1", text: "Open Messages", reply: "Messages is in front.", ok: true)
        #expect(turns(home, who: "you", text: "Open Messages") == 1)
        #expect(turns(home, who: "remy", text: "Messages is in front.") == 1)
    }

    /// It failed on the Mac, so Live took the same breath and delegated it: Home shows it once, from Live's turn.
    @Test func aCommandThatFailedOnTheMacShowsOnceFromLive() {
        let home = home()
        home.ranOnMac(id: "mac-2", text: "Open Messages", reply: "That didn't work: There's no app called Messages on this Mac.", ok: false)
        #expect(home.made.isEmpty)
        home.requested(id: "d1", text: "Open Messages")
        home.replied(id: "d1", text: "I couldn't find Messages.", state: "error")
        #expect(turns(home, who: "you", text: "Open Messages") == 1)
        #expect(turns(home, who: "remy", text: "That didn't work: There's no app called Messages on this Mac.") == 0)
    }
}
