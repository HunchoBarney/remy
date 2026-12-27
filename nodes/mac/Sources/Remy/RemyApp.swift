import AppKit
import ApplicationServices
import Carbon.HIToolbox
import os
import RemyBuddy
import SystemConfiguration

@main
@MainActor
final class RemyApp: NSObject, NSApplicationDelegate, NSMenuDelegate {
    static let log = Logger(subsystem: "com.karanvirkang.remy", category: "app")
    /// Home's Settings → Show Remy on screen, off.
    static let buddyHiddenKey = "buddy.hidden"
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
    private(set) lazy var tools = NodeTools()
    private(set) lazy var handsFreeTouches = HandsFreeTouchMonitor()
    private let tvPairing = TVPairing()
    private(set) lazy var onboarding = Onboarding(tv: tvPairing, fresh: { _ in await ScreenRecordingGrant.fresh() })
    /// Other devices asking to join with this Mac's code.
    private lazy var deviceJoins = DeviceJoins()
    private lazy var remoteConfirmations = RemoteConfirmations()
    private lazy var resumeOffers = ResumeOffers()
    private var checkingSignIn = false
    private(set) var signInProblem: Account.Status?
    private var signInMessage: String? { signInProblem?.signInMessage }
    private lazy var recoveryOnboarding = Onboarding(tv: tvPairing)
    private lazy var recoveryItem = menuItem("Sign In…", #selector(recoverSignIn))
    private lazy var feedback = FeedbackWindow()
    private(set) var started = false
    lazy var brain = BrainLink(tools: appOnly ? nil : tools, chatTools: appOnly ? ChatTools() : nil)
    private lazy var connectionWatch = ConnectionWatch { [weak self] cause in
        self?.brain.reconnect(cause)
        if cause == .wake { self?.talk?.listen() }
    }
    let voiceSession = VoiceSession()
    /// The window's talk button, nil while it's switched off (`AppVoice.key`).
    private lazy var talk: AppVoice? = AppVoice.offered() ? AppVoice(brain: brain, engine: { [weak self] in self?.voice }) : nil
    private lazy var listeningMenu = ListeningMenu(open: { [weak self] in self?.home.window.show() }, stop: { [weak self] in
        guard let self else { return }
        Task { _ = await self.talk?.setWake(false); self.home.settingsChanged() }
    })
    private(set) lazy var buddy = RemyBuddy()
    private(set) lazy var buddyConfirmation = BuddyConfirmation()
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
    private(set) lazy var localSpeech = LocalSpeech()
    private lazy var place = MacPlace.shared
    private(set) lazy var eyes = Eyes()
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
    private lazy var pauseItem = NSMenuItem(title: "Pause Remy", action: #selector(togglePause), keyEquivalent: "")
    private let approvalPrompt = NSMenuItem()
    private lazy var approvalActions = [
        menuItem("Approve", #selector(approveBuddyFromMenu(_:))),
        menuItem("Not now", #selector(declineBuddyFromMenu(_:))),
        menuItem("Stop", #selector(stopBuddyFromMenu(_:))),
    ]
    private let approvalDivider = NSMenuItem.separator()
    private(set) lazy var wake = ListenForWake()
    private lazy var listenItem = menuItem("Listen for “Hey Remy”", #selector(toggleListen))
    private lazy var recalibrateItem = menuItem("Recalibrate Eyes…", #selector(recalibrateEyes))
    private(set) var paused = UserDefaults.standard.bool(forKey: RemyApp.pausedKey)
    /// Signed out from Home's Settings: sign-in stays required, across relaunches, until this Mac signs in again.
    private var signedOutHere: Bool {
        get { UserDefaults.standard.bool(forKey: Self.signedOutKey) }
        set { UserDefaults.standard.set(newValue, forKey: Self.signedOutKey) }
    }
    private(set) lazy var signOutIntent = SignOutIntent { [weak self] in
        await Account.signOut(retrying: $0, home: self?.home)
    }
    static let signingOutMessage = "Finishing sign-out. Remy will ask you to sign in once it reaches its home."
    /// Signed out or signing out: the microphone, the brain link and new work on this Mac stay closed.
    var held: Bool { signInProblem != nil || signOutIntent.pending }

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
        wireLegacyBrain()
        wireVoiceReplies()
        wireVoice()
        wireVoiceControls()
        wireLegacySettings()
        hotKey = HotKey(key: kVK_Space, modifiers: controlKey | optionKey) { [weak self] in self?.home.window.toggle() }
        checkLogin()
        restoreAccount()
    }

    private func wireLegacyBrain() {
        brain.onStatus = { [weak self] state in self?.show(state) }
        brain.onActionCompleted = { [weak self] request, action in self?.handsFreeTouches.action(action, for: request) }
        place.onChange = { [weak self] place in self?.reportPlace(place) }
        brain.onRetry = { [weak self] date in self?.home.retrying(at: date) }
        brain.onConnected = { [weak self] up in
            if up {
                self?.hasConnected = true
                self?.reminderAlerts.retryAccount()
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
    }

    private func wireLegacySettings() {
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
            if up { reminderAlerts.retryAccount() }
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
        home.window.codeHost.resumeTaskCleanup()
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
        await home.checkAccount(deny: { status in
            await self.setUpAccount(status)
            return self.signInProblem == status
        })
    }

    private func setUpAccount(_ status: Account.Status) async {
        var account = status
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
        if let key = home.notesIdentity()?.account { reminderAlerts.identify(key) }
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
            await home.checkAccount(deny: { status in
                guard !self.held, status.signInMessage != nil else { return false }
                self.requireSignIn(status)
                return true
            })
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
        voiceSession.clearRequests()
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

    func show(_ state: RemyState) {
        buddyStatus = state
        refreshBuddy()
        home.show(state)
        if !paused { eyes.follow(state) }
        onboarding.voiceChanged(state)
    }

    func refreshBuddy() {
        buddy.state = buddyConfirmation.current.map { .confirm(prompt: $0.prompt, id: $0.id) } ?? buddyStatus
        refreshMenuStatus()
    }

    private func refreshMenuStatus() {
        let state = buddy.state
        let standbyIssue = voiceSession.standbyIssue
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
            voiceSession.clearRequests()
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

    private func refreshPauseMenu() {
        pauseItem.title = paused ? "Resume Remy" : "Pause Remy"
        showListen()
    }

    /// "Listen for Hey Remy" on this Mac. Off closes the microphone and stops
    /// the wake listener; Home, ⌃⌥Space and typed requests still reach Remy.
    @objc private func toggleListen() { setListening(!wake.on) }

    /// The subtitle says why the mic dot is on, or how to reach Remy without it.
    func showListen() {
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
        home.onReminderAccount = { [weak self] key in self?.reminderAlerts.identify(key) }
        reminderAlerts.resolveAccount = { [weak self] in self?.home.lookUpAccount() }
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

    private func reportPlace(_ place: CoarsePlace?) {
        guard brain.connected else { return }
        brain.forward(["type": "place.mac", "place": place?.json as Any? ?? NSNull()]) {}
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
