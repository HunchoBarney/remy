import Foundation
import Testing
@testable import Remy

struct ListenForWakeTests {
    @Test func onUntilTurnedOffOnThisMac() {
        let defaults = UserDefaults(suiteName: "remy.wake.tests.\(UUID().uuidString)")!
        let wake = ListenForWake(defaults: defaults)
        #expect(wake.on)
        wake.on = false
        #expect(!ListenForWake(defaults: defaults).on)
        wake.on = true
        #expect(ListenForWake(defaults: defaults).on)
    }

    /// Turning listening off and on again must not hand Live what was heard before it went off.
    @Test func aStoppedMicrophoneLeavesNothingForTheNextWake() {
        let relay = LiveInputRelay(sampleRate: 1000, lead: 0, ringSeconds: 4)
        let speech = [Float](repeating: 0.5, count: 2000)
        speech.withUnsafeBufferPointer { relay.write($0, endingAt: 10) }
        relay.forget()
        relay.capture(since: 9)
        #expect(relay.captured(from: 0).isEmpty)
    }
}
