import Foundation
import Testing
@testable import Remy

@MainActor
struct VoiceReadinessTests {
    @Test func talkDoesNotReportSuccessWhenVoiceIsDisarmed() {
        let voice = Voice(broker: HostedLiveSessions(
            baseURL: URL(string: "https://example.invalid")!,
            installToken: {
                Issue.record("A disarmed voice request tried to contact the broker.")
                throw CancellationError()
            }
        ))
        voice.onState = { _ in Issue.record("A disarmed voice request changed state.") }

        #expect(!voice.armed)
        #expect(!voice.listenNow())
    }

    @Test func earlyLiveIsOnUnlessTurnedOffAndStartsAtMostTwentyAnHour() {
        let defaults = UserDefaults(suiteName: "remy.earlyLive.\(UUID().uuidString)")!
        var early = Voice.EarlyLive()
        let hour = (0..<Voice.EarlyLive.perHour).map { early.allow(at: Double($0) * 60, defaults) }
        #expect(hour.allSatisfy { $0 }, "early start is on with nothing set")
        let capped = early.allow(at: 1_200, defaults)
        #expect(!capped)
        let nextHour = early.allow(at: 3_600, defaults)
        #expect(nextHour)
        #expect(Voice.EarlyLive.unconfirmedFor <= 2)

        defaults.set(false, forKey: Voice.EarlyLive.key)
        var off = Voice.EarlyLive()
        let started = off.allow(at: 0, defaults)
        #expect(!started)
        #expect(off.starts.isEmpty)
    }

    /// A restart that fails leaves Listen on and tries again, sooner first, never more than every 30 s.
    @Test func failedRestartsRetryWithBackoff() {
        #expect((1...7).map { Voice.retryDelay(afterFailures: $0) } == [2, 4, 8, 16, 30, 30, 30])
    }

    @Test func earlyLiveNeverStartsOnAMacSetToHearCommandsItself() {
        let defaults = UserDefaults(suiteName: "remy.earlyLive.onMac.\(UUID().uuidString)")!
        defaults.set(true, forKey: Voice.EarlyLive.key)
        defaults.set(true, forKey: StreamingMacTranscript.flag)
        var early = Voice.EarlyLive()
        let started = early.allow(at: 0, defaults)
        #expect(!started)
        #expect(early.starts.isEmpty)
    }

    @Test func priorSessionCannotRestartTheMicAfterDisarmAndRearm() {
        var lifetime = Voice.ArmLifetime()
        lifetime.start()
        let oldSession = lifetime.generation
        #expect(lifetime.accepts(oldSession))

        lifetime.stop()
        #expect(!lifetime.accepts(oldSession))

        lifetime.start()
        #expect(!lifetime.accepts(oldSession))
        #expect(lifetime.accepts(lifetime.generation))
    }

    @Test(.timeLimit(.minutes(1)))
    func wakeEngineReportsAnAsynchronousStartupFailure() async throws {
        let detector = VoskWakeWordDetector(available: { true }, makeSpotter: { _ in throw VoiceError("fixture failure") })
        let reason = try await withCheckedThrowingContinuation { (reply: CheckedContinuation<String, Error>) in
            do {
                try detector.start(name: "Remy", onFailure: { reply.resume(returning: $0) }) { _ in
                    Issue.record("A failed wake detector produced a wake event.")
                }
            } catch {
                reply.resume(throwing: error)
            }
        }

        #expect(reason.contains("couldn't load the wake-word engine"))
        #expect(detector.isListening)
        #expect(!detector.isReady, "a failed load must not read as a working engine")
    }

    @Test func anOlderPlannerFetchCannotPublishAfterAccessChanges() async {
        var stamp = HomeLink.PlannerStamp(revision: 0, calendar: true, reminders: true)
        let stale = await HomeLink.currentPlannerSnapshot(stamp: { stamp }) {
            stamp = .init(revision: 1, calendar: false, reminders: false)
            return ["old result"]
        }
        let fresh = await HomeLink.currentPlannerSnapshot(stamp: { stamp }) { [String]() }

        #expect(stale == nil)
        #expect(fresh == [])
    }
}
