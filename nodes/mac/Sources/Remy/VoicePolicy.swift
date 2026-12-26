import Foundation

/// "Listen for Hey Remy" on this Mac, on until he turns it off here. Off,
/// Remy doesn't open the microphone at all.
struct ListenForWake {
    static let key = "wake.enabled"
    var defaults = UserDefaults.standard

    var on: Bool {
        get { defaults.object(forKey: Self.key) as? Bool ?? true }
        nonmutating set { defaults.set(newValue, forKey: Self.key) }
    }
}

extension Voice {
    struct ArmLifetime {
        private(set) var generation = 0
        private(set) var armed = false

        mutating func start() { armed = true }
        mutating func stop() {
            armed = false
            generation += 1
        }
        func accepts(_ generation: Int) -> Bool { armed && self.generation == generation }
    }

    /// Starting the billed session early (KAR-396), off unless `voice.earlyLive` is set on this Mac. At the checker's
    /// early hit, about 0.7 s before its confirm; a Mac set to hear exact commands itself (voice.onMac) never starts
    /// there, even before its speech model is ready: its wake waits to see whether the request needs Live at all. On
    /// that Mac it starts instead at his pause, once the words it heard aren't a command it runs (KAR-506), held unheard
    /// until the Mac hands the request over (`PauseHold`). Both share one cap of 20 early starts an hour, and an early
    /// session nobody used closes within 2 s.
    struct EarlyLive {
        static let key = "voice.earlyLive"
        static let perHour = 20
        static let unconfirmedFor: TimeInterval = 2
        private(set) var starts: [TimeInterval] = []

        static func on(_ defaults: UserDefaults = .standard) -> Bool { defaults.bool(forKey: key) }

        /// At the wake checker's early hit.
        mutating func allow(at now: TimeInterval, _ defaults: UserDefaults = .standard) -> Bool {
            guard !defaults.bool(forKey: StreamingMacTranscript.flag) else { return false }
            return take(at: now, defaults)
        }

        /// At the Mac's pause, on words it won't run itself.
        mutating func allowAtPause(at now: TimeInterval, _ defaults: UserDefaults = .standard) -> Bool {
            take(at: now, defaults)
        }

        private mutating func take(at now: TimeInterval, _ defaults: UserDefaults) -> Bool {
            guard Self.on(defaults) else { return false }
            starts.removeAll { now - $0 >= 3600 }
            guard starts.count < Self.perHour else { return false }
            starts.append(now)
            return true
        }
    }

    /// A session started at the Mac's pause (`EarlyLive.allowAtPause`): until the Mac hands the request over, the relay
    /// sends it nothing, so Live can't act on a command the Mac runs itself; unused past `EarlyLive.unconfirmedFor`, it closes.
    struct PauseHold {
        private(set) var since: TimeInterval?
        var holding: Bool { since != nil }

        mutating func hold(at now: TimeInterval) { since = now }
        /// The Mac handed the request to Live, took it itself, or the turn ended.
        mutating func release() { since = nil }
        func expired(at now: TimeInterval) -> Bool { since.map { now - $0 >= EarlyLive.unconfirmedFor } ?? false }
        /// Whether a session that just connected may start hearing the relay.
        func mayListen(awaitingConfirm: Bool, gated: Bool) -> Bool { !awaitingConfirm && !gated && !holding }
    }

    /// Whether a talk-button conversation has a microphone that delivers nothing: no buffers, or only exact zeros since it
    /// opened. A Bluetooth headset can take a few seconds to start, so it gets longer than Standby allows.
    static func deaf(_ mic: MicHealth, armedAt: TimeInterval, now: TimeInterval) -> Bool {
        now - mic.heardAt > 5 || (mic.signalAt <= armedAt && now - armedAt > 8)
    }

    /// `working`: a request this conversation sent is still with the brain, which has its own connection,
    /// so its answer still arrives and the voice dropping is no reason to show an error or ask again. The talk button's
    /// microphone closes either way, so there the drop is always said.
    static func stateAfterLiveClosed(_ reason: LiveCloseReason, listening: Bool, working: Bool = false, wakes: Bool = true) -> RemyState {
        guard reason == .connectionLost, listening else { return .idle }
        return working && wakes ? .thinking : .error("Remy's voice dropped. \(wakes ? "Say “Hey Remy”" : "Press the microphone") to pick it back up.")
    }

    /// Where a briefing goes: its items, said on this Mac with Live asleep, or, while another request's spoken answer is still
    /// to come or he is mid-request on the Mac, only the reply's pointer to Home, which Live says after that answer. The items
    /// never reach Live (docs/node-protocol.md).
    enum Briefing: Equatable {
        case local(String)
        case live(String)

        init(items: String, pointer: String, busy: Bool) {
            self = busy ? .live(pointer) : .local(items)
        }
    }

    /// Whether Live was speaking during any of the words, on the transcript clock.
    static func overlaps(_ fragments: [LiveTranscriptDelta], _ speech: [Range<Int>]) -> Bool {
        fragments.contains { fragment in speech.contains { $0.overlaps(fragment.startMs..<max(fragment.endMs, fragment.startMs + 1)) } }
    }

    /// Said to someone else in the room: Live closes at once.
    private static let dismissals = ["not talking to you", "wasn't talking to you", "talking to someone else"]

    /// Whole words only, so "not talking to your sister" isn't a dismissal.
    static func dismisses(_ said: String) -> Bool {
        let words = said.lowercased().replacingOccurrences(of: "\u{2019}", with: "'")
            .components(separatedBy: CharacterSet.letters.union(CharacterSet(charactersIn: "'")).inverted)
            .filter { !$0.isEmpty }
        let spaced = " " + words.joined(separator: " ") + " "
        return dismissals.contains { spaced.contains(" \($0) ") }
    }

    static let instructions = """
        You are \(name), a calm, friendly voice for a personal agent that runs the person's Mac. Talk like a person: short, warm, natural. One short sentence at a time.
        The person wakes you by saying "Hey \(name)", usually with the request in the same breath.

        Delegation policy:
        Backend tools:
        - Mac: open apps and web pages, search the web, play exact songs on Spotify, control playback, write notes, add calendar events, type into any app, read and describe what is on the screen, change settings like dark mode, and do multi-step work across apps.

        Delegate to the backend when:
        - The person asks the Mac to do anything, asks about what's on their screen, corrects what was just done ("no, not that one", "the other one"), or says stop or cancel.
        - The person answers a question the backend asked (like "yes, send it"). Delegate their answer.
        - The person asks for current or changing information: weather or forecasts ("What's the weather tomorrow?"), nearby places, time in any location, news, scores, hours, prices, or anything that needs a live lookup. Always delegate these, even if you think you know the answer. For "here" or "near me", delegate the question as asked; the backend can use the device's approximate location. Don't ask for a city or give an estimate yourself.

        Do not delegate when:
        - It's plain conversation or a stable fact you know. Answer it yourself.
        - The person is complaining or chatting; respond kindly, and delegate only if they ask for something to be done.

        When you delegate, say at most two or three words first, like "On it." Then wait. Never say something is done before the backend's result arrives, and never guess the result.
        When the backend's result arrives, say it in your own words, briefly. Keep any "according to" it gives, naming the same site: that's where a fact came from. Never add a source it didn't give. If it asks a question, ask it.

        Interruption policy: stop speaking as soon as the person talks.
        """
}
