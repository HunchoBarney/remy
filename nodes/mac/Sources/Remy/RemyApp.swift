import AppKit
import ApplicationServices
import AVFoundation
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
    private let tvPairing = TVPairing()
    private lazy var onboarding = Onboarding(tv: tvPairing, fresh: { _ in await ScreenRecordingGrant.fresh() })
    /// Other devices asking to join with this Mac's code.
    private let deviceJoins = DeviceJoins()
    private let remoteConfirmations = RemoteConfirmations()
    /// Sign-in reopens at most once a launch, so closing it doesn't loop.
    private var askedToSignIn = false
    private var movedSignInMessage: String?
    private lazy var recoveryOnboarding = Onboarding(tv: tvPairing)
    private lazy var recoveryItem = menuItem("Recover sign-in…", #selector(recoverSignIn))
    private let feedback = FeedbackWindow()
    private var started = false
    private lazy var brain = BrainLink(tools: tools)
    private lazy var voice = Voice(broker: HostedLiveSessions(baseURL: Services.keys, installToken: { try await Services.installToken() }))
    private let buddy = RemyBuddy()
    private lazy var home = HomeLink(brain: brain)
    private let nextEvent = NextEventItem()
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
    private var needsSignIn = false
    private var standbyIssue: String?
    private lazy var pauseItem = NSMenuItem(title: "Pause Remy", action: #selector(togglePause), keyEquivalent: "")
    private let wake = ListenForWake()
    private lazy var listenItem = menuItem("Listen for “Hey Remy”", #selector(toggleListen))
    private lazy var recalibrateItem = menuItem("Recalibrate Eyes…", #selector(recalibrateEyes))
    private var paused = UserDefaults.standard.bool(forKey: RemyApp.pausedKey)
    /// Signed out from Home's Settings: the microphone stays closed, across relaunches, until the brain takes this Mac again.
    private var signedOutHere: Bool {
        get { UserDefaults.standard.bool(forKey: Self.signedOutKey) }
        set { UserDefaults.standard.set(newValue, forKey: Self.signedOutKey) }
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        Self.log.notice("launch mic=\(Permission.microphone.granted, privacy: .public) ax=\(Permission.accessibility.granted, privacy: .public) screen=\(Permission.screenRecording.granted, privacy: .public)")
        LegacyDefaults.migrateOnce()
        diagnostics.start()
        OpenAtLogin.turnOnOnce()
        home.paused(paused)
        buildMenu()
        nextEvent.openHome = { [weak self] in self?.home.window.show() }
        nextEvent.start()
        SystemControls.resumeWifiRestore()
        brain.onStatus = { [weak self] state in self?.show(state) }
        place.onChange = { [weak self] place in self?.reportPlace(place) }
        brain.onConnected = { [weak self] up in
            if up {
                self?.hasConnected = true
                self?.needsSignIn = false
                if self?.signedOutHere == true {
                    self?.signedOutHere = false
                    self?.startVoice()
                }
            }
            self?.refreshMenuStatus()
            self?.home.connected(up)
            if !up {
                self?.deviceJoins.disconnected()
                self?.remoteConfirmations.disconnected()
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
               self.remoteConfirmations.fromBrain(object) || self.deviceJoins.fromBrain(object)
                || self.onboarding.apps.fromBrain(object) || self.onboarding.devices.fromBrain(object) { return }
            self.home.fromBrain(message)
        }
        wireOnboarding()
        deviceJoins.send = { [weak self] message, failed in self?.brain.forward(message, failed: failed) }
        remoteConfirmations.send = { [weak self] message, failed in
            guard let self else { return failed() }
            self.brain.forward(message, failed: failed)
        }
        brain.onRunStatus = { [weak self] message in self?.home.status(message) }
        brain.onRunEnded = { [weak self] id in
            guard let self else { return }
            if !self.home.isTyped(id) { self.voice.reply(to: id, text: "A newer request replaced this one.", quiet: true) }
            self.home.replaced(id: id)
        }
        brain.onFrame = { [weak self] png, run in self?.home.frame(png, run: run) }
        brain.onReplyWithoutHistory = { [weak self] id in self?.home.replyWithoutHistory(id: id) }
        brain.onReply = { [weak self] id, text, state, _, quiet, brain in
            guard let self, !self.local.contains(id) else { return }
            if !self.paused, !self.home.isTyped(id) { self.voice.reply(to: id, text: text, quiet: quiet, brain: brain) }
            self.home.replied(id: id, text: text, state: state)
            guard !self.paused else { return }
            self.show(state == "confirm" ? .confirm(prompt: text) : state == "error" ? .error(text) : .done)
            if state != "confirm" { Task { await self.tools.endRun() } }
        }
        voice.onRequest = { [weak self] id, text, aside, trust in self?.request(id: id, text: text, aside: aside, trust: trust) }
        voice.onSettledRequest = { [weak self] id, text, quiet in
            LocalConsent.shared.settleSpeech(text, run: id, quiet: quiet)
            if let self, brain.connected, sentToBrain.contains(id), quiet, let text, MacPlace.usesLocation(text) {
                place.requestPermission()
            }
        }
        voice.runOnMac = { [weak self] id, text in await self?.runOnMac(id: id, text: text) }
        voice.holdOpen = { [weak self] in self?.tools.scrolling ?? false }
        voice.onState = { [weak self] state in self?.show(state) }
        voice.onLevel = { [weak self] level in
            guard let self else { return }
            self.buddy.level = self.buddy.state == .listening ? level : 0
            self.onboarding.level = self.buddy.level
        }
        buddy.onStop = { [weak self] in self?.stopRun() }
        buddy.onApprove = { [weak self] in self?.answer("Yes, go ahead.") }
        buddy.onDecline = { [weak self] in self?.answer("No, don't do that.") }
        buddy.onClick = { [weak self] in self?.home.window.show() }
        if !UserDefaults.standard.bool(forKey: Self.buddyHiddenKey) { buddy.show() }
        home.ask = { [weak self] id, text, receipt in self?.route(id: id, text: text, receipt: receipt) }
        home.answer = { [weak self] id, yes in self?.answer(yes ? "Yes, go ahead." : "No, don't do that.", id: id) }
        home.stop = { [weak self] run in
            guard let self, !self.paused else { return }
            guard let run else { return self.stopRun() }
            self.voice.cancelRequest(run)
            self.brain.stopRun(run)
        }
        home.listen = { [weak self] in
            guard let self, !self.paused else { return }
            self.voice.listenNow()
        }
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
                guard await self.tvPairing.handle(type, message) else { return }
                self.home.settingsChanged()
                if type == "tv.settings", !self.paused {
                    self.brain.stop()
                    self.brain.start()
                }
            }
        }
        tvPairing.onChange = { [weak self] state in
            guard let self else { return }
            if let message = TVPairing.homeMessage(state) { self.home.window.send(message) }
            guard case .connected = state else { return }
            if !TVSettings(.standard).enabled {
                UserDefaults.standard.set(true, forKey: "tv.enabled")
                if !self.paused {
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
                menuEvents: self?.nextEvent.on ?? true)
        }
        home.setNative = { [weak self] key, on in
            guard let self else { return }
            switch key {
            case .login:
                if OpenAtLogin.state == .approvalRequired { OpenAtLogin.openApprovalSettings() } else { try? OpenAtLogin.set(on) }
            case .crashReports: self.setCrashReports(on)
            case .floating:
                UserDefaults.standard.set(!on, forKey: Self.buddyHiddenKey)
                if on { self.buddy.show() } else { self.buddy.hide() }
            case .menuEvents: self.nextEvent.on = on
            }
        }
        home.checkUpdates = { [weak self] in
            guard let self, self.updates.available else { return false }
            self.updates.checkForUpdates()
            return true
        }
        home.exportLogs = { [weak self] in self?.diagnostics.exportLogs() }
        home.signOut = { [weak self] in await self?.signOut() ?? .failed }
        home.remove = { Uninstaller.remove() }
        hotKey = HotKey(key: kVK_Space, modifiers: controlKey | optionKey) { [weak self] in self?.home.window.toggle() }
        let start = { [weak self] in
            guard let self, !self.started else { return }
            self.started = true
            self.startServices()
        }
        Task { [weak self] in
            let steps = await Onboarding.steps()
            guard let self else { return }
            if steps.isEmpty {
                UserDefaults.standard.set(true, forKey: Onboarding.doneKey)
                start()
            } else { self.onboarding.show(steps, start: start) }
        }
    }

    private func startServices() {
        guard started, !paused, movedSignInMessage == nil else { return }
        brain.start()
        startVoice()
    }

    /// First run's steps that talk to the brain, over its socket.
    private func wireOnboarding() {
        onboarding.apps.send = { [weak self] message, failed in self?.brain.forward(message, failed: failed) }
        onboarding.devices.send = { [weak self] message, failed in self?.brain.forward(message, failed: failed) }
    }

    /// A keyless install moves onto a token its device key signed in (`Relink`), then reconnects with it.
    private func relinkIfNeeded() {
        Task {
            guard await Relink.runIfNeeded(code: { [weak self] in await self?.brain.relinkCode() }) else { return }
            brain.stop()
            if !paused { brain.start() }
        }
    }

    /// The brain stopped taking this Mac (its account was signed in on
    /// another Mac): stop retrying and show the right sign-in step for its account status.
    private func signInAgain() {
        guard !askedToSignIn else { return }
        Task {
            switch await Relink.recover() {
            case .adopted:
                brain.stop()
                if !paused { brain.start() }
                return
            case .retry: return
            case .none: break
            }
            let status = await Account.status()
            if case .moved(let at) = status, !askedToSignIn {
                askedToSignIn = true
                brain.stop()
                voice.disarm()
                let time = at.map { " at " + $0.formatted(date: .abbreviated, time: .shortened) } ?? ""
                let message = "Your sign-in moved to another device\(time). Contact the Remy team for a new invite code."
                movedSignInMessage = message
                recoveryItem.isHidden = false
                show(.error(message))
                recoverSignIn()
                return
            }
            guard status == .signedOut, !askedToSignIn else { return }
            showSignIn()
        }
    }

    private func showSignIn() {
        askedToSignIn = true
        needsSignIn = true
        onboarding.finish()
        brain.stop()
        onboarding = Onboarding(tv: tvPairing)
        wireOnboarding()
        onboarding.show([.signIn]) { [weak self] in
            guard let self else { return }
            self.askedToSignIn = false
            guard !self.paused else { return }
            self.brain.start()
        }
    }

    /// Home's Settings → Sign Out: the brain signs this Mac out, then its token goes, its local work stops and the
    /// microphone stays closed until the brain takes it again after a sign-in. Its device key stays, so its invite can
    /// sign it back in (docs/node-protocol.md).
    private func signOut() async -> Account.SignOut {
        let result = await Account.signOut()
        guard result == .signedOut else { return result }
        Services.forgetInstallToken()
        signedOutHere = true
        voice.disarm()
        cancelLocalWork("You signed out before this request finished.")
        brain.stopRun()
        sentToBrain.removeAll()
        local.removeAll()
        show(.idle)
        showSignIn()
        return result
    }

    @objc private func recoverSignIn() {
        guard let message = movedSignInMessage else { return }
        recoveryOnboarding.showRecovery(message) { [weak self] in
            guard let self else { return }
            self.movedSignInMessage = nil
            self.recoveryItem.isHidden = true
            self.askedToSignIn = false
            self.show(.idle)
            if !self.paused {
                self.brain.start()
                self.startVoice()
            }
        }
    }

    /// The one place the microphone opens: never while paused, signed out of
    /// this Mac, or with Listen for "Hey Remy" off.
    private func startVoice() {
        guard !paused, movedSignInMessage == nil, !signedOutHere else { return }
        guard wake.on else { return show(.idle) }
        guard AVCaptureDevice.authorizationStatus(for: .audio) == .authorized else {
            standbyIssue = "Microphone access needed"
            show(.error("Remy needs the microphone. Allow it in System Settings → Privacy & Security."))
            return
        }
        do {
            try voice.arm()
            standbyIssue = nil
            show(.idle)
        } catch {
            standbyIssue = "Microphone unavailable"
            show(.error(error.localizedDescription))
        }
    }

    private func show(_ state: RemyState) {
        buddy.state = state
        home.show(state)
        if !paused { eyes.follow(state) }
        onboarding.voiceChanged(state)
        refreshMenuStatus()
    }

    private func refreshMenuStatus() {
        let state = buddy.state
        let standby = if !wake.on { "Not listening" } else if let standbyIssue { standbyIssue } else if started { "Say “Hey Remy”" } else { "Starting…" }
        statusLine.title = if paused { "Paused" }
            else if movedSignInMessage != nil || needsSignIn { "Sign-in needed" }
            else if case .idle = state { standby }
            else if case .error = state, wake.on, let standbyIssue { standbyIssue }
            else { state.menuLine }
        connectionLine.title = hasConnected ? "Reconnecting…" : "Connecting…"
        connectionLine.isHidden = paused || !started || brain.connected || movedSignInMessage != nil || needsSignIn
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
        if let settingsKeyMonitor { NSEvent.removeMonitor(settingsKeyMonitor) }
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

    /// Recalibrate shows only while eyes are on and the camera is allowed and there.
    private func showEyesMenu() { recalibrateItem.isHidden = !(eyes.enabled && GazeCamera.status == "allowed") }
    @objc private func removeRemy() { Uninstaller.confirmAndRemove() }

    /// The local kill switch: stops the run, the microphone and the brain link, whatever the cloud says.
    @objc private func togglePause() {
        paused.toggle()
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
        } else if let message = movedSignInMessage {
            show(.error(message))
            recoverSignIn()
        } else {
            startServices()
            refreshMenuStatus()
        }
    }

    /// Stops every request running on this Mac, telling Home why.
    private func cancelLocalWork(_ why: String) {
        LocalConsent.shared.clear()
        laneGeneration += 1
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
        showListen()
        home.settingsChanged()
        if on {
            if started { startVoice() }
            return
        }
        voice.disarm()
        if movedSignInMessage == nil { show(.idle) }
    }

    /// The subtitle says why the mic dot is on, or how to reach Remy without it.
    private func showListen() {
        listenItem.state = wake.on ? .on : .off
        listenItem.subtitle = paused ? nil : wake.on
            ? "Keeps the mic dot on. Nothing leaves your Mac until you say it."
            : "Mic off. Open Remy with ⌃⌥Space."
    }

    @objc private func stopRun() {
        guard !paused else { return }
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
    private var laneGeneration = 0

    /// A spoken request. While numbered badges are up, "next" steps through
    /// them here and a number goes to the brain as the target he picked;
    /// otherwise the request carries where he was looking.
    private func request(id: String, text: String, aside: String, trust: SpeechTrust) {
        guard !paused else { return }
        switch eyes.reply(id: id, text: text) {
        case .next(let said)?:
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
        guard let command = LaneCommand.match(text, scrolling: tools.scrolling, app: appNamed) else {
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
        let generation = laneGeneration
        laneTasks[id] = Task {
            guard !Task.isCancelled else { return }
            let (result, said) = await runLane(command, id: id, text: text)
            guard !Task.isCancelled, laneGeneration == generation else { return }
            if !typed { voice.reply(to: id, text: said, quiet: result.ok && command != .sleep) }
            if command == .sleep {
                do { try await Task.sleep(for: .seconds(3)) } catch { return }
                guard laneGeneration == generation else { return }
                voice.sleep()
            }
        }
    }

    /// Words the Mac heard after "Hey Remy" with no session open: one exact
    /// command runs here and nothing is said, since he sees it happen. True
    /// when it worked; nil (not one) or false opens Live on the same breath.
    /// A scroll that keeps going goes to Live, which keeps hearing the room
    /// for his "stop". Its id never goes to the brain, so no brain reply
    /// comes back for it.
    private func runOnMac(id: String, text: String) async -> Bool? {
        guard !paused, let command = LaneCommand.match(text, scrolling: tools.scrolling, app: appNamed) else { return nil }
        if case .keepScrolling = command { return nil }
        let (result, said) = await runLane(command, id: id, text: text, shown: false)
        guard !Task.isCancelled, !paused else { return nil }
        home.ranOnMac(id: id, text: text, reply: said, ok: result.ok)
        return result.ok
    }

    /// The one app on this Mac a spoken name means, else nil.
    private func appNamed(_ said: String) -> String? {
        guard case .one(let found) = AppNames.match(said, among: AppNames.running.compactMap(\.localizedName) + AppNames.installed) else { return nil }
        return found
    }

    /// Runs one lane command and returns its result with the words for it.
    /// `shown`: Home gets its reply here.
    private func runLane(_ command: LaneCommand, id: String, text: String, shown: Bool = true) async -> (result: NodeResult, said: String) {
        let started = ContinuousClock.now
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
            case .back: result = try await tools.goBack()
            case .sleep: result = NodeResult(text: "Okay, going quiet. Say Hey Remy when you need me.")
            case .media(let key): result = await tools.media(key)
            case .system(let action): result = SystemControls.run(["action": .string(action)]) { _ in .failed("That needs a yes first, so ask Remy for it.") }
            case .desktop(let to): result = await Desktops.go(to: to)
            case .open(let name): result = await tools.run("open_app", ["name": .string(name)])
            case .window(let action, let app): result = await tools.run("window", ["action": .string(action), "app": .string(app)])
            case .timer(let seconds): result = await tools.run("set_timer", ["seconds": .number(Double(seconds))])
            }
        } catch {
            result = .failed(error.localizedDescription)
        }
        let ms = (ContinuousClock.now - started).milliseconds
        Self.log.notice("lane \(String(describing: command), privacy: .public) ok=\(result.ok, privacy: .public) ms=\(ms, privacy: .public)")
        RequestLog.shared.write("lane", ["id": id, "text": text, "command": String(describing: command), "ok": result.ok, "ms": ms,
                                         "result": result.text ?? result.error ?? ""])
        let said = result.ok ? (result.text ?? "Done.") : "That didn't work: \(result.error ?? "unknown error")"
        if shown, !Task.isCancelled {
            laneTasks[id] = nil
            home.replied(id: id, text: said, state: result.ok ? "done" : "error", onMac: true)
        }
        if !Task.isCancelled { await tools.endRun() }
        return (result, said)
    }

    /// The buddy's Approve and Decline, and Home's Allow and Not now, answer
    /// the brain's question as if spoken.
    private func answer(_ text: String, id: String = "buddy-" + UUID().uuidString) {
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
        case #selector(checkForUpdates): return updates.canCheckForUpdates
        case #selector(stopRun): return !paused
        default: break
        }
        return true
    }
}
