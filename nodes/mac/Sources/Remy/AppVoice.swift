import AVFoundation
import Foundation
import os

/// What `AppVoice` needs of `Voice`, so tests can talk without a microphone.
@MainActor
protocol TalkEngine: AnyObject {
    var wakes: Bool { get set }
    var instructions: String { get set }
    var inApp: Bool { get set }
    var armed: Bool { get }
    /// The wake word would be heard now, and a call each time that starts.
    var hearsWake: Bool { get }
    var onHearsWake: (() -> Void)? { get set }
    var onRequest: ((_ id: String, _ text: String, _ aside: String, _ trust: SpeechTrust) -> Void)? { get set }
    var onState: ((RemyState) -> Void)? { get set }
    var onHeard: ((_ delta: LiveTranscriptDelta, _ taken: Bool) -> Void)? { get set }
    var onSpoke: ((LiveTranscriptDelta) -> Void)? { get set }
    var onDelegated: (() -> Void)? { get set }
    func arm(allowSpeechAuthorization: Bool) throws
    func listenNow() -> Bool
    func disarm()
    func hush()
    func reply(to id: String, text: String, quiet: Bool, brain: [BrainCallTiming])
    func timeSent(_ id: String)
    func timeBrain(_ id: String, _ marks: BrainMarks)
}

extension Voice: TalkEngine {}

/// Talking in Remy's window, without hands-free or Mac control (docs/node-protocol.md, "Talking in the app"). A press
/// opens the microphone and a Live conversation; what he asks goes to the brain as a spoken request in the same chat,
/// and Live says the answer. The microphone closes when he presses again or goes quiet. It opens by itself only while
/// "Listen for Hey Remy" is on, which is his to turn on: then the wake word is heard on this Mac, and starts the same talk.
@MainActor
final class AppVoice {
    /// The brain runs spoken requests from an app-only Mac only where both sides name this.
    nonisolated static let capability = "app-only.voice.v1"
    /// `defaults write com.karanvirkang.remy voice.app -bool false` takes the button away at the next connection.
    nonisolated static let key = "voice.app"
    /// Its own switch, off until he turns it on here: `wake.enabled` was on by default in the versions that ran the Mac.
    nonisolated static let wakeKey = "voice.app.wake"
    private static let log = Logger(subsystem: "com.karanvirkang.remy", category: "voice")
    static let tapToApprove = "You can approve it on the card in Remy."
    static let allowMicrophone = "Allow Remy to use the microphone in System Settings → Privacy & Security → Microphone, then try again."

    nonisolated static func offered(_ defaults: UserDefaults = .standard) -> Bool { defaults.object(forKey: key) as? Bool ?? true }

    enum Phase: String { case standby, listening, thinking, speaking }

    /// What the window shows. Any phase but standby means the microphone is open.
    struct Shown: Equatable {
        var phase = Phase.standby
        var partial = ""
        var error: String?
    }

    /// Why he can't talk right now, or nil.
    var blocked: () -> String? = { nil }
    var onShown: ((Shown) -> Void)?
    var onRequested: ((_ id: String, _ text: String) -> Void)?
    /// Whether this Mac waits for "Hey Remy", as it is and not as he set it.
    /// `starting`: a talk just closed, or the microphone failed and is being started again.
    enum Waiting: Equatable { case off, starting, on }
    var onWaiting: ((Waiting) -> Void)?
    /// Something he asked for in a talk he can have started with the window closed waits for a tap.
    var onNeedsTap: (() -> Void)?
    /// Asks for the microphone where macOS hasn't yet, and says whether Remy has it.
    var microphone: @MainActor () async -> Bool = {
        if !Permission.microphone.granted { await Permission.microphone.ask() }
        return Permission.microphone.granted
    }
    var allowed: @MainActor () -> Bool = { Permission.microphone.granted }
    var inputID = { AudioRoute.defaultInputID }
    var watchInput = AudioRoute.watchDefaultInput
    /// How long after his last word, or Remy's, the window goes back to listening.
    var settleAfter: Duration = .milliseconds(1500)

    private let brain: BrainLink
    private let makeEngine: () -> TalkEngine?
    private var engine: TalkEngine?
    private(set) var shown = Shown()
    private var working: Set<String> = []
    private var exchange = SpokenExchange()
    private var settling: Task<Void, Never>?
    /// When Live finishes saying what it has transcribed: the words can arrive ahead of the sound.
    private var speaksUntil = ContinuousClock.now
    private var starts = 0
    private var capture = 0
    private var input: UInt32?
    private var stopWatching: (() -> Void)?
    private static let changedInput = "The microphone changed. Press the microphone to try again."
    private let defaults: UserDefaults
    private(set) var waiting = Waiting.off

    /// `engine` is made at the first press, so a Mac that never talks loads no audio.
    init(brain: BrainLink, defaults: UserDefaults = .standard, engine: @escaping () -> TalkEngine?) {
        self.brain = brain
        self.defaults = defaults
        makeEngine = engine
    }

    /// The brain takes speech from this Mac, so the window shows its button.
    var available: Bool { brain.appVoice }

    func start() async -> String? {
        if let reason = refusal { return reason }
        if engine?.armed != true {
            starts += 1
            let start = starts
            guard await microphone() else { return Self.allowMicrophone }
            if let reason = refusal { return reason }
            guard start == starts else { return nil }
        }
        guard shown.phase == .standby else { return nil }
        let capture = self.capture
        stopWatching = watchInput { [weak self] in
            guard let self, self.capture == capture else { return }
            interrupt(Self.changedInput)
        }
        input = inputID()
        guard stopWatching != nil, input != nil else {
            retireCapture()
            return "Remy couldn't check the microphone. Check your input in System Settings → Sound, then try again."
        }
        if engine?.armed != true, let reason = arm(wakes: wake) {
            retireCapture()
            return reason
        }
        guard engine?.listenNow() == true else {
            if waiting == .off { close() } else { retireCapture() }
            return "The microphone isn't ready. Try again."
        }
        return nil
    }

    /// Ends the talk and quiets Remy at once. Work he already asked for goes on, and its answer lands in the chat.
    func stop() { interrupt(nil) }

    private func interrupt(_ problem: String?) {
        starts += 1
        guard let engine, engine.armed else { return }
        guard waiting != .off else {
            close(problem)
            listen(after: problem)
            return
        }
        guard shown.phase != .standby else { return }
        if input != nil { exchange = SpokenExchange() }
        engine.hush()
        if let problem { show(Shown(error: problem)) }
    }

    /// Closes the microphone, whatever it was open for. `problem` stays on screen.
    func close(_ problem: String? = nil) {
        starts += 1
        guard let engine, engine.armed else { return }
        engine.disarm()
        ended(problem, interrupted: true)
    }

    /// Listen for "Hey Remy".
    var wake: Bool { defaults.bool(forKey: Self.wakeKey) }

    func setWake(_ on: Bool) async -> String? {
        if on {
            if let reason = refusal { return reason }
            guard await microphone() else { return Self.allowMicrophone }
        }
        defaults.set(on, forKey: Self.wakeKey)
        if !on, waiting != .off { close() }
        return on ? listen() : nil
    }

    /// Waits for "Hey Remy" wherever he left it on and nothing rules it out, and closes the microphone once something does.
    /// A talk already open outlasts a short drop of the connection.
    @discardableResult
    func listen(after problem: String? = nil) -> String? {
        if let reason = refusal {
            if !available || blocked() != nil || shown.phase == .standby { close(problem) }
            return reason
        }
        guard wake, engine?.armed != true, allowed() else { return nil }
        return arm(wakes: true)
    }

    private func arm(wakes: Bool) -> String? {
        guard let engine = engine ?? makeEngine() else { return "Talking to Remy isn't available yet." }
        self.engine = engine
        engine.wakes = wakes
        wire(engine)
        engine.instructions = Self.instructions(wakes: wakes)
        do { try engine.arm(allowSpeechAuthorization: false) } catch {
            Self.log.error("app_voice_arm_failed \(error.localizedDescription, privacy: .private)")
            return "Remy couldn't start the microphone. Check that an input device is available, then try again."
        }
        noteWaiting()
        return nil
    }

    private func noteWaiting() {
        let now: Waiting = if let engine, engine.armed, engine.wakes { engine.hearsWake || shown.phase != .standby ? .on : .starting } else { .off }
        guard now != waiting else { return }
        waiting = now
        onWaiting?(now)
    }

    /// The brain's answer to a request. One he spoke is said out loud while he's still talking to Remy.
    func replied(_ id: String, text: String, state: String, quiet: Bool, brain timing: [BrainCallTiming]) {
        guard working.remove(id) != nil, let engine, engine.armed else { return }
        if !quiet { exchange.replied() }
        engine.reply(to: id, text: state == "confirm" ? "\(text) \(Self.tapToApprove)" : text, quiet: quiet, brain: timing)
        if state == "confirm", waiting != .off { onNeedsTap?() }
        settle()
    }

    /// A newer request took this one's place, so no answer is coming.
    func replaced(_ id: String) {
        replied(id, text: "A newer request replaced this one.", state: "done", quiet: true, brain: [])
    }

    private var refusal: String? {
        if let reason = blocked() { return reason }
        if brain.connected, !available { return "Talking to Remy isn't available yet." }
        return brain.takesVoice ? nil : "Remy isn't connected right now. Try again in a moment."
    }

    private func retireCapture() {
        capture += 1
        stopWatching?()
        stopWatching = nil
        input = nil
        if let engine, engine.armed { wire(engine) }
    }

    private func active(_ capture: Int) -> Bool {
        guard self.capture == capture, engine?.armed == true, shown.phase != .standby else { return false }
        if let input, inputID() != input {
            interrupt(Self.changedInput)
            return false
        }
        return true
    }

    private func wire(_ engine: TalkEngine) {
        engine.inApp = true
        let capture = self.capture
        engine.onRequest = { [weak self] id, text, _, trust in
            guard let self, active(capture) else { return }
            working.insert(id)
            onRequested?(id, text)
            brain.request(id: id, text: text, speech: trust)
        }
        engine.onHeard = { [weak self] delta, taken in
            guard let self, active(capture) else { return }
            if !taken { keep(exchange.heard(delta)) }
            speaksUntil = .now
            show(Shown(phase: .listening, partial: exchange.partial))
            settle()
        }
        engine.onSpoke = { [weak self] delta in
            guard let self, active(capture) else { return }
            exchange.spoke(delta)
            show(Shown(phase: .speaking))
            speaksUntil = max(speaksUntil, .now) + .milliseconds(max(0, delta.endMs - delta.startMs))
            settle()
        }
        engine.onDelegated = { [weak self] in
            guard let self, active(capture) else { return }
            exchange.delegated()
            show(Shown(phase: .thinking))
        }
        engine.onState = { [weak self] state in
            guard let self, self.capture == capture, let engine = self.engine else { return }
            switch state {
            case .error(let message):
                ended(message)
                listen(after: message)
            case .idle, .done:
                ended()
                listen()
            case .listening where engine.armed && shown.phase == .standby:
                exchange = SpokenExchange()
                show(Shown(phase: .listening))
            default: break
            }
        }
        engine.onHearsWake = { [weak self] in self?.noteWaiting() }
        brain.onRequestSent = { [weak engine] id in engine?.timeSent(id) }
        brain.onBrainMarks = { [weak engine] id, marks in engine?.timeBrain(id, marks) }
    }

    private func ended(_ problem: String? = nil, interrupted: Bool = false) {
        settling?.cancel()
        if input == nil || (!interrupted && problem == nil && inputID() == input) {
            keep(exchange.end())
        }
        retireCapture()
        exchange = SpokenExchange()
        speaksUntil = .now
        working = []
        show(Shown(error: problem))
        noteWaiting()
    }

    /// Once nobody has spoken for a moment: an exchange Live answered itself joins the chat, and the window shows what's next.
    private func settle() {
        settling?.cancel()
        let capture = self.capture
        let quiet = max(speaksUntil, .now) + settleAfter
        settling = Task { [weak self] in
            do { try await Task.sleep(until: quiet, clock: .continuous) } catch { return }
            guard let self, !Task.isCancelled, active(capture) else { return }
            keep(exchange.settled())
            show(Shown(phase: working.isEmpty ? .listening : .thinking, partial: exchange.partial))
        }
    }

    private func keep(_ said: SpokenExchange.Said?) {
        if let said { brain.keepSpoken(you: said.you, remy: said.remy) }
    }

    private func show(_ next: Shown) {
        guard next != shown else { return }
        shown = next
        onShown?(next)
        noteWaiting()
    }

    static func instructions(wakes: Bool) -> String { """
        You are \(Voice.name), a calm, friendly voice for the person's assistant, in the Remy app on their Mac. Talk like a person: short, warm, natural. One short sentence at a time.
        They \(wakes ? "said “Hey \(Voice.name)” or " : "")pressed the talk button to speak to you, and may type in the same chat.

        Delegation policy:
        Backend tools:
        - Assistant: their connected email, calendar, tasks and other accounts, their memory, web search, and multi-step work.

        Delegate to the backend when:
        - The person asks for anything to be done, looked up, written, remembered or forgotten, or asks about their mail, calendar, tasks, people or past conversations.
        - The person asks for current or changing information, like weather, news, scores, hours or prices. Always delegate these, even if you think you know the answer.
        - The person corrects or changes what they asked for.
        - The person tells you to stop or cancel work: "stop the research", "cancel that task", or "stop" while you're silent and a task is under way. The backend says what it stopped; tell them that.
        - The person answers a question the backend asked. Delegate their answer.

        Do not delegate when:
        - It's plain conversation or a stable fact you know. Answer it yourself.
        - The person says "stop" or "okay, enough" while you're speaking. That means stop talking, even with a task under way. Just stop, and leave the task going.

        You can't see the screen, open apps or control the Mac. If they ask for that, say you can't do it in the app yet.
        You can't approve anything. Sending, deleting and similar wait for a tap on the card in the app, so never say a spoken yes is enough.
        When you delegate, say at most two or three words first, like "On it." Then wait. Never say something is done before the backend's result arrives, and never guess the result.
        When the backend's result arrives, say it in your own words, briefly. Keep any "according to" it gives, naming the same site. Never add a source it didn't give. If it asks a question, ask it.

        Interruption policy: stop speaking as soon as the person talks.
        """ }
}

/// When the talk button's microphone closes by itself: counted from his press, and again from each word said or answer
/// that came. A reconnect, an empty transcript or a request that stays stuck doesn't keep it open.
struct TalkQuiet {
    static let nobodySpeaks: TimeInterval = 20
    /// An answer is on its way; a later one lands in the chat.
    static let answerComes: TimeInterval = 60
    /// Speech after "Hey Remy" may be a TV that set it off: without a request or a word from Remy, it holds the microphone only this long.
    static let maybeNotHim: TimeInterval = 60
    private var since: TimeInterval
    private var withRemy: TimeInterval

    init(since: TimeInterval) {
        self.since = since
        withRemy = since
    }

    mutating func said(_ words: String, at now: TimeInterval, toRemy: Bool = true) {
        guard words.contains(where: { $0.isLetter || $0.isNumber }) else { return }
        since = now
        if toRemy { withRemy = now }
    }

    mutating func asked(at now: TimeInterval) { withRemy = now }

    mutating func answered(at now: TimeInterval) {
        since = now
        withRemy = now
    }

    func over(at now: TimeInterval, waiting: Bool) -> Bool {
        now - since > (waiting ? Self.answerComes : Self.nobodySpeaks) || now - withRemy > Self.maybeNotHim
    }
}

/// What he and Live say to each other with no request, so the chat holds it too. Words a request took, and Live reading
/// out the brain's answer, are already in the chat and left out.
struct SpokenExchange {
    struct Said: Equatable { let you: String, remy: String }
    /// Live's own words this soon after the last ones are still the same answer.
    static let gapMs = 1500

    private enum Reading { case no, next, now }
    private var you = ""
    private var remy = ""
    private var reading = Reading.no
    private var spokeUntil = 0
    private var heardUntil = 0

    var partial: String { remy.isEmpty ? Self.trimmed(you) : "" }

    /// His words. Speaking after Live answered starts a new exchange, and the finished one comes back. Words Live left
    /// unanswered through a pause weren't said to Remy, so they never join the next exchange.
    mutating func heard(_ delta: LiveTranscriptDelta) -> Said? {
        defer { heardUntil = max(heardUntil, delta.endMs) }
        let done = remy.isEmpty ? nil : take()
        if delta.startMs - heardUntil >= Addressed.pauseMs { you = "" }
        you += delta.text
        return done
    }

    mutating func spoke(_ delta: LiveTranscriptDelta) {
        defer { spokeUntil = max(spokeUntil, delta.endMs) }
        switch reading {
        case .next: reading = .now; return
        case .now where delta.startMs - spokeUntil < Self.gapMs: return
        case .now, .no: reading = .no
        }
        if !you.isEmpty { remy += delta.text }
    }

    /// A request took his words, and Live's "On it" with them.
    mutating func delegated() {
        you = ""
        remy = ""
    }

    /// Live is about to say the brain's answer.
    mutating func replied() { reading = .next }

    mutating func settled() -> Said? { remy.isEmpty ? nil : take() }
    mutating func end() -> Said? { settled() }

    private mutating func take() -> Said? {
        defer { delegated() }
        let said = Said(you: Self.trimmed(you), remy: Self.trimmed(remy))
        return said.you.isEmpty || said.remy.isEmpty ? nil : said
    }

    private static func trimmed(_ text: String) -> String { text.trimmingCharacters(in: .whitespacesAndNewlines) }
}
