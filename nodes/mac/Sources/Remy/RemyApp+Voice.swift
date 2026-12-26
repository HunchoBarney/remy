import AppKit
import os
import RemyBuddy

extension RemyApp {
    @MainActor
    final class VoiceSession {
        private(set) lazy var engine = Voice(broker: HostedLiveSessions(baseURL: Services.keys, installToken: { try await Services.installToken() }))
        fileprivate lazy var messages = MessagesVoiceLane()
        fileprivate(set) var standbyIssue: String?
        /// Requests the Mac runs itself, by delegation id: their brain replies, if any, are dropped.
        fileprivate var local: Set<String> = []
        fileprivate var sentToBrain: Set<String> = []
        fileprivate var laneTasks: [String: Task<Void, Never>] = [:]
        /// Requests the Messages lane is working on, so stopping one stops its text (KAR-479).
        fileprivate var texting: Set<String> = []
        fileprivate var laneGeneration = 0
        fileprivate var windowLaneGeneration = 0
        fileprivate var minimizedWindow: (target: Windows.MinimizedWindow, at: ContinuousClock.Instant)?

        func clearRequests() {
            sentToBrain.removeAll()
            local.removeAll()
        }
    }

    var voice: Voice { voiceSession.engine }

    func wireVoiceReplies() {
        brain.onRunStatus = { [weak self] message in self?.home.status(message) }
        brain.onRunEnded = { [weak self] id in
            guard let self else { return }
            self.voice.cancelTurnTiming(id)
            if !self.home.isTyped(id) { self.voice.reply(to: id, text: "A newer request replaced this one.", quiet: true) }
            self.home.replaced(id: id)
        }
        brain.onFrame = { [weak self] png, run in self?.home.frame(png, run: run) }
        brain.onReplyWithoutHistory = { [weak self] id in self?.home.replyWithoutHistory(id: id) }
        brain.onRequestSent = { [weak self] id in self?.voice.timeSent(id) }
        brain.onToolTimed = { [weak self] id, started, ended in self?.voice.timeTool(id, started: started, ended: ended) }
        brain.onBrainMarks = { [weak self] id, marks in self?.voice.timeBrain(id, marks) }
        brain.onLocalSpeech = { [weak self] id, text, pointer in
            guard let self, !self.paused, !self.held, !self.voiceSession.local.contains(id), !self.home.isTyped(id) else { return }
            self.voice.briefing(text, pointer: pointer) { self.localSpeech.say($0) }
        }
        brain.onReply = { [weak self] id, text, state, _, quiet, brain in
            guard let self, !self.voiceSession.local.contains(id) else { return }
            if !self.paused, !self.home.isTyped(id) { self.voice.reply(to: id, text: text, quiet: quiet, brain: brain) }
            self.home.replied(id: id, text: text, state: state)
            guard !self.paused else { return }
            self.show(state == "confirm" ? .idle : state == "error" ? .error(text) : .done)
            if state != "confirm" {
                self.tools.endTypingTurn()
                Task { await self.tools.endRun() }
            }
        }
    }

    func wireVoice() {
        brain.offerClarification = voice.supportsClarification
        brain.onClarificationPrompt = { [weak self] prompt in
            guard let self else { return }
            guard !self.paused, !self.held else { return self.brain.retireClarification(prompt.selection) }
            self.voice.presentClarification(prompt)
        }
        brain.onClarificationRetired = { [weak self] selection in self?.voice.retireClarification(selection) }
        voice.onClarificationRetired = { [weak self] selection in self?.brain.retireClarification(selection) }
        voice.onClarificationAnswer = { [weak self] id, selection, answer, quiet in
            guard let self, !self.paused, !self.held else { return }
            self.home.requested(id: id, text: answer)
            self.brain.answerClarification(id: id, selection: selection, text: answer, quiet: quiet)
        }
        voice.captureConfirmation = { [weak self] in self?.brain.captureConfirmation(began: $0) }
        voice.onRequest = { [weak self] id, text, aside, trust in self?.request(id: id, text: text, aside: aside, trust: trust) }
        voice.canRestoreMinimizedWindow = { [weak self] in self?.restorableWindow != nil }
        voice.runOnMac = { [weak self] id, text in await self?.runOnMac(id: id, text: text) ?? .retryInLive }
        voice.takesOnMac = { [weak self] text in
            guard let self, let command = LaneCommand.match(text, scrolling: self.tools.scrolling, canRestoreMinimized: self.restorableWindow != nil,
                                                             app: self.appNamed) else { return false }
            if case .keepScrolling = command { return false }
            return true
        }
        voice.holdOpen = { [weak self] in self?.tools.scrolling ?? false }
        voice.onState = { [weak self] state in
            guard let self else { return }
            if case .error = state, !self.voice.armed {
                self.voiceSession.standbyIssue = Permission.microphone.granted ? "Microphone unavailable" : "Microphone access needed"
            }
            self.show(state)
        }
        voice.onConfirmedWake = { [weak self] in
            self?.localSpeech.stop()
            self?.onboarding.confirmedWake()
            self?.handsFreeTouches.confirmedWake()
        }
        voice.onLiveListening = { [weak self] live in self?.handsFreeTouches.live(live) }
        voice.onDisarmed = { [weak self] in self?.handsFreeTouches.stop() }
        voice.onLevel = { [weak self] level in
            guard let self else { return }
            self.buddy.level = self.buddy.state == .listening ? level : 0
            self.onboarding.level = self.buddy.level
        }
    }

    func wireVoiceControls() {
        buddyConfirmation.onChange = { [weak self] in self?.refreshBuddy() }
        buddy.onStop = { [weak self] id in
            if let id { self?.answerBuddy(id: id, yes: false) }
            self?.stopRun()
        }
        buddy.onApprove = { [weak self] id in self?.answerBuddy(id: id, yes: true) }
        buddy.onDecline = { [weak self] id in self?.answerBuddy(id: id, yes: false) }
        buddy.onClick = { [weak self] in self?.home.window.show() }
        if !UserDefaults.standard.bool(forKey: Self.buddyHiddenKey) { buddy.show() }
        home.ask = { [weak self] id, text, receipt, _ in self?.route(id: id, text: text, receipt: receipt) }
        home.answer = { [weak self] id, yes in self?.answer(yes ? "Yes, go ahead." : "No, don't do that.", id: id) }
        home.stop = { [weak self] run in
            guard let self, !self.paused else { return }
            guard let run else { return self.stopRun() }
            if self.voiceSession.texting.contains(run) { self.voiceSession.messages.stop() }
            self.voice.cancelRequest(run)
            self.brain.stopRun(run)
        }
        voiceSession.messages.sayQuestion = { [weak self] text, played in self?.voice.sayQuestion(text, played: played) ?? false }
        voiceSession.messages.answered = { [weak self] run, asked, playout in self?.voice.answered(run, asked: asked, after: playout) ?? false }
        voiceSession.messages.stopQuestion = { [weak self] text in self?.voice.stopQuestion(saying: text) }
        home.listen = { [weak self] in
            guard let self, self.started else { return "Finish setting up Remy to talk." }
            if let reason = self.startVoice() { return reason }
            return self.voice.listenNow() ? nil : "The microphone isn't ready. Try again."
        }
        home.permissionsChanged = { [weak self] in self?.refreshVoicePermission() }
        home.wake = { [weak self] in self?.wake.on ?? true }
        home.setWake = { [weak self] on in self?.setListening(on) }
    }

    /// The one place the microphone opens: never while paused, signed out of
    /// this Mac, or with Listen for "Hey Remy" off.
    @discardableResult
    func startVoice(allowSpeechAuthorization: Bool = false) -> String? {
        guard !paused else { return "Resume Remy to talk." }
        guard !signOutIntent.pending else { return Self.signingOutMessage }
        guard signInProblem == nil else { return "Sign in to talk to Remy." }
        guard wake.on else {
            show(.idle)
            return "Turn on Listen for “Hey Remy” in Settings to talk."
        }
        guard Permission.microphone.granted else {
            if voice.armed { voice.disarm() }
            voiceSession.standbyIssue = "Microphone access needed"
            let message = "Allow Remy to use the microphone in Settings, then try again."
            show(.error(message))
            return message
        }
        guard !voice.armed else { return nil }
        do {
            try voice.arm(allowSpeechAuthorization: allowSpeechAuthorization)
            voiceSession.standbyIssue = nil
            show(.idle)
            return nil
        } catch {
            voiceSession.standbyIssue = "Microphone unavailable"
            Self.log.error("microphone arm failed: \(error.localizedDescription, privacy: .private)")
            let message = "Remy couldn't start the microphone. Check that an input device is available, then try again."
            show(.error(message))
            return message
        }
    }

    private func refreshVoicePermission() {
        guard started, !paused, wake.on, !held else { return }
        guard voice.armed != Permission.microphone.granted else { return }
        startVoice()
    }

    func setListening(_ on: Bool) {
        guard on != wake.on else { return }
        wake.on = on
        onboarding.wakeEnabled = on
        showListen()
        home.settingsChanged()
        if on {
            if started { startVoice(allowSpeechAuthorization: true) }
            return
        }
        voice.disarm()
        if !held { show(.idle) }
    }

    /// Stops every request running on this Mac, telling Home why.
    func cancelLocalWork(_ why: String) {
        localSpeech.stop()
        voice.cancelTurnTiming()
        LocalConsent.shared.clear()
        voiceSession.messages.stop()
        voiceSession.laneGeneration += 1
        voiceSession.windowLaneGeneration &+= 1
        voiceSession.minimizedWindow = nil
        let pending = voiceSession.laneTasks
        voiceSession.laneTasks.removeAll()
        for (id, lane) in pending {
            lane.cancel()
            home.replied(id: id, text: why, state: "error", onMac: true)
        }
        tools.stopLocalWork()
    }

    func stopRun() {
        localSpeech.stop()
        guard !paused else { return }
        voiceSession.messages.stop()
        voice.cancelTurnTiming()
        voice.sleep()
        brain.stopRun()
        tools.stopScrolling()
    }

    private var restorableWindow: Windows.MinimizedWindow? {
        guard let minimizedWindow = voiceSession.minimizedWindow, ContinuousClock.now - minimizedWindow.at < .seconds(20) else { return nil }
        return minimizedWindow.target
    }

    /// A spoken request. While numbered badges are up, "next" steps through
    /// them here and a number goes to the brain as the target he picked;
    /// otherwise the request carries where he was looking.
    private func request(id: String, text: String, aside: String, trust: SpeechTrust) {
        guard !paused else { return }
        handsFreeTouches.request(id)
        switch eyes.reply(id: id, text: text) {
        case .next(let said)?:
            voiceSession.messages.forget()
            home.requested(id: id, text: text)
            if voiceSession.sentToBrain.remove(id) != nil { brain.stopRun(id) }
            guard voiceSession.local.insert(id).inserted else { return }
            if !home.isTyped(id) { voice.reply(to: id, text: said, quiet: false) }
            home.replied(id: id, text: said, state: "done")
        case .pick(let picked)?:
            route(id: id, text: text, lookingAt: picked, aside: aside, speech: trust)
        case nil:
            route(id: id, text: text, lookingAt: eyes.lookingAt(text), aside: aside, speech: trust)
        }
    }

    /// A short command (scroll, Back, sleep, open an app) runs here at once;
    /// anything else goes to the brain.
    private func route(id: String, text: String, lookingAt: Any? = nil, aside: String = "", speech: SpeechTrust? = nil, receipt: Bool = false) {
        guard !paused else { return }
        home.requested(id: id, text: text)
        guard !held else {
            home.replied(id: id, text: signOutIntent.pending ? Self.signingOutMessage : "Sign in to Remy to ask.", state: "error", onMac: true)
            return
        }
        handsFreeTouches.request(id)
        if case .final(let quiet, _)? = speech, let work = voiceSession.messages.take(text, run: id, quiet: quiet) {
            textOnMac(id: id, work)
            return
        }
        if speech == nil { voiceSession.messages.forget() }
        guard let command = LaneCommand.match(text, scrolling: tools.scrolling, canRestoreMinimized: restorableWindow != nil, app: appNamed) else {
            voiceSession.windowLaneGeneration &+= 1
            voiceSession.minimizedWindow = nil
            voiceSession.local.remove(id)
            tools.stopScrolling()
            voiceSession.sentToBrain.insert(id)
            brain.request(id: id, text: text, lookingAt: lookingAt, aside: aside, speech: speech, receipt: receipt)
            return
        }
        if voiceSession.sentToBrain.remove(id) != nil { brain.stopRun(id) }
        voiceSession.local.insert(id)
        guard voiceSession.laneTasks[id] == nil else { return }
        let typed = home.isTyped(id)
        if receipt { home.ok(id) }
        let window = beginWindowLane()
        let generation = voiceSession.laneGeneration
        voiceSession.laneTasks[id] = Task {
            guard !Task.isCancelled else { return }
            let (result, said) = await runLane(command, id: id, text: text, window: window)
            guard !Task.isCancelled, voiceSession.laneGeneration == generation else { return }
            if !typed { voice.reply(to: id, text: said, quiet: result.ok && command != .sleep) }
            if command == .sleep {
                do { try await Task.sleep(for: .seconds(3)) } catch { return }
                guard voiceSession.laneGeneration == generation else { return }
                voice.sleep()
            }
        }
    }

    /// A spoken text, or the yes or no to one, handled here and never by the brain (KAR-479).
    private func textOnMac(id: String, _ work: @escaping () async -> String?) {
        if voiceSession.sentToBrain.remove(id) != nil { brain.stopRun(id) }
        voiceSession.local.insert(id)
        guard voiceSession.laneTasks[id] == nil else { return }
        let generation = voiceSession.laneGeneration
        voiceSession.texting.insert(id)
        voiceSession.laneTasks[id] = Task {
            let said = await work()
            voiceSession.texting.remove(id)
            guard voiceSession.laneGeneration == generation, !Task.isCancelled else { return }
            voiceSession.laneTasks[id] = nil
            guard var said else { return }
            let asking = voiceSession.messages.ask(said, run: id)
            if case .unasked(let instead) = asking { said = instead }
            let failed = [MessagesOutcome.unconfirmed, .notSent, .accessDenied].contains { $0.spoken == said } || asking != .other && asking != .asking
            home.replied(id: id, text: said, state: failed ? "error" : "done", onMac: true)
            voice.reply(to: id, text: said, quiet: asking == .asking)
        }
    }

    private func beginWindowLane() -> (target: Windows.MinimizedWindow?, generation: Int) {
        let target = restorableWindow
        voiceSession.minimizedWindow = nil
        voiceSession.windowLaneGeneration &+= 1
        return (target, voiceSession.windowLaneGeneration)
    }

    /// Words the Mac heard after "Hey Remy" with no session open: one exact
    /// command runs here and nothing is said, since he sees it happen.
    /// A scroll that keeps going goes to Live, which keeps hearing the room
    /// for his "stop". Its id never goes to the brain, so no brain reply
    /// comes back for it.
    private func runOnMac(id: String, text: String) async -> LocalVoiceResult {
        guard !Task.isCancelled, !paused, !held,
              let command = LaneCommand.match(text, scrolling: tools.scrolling, canRestoreMinimized: restorableWindow != nil, app: appNamed) else { return .retryInLive }
        if case .keepScrolling = command { return .retryInLive }
        let (result, said) = await runLane(command, id: id, text: text, window: beginWindowLane(), shown: false)
        guard !Task.isCancelled, !paused else { return .retryInLive }
        if !result.ok, command == .restoreMinimized || result.unsure {
            home.requested(id: id, text: text)
            home.replied(id: id, text: said, state: "error", onMac: true)
            return .failed(said)
        }
        home.ranOnMac(id: id, text: text, reply: said, ok: result.ok)
        return result.ok ? .done : .retryInLive
    }

    /// The one app on this Mac a spoken name means, else nil.
    private func appNamed(_ said: String) -> String? {
        guard case .one(let found) = AppNames.match(said, among: AppNames.running.compactMap(\.localizedName) + AppNames.installed) else { return nil }
        return found
    }

    /// Runs one lane command and returns its result with the words for it.
    /// `shown`: Home gets its reply here.
    private func runLane(_ command: LaneCommand, id: String, text: String, window: (target: Windows.MinimizedWindow?, generation: Int), shown: Bool = true) async -> (result: NodeResult, said: String) {
        let started = ContinuousClock.now
        if !shown { handsFreeTouches.request(id) }
        var result: NodeResult
        do {
            switch command {
            case .scroll(let direction, let amount): result = try await tools.scrollPage(direction, amount: amount)
            case .keepScrolling(let direction): result = try await tools.startScrolling(direction)
            case .faster, .slower:
                tools.changeScrollRate(faster: command == .faster)
                result = NodeResult(text: command == .faster ? "Scrolling faster." : "Scrolling slower.")
            case .stopScrolling:
                tools.stopScrolling()
                result = NodeResult(text: "Stopped scrolling.")
            case .back: result = await tools.goBack()
            case .sleep: result = NodeResult(text: "Okay, going quiet. Say Hey Remy when you need me.")
            case .media(let key): result = await tools.media(key)
            case .system(let action): result = await SystemControls.run(["action": .string(action)]) { _ in .failed("That needs a yes first, so ask Remy for it.") }
            case .desktop(let to): result = await Desktops.go(to: to)
            case .open(let name): result = await tools.run("open_app", ["name": .string(name)])
            case .remyView(let view): result = await tools.run("remy_show_view", ["view": .string(view)])
            case .window(let action, let app):
                result = await tools.run("window", ["action": .string(action), "app": .string(app)]) { [weak self] target in
                    guard let self, !Task.isCancelled, !self.paused, self.voiceSession.windowLaneGeneration == window.generation else { return }
                    self.voiceSession.minimizedWindow = (target, .now)
                }
            case .restoreMinimized:
                let target = !Task.isCancelled && !paused && voiceSession.windowLaneGeneration == window.generation ? window.target : nil
                result = target?.restore() ?? .failed("I can't find the window I just minimized.")
            case .timer(let seconds): result = await tools.run("set_timer", ["seconds": .number(Double(seconds))])
            }
        } catch {
            result = .failed(error.localizedDescription)
        }
        if !Task.isCancelled, result.ok, !result.unsure, result.consent == nil {
            handsFreeTouches.action(command.touchAction, for: id)
        }
        let ms = (ContinuousClock.now - started).milliseconds
        Self.log.notice("lane \(String(describing: command), privacy: .public) ok=\(result.ok, privacy: .public) ms=\(ms, privacy: .public)")
        RequestLog.shared.write("lane", ["id": id, "text": text, "command": String(describing: command), "ok": result.ok, "ms": ms,
                                         "result": result.text ?? result.error ?? ""])
        let said = result.ok ? (result.text ?? "Done.") : result.error ?? "Remy couldn't finish that on this Mac and didn't get a reason. Try again."
        if shown, !Task.isCancelled {
            voiceSession.laneTasks[id] = nil
            home.replied(id: id, text: said, state: result.ok ? "done" : "error", onMac: true)
        }
        if !Task.isCancelled { await tools.endRun() }
        return (result, said)
    }

    func answerBuddy(id: String, yes: Bool) {
        guard !paused, !held, brain.connected, buddyConfirmation.beginAnswer(id: id) else { return }
        let request = "buddy-" + UUID().uuidString
        if yes { LocalConsent.shared.tapped(run: request) }
        brain.forward(["type": "confirm.answer", "id": id, "yes": yes, "request": request]) { [weak self] in
            self?.buddyConfirmation.answerFailed(id: id)
        }
    }

    /// The fallback for Home connected to a brain that doesn't send confirmations itself.
    private func answer(_ text: String, id: String) {
        guard !paused else { return }
        show(.thinking)
        brain.request(id: id, text: text)
    }
}
