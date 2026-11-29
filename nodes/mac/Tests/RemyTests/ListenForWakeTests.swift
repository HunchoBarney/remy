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
        relay.beginInput(at: 8)
        speech.withUnsafeBufferPointer { relay.write($0, endingAt: 10) }
        relay.forget()
        relay.capture(since: 9)
        #expect(relay.captured(from: 0).isEmpty)
    }

    @Test func lateMicrophoneBuffersCannotRefillTheRingAfterStopping() {
        let relay = LiveInputRelay(sampleRate: 1000, lead: 0, ringSeconds: 4)
        let old = [Float](repeating: 0.5, count: 1000)
        let fresh = [Float](repeating: 0.25, count: 1000)
        relay.beginInput(at: 8)
        relay.forget()
        old.withUnsafeBufferPointer { relay.write($0, endingAt: 10) }
        relay.capture(since: 9)
        #expect(relay.captured(from: 0).isEmpty)

        relay.beginInput(at: 12)
        old.withUnsafeBufferPointer { relay.write($0, endingAt: 12.5) }
        fresh.withUnsafeBufferPointer { relay.write($0, endingAt: 14) }
        relay.capture(since: 12)
        #expect(relay.captured(from: 0) == fresh)
    }

    @MainActor @Test func onlyExplicitBooleansCanChangeWakeSettings() throws {
        let input = Data("[true,false,1,0,\"true\",null]".utf8)
        let values = try #require(try JSONSerialization.jsonObject(with: input) as? [Any])
        #expect(HomeLink.wakeSetting(values[0]) == true)
        #expect(HomeLink.wakeSetting(values[1]) == false)
        for value in values.dropFirst(2) {
            #expect(HomeLink.wakeSetting(value) == nil)
        }
        #expect(HomeLink.wakeSetting(nil) == nil)
    }
}
