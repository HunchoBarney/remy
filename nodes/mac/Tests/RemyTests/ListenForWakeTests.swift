import Foundation
import Testing
@testable import Remy

struct ListenForWakeTests {
    @Test func checkerClipCountsGapsAndUnderrunsOnlyInsideTheWindow() {
        var clip = WakeClipDiagnostics()
        clip.record(frames: 160, retaining: 320, inputStart: 1, inputEnd: 1.01, underrun: false)
        clip.record(frames: 0, retaining: 320, inputStart: 1.02, inputEnd: 1.03, underrun: true)
        clip.record(frames: 0, retaining: 320, inputStart: 1.03, inputEnd: 1.04, underrun: true)
        clip.record(frames: 160, retaining: 320, inputStart: 1.041, inputEnd: 1.051, underrun: false)
        #expect(clip.gaps == 1)
        #expect(clip.underruns == 2)
        clip.record(frames: 321, retaining: 320, inputStart: 1.051, inputEnd: 1.071, underrun: false)
        #expect(clip.gaps == 0)
        #expect(clip.underruns == 0)
    }

    @Test func checkerClipLevelsMeasureTheCapturedPCM() {
        let silence = WakeClipDiagnostics.levels(in: [0, 0])
        #expect(silence.peakDBFS == -120)
        #expect(silence.rmsDBFS == -120)
        let pulse = WakeClipDiagnostics.levels(in: [.min, 0])
        #expect(pulse.peakDBFS == 0)
        #expect(pulse.rmsDBFS == -3)
    }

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
