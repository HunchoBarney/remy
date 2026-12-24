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
        if CommandLine.arguments.dropFirst().first == ClaudeSpawn.flag { ClaudeSpawn.trampoline(CommandLine.arguments) }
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
        if Bundle.main.bundleIdentifier == "dev.remy.app-only-check", CommandLine.arguments.contains("--offscreen") {
            let app = NSApplication.shared
            app.setActivationPolicy(.accessory)
            let delegate = RemyApp()
            app.delegate = delegate
            withExtendedLifetime(delegate) { app.run() }
            return
        }
        #endif
        let app = NSApplication.shared
        app.setActivationPolicy(.regular)
        if let installer = RemyInstall.intercept(Bundle.main) {
            app.delegate = installer
            withExtendedLifetime(installer) { app.run() }
            return
        }
        let delegate = RemyApp()
        app.delegate = delegate
        withExtendedLifetime(delegate) { app.run() }
    }

    private let appOnly = true
    private lazy var tools = NodeTools()
    private lazy var messages = MessagesVoiceLane()
    private lazy var handsFreeTouches = HandsFreeTouchMonitor()
    private let tvPairing = TVPairing()
    private lazy var onboarding = Onboarding(tv: tvPairing, fresh: { _ in await ScreenRecordingGrant.fresh() })
    /// Other devices asking to join with this Mac's code.
    private lazy var deviceJoins = DeviceJoins()
    private lazy var remoteConfirmations = RemoteConfirmations()
    private lazy var resumeOffers = ResumeOffers()
    private var checkingSignIn = false
    private var signInProblem: Account.Status?
    private var signInMessage: String? { signInProblem?.signInMessage }
    private lazy var recoveryOnboarding = Onboarding(tv: tvPairing)
    private lazy var recoveryItem = menuItem("Sign In…", #selector(recoverSignIn))
    private lazy var feedback = FeedbackWindow()
    private var started = false
    lazy var brain = BrainLink(tools: appOnly ? nil : tools, chatTools: appOnly ? ChatTools() : nil)
    private lazy var connectionWatch = ConnectionWatch { [weak self] cause in
        self?.brain.reconnect(cause)
        if cause == .wake { self?.talk?.listen() }
    }
    private lazy var voice = Voice(broker: HostedLiveSessions(baseURL: Services.keys, installToken: { try await Services.installToken() }))
    /// The window's talk button, nil while it's switched off (`AppVoice.key`).
    private lazy var talk: AppVoice? = AppVoice.offered() ? AppVoice(brain: brain, engine: { [unowned self] in self.voice }) : nil
    private lazy var listeningMenu = ListeningMenu(open: { [weak self] in self?.home.window.show() }, stop: { [weak self] in
        guard let self else { return }
        Task { _ = await self.talk?.setWake(false); self.home.settingsChanged() }
    })
    private lazy var buddy = RemyBuddy()
    private lazy var buddyConfirmation = BuddyConfirmation()
    private var buddyStatus: RemyState = .idle
    private var relinkTask: Task<Void, Never>?
    lazy var home: HomeLink = {
        let home = HomeLink(brain: brain)
        home.window.codeHost.terminal = ClaudeTerminalPane()
        if home.window.codeHost.harness() {
            home.window.codeHost.github = brain.offerGitHub()
            let work = brain.offerWork { CodeHost.terms() }
            work.account = { [weak window = home.window] in window?.codeAccount() }
            home.window.codeHost.brain = work
            codingTasks.open = { [weak window = home.window] in window?.show() }
            codingTasks.stop = { [weak window = home.window] in Task { await window?.stopCode() } }
            home.window.codeHost.tasksChanged = { [codingTasks] in codingTasks.show($0) }
        }
        return home
    }()
    private lazy var nextEvent = NextEventItem()
    private let codingTasks = CodingTasksItem()
    lazy var offerAlerts = OfferAlerts()
    lazy var needsAlerts = NeedsAlerts()
    lazy var reminderAlerts = ReminderAlerts()
    /// Notifications need an app bundle, which the tests don't run in.
    var registerAlerts: @MainActor () -> Void = { OfferAlerts.register() }
    private lazy var localSpeech = LocalSpeech()
    private lazy var place = MacPlace.shared
    private lazy var eyes = Eyes()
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
    private lazy var wake = ListenForWake()
    private lazy var listenItem = menuItem("Listen for “Hey Remy”", #selector(toggleListen))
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
        if appOnly {
            launchWindow()
            return
        }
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
            self?.onboarding.brainConnected(up)
            if up, let place = self?.place.cached { self?.reportPlace(place) }
            if up { self?.relinkIfNeeded() }
        }
        brain.onRefused = { [weak self] in self?.signInAgain() }
        brain.onHome = { [weak self] message in
            guard let self else { return }
            if let object = message.foundation as? [String: Any],
               self.remoteConfirmations.fromBrain(object) || self.deviceJoins.fromBrain(object) || self.resumeOffers.fromBrain(object)
                || self.onboarding.fromBrainLink(object) { return }
            if let object = message.foundation as? [String: Any], self.alerted(object) || self.offerAlerts.fromBrain(object) { return }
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
                self.standbyIssue = Permission.microphone.granted ? "Microphone unavailable" : "Microphone access needed"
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
        wireTV()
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
                login: OpenAtLogin.known,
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
        wireSettings()
        hotKey = HotKey(key: kVK_Space, modifiers: controlKey | optionKey) { [weak self] in self?.home.window.toggle() }
        checkLogin()
        restoreAccount()
    }

    private func launchWindow() {
        #if DEBUG
        if Bundle.main.bundleIdentifier == "dev.remy.app-only-check" {
            wireWindow()
            HomeHarness.checkWindow(home, brain: brain, setup: showSetup, signOut: { [weak self] in
                self?.holdForSignOut()
                self?.requireSignIn(.signedOut)
            })
            return
        }
        #endif
        LegacyDefaults.migrateOnce()
        HandsFreeTouchStore().pruneOldFiles()
        diagnostics.start()
        wireWindow()
        if !signOutIntent.pending, !signedOutHere, Onboarding.opensHome(signIn: Services.storedInstallToken) { home.window.present(.home) }
        home.window.show()
        checkLogin()
        restoreAccount()
    }

    func wireWindow() {
        guard let surface = home.window.surface else { return }
        surface.installMenus(settings: menuItem("Settings…", #selector(openSettings), key: ","),
                             updates: updates.available ? menuItem("Check for Updates…", #selector(checkForUpdates)) : nil,
                             reopen: menuItem("Open Remy", #selector(openRemy), key: "n"))
        wireOnboarding()
        wireAlerts()
        wireTV()
        wireSettings()
        home.paused(paused)
        let forward: HomeLink.Forward = { [weak self] message, failed in
            guard let self, !self.held, !self.paused, self.brain.connected else { return failed() }
            self.brain.forward(message, failed: failed)
        }
        surface.joins.send = forward
        surface.resumes.send = forward
        surface.confirmations.send = forward
        brain.onRetry = { [weak self] date in self?.home.retrying(at: date) }
        brain.onConnected = { [weak self] up in
            guard let self else { return }
            home.connected(up)
            onboarding.brainConnected(up)
            guard up else {
                talk?.listen()
                return surface.disconnected()
            }
            relinkIfNeeded()
        }
        brain.onRefused = { [weak self] in self?.signInAgain() }
        brain.onHome = { [weak self] message in
            guard let self, !held, !paused else { return }
            if let object = message.foundation as? [String: Any],
               surface.confirmations.fromBrain(object) || surface.joins.fromBrain(object) || surface.resumes.fromBrain(object)
                || onboarding.fromBrainLink(object) || alerted(object) { return }
            home.fromBrain(message)
        }
        brain.onRunStatus = { [weak self] message in self?.home.status(message) }
        brain.onRunEnded = { [weak self] id in
            self?.talk?.replaced(id)
            self?.home.replaced(id: id)
        }
        brain.onReplyWithoutHistory = { [weak self] id in self?.home.replyWithoutHistory(id: id) }
        brain.onReply = { [weak self] id, text, state, _, quiet, brain in
            self?.talk?.replied(id, text: text, state: state, quiet: quiet, brain: brain)
            self?.home.replied(id: id, text: text, state: state)
        }
        wireTalk()
        brain.onFeatures = { [weak self] types in
            guard let self else { return }
            tvAllowed = types.contains("tv") || types.contains("devices.pair")
            onboarding.tvEnabled = tvAllowed || TVSettings(.standard).enabled
            onboarding.devicesEnabled = types.contains("devices.link")
            talk?.listen()
            home.settingsChanged()
        }
        home.ask = { [weak self] id, text, receipt, card in
            guard let self, !held, !paused else { return }
            home.requested(id: id, text: text)
            brain.request(id: id, text: text, receipt: receipt, card: card)
        }
        home.stop = { [weak self] run in self?.brain.stopRun(run) }
        home.pause = { [weak self] on in
            guard let self, on != paused else { return }
            paused = on
            UserDefaults.standard.set(on, forKey: Self.pausedKey)
            home.paused(on)
            if on {
                talk?.close()
                brain.stop(pausing: true)
            } else { startServices() }
        }
        home.native = { [weak self] in
            SettingsSnapshot(mac: SCDynamicStoreCopyComputerName(nil, nil) as String? ?? "This Mac",
                             version: SettingsSnapshot.version(Bundle.main.infoDictionary ?? [:]),
                             login: OpenAtLogin.known,
                             crashReports: UserDefaults.standard.bool(forKey: CrashReportUploader.consentKey),
                             floating: false, menuEvents: false, alerts: .init(permission: self?.offerAlerts.permission ?? "ask"))
        }
        home.setNative = { [weak self] key, on in
            switch key {
            case .login:
                if OpenAtLogin.state == .approvalRequired { OpenAtLogin.openApprovalSettings() } else { try OpenAtLogin.set(on) }
            case .crashReports: self?.setCrashReports(on)
            default: throw CocoaError(.featureUnsupported)
            }
        }
    }

    private func wireTalk() {
        guard let talk else { return }
        brain.offerVoice = true
        talk.blocked = { [weak self] in
            guard let self, started, !held else { return "Sign in to talk to Remy." }
            return paused ? "Resume Remy to talk." : nil
        }
        talk.onRequested = { [weak self] id, text in self?.home.requested(id: id, text: text) }
        brain.onSpoken = { [weak self] id, request in self?.home.spoke(id: id, as: request) }
        talk.onShown = { [weak self] in self?.home.show($0) }
        home.talk = (available: { talk.available }, press: { on in
            if on { return await talk.start() }
            talk.stop()
            return nil
        }, wake: { (on: talk.wake, listening: talk.waiting == .on) }, setWake: { await talk.setWake($0) })
        home.window.onClose = { talk.stop() }
        talk.onWaiting = { [weak self] in
            self?.listeningMenu.show($0)
            self?.home.settingsChanged()
        }
        connectionWatch.onSleep = { talk.close() }
        talk.onNeedsTap = { [weak self] in
            guard let self, !home.window.visible else { return }
            home.window.show()
        }
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if appOnly { home.window.show() }
        return !appOnly
    }

    private func wireTV() {
        home.tv = { [weak self] in self?.tvAllowed == true ? TVPairing.homeSettings(allowForget: true) : nil }
        home.tvRequest = { [weak self] type, message in
            guard let self else { return }
            Task {
                let changed = await self.tvPairing.handle(type, message, reply: { self.home.window.send($0) })
                guard changed || type == "tv.forget" else { return }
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
    }

    private func wireSettings() {
        home.checkUpdates = { [weak self] in
            guard let self, self.updates.available else { return false }
            self.updates.checkForUpdates()
            return true
        }
        home.exportLogs = { [weak self] in self?.diagnostics.exportLogs() }
        home.signOut = { [weak self] in await self?.signOut() ?? .failed }
        home.held = { [weak self] in self?.held ?? false }
        home.remove = { [weak self] in self?.home.window.closeBeforeRemoval(Uninstaller.remove) }
    }

    private func restoreAccount() {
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
            case .adopted:
                account = .signedIn
                // Home may already be open, and asked with the sign-in this one replaced.
                home.lookUpAccount()
            case .retry: account = .unknown
            case .none:
                requireSignIn(account)
                return
            }
        }
        if account == .signedOut {
            // Nothing he asked while Home was open waits for the next account.
            brain.stop()
            markSignInProblem(account)
        }
        showSetup(account: account)
    }

    private func showSetup(account: Account.Status) {
        let steps = Onboarding.steps(account: account, appOnly: appOnly)
        if steps.isEmpty {
            if account != .unknown { UserDefaults.standard.set(true, forKey: Onboarding.doneKey) }
            startAfterSetup()
            if appOnly { home.window.present(.home) }
        } else if appOnly {
            onboarding.onSignedIn = { [weak self] in self?.clearSignInProblem() }
            home.window.present(.setup(onboarding))
            onboarding.embed(steps, start: { [weak self] in self?.startAfterSetup() }, completed: { [weak self] in
                self?.home.window.present(.home)
            })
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
        #if DEBUG
        if brain.frames != nil { return }
        #endif
        brain.start()
        connectionWatch.start()
        if appOnly { talk?.listen() } else { startVoice() }
    }

    /// First run's steps that talk to the brain, over its socket.
    private func wireOnboarding() {
        onboarding.apps.send = { [weak self] message, failed in self?.brain.forward(message, failed: failed) }
        onboarding.devices.send = { [weak self] message, failed in self?.brain.forward(message, failed: failed) }
        onboarding.watch.send = { [weak self] message, failed in self?.brain.forward(message, failed: failed) }
        onboarding.scans = brain.scan
        if !appOnly {
            ScanSpeech.attach(localSpeech, to: brain.scan) { [weak self] in self.map { !$0.paused && !$0.held && !$0.voice.conversing } ?? false }
        }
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
        onboarding.forgetAccount()
        reminderAlerts.forget()
        if appOnly {
            home.accountChanged()
            return
        }
        home.forgetSavedHome()
        recoveryItem.isHidden = false
        show(.error(message))
    }

    private func requireSignIn(_ status: Account.Status) {
        markSignInProblem(status)
        brain.stop()
        if appOnly { talk?.close() } else { voice.disarm() }
        onboarding.suspend()
        recoverSignIn()
    }

    private func clearSignInProblem() {
        signInProblem = nil
        signedOutHere = false
        home.accountChanged()
        if appOnly { return }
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
        case .unconfirmed:
            if appOnly { home.window.present(.waiting(Self.signingOutMessage)) }
            Task { await finishSignOut() }
        case .ownerHome, .failed: await resumeAfterRefusedSignOut()
        }
        return result
    }

    /// Closes this Mac's own connection without a stop frame, so runs another device asked for go on; the brain stops this
    /// install's own runs when it signs it out.
    private func holdForSignOut() {
        if appOnly {
            if signOutIntent.pending { home.window.present(.waiting(Self.signingOutMessage)) }
            talk?.close()
            brain.stop()
            return
        }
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
            if !appOnly { show(.error("Remy couldn't sign out. Try again in Settings.")) }
        case .unconfirmed: break
        }
    }

    private func resumeAfterRefusedSignOut() async {
        if started {
            startServices()
            if appOnly, case .waiting = home.window.surface?.page { home.window.present(.home) }
        } else { await setUp() }
    }

    /// The signed-out hold is on disk before the intent goes, so no relaunch in between starts this Mac as signed in.
    private func signedOut() {
        Services.forgetInstallToken()
        signedOutHere = true
        signOutIntent.end()
        if !appOnly { home.accountChanged() }
        requireSignIn(.signedOut)
    }

    @objc private func recoverSignIn() {
        guard let status = signInProblem, let message = status.signInMessage, !onboarding.focusSignIn() else { return }
        if appOnly {
            recoveryOnboarding.recoveryMessage = message
            recoveryOnboarding.recoveryNeedsInvite = status.needsReplacement
            recoveryOnboarding.embed([.signIn], start: { [weak self] in
                self?.clearSignInProblem()
                self?.showSetup(account: .signedIn)
            }, completed: {})
            home.window.present(.setup(recoveryOnboarding))
            return
        }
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

    private func checkLogin() {
        Task { if await OpenAtLogin.check() { home.settingsChanged() } }
    }

    func applicationDidBecomeActive(_ notification: Notification) {
        checkLogin()
        if appOnly {
            onboarding.cameBack()
            home.refreshPermissions()
            Task { await offerAlerts.refreshPermission(); reminderAlerts.refresh(); home.settingsChanged() }
            if started { talk?.listen() }
            return
        }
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
        pauseItem.target = self
        menu.addItem(pauseItem)
        let stop = NSMenuItem(title: "Stop what Remy is doing", action: #selector(stopEverything), keyEquivalent: "")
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

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        home.window.shouldTerminate(sender)
    }

    func applicationWillTerminate(_ notification: Notification) {
        if appOnly {
            talk?.close()
            return
        }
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
    @objc private func removeRemy() {
        if Uninstaller.confirmRemoval() { home.window.closeBeforeRemoval(Uninstaller.remove) }
    }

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

    /// Reminders and what a bot needs from him, told the same in both ways Remy starts.
    private func alerted(_ frame: [String: Any]) -> Bool { reminderAlerts.fromBrain(frame) || needsAlerts.fromBrain(frame) }

    private func wireAlerts() {
        registerAlerts()
        NotificationRouter.shared.onReminder = { [weak self] reminder, press in
            guard let self, !self.held else { return }
            if press == .open { self.home.window.showHome() } else { self.reminderAlerts.answer(reminder, press) }
        }
        reminderAlerts.held = { [weak self] in self?.held ?? true }
        reminderAlerts.allowed = { [weak self] wanted in await self?.offerAlerts.allowed(wanted, always: true) ?? false }
        reminderAlerts.send = { [weak self] message in
            guard let self, self.brain.connected else { return }
            self.brain.forward(message) {}
        }
        NotificationRouter.shared.onOpenNeeds = { [weak self] target in
            guard let self, !self.held else { return }
            self.home.window.showNeeds(target)
        }
        needsAlerts.held = { [weak self] in self?.held ?? true }
        needsAlerts.onScreen = { [weak self] thread in self?.home.window.isShowing(thread: thread) ?? false }
        needsAlerts.quiet = { [weak self] in self.map { $0.offerAlerts.settings.quietNights && SpeechGate.night(Date()) } ?? true }
        // The window has no switch for offers, so an old one that is off says nothing there.
        needsAlerts.allowed = { [weak self] wanted in
            guard let self else { return false }
            return await offerAlerts.allowed(wanted, always: appOnly)
        }
    }

    /// Important offers: notifications whose Open shows the offer in Home, and one spoken line when the moment allows.
    private func wireOfferAlerts() {
        wireAlerts()
        NotificationRouter.shared.onOpenOffer = { [weak self] id in
            guard let self, !self.held else { return }
            self.home.window.showOffer(id)
        }
        offerAlerts.paused = { [weak self] in self.map { $0.paused || $0.held } ?? true }
        offerAlerts.conversing = { [weak self] in self.map { $0.voice.conversing || $0.localSpeech.speaking } ?? true }
        offerAlerts.speak = { [weak self] line in self?.localSpeech.say(line) }
        Task { await offerAlerts.refreshPermission() }
    }

    /// Coding tasks too, which run on while Remy is paused.
    @objc private func stopEverything() {
        stopRun()
        home.stopSharedWork()
        Task { await home.window.stopCode() }
    }

    private func stopRun() {
        localSpeech.stop()
        guard !paused else { return }
        messages.stop()
        voice.cancelTurnTiming()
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
        case #selector(openSettings): return !appOnly || (started && !held && onboarding.steps.isEmpty)
        case #selector(toggleOpenAtLogin):
            let state = OpenAtLogin.state
            item.state = state == .on ? .on : state == .approvalRequired ? .mixed : .off
            item.subtitle = state == .approvalRequired ? "Approve in System Settings"
                : state == .unavailable ? "Unavailable for this copy of Remy" : nil
            return state != .unavailable
        case #selector(toggleCrashReports): item.state = UserDefaults.standard.bool(forKey: CrashReportUploader.consentKey) ? .on : .off
        case #selector(checkForUpdates): return updates.canCheckForUpdates
        case #selector(approveBuddyFromMenu(_:)), #selector(declineBuddyFromMenu(_:)), #selector(stopBuddyFromMenu(_:)):
            return !paused && !held && brain.connected && buddyConfirmation.current != nil
        case #selector(stopEverything): return !paused || home.window.codeHost.working
        default: break
        }
        return true
    }
}
