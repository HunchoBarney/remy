import AVFoundation
import Foundation
import os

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

enum LocalVoiceResult {
    case done
    case failed(String)
    case retryInLive
}

/// The voice front end: Vosk hears "Hey Remy" on the Mac, then Apple's
/// transcriber hears the rest of the breath on the Mac until the pause. One
/// exact command ("open Safari") runs there with no session and nothing said
/// (KAR-267). Anything else goes to a GPT-Live session, which hears the same
/// breath (the relay plays it in from just after the wake phrase) and talks
/// back. Without the transcriber every wake goes to Live. Live never acts.
/// Each client delegation goes to the brain with what the person said, and
/// the brain's reply goes back into the session for Live to say in its own voice.
@MainActor
final class Voice {
    private static let log = Logger(subsystem: "com.karanvirkang.remy", category: "voice")
    static let name = "Remy"
    /// This long with no word to or from Remy, the session stops hearing the room; the wake word takes over.
    private static let listenFor: TimeInterval = 25
    /// This long after the person last spoke to Remy, the session closes.
    private static let standbyFor: TimeInterval = 20
    /// Said to someone else in the room: Live closes at once.
    private static let dismissals = ["not talking to you", "wasn't talking to you", "talking to someone else"]
    /// How long a request's transcript may trail its delegation.
    private static let trailing: TimeInterval = 0.6
    /// This much quiet after the person's words: they've finished the request.
    private static let settle: TimeInterval = 0.6
    /// No words this long after a wake: it opens nothing.
    private static let falseWake: TimeInterval = 8
    /// How long the Mac's words may take after the pause; later, Live takes the request.
    private static let decide: TimeInterval = 0.75
    /// What a session takes to connect, kept free in the relay for a request that goes to Live.
    private static let connectAllowance: TimeInterval = 1.5

    /// `aside`: what was said in the room before the request, background for it only (`Addressed`).
    var onRequest: ((_ id: String, _ text: String, _ aside: String, _ trust: SpeechTrust) -> Void)?
    var captureConfirmation: ((TimeInterval?) -> SpokenConfirmations.Capture?)?
    var onState: ((RemyState) -> Void)?
    var onConfirmedWake: (() -> Void)?
    var onLiveListening: ((Bool) -> Void)?
    var onDisarmed: (() -> Void)?
    /// Off for the app's talk button (`AppVoice`): no wake engine runs, and the microphone closes with the conversation.
    var wakes = true
    var instructions: String = Voice.instructions
    /// Talking in the app window: nobody speaking closes the conversation, also while Remy works.
    var inApp = false
    /// The latest conversation was opened by a press, so his words are for Remy and keep it open.
    private var pressed = false
    /// His words and Live's as they're transcribed, and each time Live hands words over as a request.
    var onHeard: ((_ delta: LiveTranscriptDelta, _ taken: Bool) -> Void)?
    var onSpoke: ((LiveTranscriptDelta) -> Void)?
    var onDelegated: (() -> Void)?
    var onLevel: ((Double) -> Void)?
    /// True while something on the Mac still needs the person's voice, like a
    /// running scroll they'll say "stop" to: the session keeps hearing the room.
    var holdOpen: (() -> Bool)?
    var canRestoreMinimizedWindow: (() -> Bool)?
    var runOnMac: (@MainActor (_ id: String, _ text: String) async -> LocalVoiceResult)?
    /// Whether the Mac would run these words itself, as `runOnMac` would.
    var takesOnMac: ((_ text: String) -> Bool)?

    private let microphone = LiveMicrophone()
    private var wakeWord = VoskWakeWordDetector()
    private let broker: HostedLiveSessions
    private var session: LiveSession? {
        didSet { if (session == nil) != (oldValue == nil) { measure(session != nil) } }
    }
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

    private var armLifetime = ArmLifetime()
    var armed: Bool { armLifetime.armed }
    private var wakeRevision = 0
    /// What Live heard since the last delegation, and where each of Live's own words ended.
    private var heard: [LiveTranscriptDelta] = []
    /// The consent questions open when each fragment in `heard` arrived, by its start.
    private var openWhenHeard: [Int: Set<String>] = [:]
    private var confirmationWhenHeard: [Int: SpokenConfirmations.Capture] = [:]
    private var firstInputOffsetMs: Int?
    /// When each fragment in `heard` arrived, by its start, and the earliest arrival of each request's words, on the
    /// systemUptime clock a question's playout is timed on (KAR-479).
    private var arrivedWhenHeard: [Int: TimeInterval] = [:]
    private var firstHeard: [String: TimeInterval] = [:]
    /// When the last of each request's words arrived.
    private var settledHeard: [String: TimeInterval] = [:]
    /// When each request's delegation reached the Mac: speech after it is fenced off from answering a question it led to.
    private var delegatedAt: [String: TimeInterval] = [:]
    /// When Remy's recent lines began, out loud on the Mac or through Live: a yes after another line answers that line.
    private var remySaid: [TimeInterval] = []
    /// When the Mac's recent questions began: a newer one retires an older one's answer.
    private var questionsAsked: [TimeInterval] = []
    private var openAtDelegation: [String: Set<String>] = [:]
    /// KAR-449: the brain's clarification question, said by the Mac so its end is known on the microphone's clock.
    private var clarificationVoice = ClarificationVoice()
    /// A question the Mac says itself, and the voice session its playout belongs to.
    private var questionSession = UUID()
    private let questionSpeaker = QuestionSpeaker()
    var onClarificationAnswer: ((String, ClarificationPrompt.Selection, String, Bool) -> Void)?
    var onClarificationRetired: ((ClarificationPrompt.Selection) -> Void)?
    /// The Mac can say a question and order its end against the next words heard.
    let supportsClarification = true
    private var spoke: [Int] = []
    private var speech: [Range<Int>] = []
    private var captureStart: TimeInterval?
    /// Requests Live handed over whose spoken answer hasn't come back yet.
    var working: Set<String> = []
    /// Whether this wake's Live connection was already retried once after failing to start.
    private var retriedStart = false
    /// When the person last spoke to Remy (a wake or a request) or Remy last
    /// spoke. Speech that gets no answer doesn't count: that's the room.
    private var lastActivity = ProcessInfo.processInfo.systemUptime { didSet { ambient = false } }
    private var talkQuiet = TalkQuiet(since: ProcessInfo.processInfo.systemUptime)
    /// Live has heard speech since `lastActivity` that wasn't for Remy.
    private var ambient = false
    private var wokeAt: TimeInterval?
    /// The session is ready to hear audio.
    private var sessionReady = false
    /// Prepared on the listener's hit, not yet created: the checker hasn't
    /// confirmed the wake, and an unconfirmed wake must not bill.
    private var awaitingConfirm = false
    /// The first try to connect failed and a second is about to start. No session is open, but he is still being heard.
    private var reopening = false
    /// `start` has been called on the session.
    private var starting = false
    /// Connected in Standby but not hearing the room: only the wake word listens.
    private var gated = false
    private var requests = VoiceRequestQueue()
    private var watchdog: Task<Void, Never>?
    private var meter: Task<Void, Never>?
    private var wakeCheck: Task<Void, Never>?
    /// When the newest microphone buffer arrived, and the newest one with any sound in it.
    private let health = OSAllocatedUnfairLock(initialState: MicHealth(now: ProcessInfo.processInfo.systemUptime))
    private let level = OSAllocatedUnfairLock(initialState: Double(0))
    /// The wake engine hasn't looked at a buffer for this long while they arrive: it's stuck.
    private static let wakeStalledFor: TimeInterval = 20
    /// After every arm (a launch, an update's relaunch, Listen turned on), how long until the wake check.
    private static let wakeCheckAfter: TimeInterval = 10
    /// This clock hour's wake-word hits and confirmed wakes.
    private var wakeHour: (start: Date, hits: Int, confirms: Int) = (Date.distantPast, 0, 0)
    private var earlyLive = EarlyLive()
    /// A session started at the Mac's pause that mustn't hear anything until the Mac hands the request over.
    private var pauseHold = PauseHold()
    /// Wake checks in a row that heard no words at all.
    private var deafChecks = 0
    /// The soonest the watchdog may restart the microphone or wake engine again.
    private var nextRecovery: TimeInterval = 0
    /// Restarts in a row that failed; each waits twice as long, up to
    /// `recoverEvery`, until the microphone runs and the wake engine is loaded.
    private var failedRestarts = 0
    /// The microphone couldn't start; the watchdog starts it again.
    private var micFailed = false
    /// The wake engine couldn't load; the watchdog loads a new one.
    private var wakeFailed = false
    /// A failure is showing, cleared once the microphone runs and the wake engine is loaded.
    private var faulted = false
    /// The wake word would be heard now: nothing failed, and the detector runs again after a talk.
    var hearsWake: Bool { !faulted && wakeWord.isListening }
    var onHearsWake: (() -> Void)?
    private static let recoverEvery: TimeInterval = 30
    /// The current speech turn and pending delegations, written as `turn` rows.
    private var turns = TurnLog()
    /// Apple's transcriber has its permission and model on this Mac.
    private var hearsOnMac = false
    /// The Mac is hearing a request out before anything opens Live.
    private var onMac: Task<Void, Never>?

    init(broker: HostedLiveSessions) {
        self.broker = broker
    }

    func arm(allowSpeechAuthorization: Bool = false) throws {
        guard !armed else { return }
        health.withLock { $0 = MicHealth(now: ProcessInfo.processInfo.systemUptime) }
        failedRestarts = 0
        micFailed = false
        wakeFailed = false
        faulted = false
        hearInput()
        do {
            try microphone.start()
            if wakes { try listenForWake() }
        } catch {
            disarm()
            throw error
        }
        let armedAt = ProcessInfo.processInfo.systemUptime
        RoomAudio.shared.start()
        armLifetime.start()
        let generation = armLifetime.generation
        Task { [weak self] in
            guard let self, self.armLifetime.accepts(generation) else { return }
            let ready = await StreamingMacTranscript.prepare(allowAuthorization: allowSpeechAuthorization)
            guard self.armLifetime.accepts(generation) else { return }
            Self.log.notice("mac_transcript ready=\(ready, privacy: .public)")
            self.hearsOnMac = ready
        }
        watchdog = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(150))
                guard let self else { return }
                self.closeIfIdle()
                let now = ProcessInfo.processInfo.systemUptime
                if !self.wakes {
                    if self.armed, Self.deaf(self.health.withLock { $0 }, armedAt: armedAt, now: now) {
                        self.ended(closing: self.session, state: .error("Remy can't hear your microphone. Check the input in System Settings → Sound, then try again."))
                    }
                    continue
                }
                guard self.session == nil, !self.reopening else { continue }
                if let problem = self.health.withLock({ $0.problem(at: now) }) {
                    self.recoverMicrophone(problem.rawValue, silence: problem == .digitalSilence)
                } else if self.wakeFailed || now - self.wakeWord.spottedAt > Self.wakeStalledFor {
                    self.recoverMicrophone(self.wakeFailed ? "wake_failed" : "wake_stalled", newEngine: true)
                } else if self.micFailed {
                    self.recoverMicrophone("restart_failed")
                } else if self.faulted, self.wakeWord.isReady {
                    self.faulted = false
                    self.failedRestarts = 0
                    Self.log.notice("voice_recovered")
                    self.onState?(.idle)
                }
            }
        }
        guard wakes else { return }
        wakeCheck = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(Self.wakeCheckAfter)) } catch { return }
            guard let self, self.armLifetime.accepts(generation) else { return }
            self.checkWake()
        }
    }

    /// Tells the faces how loud he is, only while a conversation is open: nothing shows it between them.
    private func measure(_ on: Bool) {
        meter?.cancel()
        guard on else { onLevel?(0); return }
        meter = Task { [weak self] in
            while !Task.isCancelled {
                do { try await Task.sleep(for: .milliseconds(33)) } catch { return }
                guard let self, !Task.isCancelled else { return }
                self.onLevel?(self.level.withLock { $0 })
            }
        }
    }

    /// Every buffer goes to the wake engine, the level meter and the health watch.
    private func hearInput() {
        let detector = wakes ? wakeWord : nil
        let level = level
        let health = health
        microphone.onInput = { buffer, time in
            let silent = MicHealth.silent(buffer)
            health.withLock { $0.heard(silent: silent, at: ProcessInfo.processInfo.systemUptime) }
            detector?.hear(buffer, at: time)
            let rms = Self.rms(buffer)
            level.withLock { $0 = rms }
        }
    }

    /// The wake check after a launch, an update or Listen turned on: the
    /// engine is looking at buffers with sound in them, on a named route. A
    /// failing part is restarted by the watchdog; this records the state.
    private func checkWake() {
        let now = ProcessInfo.processInfo.systemUptime
        let mic = health.withLock { $0 }
        let route = microphone.inputRoute
        let info = Bundle.main.infoDictionary ?? [:]
        let fields: [String: Any] = [
            "version": "\(info["CFBundleShortVersionString"] as? String ?? "?") (\(info["CFBundleVersion"] as? String ?? "?"))",
            "engine": session != nil || (wakeWord.spottedAt.isFinite && now - wakeWord.spottedAt <= 3),
            "audio": now - mic.heardAt <= MicHealth.stoppedFor,
            "sound": now - mic.signalAt <= MicHealth.silentFor,
            "transport": route?.transport ?? "none",
            "channels": route?.inputs ?? 0,
            "fallback": microphone.usesBuiltInFallback,
            "live": session != nil,
        ]
        let line = fields.sorted { $0.key < $1.key }.map { "\($0.key)=\($0.value)" }.joined(separator: " ")
        Self.log.notice("wake_check \(line, privacy: .public)")
        RequestLog.shared.write("wake_check", fields)
    }

    func disarm() {
        retireClarification(notify: true)
        questionSpeaker.stop()
        armLifetime.stop()
        onDisarmed?()
        hearsOnMac = false
        watchdog?.cancel()
        wakeCheck?.cancel()
        onMac?.cancel()
        onMac = nil
        pauseHold.release()
        wakeWord.stop()
        resetRequests()
        working.removeAll()
        captureStart = nil
        microphone.stop()
        record(turns.end())
        let closing = session
        session = nil
        reopening = false
        closing?.silence()
        Task { _ = await closing?.close() }
    }

    /// Says a question on the Mac and reports its playout on the microphone's clock (KAR-449), so a spoken answer
    /// can be bound to the question that finished playing (`heardOnlyAfter`). False, with no report, when no voice
    /// session is ready; a question stopped, replaced or outlived by its session never reports.
    @discardableResult
    func sayQuestion(_ text: String, played: @escaping (QuestionPlayout) -> Void) -> Bool {
        guard let session, sessionReady, !gated else { return false }
        let epoch = questionSession
        lastActivity = ProcessInfo.processInfo.systemUptime
        said(at: lastActivity)
        questionsAsked.append(lastActivity)
        if questionsAsked.count > 32 { questionsAsked.removeFirst(questionsAsked.count - 32) }
        questionSpeaker.speak(text) { [weak self, weak session] began, finished in
            guard let self, let session, self.session === session, self.questionSession == epoch else { return }
            self.lastActivity = ProcessInfo.processInfo.systemUptime
            played(QuestionPlayout(session: epoch, began: began, at: finished))
        }
        return true
    }

    /// Whether speech began after `playout` finished, with none while it played, in this voice session.
    func heardOnlyAfter(_ playout: QuestionPlayout) -> Bool {
        playout.session == questionSession && playout.answered(by: microphone.relay.timeline)
    }

    /// Whether request `run` answers `playout`, the question request `asked` led to (KAR-479): see `QuestionPlayout.approved`.
    func answered(_ run: String, asked: String, after playout: QuestionPlayout) -> Bool {
        playout.session == questionSession
            && playout.approved(arrived: firstHeard[run], settled: settledHeard[run], fence: delegatedAt[asked], remySaid: remySaid,
                                asked: questionsAsked, heard: microphone.relay.timeline)
    }

    func presentClarification(_ prompt: ClarificationPrompt) {
        guard session != nil, sessionReady, !gated else {
            onClarificationRetired?(prompt.selection)
            return
        }
        guard clarificationVoice.offer(prompt) else {
            sayQuestion(prompt.text) { _ in }
            onClarificationRetired?(prompt.selection)
            return
        }
        sayQuestion(prompt.spokenText) { [weak self] playout in
            self?.clarificationVoice.clarificationPresented(prompt.selection, at: playout)
        }
    }

    private func said(at moment: TimeInterval) {
        remySaid.append(moment)
        if remySaid.count > 32 { remySaid.removeFirst(remySaid.count - 32) }
    }

    /// Stops question `text` while it's still being said; another question keeps playing.
    func stopQuestion(saying text: String) {
        questionSpeaker.stop(saying: text)
    }

    func retireClarification(_ selection: ClarificationPrompt.Selection? = nil, notify: Bool = false) {
        guard let prompt = clarificationVoice.prompt, selection == nil || selection == prompt.selection else { return }
        questionSpeaker.stop()
        clarificationVoice.clear()
        if notify { onClarificationRetired?(prompt.selection) }
    }

    /// Puts the brain's answer to one delegation into the conversation for
    /// Live to say. A quiet answer (a scroll that worked) is context only.
    /// `brain`: the brain's model calls for it, kept in the turn's row.
    func reply(to id: String, text: String, quiet: Bool = false, brain: [BrainCallTiming] = []) {
        if !quiet { talkQuiet.answered(at: ProcessInfo.processInfo.systemUptime) }
        append(to: id, text: text, quiet: quiet, brain: brain)
    }

    private func append(to id: String, text: String, quiet: Bool = false, brain: [BrainCallTiming] = []) {
        record(turns.replied(id, brain: brain, at: ProcessInfo.processInfo.systemUptime, quiet: quiet))
        let delegated = working.remove(id) != nil
        lastActivity = ProcessInfo.processInfo.systemUptime
        session?.send(LiveAppend(kind: quiet ? .thinking : .commentary, content: text, delegationID: delegated ? id : nil))
    }

    /// A conversation is open or a request is being heard: Remy mustn't talk over it with something else.
    var conversing: Bool { session != nil || onMac != nil }

    /// "Talk to Remy" in Home: as if the wake word was just heard. A
    /// conversation already open keeps going.
    func listenNow() -> Bool {
        guard armed else { return false }
        if micFailed {
            do { try microphone.start() } catch { return false }
            micFailed = false
            faulted = wakeFailed
            health.withLock { $0.restarted(at: ProcessInfo.processInfo.systemUptime) }
        }
        if onMac == nil, session == nil || awaitingConfirm || gated {
            wake(at: ProcessInfo.processInfo.systemUptime)
        }
        return true
    }

    /// "Go to sleep": ends the conversation now; only the wake word listens.
    func sleep() {
        retireClarification(notify: true)
        guard let session else { return }
        Self.log.notice("live_sleep")
        ended(closing: session)
    }

    /// `sleep`, without the last of what Live was saying.
    func hush() {
        guard let session else { return ended() }
        session.silence()
        sleep()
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

    /// Says the brain's on-device briefing: `local` speaks the items, or Live says the pointer when they'd cut in (`Briefing`).
    func briefing(_ items: String, pointer: String, local: (String) -> Void) {
        switch Briefing(items: items, pointer: pointer, busy: !working.isEmpty || requests.waiting || onMac != nil) {
        case .live(let line):
            lastActivity = ProcessInfo.processInfo.systemUptime
            session?.send(LiveAppend(kind: .commentary, content: line, delegationID: nil))
        case .local(let line):
            sleep()
            local(line)
        }
    }

    func cancelRequest(_ id: String) {
        cancelTurnTiming(id)
        if requests.cancel(id) { openAtDelegation.removeValue(forKey: id) }
    }

    func cancelTurnTiming(_ id: String? = nil) {
        if let id { record(turns.cancel(id)) }
        else { for row in turns.cancelAll() { record(row) } }
    }

    private func resetRequests() {
        for row in turns.cancelUnsent() { record(row) }
        requests.reset()
    }

    // MARK: wake and session

    private func listenForWake() throws {
        let generation = armLifetime.generation
        wakeRevision += 1
        let revision = wakeRevision
        try wakeWord.start(name: Self.name, onFailure: { [weak self] reason in
            guard let self, self.armLifetime.accepts(generation), self.wakeRevision == revision else { return }
            self.wakeFailed = true
            self.restartFailed(reason)
        }) { [weak self] event in
            guard let self, self.armLifetime.accepts(generation), self.wakeRevision == revision else { return }
            switch event {
            case .hit:
                self.countWake(confirmed: false)
                self.prewarm()
            case .unconfirmed(let heardNothing):
                self.dropPrewarm()
                self.deafChecks = heardNothing ? self.deafChecks + 1 : 0
                if self.deafChecks >= 2 { self.recoverMicrophone("deaf_checker") }
            case .confirmed(let moment):
                self.countWake(confirmed: true)
                self.deafChecks = 0
                self.wake(at: moment, confirmed: true)
            }
        }
        onHearsWake?()
    }

    /// The checker already hears "Hey Remy": in the 0.7 s before it confirms
    /// it, do the free part of connecting (the WebRTC offer and the broker's
    /// connection). The billed session is created only once the wake is confirmed.
    private func prewarm() {
        guard armed, session == nil else { return }
        Self.log.notice("wake_hit")
        awaitingConfirm = true
        let session = makeSession()
        session.prepare()
        let broker = broker
        Task { await broker.warm() }
        if !hearsOnMac, earlyLive.allow(at: ProcessInfo.processInfo.systemUptime) {
            Self.log.notice("live_early_start")
            start(session)
        }
        let generation = armLifetime.generation
        Task { [weak self, weak session] in
            do { try await Task.sleep(for: .seconds(EarlyLive.unconfirmedFor)) } catch { return }
            guard let self, let session, self.session === session, self.awaitingConfirm, self.armLifetime.accepts(generation) else { return }
            Self.log.notice("live_early_unconfirmed")
            self.dropPrewarm()
        }
    }

    private func dropPrewarm() {
        guard awaitingConfirm, let session else { return }
        Self.log.notice("live_prewarm_dropped")
        RequestLog.shared.write("wake_prewarm_dropped", [:])
        awaitingConfirm = false
        self.session = nil
        sessionReady = false
        health.withLock { $0.restarted(at: ProcessInfo.processInfo.systemUptime) }
        let generation = armLifetime.generation
        Task { [weak self] in
            _ = await session.close()
            guard let self, self.armLifetime.accepts(generation), self.session == nil, !self.reopening else { return }
            do {
                try self.microphone.start()
            } catch {
                self.microphoneFailed(error)
            }
        }
    }

    private func wake(at moment: TimeInterval, confirmed: Bool = false) {
        guard armed else { return }
        pressed = !confirmed
        if confirmed { onConfirmedWake?() }
        Self.log.notice("wake warm=\(self.session != nil, privacy: .public)")
        wakeWord.stop()
        wakeRevision += 1
        awaitingConfirm = false
        reopening = false
        gated = false
        pauseHold.release()
        microphone.relay.capture(since: moment)
        captureStart = moment - microphone.relay.lead
        record(turns.woke(phraseEnded: moment, at: ProcessInfo.processInfo.systemUptime, warm: session != nil))
        wokeAt = moment
        retriedStart = false
        heard = []
        openWhenHeard = [:]
        confirmationWhenHeard = [:]
        firstInputOffsetMs = nil
        arrivedWhenHeard = [:]
        firstHeard = [:]
        settledHeard = [:]
        delegatedAt = [:]
        remySaid = []
        questionsAsked = []
        openAtDelegation = [:]
        spoke = []
        speech = []
        resetRequests()
        lastActivity = ProcessInfo.processInfo.systemUptime
        talkQuiet = TalkQuiet(since: lastActivity)
        onState?(.listening)
        if hearsOnMac, runOnMac != nil, session == nil || !starting { return hearOnMac(since: moment) }
        openLive()
    }

    private func openLive() {
        if let session, !starting { start(session) } else if session == nil { start(makeSession()) } else if sessionReady { startListening() }
    }

    /// The Mac heard him pause on words it won't run itself (KAR-506): the billed session starts connecting now instead
    /// of after the Mac's final words and its try, but hears nothing until the Mac hands the request over. If the Mac
    /// takes it after all, or keeps it past `EarlyLive.unconfirmedFor`, the session closes unused.
    private func startHeld(_ session: LiveSession) {
        Self.log.notice("live_early_pause")
        pauseHold.hold(at: ProcessInfo.processInfo.systemUptime)
        start(session)
        let generation = armLifetime.generation
        Task { [weak self, weak session] in
            do { try await Task.sleep(for: .seconds(EarlyLive.unconfirmedFor)) } catch { return }
            guard let self, let session, self.session === session, self.armLifetime.accepts(generation),
                  self.pauseHold.expired(at: ProcessInfo.processInfo.systemUptime) else { return }
            Self.log.notice("live_early_pause_unused")
            self.dropHeld()
        }
    }

    /// Closes a held session unused; the Mac's own decision carries on, and opens a fresh session if it needs Live.
    private func dropHeld() {
        guard pauseHold.holding, let session else { return }
        pauseHold.release()
        self.session = nil
        sessionReady = false
        starting = false
        RequestLog.shared.write("live_early_pause_dropped", [:])
        Task { _ = await session.close() }
    }

    /// Hears the breath on the Mac, with the session prepared but not
    /// created, so nothing bills yet. As soon as the first word or two can't
    /// begin a command, Live opens while the person is still speaking, so a
    /// conversation starts as fast as before. Otherwise it waits for the
    /// pause: one exact command runs on the Mac and the session is dropped;
    /// anything else, words the Mac didn't get in time, or a command that
    /// failed opens Live. Either way the relay still holds the whole breath
    /// for Live. A wake with no words opens nothing.
    private func hearOnMac(since moment: TimeInterval) {
        if session == nil {
            makeSession().prepare()
            let broker = broker
            Task { await broker.warm() }
        }
        let relay = microphone.relay
        let transcript = StreamingMacTranscript(sampleRate: relay.sampleRate, name: Self.name, wake: relay.lead)
        let began = ProcessInfo.processInfo.systemUptime
        onMac = Task { [weak self] in
            var fed = 0
            var reason = "timeout"
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(50))
                let fresh = relay.captured(from: fed)
                fed += fresh.count
                transcript.hear(fresh)
                if !LaneCommand.couldBegin(transcript.soFar, canRestoreMinimized: self?.canRestoreMinimizedWindow?() == true) {
                    reason = "conversation"
                    break
                }
                let stats = relay.stats
                if stats.spoken > 0, stats.quiet >= Self.settle { reason = "settled"; break }
                if stats.overflowed || stats.behind >= relay.maxBehind - Self.connectAllowance { reason = "full"; break }
                if ProcessInfo.processInfo.systemUptime - began >= Self.falseWake { break }
            }
            guard let self, !Task.isCancelled else { return }
            if reason == "conversation" {
                self.turns.decidedOnMac(at: ProcessInfo.processInfo.systemUptime)
                Self.log.notice("mac_heard reason=conversation listened=\(self.since(began), privacy: .public)s")
                self.onMac = nil
                return self.openLive()
            }
            let stats = relay.stats
            guard stats.spoken > 0 else {
                Self.log.notice("mac_heard_nothing")
                return self.ended(closing: self.session)
            }
            let speechEnded = ProcessInfo.processInfo.systemUptime - stats.quiet
            self.turns.settledOnMac(speechEnded: speechEnded, at: ProcessInfo.processInfo.systemUptime, heardOut: reason == "settled")
            if reason == "settled", EarlyLive.on(), let session = self.session, !self.starting, self.takesOnMac?(transcript.soFar) == false,
               self.earlyLive.allowAtPause(at: ProcessInfo.processInfo.systemUptime) {
                self.startHeld(session)
            }
            let rest = relay.captured(from: fed)
            let captured = Double(fed + rest.count) / relay.sampleRate
            let words = await transcript.finish(rest: rest, within: Self.decide)
            guard !Task.isCancelled else { return }
            let whole = reason == "settled" || words?.end.map { captured - $0 >= Self.settle } == true
            let text = whole ? words?.text : nil
            let decided = ProcessInfo.processInfo.systemUptime
            self.turns.decidedOnMac(at: decided)
            let id = "mac-" + UUID().uuidString
            let ack = text == nil ? nil : self.acknowledge(after: QuickAck.delay(lastWord: speechEnded, now: ProcessInfo.processInfo.systemUptime))
            let ran = if let text { await self.runOnMac?(id, text) ?? .retryInLive } else { LocalVoiceResult.retryInLive }
            ack?.cancel()
            guard !Task.isCancelled else { return }
            let state: RemyState?
            switch ran {
            case .done: state = .done
            case .failed(let error): state = .error(error)
            case .retryInLive: state = nil
            }
            Self.log.notice("mac_heard reason=\(reason, privacy: .public) listened=\(self.since(began), privacy: .public)s decide=\(self.since(decided), privacy: .public)s words=\(text?.split(separator: " ").count ?? 0, privacy: .public) confidence=\(words?.confidence ?? 0, privacy: .public) handled=\(state != nil, privacy: .public)")
            self.onMac = nil
            guard let state else {
                if !self.sessionReady, self.turns.heardOutOnMac { self.acknowledge() }
                self.pauseHold.release()
                return self.openLive()
            }
            self.record(self.turns.ranOnMac(id, speechEnded: speechEnded, at: ProcessInfo.processInfo.systemUptime))
            self.ended(closing: self.session)
            self.onState?(state)
        }
    }

    private func makeSession() -> LiveSession {
        retireClarification(notify: true)
        clarificationVoice.reset()
        questionSession = UUID()
        let epoch = questionSession
        let meter = OSAllocatedUnfairLock(initialState: InterruptionMeter())
        let transport = WebRTCLiveTransport { [weak self] level, now in
            guard let spoke = meter.withLock({ $0.voice(level: level, at: now) }) else { return }
            Task { @MainActor [weak self] in
                guard let self, self.session != nil, self.questionSession == epoch,
                      let ms = spoke.interrupted(by: self.microphone.relay.timeline) else { return }
                VoiceTimingLog.shared.write(["path": "interrupt", "interrupt_ms": ms])
            }
        }
        let session = LiveSession(transport: transport, broker: broker,
                                  config: LiveSessionConfig(instructions: instructions, idleTimeoutS: 5))
        self.session = session
        reopening = false
        requests = VoiceRequestQueue()
        sessionReady = false
        starting = false
        lastActivity = ProcessInfo.processInfo.systemUptime
        session.onEvent = { [weak self, weak session] event in
            guard let self, let session else { return }
            // A session that's closing is no longer current, but its final usage still counts.
            if case .closed(let reason, let usage) = event { self.logClosed(reason, usage) }
            guard self.session === session else { return }
            self.receive(event)
        }
        return session
    }

    private func start(_ session: LiveSession) {
        starting = true
        Task { [weak self] in
            do {
                try await session.start()
                let steps = session.startSteps.map { "\($0.step)=\((($0.seconds * 1000).rounded() / 1000))" }.joined(separator: " ")
                Self.log.notice("live_start_steps \(steps, privacy: .public)")
                guard let self, self.session === session else { return }
                self.sessionReady = true
                if self.pauseHold.mayListen(awaitingConfirm: self.awaitingConfirm, gated: self.gated) { self.startListening() }
            } catch {
                Self.log.error("live_start_failed \(error.localizedDescription, privacy: .public)")
                guard let self, self.session === session else { return }
                if self.awaitingConfirm { return self.dropPrewarm() }
                if self.pauseHold.holding { return self.dropHeld() }
                guard !self.retriedStart, self.armed, let woke = self.wokeAt else {
                    return self.ended(closing: session, state: .error("Remy's voice couldn't connect. \(wakes ? "Say “Hey Remy”" : "Press the microphone") to try again."))
                }
                self.retriedStart = true
                let generation = self.armLifetime.generation
                self.session = nil
                self.reopening = true
                Task { _ = await session.close() }
                do { try await Task.sleep(for: .milliseconds(500)) } catch { return }
                guard self.armLifetime.accepts(generation), self.session == nil, self.wokeAt == woke else { return }
                Self.log.notice("live_start_retry")
                self.start(self.makeSession())
            }
        }
    }

    /// Plays the capture since the wake phrase into the session.
    private func startListening() {
        microphone.relay.startSending()
        onLiveListening?(true)
        turns.listening(at: ProcessInfo.processInfo.systemUptime)
        if let wokeAt { Self.log.notice("live_started after=\(self.since(wokeAt), privacy: .public)s") }
    }

    private func receive(_ event: LiveSessionEvent) {
        let now = ProcessInfo.processInfo.systemUptime
        switch event {
        case .inputTranscript(let delta):
            record(turns.heard(delta, at: now))
            openWhenHeard[delta.startMs] = LocalConsent.shared.openTokens
            if firstInputOffsetMs == nil { firstInputOffsetMs = delta.startMs }
            if let firstInputOffsetMs, arrivedWhenHeard[delta.startMs] == nil {
                let began = microphone.relay.requestStart(capture: captureStart, firstOffsetMs: firstInputOffsetMs, startMs: delta.startMs, arrived: now)
                confirmationWhenHeard[delta.startMs] = captureConfirmation?(began)
            }
            arrivedWhenHeard[delta.startMs] = now
            let taken = requests.consume(delta)
            if !taken {
                heard.append(delta)
                ambient = true
                if let session, Self.dismisses(heard.map(\.text).joined()) {
                    Self.log.notice("live_dismissed")
                    ended(closing: session)
                    return
                }
            }
            talkQuiet.said(delta.text, at: now, toRemy: !wakes || pressed)
            onHeard?(delta, taken)
            onState?(.listening)
        case .outputTranscript(let delta):
            onSpoke?(delta)
            turns.spoke(delta, at: now)
            spoke.append(delta.endMs)
            speech.append(delta.startMs..<max(delta.endMs, delta.startMs + 1))
            lastActivity = now
            talkQuiet.said(delta.text, at: now)
            said(at: now)
            if let wokeAt {
                Self.log.notice("live_first_word after=\(self.since(wokeAt), privacy: .public)s")
                self.wokeAt = nil
            }
        case .delegation(let delegation):
            guard let session else { return }
            let mine = heard.filter { Addressed.belongs($0, to: delegation.offsetMs) }
            if requests.absorb(delegation.id, offsetMs: delegation.offsetMs, fragments: mine, liveSpoke: spoke) {
                lastActivity = now
                heard.removeAll { Addressed.belongs($0, to: delegation.offsetMs) }
                spoke.removeAll { $0 <= delegation.offsetMs }
                Self.log.notice("live_delegation_continued")
                onDelegated?()
                turns.continued()
                session.send(LiveAppend(kind: .thinking, content: "The person was still finishing their previous request. This continues it; its answer comes with that one.",
                                        delegationID: delegation.id))
                return
            }
            let readyAt = ContinuousClock.now + .milliseconds(Int(Self.trailing * 1000))
            guard requests.append(VoiceRequest(id: delegation.id, offsetMs: delegation.offsetMs, fragments: mine,
                                               spokenThrough: spoke, readyAt: readyAt)) else { return }
            lastActivity = now
            let start = Addressed.request(mine, offsetMs: delegation.offsetMs, liveSpoke: spoke).startMs
            LocalConsent.shared.speechBegan(run: delegation.id, openAtStart: start.flatMap { openWhenHeard[$0] } ?? [])
            openAtDelegation[delegation.id] = LocalConsent.shared.openTokens
            firstHeard[delegation.id] = mine.compactMap { arrivedWhenHeard[$0.startMs] }.min() ?? now
            settledHeard[delegation.id] = mine.compactMap { arrivedWhenHeard[$0.startMs] }.max() ?? now
            delegatedAt[delegation.id] = now
            let relayed = microphone.relay.stats
            record(turns.delegated(delegation, at: now, speechEnded: relayed.spoken > 0 ? now - relayed.quiet : nil))
            onDelegated?()
            onState?(.thinking)
            if let wokeAt { Self.log.notice("live_delegated after=\(self.since(wokeAt), privacy: .public)s") }
            heard.removeAll { Addressed.belongs($0, to: delegation.offsetMs) }
            spoke.removeAll { $0 <= delegation.offsetMs }
            Task { [weak self, weak session] in
                do { try await Task.sleep(until: readyAt, clock: .continuous) } catch { return }
                guard let self, let session, self.session === session else { return }
                self.finishRequest(delegation.id)
            }
        case .resumed:
            onState?(.listening)
        case .error(let error):
            Self.log.error("live_error \(error.type, privacy: .public) \(error.message, privacy: .public)")
        case .usage(let usage):
            logUsage(usage, closed: nil)
        case .closed(let reason, _):
            if pauseHold.holding { return dropHeld() }
            ended(state: Self.stateAfterLiveClosed(reason, listening: !awaitingConfirm && !gated, working: !working.isEmpty && !inApp, wakes: wakes))
        case .started, .paused:
            break
        }
    }

    private func finishRequest(_ id: String) {
        let quiet = Duration.milliseconds(Int(microphone.relay.stats.quiet * 1000))
        let next = requests.dispatch(id, at: .now, quiet: quiet) { request, text, aside in
            let confirmation = request.confirmation(in: confirmationWhenHeard)
            LocalConsent.shared.speechBegan(run: request.id, openAtStart: request.openAtStart(openWhenHeard, delegated: openAtDelegation.removeValue(forKey: request.id) ?? []))
            openWhenHeard = openWhenHeard.filter { start, _ in start >= request.offsetMs + Addressed.settleMs }
            confirmationWhenHeard = confirmationWhenHeard.filter { start, _ in start >= request.offsetMs + Addressed.settleMs }
            arrivedWhenHeard = arrivedWhenHeard.filter { start, _ in start >= request.offsetMs + Addressed.settleMs }
            let quiet = captureStart.map { RoomAudio.shared.wasQuiet(since: $0) } == true && !Self.overlaps(request.heard, speech)
            working.insert(request.id)
            guard !text.isEmpty else {
                append(to: request.id, text: "I didn't catch that. Say it again?")
                return
            }
            talkQuiet.asked(at: ProcessInfo.processInfo.systemUptime)
            turns.continued()
            turns.requested(request.id, at: ProcessInfo.processInfo.systemUptime)
            if supportsClarification {
                switch clarificationVoice.classify(text, session: questionSession, heard: microphone.relay.timeline) {
                case .command: break
                case .rejected:
                    reply(to: request.id, text: "That question isn't waiting for that answer.")
                    return
                case .reply(let selection, let answer):
                    onClarificationAnswer?(request.id, selection, answer, quiet)
                    return
                }
            }
            onRequest?(request.id, text, aside, .final(quiet: quiet, confirmation: confirmation))
        }
        guard let next, let session else { return }
        Task { [weak self, weak session] in
            do { try await Task.sleep(until: next, clock: .continuous) } catch { return }
            guard let self, let session, self.session === session else { return }
            self.finishRequest(id)
        }
    }

    /// After `listenFor` with no word to or from Remy the session stops hearing
    /// the room and the wake word takes over. It stays connected in Standby
    /// until `standbyFor` after the person last spoke to Remy, so the next
    /// "Hey Remy" needs no new connection, unless it heard speech that wasn't
    /// for Remy in the meantime (a TV, people talking): then it closes now.
    private func closeIfIdle() {
        if inApp {
            guard armed, !wakes || session != nil, !awaitingConfirm,
                  talkQuiet.over(at: ProcessInfo.processInfo.systemUptime, waiting: !working.isEmpty || requests.waiting) else { return }
            Self.log.notice("live_idle_close")
            return ended(closing: session)
        }
        guard let session, onMac == nil, working.isEmpty, !requests.waiting, !awaitingConfirm, holdOpen?() != true else { return }
        let quiet = ProcessInfo.processInfo.systemUptime - lastActivity
        if quiet > Self.standbyFor {
            Self.log.notice("live_idle_close")
            ended(closing: session)
        } else if quiet > Self.listenFor, ambient {
            Self.log.notice("live_ambient_close")
            ended(closing: session)
        } else if quiet > Self.listenFor, !gated {
            Self.log.notice("live_standby_gated")
            gated = true
            captureStart = nil
            microphone.relay.stop()
            onLiveListening?(false)
            onState?(.idle)
            do { try listenForWake() } catch {
                Self.log.error("wake_restart_failed \(error.localizedDescription, privacy: .public)")
                ended(closing: session)
            }
        }
    }

    /// `working`: a request this conversation sent is still with the brain, which has its own connection,
    /// so its answer still arrives and the voice dropping is no reason to show an error or ask again. The talk button's
    /// microphone closes either way, so there the drop is always said.
    static func stateAfterLiveClosed(_ reason: LiveCloseReason, listening: Bool, working: Bool = false, wakes: Bool = true) -> RemyState {
        guard reason == .connectionLost, listening else { return .idle }
        return working && wakes ? .thinking : .error("Remy's voice dropped. \(wakes ? "Say “Hey Remy”" : "Press the microphone") to pick it back up.")
    }

    private func ended(closing: LiveSession? = nil, state: RemyState = .idle) {
        retireClarification(notify: true)
        questionSpeaker.stop()
        record(turns.end())
        onMac?.cancel()
        onMac = nil
        session = nil
        reopening = false
        sessionReady = false
        awaitingConfirm = false
        gated = false
        pauseHold.release()
        resetRequests()
        heard = []
        openWhenHeard = [:]
        confirmationWhenHeard = [:]
        firstInputOffsetMs = nil
        arrivedWhenHeard = [:]
        firstHeard = [:]
        settledHeard = [:]
        delegatedAt = [:]
        remySaid = []
        questionsAsked = []
        openAtDelegation = [:]
        spoke = []
        speech = []
        captureStart = nil
        working.removeAll()
        wokeAt = nil
        microphone.relay.stop()
        onLiveListening?(false)
        guard wakes else {
            disarm()
            closing?.silence()
            onState?(state)
            Task { _ = await closing?.close() }
            return
        }
        let generation = armLifetime.generation
        onState?(state)
        if inApp { closing?.silence() }
        Task { [weak self] in
            _ = await closing?.close()
            guard let self, self.armLifetime.accepts(generation) else { return }
            guard self.session == nil, !self.reopening else {
                // He pressed Talk meanwhile. The closed call stopped the microphone, and the new one may not run it yet.
                guard self.inApp, !self.sessionReady else { return }
                do { try self.microphone.start() } catch {
                    self.ended(closing: self.session, state: .error("The microphone stopped. Try again."))
                }
                return
            }
            do {
                try self.microphone.start()
                // A talk that ended later can have closed first, and starting again would lose what he is saying now.
                if !self.inApp || !self.wakeWord.isListening { try self.listenForWake() }
            } catch {
                self.microphoneFailed(error)
            }
        }
    }

    private func logClosed(_ reason: LiveCloseReason, _ usage: LiveUsage?) {
        Self.log.notice("live_closed \(String(describing: reason), privacy: .public) confirmed=\(usage != nil, privacy: .public)")
        if let usage { logUsage(usage, closed: reason) }
    }

    /// `closed`: the reason, on session.closed's final usage; nil on an interim update.
    private func logUsage(_ usage: LiveUsage, closed: LiveCloseReason?) {
        Self.log.notice("live_usage seconds=\(usage.seconds, privacy: .public) active=\(usage.activeSeconds ?? -1, privacy: .public) paused=\(usage.pausedSeconds ?? -1, privacy: .public)")
        var fields: [String: Any] = ["seconds": usage.seconds, "active": usage.activeSeconds ?? -1, "paused": usage.pausedSeconds ?? -1, "closed": closed != nil]
        if let closed { fields["reason"] = String(describing: closed) }
        RequestLog.shared.write("live_usage", fields)
    }

    private func record(_ turn: [String: Any]?) {
        guard let turn else { return }
        RequestLog.shared.write("turn", turn)
        if let timeline = turn["timeline"] as? [String: Any] { VoiceTimingLog.shared.write(timeline) }
    }

    /// Voice timing (KAR-506): the request's frame left for the brain, one of its tool calls ran here, the brain's marks.
    func timeSent(_ id: String) { turns.sent(id, at: ProcessInfo.processInfo.systemUptime) }
    func timeTool(_ id: String, started: TimeInterval, ended: TimeInterval) { turns.tool(id, started: started, ended: ended) }
    func timeBrain(_ id: String, _ marks: BrainMarks) { turns.brain(id, marks) }

    /// Sounds the quick acknowledgement once per turn (`QuickAck`), now or after `delay` unless cancelled first.
    @discardableResult
    private func acknowledge(after delay: TimeInterval = 0) -> Task<Void, Never>? {
        guard QuickAck.enabled(), !turns.acknowledged else { return nil }
        let generation = armLifetime.generation
        guard delay > 0 else {
            soundAck(generation)
            return nil
        }
        return Task { [weak self] in
            do { try await Task.sleep(for: .milliseconds(Int(delay * 1000))) } catch { return }
            guard !Task.isCancelled else { return }
            self?.soundAck(generation)
        }
    }

    private func soundAck(_ generation: Int) {
        guard armLifetime.accepts(generation), !turns.acknowledged else { return }
        QuickAck.play()
        turns.acked(at: ProcessInfo.processInfo.systemUptime)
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

    /// The microphone stopped delivering audio, delivers only exact zeros,
    /// or delivers audio the wake check hears no words in twice in a row, or
    /// the wake engine stopped looking at it or couldn't load: start it over,
    /// at most every 30 s. Zeros from a Bluetooth or other non-built-in mic
    /// move Standby to the built-in mic until the input changes (KAR-395).
    /// Only a stuck or failed wake engine is replaced; otherwise the same
    /// recognizers keep listening across the microphone's restart, so a
    /// "Hey Remy" begun before it still completes after it (KAR-505).
    private func recoverMicrophone(_ reason: String, silence: Bool = false, newEngine: Bool = false) {
        let now = ProcessInfo.processInfo.systemUptime
        guard armed, session == nil, onMac == nil, now >= nextRecovery else { return }
        let newEngine = newEngine || wakeFailed
        nextRecovery = now + Self.recoverEvery
        deafChecks = 0
        let fallback = silence && microphone.fallBackToBuiltIn()
        Self.log.notice("mic_recover reason=\(reason, privacy: .public) fallback=\(fallback, privacy: .public)")
        RequestLog.shared.write("mic_recover", ["reason": reason, "fallback": fallback])
        health.withLock { health in
            if silence { health.recovered(.digitalSilence, at: now) } else { health.restarted(at: now) }
        }
        microphone.stop()
        if newEngine {
            wakeWord.stop()
            wakeWord = VoskWakeWordDetector()
            wakeFailed = false
            hearInput()
        }
        do {
            try microphone.start()
            if !wakeWord.isListening { try listenForWake() }
        } catch {
            return microphoneFailed(error)
        }
        micFailed = false
        Self.log.notice("mic_recovered seconds=\(self.since(now), privacy: .public)")
    }

    /// Listen stays on: the watchdog tries again after 2, 4, 8 and 16 s,
    /// then every 30 s, and the error clears once a restart works.
    private func microphoneFailed(_ error: Error) {
        Self.log.error("microphone_restart_failed \(error.localizedDescription, privacy: .private)")
        micFailed = true
        restartFailed("The microphone stopped. Remy is starting it again.")
    }

    /// 2, 4, 8, 16 s, then every 30 s.
    static func retryDelay(afterFailures failures: Int) -> TimeInterval {
        min(recoverEvery, 2 * pow(2, Double(max(failures, 1) - 1)))
    }

    private func restartFailed(_ message: String) {
        failedRestarts += 1
        nextRecovery = ProcessInfo.processInfo.systemUptime + Self.retryDelay(afterFailures: failedRestarts)
        RequestLog.shared.write("voice_restart_failed", ["attempt": failedRestarts])
        faulted = true
        if wokeAt != nil {
            // A connection being tried again would open unseen behind the error.
            wokeAt = nil
            reopening = false
            microphone.relay.stop()
        }
        onState?(.error(message))
    }

    /// Whole words only, so "not talking to your sister" isn't a dismissal.
    /// Whether Live was speaking during any of the words, on the transcript clock.
    static func overlaps(_ fragments: [LiveTranscriptDelta], _ speech: [Range<Int>]) -> Bool {
        fragments.contains { fragment in speech.contains { $0.overlaps(fragment.startMs..<max(fragment.endMs, fragment.startMs + 1)) } }
    }

    static func dismisses(_ said: String) -> Bool {
        let words = said.lowercased().replacingOccurrences(of: "\u{2019}", with: "'")
            .components(separatedBy: CharacterSet.letters.union(CharacterSet(charactersIn: "'")).inverted)
            .filter { !$0.isEmpty }
        let spaced = " " + words.joined(separator: " ") + " "
        return dismissals.contains { spaced.contains(" \($0) ") }
    }

    /// Each clock hour's wake-word hits and confirmed wakes go to the request
    /// log when the next hour's first one arrives.
    private func countWake(confirmed: Bool) {
        let hour = Calendar.current.dateInterval(of: .hour, for: Date())?.start ?? Date()
        if hour != wakeHour.start {
            if wakeHour.hits + wakeHour.confirms > 0 {
                RequestLog.shared.write("wake_hour", ["hour": ISO8601DateFormatter().string(from: wakeHour.start),
                                                      "hits": wakeHour.hits, "confirms": wakeHour.confirms])
            }
            wakeHour = (hour, 0, 0)
        }
        if confirmed { wakeHour.confirms += 1 } else { wakeHour.hits += 1 }
    }

    private func since(_ moment: TimeInterval) -> Double {
        ((ProcessInfo.processInfo.systemUptime - moment) * 1000).rounded() / 1000
    }

    nonisolated private static func rms(_ buffer: AVAudioPCMBuffer) -> Double {
        guard let samples = buffer.floatChannelData?[0], buffer.frameLength > 0 else { return 0 }
        var sum: Float = 0
        for index in 0..<Int(buffer.frameLength) { sum += samples[index] * samples[index] }
        let db = 20 * log10(max(sqrt(sum / Float(buffer.frameLength)), 1e-6))
        return Double(min(max((db + 50) / 40, 0), 1))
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
