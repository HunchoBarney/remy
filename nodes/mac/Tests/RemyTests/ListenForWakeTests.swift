import AVFoundation
import Foundation
import Testing
@testable import Remy

struct ListenForWakeTests {
    /// A false "hey <word>" makes the checker wait a second. "Hey Remy" said
    /// as that second ends used to fall in it: the listener wasn't fed while
    /// the checker waited, so only "Remy" was left after it (KAR-505).
    @Test func aWakeSaidAsAFalseHitIsCheckedIsStillHeard() {
        let spotter = Script.spotter()
        let audio = Script.silence(1.0) + Script.say("hey", 0.2) + Script.say("bob", 0.3) + Script.silence(0.5)
            + Script.say("hey", 0.25) + Script.silence(0.05) + Script.say("remy", 0.3) + Script.silence(1.5)
        let events = Script.feed(audio, to: spotter)
        #expect(events.map { $0.at } == [2.3, 2.7, 3.4])
        #expect(events.prefix(2).map { $0.event } == [.unconfirmed(heardNothing: false), .hit])
        guard case .confirmed(let before)? = events.last?.event else {
            Issue.record("The wake after the false hit was missed: \(events)")
            return
        }
        #expect(abs(before - 0.8) < 0.001, "the phrase ended with \"Remy\", 0.8 s before the confirm")
    }

    /// The microphone restarts under the same recognizers: a phrase cut by
    /// the restart's gap still wakes, with no new start of the wake engine.
    @MainActor @Test(.timeLimit(.minutes(1)))
    func aWakeSaidAcrossAMicrophoneRestartIsHeard() async throws {
        let detector = VoskWakeWordDetector(available: { true }, makeSpotter: { _ in Script.spotter() })
        let heard = Heard()
        try detector.start(name: "Remy", onFailure: { Issue.record("The fixture spotter failed: \($0)") }) { heard.events.append($0) }
        let format = try #require(AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: WakePhraseSpotter.sampleRate, channels: 1, interleaved: true))
        var clock = 100.0
        func play(_ samples: [Int16]) throws {
            for start in stride(from: 0, to: samples.count, by: Script.chunk) {
                let chunk = Array(samples[start..<min(start + Script.chunk, samples.count)])
                let buffer = try #require(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(chunk.count)))
                buffer.frameLength = AVAudioFrameCount(chunk.count)
                chunk.withUnsafeBufferPointer { buffer.int16ChannelData![0].update(from: $0.baseAddress!, count: chunk.count) }
                detector.hear(buffer, at: AVAudioTime(hostTime: AVAudioTime.hostTime(forSeconds: clock)))
                clock += Double(chunk.count) / WakePhraseSpotter.sampleRate
            }
        }
        try play(Script.silence(1.0) + Script.say("hey", 0.3))
        clock += 0.4
        try play(Script.say("remy", 0.3) + Script.silence(1.5))
        for _ in 0..<2_000 where !heard.confirmed {
            try await Task.sleep(for: .milliseconds(5))
        }
        #expect(detector.isReady)
        #expect(heard.events.first == .hit)
        #expect(heard.confirmed, "heard: \(heard.events)")
        detector.stop()
        #expect(!detector.isListening)
        #expect(!detector.isReady)
    }

    /// Stopping and starting again still forgets what was heard before.
    @Test func aResetSpotterForgetsHalfAPhrase() {
        let spotter = Script.spotter()
        #expect(Script.feed(Script.silence(0.5) + Script.say("hey", 0.3), to: spotter).isEmpty)
        spotter.reset()
        #expect(Script.feed(Script.say("remy", 0.3) + Script.silence(1.5), to: spotter).isEmpty)
    }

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

@MainActor private final class Heard {
    var events: [WakeEvent] = []
    var confirmed: Bool { events.contains { if case .confirmed = $0 { true } else { false } } }
}

/// Scripted recognizers over scripted audio: a word is a run of one sample
/// value, so a test says exactly what each pass hears and when.
private enum Script {
    static let chunk = 1_600
    static let vocabulary = ["hey", "remy", "bob"]

    static func spotter() -> WakePhraseSpotter {
        WakePhraseSpotter(phrase: ["hey", "remy"], listener: Listener(), checker: Checker())
    }

    static func say(_ word: String, _ seconds: Double) -> [Int16] {
        [Int16](repeating: Int16((vocabulary.firstIndex(of: word)! + 1) * 1_000), count: Int(seconds * WakePhraseSpotter.sampleRate))
    }

    static func silence(_ seconds: Double) -> [Int16] { [Int16](repeating: 0, count: Int(seconds * WakePhraseSpotter.sampleRate)) }

    static func word(_ sample: Int16) -> String? {
        let index = Int((Double(sample) / 1_000).rounded()) - 1
        return vocabulary.indices.contains(index) ? vocabulary[index] : nil
    }

    /// Events, each with the seconds of audio fed when it came.
    static func feed(_ samples: [Int16], to spotter: WakePhraseSpotter) -> [(event: WakeEvent, at: Double)] {
        stride(from: 0, to: samples.count, by: chunk).compactMap { start in
            let end = min(start + chunk, samples.count)
            return spotter.accept(Array(samples[start..<end])).map { ($0, Double(end) / WakePhraseSpotter.sampleRate) }
        }
    }

    /// Like Vosk's listener, which knows only the wake phrase: any "hey <word>" reads as it.
    final class Listener: WakeRecognizer {
        private var heard: [String] = []
        private var last: Int16 = 0

        func hear(_ samples: [Int16]) -> String {
            for sample in samples {
                if sample != last, let word = Script.word(sample) { heard.append(word) }
                last = sample
            }
            guard let hey = heard.firstIndex(of: "hey"), hey + 1 < heard.count else { return "" }
            return "hey remy"
        }

        func words(in samples: [Int16]) -> [Vosk.Recognizer.Word] { [] }

        func restart() {
            heard = []
            last = 0
        }
    }

    /// Hears every word in the clip, sure of each, ending where its run ends.
    final class Checker: WakeRecognizer {
        func hear(_ samples: [Int16]) -> String { "" }

        func words(in samples: [Int16]) -> [Vosk.Recognizer.Word] {
            var heard: [Vosk.Recognizer.Word] = []
            for (index, sample) in samples.enumerated() {
                let next = index + 1 < samples.count ? samples[index + 1] : 0
                if next != sample, let word = Script.word(sample) {
                    heard.append(Vosk.Recognizer.Word(word: word, conf: 0.9, end: Double(index + 1) / WakePhraseSpotter.sampleRate))
                }
            }
            return heard
        }

        func restart() {}
    }
}
