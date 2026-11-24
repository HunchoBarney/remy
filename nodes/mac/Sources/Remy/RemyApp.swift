import AppKit
import ApplicationServices
import AVFoundation
import EventKit
import os
import RemyBuddy

@main
@MainActor
final class RemyApp: NSObject, NSApplicationDelegate {
    private static let log = Logger(subsystem: "com.karanvirkang.remy", category: "app")

    static func main() {
        if CommandLine.arguments.contains("--pair") { return pair() }
        let app = NSApplication.shared
        let delegate = RemyApp()
        app.delegate = delegate
        app.setActivationPolicy(.accessory)
        app.run()
    }

    /// `Remy --pair` reads a one-time pairing code on stdin, trades it with
    /// the brain for this Mac's node token, keeps that in the Keychain and
    /// exits. Run once from a terminal; the code never lands on the command line.
    private static func pair() {
        guard let code = readLine()?.trimmingCharacters(in: .whitespacesAndNewlines), !code.isEmpty else {
            print("No pairing code on stdin.")
            exit(1)
        }
        setenv("REMY_PAIR_CODE", code, 1)
        let done = DispatchSemaphore(value: 0)
        nonisolated(unsafe) var failure: Error?
        Task.detached {
            do { _ = try await Services.nodeToken() } catch { failure = error }
            done.signal()
        }
        done.wait()
        if let failure {
            print("Pairing failed: \(failure.localizedDescription)")
            exit(1)
        }
        print("Paired with Remy's brain.")
        exit(0)
    }

    private let tools = NodeTools()
    private lazy var brain = BrainLink(tools: tools)
    private lazy var voice = Voice(broker: HostedLiveSessions(baseURL: Services.keys, installToken: { try await Services.installToken() }))
    private let buddy = RemyBuddy()
    private var statusItem: NSStatusItem?
    private let statusLine = NSMenuItem(title: "Starting…", action: nil, keyEquivalent: "")
    private let brainLine = NSMenuItem(title: "Brain: connecting…", action: nil, keyEquivalent: "")
    private lazy var pauseItem = NSMenuItem(title: "Pause Remy", action: #selector(togglePause), keyEquivalent: "")
    private var paused = false

    func applicationDidFinishLaunching(_ notification: Notification) {
        buildMenu()
        brain.onStatus = { [weak self] state in self?.show(state) }
        brain.onConnected = { [weak self] up in self?.brainLine.title = up ? "Brain: connected" : "Brain: reconnecting…" }
        brain.onReply = { [weak self] id, text, state, _ in
            guard let self else { return }
            self.voice.reply(to: id, text: text)
            self.show(state == "confirm" ? .confirm(prompt: text) : state == "error" ? .error(text) : .done)
        }
        voice.onRequest = { [weak self] id, text in self?.brain.request(id: id, text: text) }
        voice.onState = { [weak self] state in self?.show(state) }
        voice.onLevel = { [weak self] level in self?.buddy.level = level }
        buddy.onStop = { [weak self] in self?.brain.stopRun() }
        buddy.onApprove = { [weak self] in self?.answer("Yes, go ahead.") }
        buddy.onDecline = { [weak self] in self?.answer("No, don't do that.") }
        buddy.show()
        Task {
            await askForPermissions()
            brain.start()
            startVoice()
        }
    }

    /// Every permission Remy needs, asked for in one go on the first launch
    /// so the owner answers them in one sitting: the microphone, Calendar,
    /// Automation of System Events, Accessibility and Screen Recording.
    private func askForPermissions() async {
        if AVCaptureDevice.authorizationStatus(for: .audio) == .notDetermined {
            _ = await AVCaptureDevice.requestAccess(for: .audio)
        }
        if EKEventStore.authorizationStatus(for: .event) == .notDetermined {
            _ = try? await EKEventStore().requestFullAccessToEvents()
        }
        _ = await AppIntegrations.runAppleScript("tell application \"System Events\" to return name of current user", timeout: .seconds(60))
        if !AXIsProcessTrusted() {
            _ = AXIsProcessTrustedWithOptions([kAXTrustedCheckOptionPrompt.takeUnretainedValue(): true] as CFDictionary)
        }
        if !CGPreflightScreenCaptureAccess() { _ = CGRequestScreenCaptureAccess() }
        Self.log.notice("permissions mic=\(AVCaptureDevice.authorizationStatus(for: .audio).rawValue, privacy: .public) ax=\(AXIsProcessTrusted(), privacy: .public) screen=\(CGPreflightScreenCaptureAccess(), privacy: .public)")
    }

    private func startVoice() {
        guard AVCaptureDevice.authorizationStatus(for: .audio) == .authorized else {
            show(.error("Remy needs the microphone. Allow it in System Settings → Privacy & Security."))
            return
        }
        do {
            try voice.arm()
            show(.idle)
        } catch {
            show(.error(error.localizedDescription))
        }
    }

    private func show(_ state: RemyState) {
        buddy.state = state
        statusLine.title = paused ? "Paused" : state.line
    }

    private func buildMenu() {
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        item.button?.image = NSImage(systemSymbolName: "waveform", accessibilityDescription: "Remy")
        let menu = NSMenu()
        statusLine.isEnabled = false
        brainLine.isEnabled = false
        menu.addItem(statusLine)
        menu.addItem(brainLine)
        menu.addItem(.separator())
        pauseItem.target = self
        menu.addItem(pauseItem)
        let stop = NSMenuItem(title: "Stop what Remy is doing", action: #selector(stopRun), keyEquivalent: "")
        stop.target = self
        menu.addItem(stop)
        menu.addItem(.separator())
        menu.addItem(NSMenuItem(title: "Quit Remy", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q"))
        item.menu = menu
        statusItem = item
    }

    /// The local kill switch: stops the run, the microphone and the brain link, whatever the cloud says.
    @objc private func togglePause() {
        paused.toggle()
        pauseItem.title = paused ? "Resume Remy" : "Pause Remy"
        if paused {
            brain.stopRun()
            brain.stop()
            voice.disarm()
            show(.idle)
        } else {
            brain.start()
            startVoice()
        }
    }

    @objc private func stopRun() { brain.stopRun() }

    /// The buddy's Approve and Decline answer the brain's question as if spoken.
    private func answer(_ text: String) {
        show(.thinking)
        brain.request(id: "buddy-" + UUID().uuidString, text: text)
    }
}
