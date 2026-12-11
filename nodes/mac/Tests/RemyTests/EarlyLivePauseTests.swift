import Foundation
import Testing
@testable import Remy

/// KAR-506: Live starts connecting at the Mac's pause on words the Mac won't run, held unheard until the Mac decides.
struct EarlyLivePauseTests {
    private func defaults(early: Bool, onMac: Bool) -> (UserDefaults, String) {
        let suite = "remy.earlyLive.pause.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        if early { defaults.set(true, forKey: Voice.EarlyLive.key) }
        if onMac { defaults.set(true, forKey: StreamingMacTranscript.flag) }
        return (defaults, suite)
    }

    /// Off by default: neither path starts early or takes a slot, as before.
    @Test func offByDefaultNothingStartsEarly() {
        let (defaults, suite) = defaults(early: false, onMac: true)
        defer { defaults.removePersistentDomain(forName: suite) }
        var early = Voice.EarlyLive()
        #expect(!Voice.EarlyLive.on(defaults))
        let atPause = early.allowAtPause(at: 0, defaults)
        let atWake = early.allow(at: 0, defaults)
        #expect(!atPause)
        #expect(!atWake)
        #expect(early.starts.isEmpty)
    }

    /// The pause start exists only on a Mac that hears commands itself, where the wake-hit start stays off (#299).
    @Test func thePauseStartsOnAMacThatHearsCommandsWhereTheWakeHitDoesNot() {
        let (defaults, suite) = defaults(early: true, onMac: true)
        defer { defaults.removePersistentDomain(forName: suite) }
        var early = Voice.EarlyLive()
        let atWake = early.allow(at: 0, defaults)
        #expect(!atWake)
        let atPause = early.allowAtPause(at: 1, defaults)
        #expect(atPause)
        #expect(early.starts == [1])
    }

    /// One cap of 20 early starts an hour across both paths, not 20 each.
    @Test func bothPathsShareOneHourlyCap() {
        let (defaults, suite) = defaults(early: true, onMac: false)
        defer { defaults.removePersistentDomain(forName: suite) }
        var early = Voice.EarlyLive()
        let half = Voice.EarlyLive.perHour / 2
        let wakes = (0..<half).map { early.allow(at: Double($0) * 60, defaults) }
        let pauses = (half..<Voice.EarlyLive.perHour).map { early.allowAtPause(at: Double($0) * 60, defaults) }
        #expect(wakes.allSatisfy { $0 } && pauses.allSatisfy { $0 })
        let pauseOver = early.allowAtPause(at: 1_300, defaults)
        let wakeOver = early.allow(at: 1_300, defaults)
        #expect(!pauseOver)
        #expect(!wakeOver)
        let nextHour = early.allowAtPause(at: 3_600, defaults)
        #expect(nextHour)
    }

    /// Held, the session hears nothing when it connects; only the Mac handing the request over lets it listen.
    @Test func aHeldSessionHearsNothingUntilTheMacHandsTheRequestOver() {
        var hold = Voice.PauseHold()
        #expect(hold.mayListen(awaitingConfirm: false, gated: false))
        hold.hold(at: 50)
        #expect(hold.holding)
        #expect(!hold.mayListen(awaitingConfirm: false, gated: false))
        hold.release()
        #expect(hold.mayListen(awaitingConfirm: false, gated: false))
        #expect(!hold.mayListen(awaitingConfirm: true, gated: false))
        #expect(!hold.mayListen(awaitingConfirm: false, gated: true))
    }

    /// Unused, a held session closes within 2 s; once released into Live it never expires on this timer.
    @Test func anUnusedHeldSessionExpiresWithinTwoSeconds() {
        #expect(Voice.EarlyLive.unconfirmedFor <= 2)
        var hold = Voice.PauseHold()
        #expect(!hold.expired(at: 1_000))
        hold.hold(at: 50)
        #expect(!hold.expired(at: 51.9))
        #expect(hold.expired(at: 50 + Voice.EarlyLive.unconfirmedFor))
        hold.release()
        #expect(!hold.expired(at: 100))
    }
}
