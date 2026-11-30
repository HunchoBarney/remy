import AVFoundation
import Foundation
import Observation
import os
import RemyKit

/// Push-to-talk on the iPhone, on the Mac's voice path: a GPT-Live session
/// from jarvis-keys hears him while he holds the button (or after a tap, until
/// he taps again), and talks back. Live never acts. Each client delegation goes
/// to the brain with what he said, and the brain's reply goes back into the
/// session for Live to say. The session closes 20 s after the last word.
@MainActor @Observable
final class PhoneVoice {
    enum State: Equatable { case idle, connecting, listening, thinking, speaking }

    private static let log = Logger(subsystem: "com.karanvirkang.remy.ios", category: "voice")
    private static let closeAfter: TimeInterval = 20
    private static let trailing: TimeInterval = 0.6

    private(set) var state: State = .idle
    /// The mic is open: held, or latched by a tap.
    private(set) var hearing = false
    private(set) var latched = false
    private(set) var error: String?
    /// What he's saying now, as Live hears it.
    private(set) var partial = ""
    var onRequest: ((_ id: String, _ text: String) -> Void)?

    var isOpen: Bool { session != nil }

    private let broker = HostedLiveSessions(baseURL: Services.keys, installToken: { try await Services.installToken() })
    private var session: LiveSession?
    private var transport: WebRTCLiveTransport?
    private var heard = ""
    private var working: Set<String> = []
    private var inFlight: (id: String, text: String, at: TimeInterval)?
    private var lastActivity = ProcessInfo.processInfo.systemUptime
    private var watchdog: Task<Void, Never>?
    /// Counts ends, so an open that was waiting on the mic permission when
    /// the voice ended (Done, sign-out) never starts a session after it.
    private var generation = 0

    /// Finger down: open the mic, connecting first if there's no session.
    func press() {
        error = nil
        hearing = true
        lastActivity = now
        if let transport { transport.hears = true; state = .listening; return }
        Task { await open() }
    }

    /// Finger up after a hold: the mic closes and Live answers what it heard.
    func release() {
        guard !latched else { return }
        hearing = false
        transport?.hears = false
        lastActivity = now
    }

    /// A tap that already opened the mic keeps it open until the next tap.
    func latch() {
        latched = true
    }

    /// A tap: the mic stays open until the next tap.
    func toggle() {
        if latched {
            latched = false
            release()
        } else {
            latched = true
            press()
        }
    }

    /// The brain's answer to a request. Spoken when it was a voice request.
    func reply(to id: String, text: String, quiet: Bool) {
        let delegated = working.remove(id) != nil
        if inFlight?.id == id { inFlight = nil }
        guard delegated, let session else { return }
        lastActivity = now
        if state == .thinking { state = .speaking }
        session.send(LiveAppend(kind: quiet ? .thinking : .commentary, content: text, delegationID: id))
    }

    func end() {
        generation += 1
        latched = false
        hearing = false
        transport?.hears = false
        let closing = session
        session = nil
        transport = nil
        working.removeAll()
        inFlight = nil
        heard = ""
        partial = ""
        watchdog?.cancel()
        state = .idle
        Task {
            _ = await closing?.close()
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        }
    }

    private var now: TimeInterval { ProcessInfo.processInfo.systemUptime }

    /// `retrying`: the first session failed to start, and this is the one quiet retry before saying so.
    private func open(retrying: Bool = false) async {
        guard session == nil else { return }
        let generation = generation
        let granted = await AVAudioApplication.requestRecordPermission()
        guard generation == self.generation, session == nil else { return }
        guard granted else {
            hearing = false
            latched = false
            error = "Remy can't hear you. Turn on the microphone for Remy in Settings."
            return
        }
        do {
            let audio = AVAudioSession.sharedInstance()
            try audio.setCategory(.playAndRecord, mode: .voiceChat, options: [.defaultToSpeaker, .allowBluetoothHFP])
            try audio.setActive(true)
        } catch {
            Self.log.error("audio_session \(error.localizedDescription, privacy: .public)")
        }
        let transport = WebRTCLiveTransport()
        transport.hears = hearing
        let session = LiveSession(transport: transport, broker: broker,
                                  config: LiveSessionConfig(instructions: Self.instructions, idleTimeoutS: 5))
        self.session = session
        self.transport = transport
        state = .connecting
        session.onEvent = { [weak self, weak session] event in
            guard let self, let session, self.session === session else { return }
            self.receive(event)
        }
        do {
            try await session.start()
            guard self.session === session else { return }
            state = hearing ? .listening : .thinking
            lastActivity = now
            watch()
        } catch {
            Self.log.error("live_start_failed \(error.localizedDescription, privacy: .public)")
            guard self.session === session else { return }
            if !retrying {
                self.session = nil
                self.transport = nil
                Task { _ = await session.close() }
                try? await Task.sleep(for: .milliseconds(500))
                guard generation == self.generation, self.session == nil else { return }
                if hearing || latched {
                    Self.log.notice("live_start_retry")
                    return await open(retrying: true)
                }
            }
            guard generation == self.generation else { return }
            end()
            self.error = "Remy's voice couldn't connect. Try again."
        }
    }

    private func watch() {
        watchdog?.cancel()
        watchdog = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(500))
                guard let self, self.session != nil else { return }
                if !self.hearing, self.working.isEmpty, self.now - self.lastActivity > Self.closeAfter {
                    Self.log.notice("live_idle_close")
                    return self.end()
                }
            }
        }
    }

    private func receive(_ event: LiveSessionEvent) {
        switch event {
        case .inputTranscript(let delta):
            lastActivity = now
            if var flight = inFlight, now - flight.at < Self.trailing {
                flight.text += delta.text
                inFlight = flight
            } else {
                heard += delta.text
                partial = heard.trimmingCharacters(in: .whitespacesAndNewlines)
            }
            if hearing { state = .listening }
        case .outputTranscript:
            lastActivity = now
            if working.isEmpty { state = .speaking }
        case .delegation(let delegation):
            lastActivity = now
            working.insert(delegation.id)
            state = .thinking
            let text = heard.trimmingCharacters(in: .whitespacesAndNewlines)
            heard = ""
            partial = ""
            inFlight = (delegation.id, text, now)
            Task { [weak self] in
                try? await Task.sleep(for: .milliseconds(Int(Self.trailing * 1000)))
                guard let self, let flight = self.inFlight, flight.id == delegation.id else { return }
                let said = flight.text.trimmingCharacters(in: .whitespacesAndNewlines)
                if said.isEmpty { self.reply(to: delegation.id, text: "I didn't catch that. Say it again?", quiet: false) }
                else { self.onRequest?(delegation.id, said) }
            }
        case .paused:
            if !hearing, working.isEmpty { state = .idle }
        case .resumed:
            if hearing { state = .listening }
        case .error(let error):
            Self.log.error("live_error \(error.type, privacy: .public) \(error.message, privacy: .public)")
        case .closed:
            end()
        case .started, .usage:
            break
        }
    }

    static let instructions = """
        You are Remy, a calm, friendly voice for a personal agent. The person is talking to you on their iPhone, holding a button while they speak. Talk like a person: short, warm, natural. One short sentence at a time.

        Delegation policy:
        Backend tools:
        - Remy: their connected apps (mail, calendar, messages, Slack, tasks and more), the web, what Remy remembers about them, and their Mac or PC when it's on ("on my Mac", "on my PC").

        Delegate to the backend when:
        - The person asks for anything to be done, looked up, sent, scheduled, remembered or changed, asks about their day, mail or messages, corrects what was just done, or says stop or cancel.
        - The person answers a question the backend asked (like "yes, send it"). Delegate their answer.

        Do not delegate when:
        - It's plain conversation or a fact you know. Answer it yourself.

        When you delegate, say at most two or three words first, like "On it." Then wait. Never say something is done before the backend's result arrives, and never guess the result.
        When the backend's result arrives, say it in your own words, briefly. Keep any "according to" it gives, naming the same site: that's where a fact came from. Never add a source it didn't give. If it asks a question, ask it.

        Interruption policy: stop speaking as soon as the person talks.
        """
}
