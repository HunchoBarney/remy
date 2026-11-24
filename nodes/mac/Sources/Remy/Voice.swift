import AVFoundation
import Foundation
import os

/// The voice front end: Vosk hears "Hey Remy" on the Mac, a GPT-Live
/// session hears the rest of the breath (the relay plays it in from just
/// after the wake phrase) and talks back. Live never acts. Each client
/// delegation goes to the brain with what the person said, and the brain's
/// reply goes back into the session for Live to say in its own voice.
@MainActor
final class Voice {
    private static let log = Logger(subsystem: "com.karanvirkang.remy", category: "voice")
    static let name = "Remy"
    /// A session nobody has spoken in, with no request in flight, closes after this.
    private static let idleClose: TimeInterval = 25

    var onRequest: ((_ id: String, _ text: String) -> Void)?
    var onState: ((RemyState) -> Void)?
    var onLevel: ((Double) -> Void)?

    private let microphone = LiveMicrophone()
    private let wakeWord = VoskWakeWordDetector()
    private let broker: HostedLiveSessions
    private var session: LiveSession?
    private var armed = false
    /// What the person said since the last delegation.
    private var heard = ""
    private var working: Set<String> = []
    private var lastActivity = ProcessInfo.processInfo.systemUptime
    private var wokeAt: TimeInterval?
    private var watchdog: Task<Void, Never>?

    init(broker: HostedLiveSessions) {
        self.broker = broker
    }

    func arm() throws {
        guard !armed else { return }
        let detector = wakeWord
        let level = OSAllocatedUnfairLock(initialState: Double(0))
        microphone.onInput = { buffer, time in
            detector.hear(buffer, at: time)
            let rms = Self.rms(buffer)
            level.withLock { $0 = rms }
        }
        try microphone.start()
        try listenForWake()
        armed = true
        watchdog = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(150))
                guard let self else { return }
                if self.session != nil { self.onLevel?(level.withLock { $0 }) }
                self.closeIfIdle()
            }
        }
    }

    func disarm() {
        armed = false
        watchdog?.cancel()
        wakeWord.stop()
        microphone.stop()
        let closing = session
        session = nil
        Task { _ = await closing?.close() }
    }

    /// Puts the brain's answer to one delegation into the conversation for Live to say.
    func reply(to id: String, text: String) {
        let delegated = working.remove(id) != nil
        lastActivity = ProcessInfo.processInfo.systemUptime
        session?.send(LiveAppend(kind: .commentary, content: text, delegationID: delegated ? id : nil))
    }

    // MARK: wake and session

    private func listenForWake() throws {
        try wakeWord.start(name: Self.name) { [weak self] moment in self?.wake(at: moment) }
    }

    private func wake(at moment: TimeInterval) {
        guard armed, session == nil else { return }
        Self.log.notice("wake")
        wakeWord.stop()
        microphone.relay.capture(since: moment)
        wokeAt = moment
        heard = ""
        onState?(.listening)
        let session = LiveSession(transport: WebRTCLiveTransport(), broker: broker,
                                  config: LiveSessionConfig(instructions: Self.instructions, idleTimeoutS: 8))
        self.session = session
        lastActivity = ProcessInfo.processInfo.systemUptime
        session.onEvent = { [weak self, weak session] event in
            guard let self, let session, self.session === session else { return }
            self.receive(event)
        }
        Task { [weak self] in
            do {
                try await session.start()
                guard let self, self.session === session else { return }
                self.microphone.relay.startSending()
                Self.log.notice("live_started after=\(self.since(moment), privacy: .public)s")
            } catch {
                Self.log.error("live_start_failed \(error.localizedDescription, privacy: .public)")
                guard let self, self.session === session else { return }
                self.onState?(.error("Remy's voice couldn't connect."))
                self.ended()
            }
        }
    }

    private func receive(_ event: LiveSessionEvent) {
        let now = ProcessInfo.processInfo.systemUptime
        switch event {
        case .inputTranscript(let delta):
            lastActivity = now
            heard += delta.text
            onState?(.listening)
        case .outputTranscript:
            lastActivity = now
            if let wokeAt {
                Self.log.notice("live_first_word after=\(self.since(wokeAt), privacy: .public)s")
                self.wokeAt = nil
            }
        case .delegation(let delegation):
            lastActivity = now
            working.insert(delegation.id)
            onState?(.thinking)
            if let wokeAt { Self.log.notice("live_delegated after=\(self.since(wokeAt), privacy: .public)s") }
            // The input transcript can trail the delegation by a moment.
            Task { [weak self] in
                try? await Task.sleep(for: .milliseconds(350))
                guard let self else { return }
                let text = self.heard.trimmingCharacters(in: .whitespacesAndNewlines)
                self.heard = ""
                guard !text.isEmpty else {
                    self.reply(to: delegation.id, text: "I didn't catch that. Say it again?")
                    return
                }
                self.onRequest?(delegation.id, text)
            }
        case .resumed:
            lastActivity = now
            onState?(.listening)
        case .error(let error):
            Self.log.error("live_error \(error.type, privacy: .public) \(error.message, privacy: .public)")
        case .closed(let reason, _):
            Self.log.notice("live_closed \(String(describing: reason), privacy: .public)")
            ended()
        case .started, .paused, .usage:
            break
        }
    }

    private func closeIfIdle() {
        guard let session, working.isEmpty,
              ProcessInfo.processInfo.systemUptime - lastActivity > Self.idleClose else { return }
        Self.log.notice("live_idle_close")
        ended(closing: session)
    }

    private func ended(closing: LiveSession? = nil) {
        session = nil
        working.removeAll()
        wokeAt = nil
        microphone.relay.stop()
        onState?(.idle)
        Task { [weak self] in
            _ = await closing?.close()
            guard let self, self.armed else { return }
            do {
                try self.microphone.start()
                try self.listenForWake()
            } catch {
                Self.log.error("microphone_restart_failed \(error.localizedDescription, privacy: .public)")
                self.onState?(.error("The microphone stopped."))
            }
        }
    }

    private func since(_ moment: TimeInterval) -> Double {
        ((ProcessInfo.processInfo.systemUptime - moment) * 1000).rounded() / 1000
    }

    nonisolated private static func rms(_ buffer: AVAudioPCMBuffer) -> Double {
        guard let samples = buffer.floatChannelData?[0], buffer.frameLength > 0 else { return 0 }
        var sum: Float = 0
        for index in 0..<Int(buffer.frameLength) { sum += samples[index] * samples[index] }
        let db = 20 * log10(max(sqrt(sum / Float(buffer.frameLength)), 1e-6))
        return Double(min(max((db + 55) / 50, 0), 1))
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

        Do not delegate when:
        - It's plain conversation or a fact you know. Answer it yourself.
        - The person is complaining or chatting; respond kindly, and delegate only if they ask for something to be done.

        When you delegate, say at most two or three words first, like "On it." Then wait. Never say something is done before the backend's result arrives, and never guess the result.
        When the backend's result arrives, say it in your own words, briefly. If it asks a question, ask it.

        Interruption policy: stop speaking as soon as the person talks.
        """
}
