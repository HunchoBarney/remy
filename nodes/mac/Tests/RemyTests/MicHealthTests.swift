import AVFoundation
import Testing
@testable import Remy

struct MicHealthTests {
    @Test func zeroBuffersThatKeepArrivingReadAsDigitalSilence() {
        var health = MicHealth(now: 0)
        for second in stride(from: 0.1, through: 4.0, by: 0.1) { health.heard(silent: true, at: second) }
        #expect(health.problem(at: 4.0) == nil)
        health.heard(silent: true, at: 4.2)
        #expect(health.problem(at: 4.2) == .digitalSilence)
        health.heard(silent: false, at: 4.3)
        #expect(health.problem(at: 4.3) == nil)
    }

    @Test func missingBuffersStillReadAsNoInput() {
        var health = MicHealth(now: 0)
        health.heard(silent: false, at: 1)
        #expect(health.problem(at: 3.9) == nil)
        #expect(health.problem(at: 4.1) == .noInput)
    }

    @Test func aMutedInputStopsBeingRestartedAfterThreeTries() {
        var health = MicHealth(now: 0)
        var now = 0.0
        for _ in 0..<MicHealth.silentRestarts {
            now += 5
            health.heard(silent: true, at: now)
            #expect(health.problem(at: now) == .digitalSilence)
            health.recovered(.digitalSilence, at: now)
        }
        now += 5
        health.heard(silent: true, at: now)
        #expect(health.problem(at: now) == nil)
        health.heard(silent: false, at: now + 0.1)
        health.heard(silent: true, at: now + 5)
        #expect(health.problem(at: now + 5) == .digitalSilence)
    }

    @Test func onlyExactZerosAreSilent() throws {
        let format = try #require(AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 1))
        let buffer = try #require(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 480))
        buffer.frameLength = 480
        let samples = try #require(buffer.floatChannelData?[0])
        for index in 0..<480 { samples[index] = 0 }
        #expect(MicHealth.silent(buffer))
        samples[479] = -1e-7
        #expect(!MicHealth.silent(buffer))
    }

    @Test func transportCodesReadAsTheirFourCharacters() {
        #expect(AudioRoute.fourCharacters(0x626C_7565) == "blue")
        #expect(AudioRoute.fourCharacters(0x626C_746E) == "bltn")
    }
}
