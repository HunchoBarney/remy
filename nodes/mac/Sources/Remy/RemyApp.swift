import AppKit
import ApplicationServices
import Carbon.HIToolbox
import os
import RemyBuddy
import SystemConfiguration

@main
@MainActor
final class RemyApp: NSObject, NSApplicationDelegate, NSMenuDelegate {
    private static let log = Logger(subsystem: "com.karanvirkang.remy", category: "app")
    /// Home's Settings → Show Remy on screen, off.
    private static let buddyHiddenKey = "buddy.hidden"
    private static let signedOutKey = "account.signedOutHere"
    private static let pausedKey = "remy.paused"

    static func main() {
        if CommandLine.arguments.contains("--desktop-replay") {
            #if DEBUG
            DesktopReplay.run()
            #else
            exit(64)
            #endif
        }
        #if DEBUG
        if Services.isEvalBundle || CommandLine.arguments.contains("--eval") { EvalHarness.run(CommandLine.arguments) }
        #endif
        if CommandLine.arguments.contains("--remove-remy") { Uninstaller.runFromCommandLine() }
        if CommandLine.arguments.contains("--release-check") { ReleaseCheck.run() }
        if CommandLine.arguments.contains("--screen-recording-granted") { exit(CGPreflightScreenCaptureAccess() ? 0 : 1) }
        #if DEBUG
        if CommandLine.arguments.contains("--tool") { Harness.run(CommandLine.arguments) }
        if CommandLine.arguments.contains("--home-shots") { HomeHarness.run(CommandLine.arguments) }
        if CommandLine.arguments.contains("--gaze-shots") { GazeHarness.shots(CommandLine.arguments) }
        if CommandLine.arguments.contains("--gaze-check") { GazeHarness.check(CommandLine.arguments) }
        if CommandLine.arguments.contains("--onboarding-shots") || CommandLine.arguments.contains("--onboarding-film") { OnboardingHarness.run(CommandLine.arguments) }
        #endif
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        if let installer = RemyInstall.intercept(Bundle.main) {
            app.delegate = installer
            withExtendedLifetime(installer) { app.run() }
            return
        }
        let delegate = RemyApp()
        app.delegate = delegate
        app.run()
    }

    private let tools = NodeTools()
    private let messages = MessagesVoiceLane()
    private let handsFreeTouches = HandsFreeTouchMonitor()
    private let tvPairing = TVPairing()
    private lazy var onboarding = Onboarding(tv: tvPairing, fresh: { _ in await ScreenRecordingGrant.fresh() })
    /// Other devices asking to join with this Mac's code.
    private let deviceJoins = DeviceJoins()
    private let remoteConfirmations = RemoteConfirmations()
    private let resumeOffers = ResumeOffers()
    private var checkingSignIn = false
    private var signInProblem: Account.Status?
    private var signInMessage: String? { signInProblem?.signInMessage }
    private lazy var recoveryOnboarding = Onboarding(tv: tvPairing)
    private lazy var recoveryItem = menuItem("Sign In…", #selector(recoverSignIn))
    private let feedback = FeedbackWindow()
    private var started = false
    private lazy var brain = BrainLink(tools: tools)
    private lazy var voice = Voice(broker: HostedLiveSessions(baseURL: Services.keys, installToken: { try await Services.installToken() }))
    private let buddy = RemyBuddy()
    private let buddyConfirmation = BuddyConfirmation()
    private var buddyStatus: RemyState = .idle
    private var relinkTask: Task<Void, Never>?
    private lazy var home = HomeLink(brain: brain)
    private let nextEvent = NextEventItem()
    private let offerAlerts = OfferAlerts()
    private let localSpeech = LocalSpeech()
    private let place = MacPlace.shared
    private let eyes = Eyes()
    /// Whether the brain offers TV control to this home, which shows it in Labs.
    private var tvAllowed = false
    private var hotKey: HotKey?
    private let diagnostics = Diagnostics()
    private lazy var updates = Updates()
    private var statusItem: NSStatusItem?
    private var settingsKeyMonitor: Any?
    private let statusLine = NSMenuItem(title: "Starting…", action: nil, keyEquivalent: "")
    private let connectionLine = NSMenuItem(title: "Connecting…", action: nil, keyEquivalent: "")
    private var hasConnected = false
    private var standbyIssue: String?
    private lazy var pauseItem = NSMenuItem(title: "Pause Remy", action: #selector(togglePause), keyEquivalent: "")
    private let approvalPrompt = NSMenuItem()
    private lazy var approvalActions = [
        menuItem("Approve", #selector(approveBuddyFromMenu(_:))),
        menuItem("Not now", #selector(declineBuddyFromMenu(_:))),
        menuItem("Stop", #selector(stopBuddyFromMenu(_:))),
    ]
    private let approvalDivider = NSMenuItem.separator()
    private let wake = ListenForWake()
    private lazy var listenItem = menuItem("Listen for “Hey Remy”", #selector(toggleListen))
    private lazy var desktopItem = menuItem("Start Live Screen Session", #selector(toggleDesktop))
    private lazy var windowVideoItem = menuItem("Watch the Front Window in Live Sessions", #selector(toggleWindowVideo))
    private lazy var recalibrateItem = menuItem("Recalibrate Eyes…", #selector(recalibrateEyes))
    private var paused = UserDefaults.standard.bool(forKey: RemyApp.pausedKey)
    /// Signed out from Home's Settings: sign-in stays required, across relaunches, until this Mac signs in again.
    private var signedOutHere: Bool {
        get { UserDefaults.standard.bool(forKey: Self.signedOutKey) }
        set { UserDefaults.standard.set(newValue, forKey: Self.signedOutKey) }
    }
    private let signOutIntent = SignOutIntent()
    private static let signingOutMessage = "Finishing sign-out. Remy will ask you to sign in once it reaches its home."
    /// Signed out or signing out: the microphone, the brain link and new work on this Mac stay closed.
    private var held: Bool { signInProblem != nil || signOutIntent.pending }

    func applicationDidFinishLaunching(_ notification: Notification) {
        Self.log.notice("launch mic=\(Permission.microphone.granted, privacy: .public) ax=\(Permission.accessibility.granted, privacy: .public) screen=\(Permission.screenRecording.granted, privacy: .public)")
        LegacyDefaults.migrateOnce()
        wireOfferAlerts()
        diagnostics.start()
        handsFreeTouches.pruneOldFiles()
        OpenAtLogin.turnOnOnce()
        home.paused(paused)
        tools.showRemyView = { [weak self] view, live in
            guard let self, !self.held else { return .failed("Remy's window isn't available here.") }
            return await self.home.window.showVerified(view, live: live)
        }
        buildMenu()
        nextEvent.openHome = { [weak self] in self?.home.window.show() }
        nextEvent.paused = paused
        nextEvent.start()
        SystemControls.resumeWifiRestore()
        brain.onStatus = { [weak self] state in self?.show(state) }
        brain.onActionCompleted = { [weak self] request, action in self?.handsFreeTouches.action(action, for: request) }
        place.onChange = { [weak self] place in self?.reportPlace(place) }
        brain.onRetry = { [weak self] date in self?.home.retrying(at: date) }
        brain.onConnected = { [weak self] up in
            if up {
                self?.hasConnected = true
            }
            if !up { self?.buddyConfirmation.clear() }
            self?.refreshMenuStatus()
            self?.home.connected(up)
            if !up {
                self?.deviceJoins.disconnected()
                self?.remoteConfirmations.disconnected()
                self?.resumeOffers.disconnected()
            }
            if up, self?.onboarding.step == .apps { self?.onboarding.apps.refresh() }
            if up, self?.onboarding.step == .devices, self?.onboarding.devices.link == nil { self?.onboarding.devices.start() }
            if up, let place = self?.place.cached { self?.reportPlace(place) }
            if up { self?.relinkIfNeeded() }
        }
        brain.onRefused = { [weak self] in self?.signInAgain() }
        brain.onHome = { [weak self] message in
            guard let self else { return }
            if let object = message.foundation as? [String: Any],
               self.remoteConfirmations.fromBrain(object) || self.deviceJoins.fromBrain(object) || self.resumeOffers.fromBrain(object)
                || self.onboarding.apps.fromBrain(object) || self.onboarding.devices.fromBrain(object) { return }
            if let object = message.foundation as? [String: Any], self.offerAlerts.fromBrain(object) { return }
            if !self.paused, !self.held { self.buddyConfirmation.fromBrain(message) }
            self.home.fromBrain(message)
        }
        wireOnboarding()
        deviceJoins.send = { [weak self] message, failed in self?.brain.forward(message, failed: failed) }
        resumeOffers.send = { [weak self] message, failed in self?.brain.forward(message, failed: failed) }
        remoteConfirmations.send = { [weak self] message, failed in
            guard let self else { return failed() }
            self.brain.forward(message, failed: failed)
        }
        brain.onRunStatus = { [weak self] message in self?.home.status(message) }
        brain.onDesktopChanged = { [weak self] active in
            guard let self else { return }
            self.statusItem?.length = active ? NSStatusItem.variableLength : NSStatusItem.squareLength
            self.statusItem?.button?.imagePosition = active ? .imageLeading : .imageOnly
            self.statusItem?.button?.title = active ? " Live" : ""
            self.statusItem?.button?.setAccessibilityLabel(active ? "Remy, watching the front window" : "Remy")
            if active { self.voice.screenSessionStarted() }
            else {
                self.cancelLocalWork("Screen session ended. Check any step in progress.")
                self.voice.sleep()
            }
            self.refreshMenuStatus()
        }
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
            guard let self, !self.paused, !self.held, !self.local.contains(id), !self.home.isTyped(id) else { return }
            self.voice.briefing(text, pointer: pointer) { self.localSpeech.say($0) }
        }
        brain.onReply = { [weak self] id, text, state, _, quiet, brain in
            guard let self, !self.local.contains(id) else { return }
            if !self.paused, !self.home.isTyped(id) { self.voice.reply(to: id, text: text, quiet: quiet, brain: brain) }
            self.home.replied(id: id, text: text, state: state)
            guard !self.paused else { return }
            self.show(state == "confirm" ? .idle : state == "error" ? .error(text) : .done)
            if state != "confirm" {
                self.tools.endTypingTurn()
                Task { await self.tools.endRun() }
            }
        }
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
        voice.desktopActive = { [weak self] in self?.brain.desktop?.authorized == true }
        voice.onBargeIn = { [weak self] in self?.localSpeech.stop() }
        voice.onInputHold = { [weak self] in self?.brain.holdDesktopInput($0) }
        voice.onStop = { [weak self] in
            guard let self else { return false }
            let handled = self.brain.stopSingleDesktopRun() || self.tools.scrolling
            self.tools.stopScrolling()
            return handled
        }
        voice.onEndDesktop = { [weak self] in self?.brain.desktop?.stop() }
        voice.onInterrupt = { [weak self] id in
            guard let self else { return false }
            if self.brain.interruptVoice(id) { return true }
            guard self.brain.desktop != nil else { return false }
            guard let task = self.laneTasks.removeValue(forKey: id) else { return false }
            task.cancel()
            if self.texting.contains(id) { self.messages.stop() }
            self.tools.stopScrolling()
            self.home.replied(id: id, text: "Stopped. Check any step already in progress.", state: "done", onMac: true)
            return true
        }
        voice.onEarlyFocus = { [weak self] id, name in
            guard let self, let watch = self.brain.desktop, watch.authorized, !self.paused, !self.held,
                  self.buddyConfirmation.current == nil, self.laneTasks.isEmpty, await DesktopSpeech.focus(name),
                  !Task.isCancelled, self.brain.desktop === watch, watch.authorized else { return }
            self.brain.focusedDuringSpeech(id, app: name)
        }
        voice.canRestoreMinimizedWindow = { [weak self] in self?.restorableWindow != nil }
        voice.runOnMac = { [weak self] id, text in await self?.runOnMac(id: id, text: text) ?? .retryInLive }
        voice.takesOnMac = { [weak self] text in
            guard let self, let command = LaneCommand.match(text, scrolling: self.tools.scrolling, canRestoreMinimized: self.restorableWindow != nil,
                                                             app: self.appNamed) else { return false }
            if case .keepScrolling = command { return false }
            return true
        }
        voice.holdOpen = { [weak self] in self?.tools.scrolling == true || self?.brain.hasDesktopWork == true }
        voice.onState = { [weak self] state in
            guard let self else { return }
            if case .error = state, !self.voice.armed {
                self.standbyIssue = Permission.microphone.granted ? "Microphone unavailable" : "Microphone access needed"
            }
            self.show(state)
        }
        voice.onConfirmedWake = { [weak self] in
            self?.localSpeech.stop()
            self?.onboarding.confirmedWake()
            self?.handsFreeTouches.confirmedWake()
        }
        voice.onLiveListening = { [weak self] live in
            self?.handsFreeTouches.live(live)
            if !live { self?.brain.desktop?.stop() }
        }
        voice.onDisarmed = { [weak self] in
            self?.handsFreeTouches.stop()
            self?.brain.desktop?.stop()
        }
        voice.onLevel = { [weak self] level in
            guard let self else { return }
            self.buddy.level = self.buddy.state == .listening ? level : 0
            self.onboarding.level = self.buddy.level
        }
        buddyConfirmation.onChange = { [weak self] in self?.refreshBuddy() }
        buddy.onStop = { [weak self] id in
            if let id { self?.answerBuddy(id: id, yes: false) }
            self?.stopRun()
        }
        buddy.onApprove = { [weak self] id in self?.answerBuddy(id: id, yes: true) }
        buddy.onDecline = { [weak self] id in self?.answerBuddy(id: id, yes: false) }
        buddy.onClick = { [weak self] in self?.home.window.show() }
        if !UserDefaults.standard.bool(forKey: Self.buddyHiddenKey) { buddy.show() }
        home.ask = { [weak self] id, text, receipt in self?.route(id: id, text: text, receipt: receipt) }
        home.answer = { [weak self] id, yes in self?.answer(yes ? "Yes, go ahead." : "No, don't do that.", id: id) }
        home.stop = { [weak self] run in
            guard let self, !self.paused else { return }
            guard let run else { return self.stopRun() }
            if self.texting.contains(run) { self.messages.stop() }
            self.voice.cancelRequest(run)
            self.brain.stopRun(run)
        }
        messages.sayQuestion = { [weak self] text, played in self?.voice.sayQuestion(text, played: played) ?? false }
        messages.answered = { [weak self] run, asked, playout in self?.voice.answered(run, asked: asked, after: playout) ?? false }
        messages.stopQuestion = { [weak self] text in self?.voice.stopQuestion(saying: text) }
        home.listen = { [weak self] in
            guard let self, self.started else { return "Finish setting up Remy to talk." }
            if let reason = self.startVoice() { return reason }
            return self.voice.listenNow() ? nil : "The microphone isn't ready. Try again."
        }
        home.permissionsChanged = { [weak self] in self?.refreshVoicePermission() }
        home.wake = { [weak self] in self?.wake.on ?? true }
        home.setWake = { [weak self] on in self?.setListening(on) }
        home.eyes = { [weak self] in self?.eyes.settings }
        home.setEyes = { [weak self] on in self?.eyes.setEnabled(on) }
        home.calibrateEyes = { [weak self] in self?.eyes.calibrate() }
        eyes.onChange = { [weak self] in
            self?.home.settingsChanged()
            self?.showEyesMenu()
        }
        brain.onFeatures = { [weak self] types in
            self?.eyes.allowed = Eyes.shipped && types.contains("eyes")
            self?.eyes.buttons = Eyes.shipped && types.contains("eyes.buttons")
            self?.tvAllowed = types.contains("tv")
            self?.onboarding.tvEnabled = types.contains("tv") || TVSettings(.standard).enabled
            self?.onboarding.devicesEnabled = types.contains("devices.link")
            self?.home.settingsChanged()
        }
        home.tv = { [weak self] in self?.tvAllowed == true ? TVPairing.homeSettings() : nil }
        home.tvRequest = { [weak self] type, message in
            guard let self else { return }
            Task {
                guard await self.tvPairing.handle(type, message, reply: { self.home.window.send($0) }) else { return }
                self.home.settingsChanged()
                if type == "tv.settings", !self.paused, !self.held {
                    self.brain.stop()
                    self.brain.start()
                }
            }
        }
        tvPairing.onChange = { [weak self] state in
            guard let self else { return }
            if let message = self.tvPairing.homeEvent(state) { self.home.window.send(message) }
            guard case .connected = state else { return }
            if !TVSettings(.standard).enabled {
                UserDefaults.standard.set(true, forKey: "tv.enabled")
                if !self.paused, !self.held {
                    self.brain.stop()
                    self.brain.start()
                }
            }
            self.home.settingsChanged()
        }
        Feedback.gaze = { [weak self] in self?.eyes.diagnostics ?? [:] }
        eyes.read = { [weak self] pid, window in await self?.tools.gazeTargets(pid: pid, window: window) ?? [] }
        home.pause = { [weak self] on in
            guard let self, on != self.paused else { return }
            self.togglePause()
        }
        home.native = { [weak self] in
            SettingsSnapshot(
                mac: SCDynamicStoreCopyComputerName(nil, nil) as String? ?? "This Mac",
                version: SettingsSnapshot.version(Bundle.main.infoDictionary ?? [:]),
                login: OpenAtLogin.state,
                crashReports: UserDefaults.standard.bool(forKey: CrashReportUploader.consentKey),
                floating: !UserDefaults.standard.bool(forKey: Self.buddyHiddenKey),
                menuEvents: self?.nextEvent.on ?? true,
                alerts: self?.offerAlerts.snapshot ?? .init())
        }
        home.setNative = { [weak self] key, on in
            guard let self else { return }
            switch key {
            case .login:
                if OpenAtLogin.state == .approvalRequired { OpenAtLogin.openApprovalSettings() } else { try OpenAtLogin.set(on) }
            case .crashReports: self.setCrashReports(on)
            case .floating:
                UserDefaults.standard.set(!on, forKey: Self.buddyHiddenKey)
                if on { self.buddy.show() } else { self.buddy.hide() }
            case .menuEvents: self.nextEvent.on = on
            case .alertsNotify:
                self.offerAlerts.settings.notify = on
                if on { Task { await OfferAlerts.ask(); await self.offerAlerts.refreshPermission(); self.home.settingsChanged() } }
            case .alertsSpeak: self.offerAlerts.settings.speak = on
            case .alertsQuietNights: self.offerAlerts.settings.quietNights = on
            }
        }
        home.checkUpdates = { [weak self] in
            guard let self, self.updates.available else { return false }
            self.updates.checkForUpdates()
            return true
        }
        home.exportLogs = { [weak self] in self?.diagnostics.exportLogs() }
        home.signOut = { [weak self] in await self?.signOut() ?? .failed }
        home.held = { [weak self] in self?.held ?? false }
        home.remove = { Uninstaller.remove() }
        hotKey = HotKey(key: kVK_Space, modifiers: controlKey | optionKey) { [weak self] in self?.home.window.toggle() }
        Task { [weak self] in
            guard let self else { return }
            if self.signOutIntent.pending {
                self.holdForSignOut()
                await self.finishSignOut()
            } else {
                await self.setUp()
            }
        }
    }

    private func setUp() async {
        var account = await Account.status()
        guard signInProblem == nil, !signOutIntent.pending else { return }
        if account == .signedIn { signedOutHere = false } else if signedOutHere { account = .signedOut }
        if account.needsReplacement {
            switch await Relink.recover() {
            case .adopted: account = .signedIn
            case .retry: account = .unknown
            case .none:
                requireSignIn(account)
                return
            }
        }
        if account == .signedOut { markSignInProblem(account) }
        showSetup(account: account)
    }

    private func showSetup(account: Account.Status) {
        let steps = Onboarding.steps(account: account)
        if steps.isEmpty {
            UserDefaults.standard.set(true, forKey: Onboarding.doneKey)
            startAfterSetup()
        } else {
            onboarding.wakeEnabled = wake.on
            onboarding.onSignedIn = { [weak self] in self?.clearSignInProblem() }
            onboarding.show(steps) { [weak self] in self?.startAfterSetup() }
        }
    }

    private func startAfterSetup() {
        started = true
        startServices()
    }

    private func startServices() {
        guard started, !paused, !held else { return }
        brain.start()
        startVoice()
    }

    /// First run's steps that talk to the brain, over its socket.
    private func wireOnboarding() {
        onboarding.apps.send = { [weak self] message, failed in self?.brain.forward(message, failed: failed) }
        onboarding.devices.send = { [weak self] message, failed in self?.brain.forward(message, failed: failed) }
        recoveryOnboarding.onInstallRejected = { [weak self] in self?.requireSignIn($0) }
        onboarding.onInstallRejected = recoveryOnboarding.onInstallRejected
    }

    /// A keyless install moves onto a token its device key signed in (`Relink`), then reconnects with it.
    private func relinkIfNeeded() {
        guard relinkTask == nil else { return }
        relinkTask = Task { [weak self] in
            defer { self?.relinkTask = nil }
            var backoff = 60
            while let self, brain.connected, !paused, !held {
                switch await Relink.runIfNeeded(code: { [weak self] in await self?.brain.relinkCode() ?? .retry }) {
                case .adopted:
                    brain.stop()
                    if !paused, !held { brain.start() }
                    return
                case .none: return
                case .retry:
                    do { try await Task.sleep(for: .seconds(backoff)) } catch { return }
                    backoff = min(backoff * 2, 600)
                }
            }
        }
    }

    private func signInAgain() {
        guard !held, !checkingSignIn else { return }
        checkingSignIn = true
        Task {
            defer { checkingSignIn = false }
            switch await Relink.recover() {
            case .adopted:
                brain.stop()
                if !paused, !held { brain.start() }
                return
            case .retry: return
            case .none: break
            }
            let status = await Account.status()
            guard !held, status.signInMessage != nil else { return }
            requireSignIn(status)
        }
    }

    private func markSignInProblem(_ status: Account.Status) {
        guard let message = status.signInMessage else { return }
        signInProblem = status
        home.forgetSavedHome()
        recoveryItem.isHidden = false
        show(.error(message))
    }

    private func requireSignIn(_ status: Account.Status) {
        markSignInProblem(status)
        brain.stop()
        voice.disarm()
        onboarding.suspend()
        recoverSignIn()
    }

    private func clearSignInProblem() {
        signInProblem = nil
        signedOutHere = false
        home.accountChanged()
        recoveryItem.isHidden = true
        show(.idle)
    }

    /// Home's Settings → Sign Out. Remy holds the microphone, the brain link and local work closed from the first try; the
    /// brain signs this Mac out and no other device, then its token goes and sign-in is required. When the answer is
    /// unconfirmed, Remy stays held and asks again with the same token until it's certain, and only a definite refusal
    /// lets it go on. Its device key stays, so its invite can sign it back in (docs/node-protocol.md).
    private func signOut() async -> Account.SignOut {
        guard !signOutIntent.pending else { return .unconfirmed }
        holdForSignOut()
        let result = await signOutIntent.begin()
        switch result {
        case .signedOut: signedOut()
        case .unconfirmed: Task { await finishSignOut() }
        case .ownerHome, .failed: await resumeAfterRefusedSignOut()
        }
        return result
    }

    /// Closes this Mac's own connection without a stop frame, so runs another device asked for go on; the brain stops this
    /// install's own runs when it signs it out.
    private func holdForSignOut() {
        voice.disarm()
        cancelLocalWork("You signed out before this request finished.")
        brain.stop()
        sentToBrain.removeAll()
        local.removeAll()
        show(.error(Self.signingOutMessage))
    }

    private func finishSignOut() async {
        switch await signOutIntent.finish() {
        case .signedOut: signedOut()
        case .ownerHome, .failed:
            Self.log.error("sign-out refused after an unconfirmed try")
            await resumeAfterRefusedSignOut()
            show(.error("Remy couldn't sign out. Try again in Settings."))
        case .unconfirmed: break
        }
    }

    private func resumeAfterRefusedSignOut() async {
        if started { startServices() } else { await setUp() }
    }

    /// The signed-out hold is on disk before the intent goes, so no relaunch in between starts this Mac as signed in.
    private func signedOut() {
        Services.forgetInstallToken()
        signedOutHere = true
        signOutIntent.end()
        home.accountChanged()
        requireSignIn(.signedOut)
    }

    @objc private func recoverSignIn() {
        guard let status = signInProblem, let message = status.signInMessage, !onboarding.focusSignIn() else { return }
        recoveryOnboarding.showRecovery(message, requiresInvite: status.needsReplacement) { [weak self] in
            guard let self else { return }
            self.clearSignInProblem()
            if self.started, !UserDefaults.standard.bool(forKey: Onboarding.resumeKey) {
                self.startServices()
            } else {
                self.showSetup(account: .signedIn)
            }
        }
    }

    /// The one place the microphone opens: never while paused, signed out of
    /// this Mac, or with Listen for "Hey Remy" off.
    @discardableResult
    private func startVoice(allowSpeechAuthorization: Bool = false) -> String? {
        guard !paused else { return "Resume Remy to talk." }
        guard !signOutIntent.pending else { return Self.signingOutMessage }
        guard signInProblem == nil else { return "Sign in to talk to Remy." }
        guard wake.on else {
            show(.idle)
            return "Turn on Listen for “Hey Remy” in Settings to talk."
        }
        guard Permission.microphone.granted else {
            if voice.armed { voice.disarm() }
            standbyIssue = "Microphone access needed"
            let message = "Allow Remy to use the microphone in Settings, then try again."
            show(.error(message))
            return message
        }
        guard !voice.armed else { return nil }
        do {
            try voice.arm(allowSpeechAuthorization: allowSpeechAuthorization)
            standbyIssue = nil
            show(.idle)
            return nil
        } catch {
            standbyIssue = "Microphone unavailable"
            Self.log.error("microphone arm failed: \(error.localizedDescription, privacy: .private)")
            let message = "Remy couldn't start the microphone. Check that an input device is available, then try again."
            show(.error(message))
            return message
        }
    }

    func applicationDidBecomeActive(_ notification: Notification) {
        Task { await offerAlerts.refreshPermission(); home.settingsChanged() }
        home.refreshPermissions()
    }

    private func refreshVoicePermission() {
        guard started, !paused, wake.on, !held else { return }
        guard voice.armed != Permission.microphone.granted else { return }
        startVoice()
    }

    private func show(_ state: RemyState) {
        buddyStatus = state
        refreshBuddy()
        home.show(state)
        if !paused { eyes.follow(state) }
        onboarding.voiceChanged(state)
    }

    private func refreshBuddy() {
        buddy.state = buddyConfirmation.current.map { .confirm(prompt: $0.prompt, id: $0.id) } ?? buddyStatus
        refreshMenuStatus()
    }

    private func refreshMenuStatus() {
        let state = buddy.state
        let standby = if !wake.on { "Not listening" } else if let standbyIssue { standbyIssue } else if started { "Say “Hey Remy”" } else { "Starting…" }
        statusLine.title = if paused { "Paused" }
            else if signOutIntent.pending { "Signing out…" }
            else if signInProblem != nil { "Sign-in needed" }
            else if case .idle = state { standby }
            else if case .error = state, wake.on, let standbyIssue { standbyIssue }
            else { state.menuLine }
        connectionLine.title = hasConnected ? "Reconnecting…" : "Connecting…"
        connectionLine.isHidden = paused || !started || brain.connected || held
    }

    private func buildMenu() {
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        item.button?.image = RemyMenuIcon.make()
        item.button?.setAccessibilityLabel("Remy")
        let menu = NSMenu()
        statusLine.isEnabled = false
        connectionLine.isEnabled = false
        menu.addItem(statusLine)
        menu.addItem(connectionLine)
        approvalPrompt.isEnabled = false
        for row in [approvalPrompt] + approvalActions + [approvalDivider] {
            row.isHidden = true
            menu.addItem(row)
        }
        recoveryItem.isHidden = true
        menu.addItem(recoveryItem)
        menu.addItem(.separator())
        menu.addItem(menuItem("Open Remy", #selector(openRemy)))
        menu.addItem(menuItem("Settings…", #selector(openSettings), key: ","))
        menu.addItem(menuItem("About Remy", #selector(showAbout)))
        menu.addItem(.separator())
        refreshPauseMenu()
        menu.addItem(listenItem)
        menu.addItem(desktopItem)
        menu.addItem(windowVideoItem)
        pauseItem.target = self
        menu.addItem(pauseItem)
        let stop = NSMenuItem(title: "Stop what Remy is doing", action: #selector(stopRun), keyEquivalent: "")
        stop.target = self
        menu.addItem(stop)
        menu.addItem(recalibrateItem)
        showEyesMenu()
        menu.addItem(.separator())
        menu.addItem(menuItem("Open at Login", #selector(toggleOpenAtLogin)))
        let support = NSMenu(title: "Support")
        if updates.available { support.addItem(menuItem("Check for Updates…", #selector(checkForUpdates))) }
        support.addItem(menuItem("Send Feedback…", #selector(sendFeedback)))
        support.addItem(menuItem("Export Logs…", #selector(exportLogs)))
        if diagnostics.uploader != nil {
            support.addItem(.separator())
            support.addItem(menuItem("Send Crash Reports", #selector(toggleCrashReports)))
        }
        support.addItem(.separator())
        support.addItem(menuItem("Remove Remy…", #selector(removeRemy)))
        let supportItem = NSMenuItem(title: support.title, action: nil, keyEquivalent: "")
        menu.addItem(supportItem)
        menu.setSubmenu(support, for: supportItem)
        menu.addItem(.separator())
        menu.addItem(NSMenuItem(title: "Quit Remy", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q"))
        menu.delegate = self
        item.menu = menu
        statusItem = item
        refreshMenuStatus()
        settingsKeyMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            let modifiers = event.modifierFlags.intersection([.command, .control, .option, .shift])
            guard let self, modifiers == .command, event.charactersIgnoringModifiers == "," else { return event }
            if !event.isARepeat { self.openSettings() }
            return nil
        }
    }

    private func menuItem(_ title: String, _ action: Selector, key: String = "") -> NSMenuItem {
        let item = NSMenuItem(title: title, action: action, keyEquivalent: key)
        item.target = self
        return item
    }

    func applicationWillTerminate(_ notification: Notification) {
        brain.desktop?.stop()
        if let settingsKeyMonitor { NSEvent.removeMonitor(settingsKeyMonitor) }
        handsFreeTouches.terminate()
    }

    @objc private func openRemy() { home.window.show() }
    @objc private func openSettings() { home.window.showSettings() }
    @objc private func showAbout() {
        NSApp.activate()
        NSApp.orderFrontStandardAboutPanel(nil)
    }

    @objc private func toggleOpenAtLogin() {
        do {
            switch OpenAtLogin.state {
            case .off: try OpenAtLogin.set(true)
            case .on: try OpenAtLogin.set(false)
            case .approvalRequired: OpenAtLogin.openApprovalSettings()
            case .unavailable: return
            }
        } catch {
            let alert = NSAlert()
            alert.messageText = "Couldn’t change Open at Login"
            alert.informativeText = error.localizedDescription
            NSApp.activate()
            alert.runModal()
        }
        home.settingsChanged()
    }

    @objc private func toggleCrashReports() {
        setCrashReports(!UserDefaults.standard.bool(forKey: CrashReportUploader.consentKey))
        home.settingsChanged()
    }

    private func setCrashReports(_ on: Bool) {
        let defaults = UserDefaults.standard
        defaults.set(on, forKey: CrashReportUploader.consentKey)
        if !on { defaults.removeObject(forKey: CrashReportUploader.installKey) }
    }

    @objc private func checkForUpdates() { updates.checkForUpdates() }
    @objc private func sendFeedback() { feedback.show() }
    @objc private func exportLogs() { diagnostics.exportLogs() }

    @objc private func recalibrateEyes() { eyes.calibrate() }

    func menuWillOpen(_ menu: NSMenu) {
        refreshMenuStatus()
        showEyesMenu()
    }

    func menuNeedsUpdate(_ menu: NSMenu) {
        guard menu === statusItem?.menu else { return }
        let question = buddyConfirmation.current
        approvalPrompt.title = question?.prompt ?? ""
        approvalPrompt.isHidden = question == nil
        approvalDivider.isHidden = question == nil
        for action in approvalActions {
            action.isHidden = question == nil
            action.representedObject = question?.id
        }
    }

    /// Recalibrate shows only while eyes are on and the camera is allowed and there.
    private func showEyesMenu() { recalibrateItem.isHidden = !(eyes.enabled && GazeCamera.status == "allowed") }
    @objc private func removeRemy() { Uninstaller.confirmAndRemove() }

    /// The local kill switch: stops the run, the microphone and the brain link, whatever the cloud says.
    @objc private func togglePause() {
        paused.toggle()
        nextEvent.paused = paused
        UserDefaults.standard.set(paused, forKey: Self.pausedKey)
        refreshPauseMenu()
        home.paused(paused)
        if paused {
            voice.disarm()
            place.stop()
            eyes.pause()
            cancelLocalWork("Remy paused before this request finished.")
            brain.stop(pausing: true)
            sentToBrain.removeAll()
            local.removeAll()
            show(.idle)
        } else if signOutIntent.pending {
            show(.error(Self.signingOutMessage))
        } else if let message = signInMessage {
            show(.error(message))
            recoverSignIn()
        } else {
            startServices()
            refreshMenuStatus()
        }
    }

    /// Stops every request running on this Mac, telling Home why.
    private func cancelLocalWork(_ why: String) {
        localSpeech.stop()
        voice.cancelTurnTiming()
        LocalConsent.shared.clear()
        messages.stop()
        laneGeneration += 1
        windowLaneGeneration &+= 1
        minimizedWindow = nil
        let pending = laneTasks
        laneTasks.removeAll()
        for (id, lane) in pending {
            lane.cancel()
            home.replied(id: id, text: why, state: "error", onMac: true)
        }
        tools.stopLocalWork()
    }

    private func refreshPauseMenu() {
        pauseItem.title = paused ? "Resume Remy" : "Pause Remy"
        showListen()
    }

    /// "Listen for Hey Remy" on this Mac. Off closes the microphone and stops
    /// the wake listener; Home, ⌃⌥Space and typed requests still reach Remy.
    @objc private func toggleListen() { setListening(!wake.on) }

    @objc private func toggleDesktop() {
        if let desktop = brain.desktop { desktop.stop() }
        else if !startDesktop() { show(.error("Finish any open question. Live Screen needs a connection, Screen Recording and Accessibility.")) }
        else if wake.on, voice.armed { _ = voice.listenNow() }
    }

    /// Window video for live sessions on this Mac (WindowVideo). It changes no permission and applies from the next session.
    @objc private func toggleWindowVideo() {
        guard WindowVideo.packaged else { return }
        let defaults = UserDefaults.standard
        defaults.set(!defaults.bool(forKey: WindowVideo.enabledKey), forKey: WindowVideo.enabledKey)
    }

    private func startDesktop() -> Bool {
        guard started, !held, !paused, brain.connected, brain.offersDesktop,
              CGPreflightScreenCaptureAccess(), AXIsProcessTrusted() else { return false }
        if let desktop = brain.desktop { return desktop.authorized }
        guard laneTasks.isEmpty, !tools.scrolling, buddyConfirmation.current == nil, LocalConsent.shared.openTokens.isEmpty else { return false }
        return brain.beginDesktop(NodeTools.makeWindowWatch())
    }

    private func setListening(_ on: Bool) {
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

    /// The subtitle says why the mic dot is on, or how to reach Remy without it.
    private func showListen() {
        listenItem.state = wake.on ? .on : .off
        listenItem.subtitle = paused ? nil : wake.on
            ? "Keeps the mic dot on. Nothing leaves your Mac until you say it."
            : "Mic off. Open Remy with ⌃⌥Space."
    }

    /// Important offers: notifications whose Open shows the offer in Home, and one spoken line when the moment allows.
    private func wireOfferAlerts() {
        OfferAlerts.register()
        NotificationRouter.shared.onOpenOffer = { [weak self] id in
            guard let self, !self.held else { return }
            self.home.window.showOffer(id)
        }
        offerAlerts.paused = { [weak self] in self.map { $0.paused || $0.held } ?? true }
        offerAlerts.conversing = { [weak self] in self.map { $0.voice.conversing || $0.localSpeech.speaking } ?? true }
        offerAlerts.speak = { [weak self] line in self?.localSpeech.say(line) }
        Task { await offerAlerts.refreshPermission() }
    }

    @objc private func stopRun() {
        localSpeech.stop()
        guard !paused else { return }
        cancelLocalWork("You stopped this request.")
        brain.desktop?.stop()
        voice.sleep()
        brain.stopRun()
        tools.stopScrolling()
    }

    private func reportPlace(_ place: CoarsePlace?) {
        guard brain.connected else { return }
        brain.forward(["type": "place.mac", "place": place?.json as Any? ?? NSNull()]) {}
    }

    /// Requests the Mac runs itself, by delegation id: their brain replies, if any, are dropped.
    private var local: Set<String> = []
    private var sentToBrain: Set<String> = []
    private var laneTasks: [String: Task<Void, Never>] = [:]
    /// Requests the Messages lane is working on, so stopping one stops its text (KAR-479).
    private var texting: Set<String> = []
    private var laneGeneration = 0
    private var windowLaneGeneration = 0
    private var minimizedWindow: (target: Windows.MinimizedWindow, at: ContinuousClock.Instant)?

    private var restorableWindow: Windows.MinimizedWindow? {
        guard let minimizedWindow, ContinuousClock.now - minimizedWindow.at < .seconds(20) else { return nil }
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
            messages.forget()
            home.requested(id: id, text: text)
            if sentToBrain.remove(id) != nil { brain.stopRun(id) }
            guard local.insert(id).inserted else { return }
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
        if let enable = DesktopSpeech.sessionCommand(text) {
            let trusted: Bool
            if case .final(let quiet, _)? = speech { trusted = quiet && aside.isEmpty }
            else { trusted = true }
            let ok = !enable || (trusted && startDesktop())
            let answer = !enable ? "Screen session ended."
                : ok ? "I’m watching the front window for this conversation, for up to three minutes. Say “stop watching my screen” to end it."
                : "Use Start Live Screen Session in my menu. It needs a connection, Screen Recording and Accessibility."
            if receipt { home.ok(id) }
            if !home.isTyped(id) { voice.reply(to: id, text: answer) }
            home.replied(id: id, text: answer, state: ok ? "done" : "error", onMac: true)
            if !enable { brain.desktop?.stop() }
            return
        }
        handsFreeTouches.request(id)
        if case .final(let quiet, _)? = speech, let work = messages.take(text, run: id, quiet: quiet) {
            textOnMac(id: id, work)
            return
        }
        if speech == nil { messages.forget() }
        guard let command = LaneCommand.match(text, scrolling: tools.scrolling, canRestoreMinimized: restorableWindow != nil, app: appNamed) else {
            windowLaneGeneration &+= 1
            minimizedWindow = nil
            local.remove(id)
            tools.stopScrolling()
            sentToBrain.insert(id)
            brain.request(id: id, text: text, lookingAt: lookingAt, aside: aside, speech: speech, receipt: receipt)
            return
        }
        if sentToBrain.remove(id) != nil { brain.stopRun(id) }
        local.insert(id)
        guard laneTasks[id] == nil else { return }
        let typed = home.isTyped(id)
        if receipt { home.ok(id) }
        let window = beginWindowLane()
        let generation = laneGeneration
        laneTasks[id] = Task {
            guard !Task.isCancelled else { return }
            let (result, said) = await runLane(command, id: id, text: text, window: window)
            guard !Task.isCancelled, laneGeneration == generation else { return }
            if !typed { voice.reply(to: id, text: said, quiet: result.ok && command != .sleep) }
            if command == .sleep {
                do { try await Task.sleep(for: .seconds(3)) } catch { return }
                guard laneGeneration == generation else { return }
                voice.sleep()
            }
        }
    }

    /// A spoken text, or the yes or no to one, handled here and never by the brain (KAR-479).
    private func textOnMac(id: String, _ work: @escaping () async -> String?) {
        if sentToBrain.remove(id) != nil { brain.stopRun(id) }
        local.insert(id)
        guard laneTasks[id] == nil else { return }
        let generation = laneGeneration
        texting.insert(id)
        laneTasks[id] = Task {
            let said = await work()
            texting.remove(id)
            guard laneGeneration == generation, !Task.isCancelled else { return }
            laneTasks[id] = nil
            guard var said else { return }
            let asking = messages.ask(said, run: id)
            if case .unasked(let instead) = asking { said = instead }
            let failed = [MessagesOutcome.unconfirmed, .notSent, .accessDenied].contains { $0.spoken == said } || asking != .other && asking != .asking
            home.replied(id: id, text: said, state: failed ? "error" : "done", onMac: true)
            voice.reply(to: id, text: said, quiet: asking == .asking)
        }
    }

    private func beginWindowLane() -> (target: Windows.MinimizedWindow?, generation: Int) {
        let target = restorableWindow
        minimizedWindow = nil
        windowLaneGeneration &+= 1
        return (target, windowLaneGeneration)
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
                    guard let self, !Task.isCancelled, !self.paused, self.windowLaneGeneration == window.generation else { return }
                    self.minimizedWindow = (target, .now)
                }
            case .restoreMinimized:
                let target = !Task.isCancelled && !paused && windowLaneGeneration == window.generation ? window.target : nil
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
            laneTasks[id] = nil
            home.replied(id: id, text: said, state: result.ok ? "done" : "error", onMac: true)
        }
        if !Task.isCancelled { await tools.endRun() }
        return (result, said)
    }

    private func answerBuddy(id: String, yes: Bool) {
        guard !paused, !held, brain.connected, buddyConfirmation.beginAnswer(id: id) else { return }
        let request = "buddy-" + UUID().uuidString
        if yes { LocalConsent.shared.tapped(run: request) }
        brain.forward(["type": "confirm.answer", "id": id, "yes": yes, "request": request]) { [weak self] in
            self?.buddyConfirmation.answerFailed(id: id)
        }
    }

    @objc private func approveBuddyFromMenu(_ sender: NSMenuItem) {
        guard let id = sender.representedObject as? String else { return }
        answerBuddy(id: id, yes: true)
    }

    @objc private func declineBuddyFromMenu(_ sender: NSMenuItem) {
        guard let id = sender.representedObject as? String else { return }
        answerBuddy(id: id, yes: false)
    }

    @objc private func stopBuddyFromMenu(_ sender: NSMenuItem) {
        if let id = sender.representedObject as? String { answerBuddy(id: id, yes: false) }
        stopRun()
    }

    /// The fallback for Home connected to a brain that doesn't send confirmations itself.
    private func answer(_ text: String, id: String) {
        guard !paused else { return }
        show(.thinking)
        brain.request(id: id, text: text)
    }
}

extension RemyApp: NSMenuItemValidation {
    /// The toggles show what's true now, including a change made in System Settings.
    func validateMenuItem(_ item: NSMenuItem) -> Bool {
        switch item.action {
        case #selector(toggleOpenAtLogin):
            let state = OpenAtLogin.state
            item.state = state == .on ? .on : state == .approvalRequired ? .mixed : .off
            item.subtitle = state == .approvalRequired ? "Approve in System Settings"
                : state == .unavailable ? "Unavailable for this copy of Remy" : nil
            return state != .unavailable
        case #selector(toggleCrashReports): item.state = UserDefaults.standard.bool(forKey: CrashReportUploader.consentKey) ? .on : .off
        case #selector(toggleWindowVideo):
            let option = WindowVideo.option(session: brain.desktop != nil)
            item.state = option.on ? .on : .off
            item.subtitle = option.subtitle
            return option.available
        case #selector(toggleDesktop):
            let active = brain.desktop != nil
            let withVoice = wake.on && voice.armed
            item.title = active ? "End Live Screen Session" : withVoice ? "Start Live Screen & Voice Session" : "Start Live Screen Session"
            item.subtitle = active ? "Watching the front window. Stop to end screen tasks."
                : withVoice ? "Listens now and shares the front window for screen tasks (3 min max)."
                : "Mic off. Shares the front window for typed screen tasks (3 min max)."
            return active || (started && !paused && !held && brain.connected && brain.offersDesktop)
        case #selector(checkForUpdates): return updates.canCheckForUpdates
        case #selector(approveBuddyFromMenu(_:)), #selector(declineBuddyFromMenu(_:)), #selector(stopBuddyFromMenu(_:)):
            return !paused && !held && brain.connected && buddyConfirmation.current != nil
        case #selector(stopRun): return !paused
        default: break
        }
        return true
    }
}
