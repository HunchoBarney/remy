import AppKit
import ApplicationServices
import AVFoundation
import CoreGraphics
import RemyBuddy
import SwiftUI

/// What Remy needs from macOS, in the order first run asks for it.
enum Permission: CaseIterable, Identifiable {
    case microphone, accessibility, screenRecording, automation

    var id: Self { self }

    var title: String {
        switch self {
        case .microphone: "Microphone"
        case .accessibility: "Accessibility"
        case .screenRecording: "Screen Recording"
        case .automation: "Automation"
        }
    }

    var why: String {
        switch self {
        case .microphone: "To hear “Hey Remy” and what you ask."
        case .accessibility: "To click and type in your apps when you ask."
        case .screenRecording: "To see the screen when a task needs it."
        case .automation: "To change settings like dark mode when you ask."
        }
    }

    var granted: Bool {
        switch self {
        case .microphone: AVCaptureDevice.authorizationStatus(for: .audio) == .authorized
        case .accessibility: AXIsProcessTrusted()
        case .screenRecording: CGPreflightScreenCaptureAccess()
        case .automation: Automation.status() == .granted
        }
    }

    /// Missing in a way first run can fix. Automation counts only when macOS
    /// has an answer for System Events, so a Mac where it isn't running
    /// doesn't open the window for it; a request asks then instead.
    var missing: Bool {
        guard self == .automation else { return !granted }
        return [.denied, .notAsked].contains(Automation.status())
    }

    /// Whether pressing Allow raises the system's own prompt rather than opening System Settings.
    var prompts: Bool {
        switch self {
        case .microphone: AVCaptureDevice.authorizationStatus(for: .audio) == .notDetermined
        case .automation: Automation.status() != .denied
        default: false
        }
    }

    var settingsURL: URL {
        let pane = switch self {
        case .microphone: "Privacy_Microphone"
        case .accessibility: "Privacy_Accessibility"
        case .screenRecording: "Privacy_ScreenCapture"
        case .automation: "Privacy_Automation"
        }
        return URL(string: "x-apple.systempreferences:com.apple.preference.security?\(pane)")!
    }

    /// The system's own prompt when it still has one, else the Settings pane.
    /// Accessibility and Screen Recording are registered first, so Remy is
    /// already in the pane's list.
    @MainActor
    func ask() async {
        switch self {
        case .microphone where AVCaptureDevice.authorizationStatus(for: .audio) == .notDetermined:
            _ = await AVCaptureDevice.requestAccess(for: .audio)
            return
        case .accessibility:
            _ = AXIsProcessTrustedWithOptions([kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary)
        case .screenRecording:
            CGRequestScreenCaptureAccess()
        case .automation:
            guard await Automation.ask() == .denied else { return }
        default:
            break
        }
        NSWorkspace.shared.open(settingsURL)
    }
}

/// Automation is granted per target app. First run asks for System Events,
/// which settings like dark mode and Do Not Disturb go through; the others
/// (Spotify, Notes, Mail) are asked the first time a request uses them.
enum Automation {
    enum Status { case granted, denied, notAsked, unknown }

    static let systemEvents = "com.apple.systemevents"

    /// Never prompts unless asked to. macOS answers only while System Events runs.
    nonisolated static func status(ask: Bool = false) -> Status {
        let target = NSAppleEventDescriptor(bundleIdentifier: systemEvents)
        guard let desc = target.aeDesc else { return .unknown }
        switch Int(AEDeterminePermissionToAutomateTarget(desc, typeWildCard, typeWildCard, ask)) {
        case Int(noErr): return .granted
        case errAEEventNotPermitted: return .denied
        case errAEEventWouldRequireUserConsent: return .notAsked
        default: return .unknown
        }
    }

    /// Starts System Events in the background, then shows macOS's prompt for it.
    static func ask() async -> Status {
        let configuration = NSWorkspace.OpenConfiguration()
        configuration.activates = false
        configuration.addsToRecentItems = false
        _ = try? await NSWorkspace.shared.openApplication(at: URL(fileURLWithPath: "/System/Library/CoreServices/System Events.app"),
                                                          configuration: configuration)
        return await Task.detached { status(ask: true) }.value
    }
}

/// This install's account on the brain: an invite code redeemed on first
/// run binds the install to its owner's home (JARA-91's /v1/account). The
/// same code signs in again on a reinstall or another Mac.
enum Account {
    enum Status { case signedIn, signedOut, unknown }

    enum RedeemError: Error {
        case invalid, usedUp, otherAccount, rateLimited, unreachable

        var message: String {
            switch self {
            case .invalid: "That code doesn't work."
            case .usedUp: "That code is already in use on too many Macs."
            case .otherAccount: "This Mac is signed in to another account."
            case .rateLimited: "Too many tries. Wait a while and try again."
            case .unreachable: "Remy can't reach its home. Try again."
            }
        }
    }

    /// Signed out only when the brain says so. A brain without accounts, or
    /// one out of reach, never holds first run up.
    static func status() async -> Status {
        guard let (status, error) = await call("v1/account", method: "GET") else { return .unknown }
        if status == 200 { return .signedIn }
        return status == 404 && error == "no_account" ? .signedOut : .unknown
    }

    static func redeem(_ code: String) async throws(RedeemError) {
        let body = try? JSONSerialization.data(withJSONObject: ["code": code.trimmingCharacters(in: .whitespacesAndNewlines)])
        guard let (status, _) = await call("v1/account/redeem", method: "POST", body: body) else { throw .unreachable }
        switch status {
        case 200..<300: return
        case 400: throw .invalid
        case 409: throw .otherAccount
        case 410: throw .usedUp
        case 429: throw .rateLimited
        default: throw .unreachable
        }
    }

    private static func call(_ path: String, method: String, body: Data? = nil) async -> (Int, String?)? {
        guard let token = try? await Services.installToken() else { return nil }
        var request = URLRequest(url: Services.brain.appending(path: path), timeoutInterval: 6)
        request.httpMethod = method
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        if let body {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = body
        }
        guard let (data, response) = try? await URLSession.shared.data(for: request),
              let status = (response as? HTTPURLResponse)?.statusCode else { return nil }
        let error = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["error"] as? String
        return (status, error)
    }
}

/// First run: one window that signs in, then asks for each missing
/// permission in turn with its live status, then waits to hear “Hey Remy”.
/// A Mac that has everything never sees it. Screen Recording applies only
/// in a new process, so Remy relaunches after it and picks up where it was.
@MainActor
@Observable
final class Onboarding {
    enum Step: Hashable {
        case signIn
        case permission(Permission)
        case hello
    }

    static let resumeKey = "onboarding.inProgress"

    var steps: [Step] = []
    var index = 0
    var granted: Set<Permission> = []
    var code = ""
    var redeeming = false
    var codeError: String?
    var askedScreen = false
    var heard = false
    /// Remy's voice state while the window shows, for the mark.
    var voice: RemyState = .idle
    var level = 0.0

    @ObservationIgnored private let check: (Permission) -> Bool
    @ObservationIgnored let prompts: (Permission) -> Bool
    @ObservationIgnored private let defaults: UserDefaults
    @ObservationIgnored private var window: NSWindow?
    @ObservationIgnored private var poll: Task<Void, Never>?
    @ObservationIgnored private var advancing: Task<Void, Never>?
    @ObservationIgnored private var activeObserver: NSObjectProtocol?
    @ObservationIgnored private var closeObserver: NSObjectProtocol?
    @ObservationIgnored private var start: (() -> Void)?
    @ObservationIgnored private var relaunching = false

    init(check: @escaping (Permission) -> Bool = { $0.granted }, prompts: @escaping (Permission) -> Bool = { $0.prompts },
         defaults: UserDefaults = .standard) {
        self.check = check
        self.prompts = prompts
        self.defaults = defaults
    }

    var step: Step { steps.indices.contains(index) ? steps[index] : .hello }

    /// What this Mac still needs, in order. Hello follows any other step, and
    /// a first run that relaunched for Screen Recording always ends with it.
    static func plan(account: Account.Status, missing: [Permission], resuming: Bool) -> [Step] {
        var steps: [Step] = account == .signedOut ? [.signIn] : []
        steps += missing.map(Step.permission)
        if !steps.isEmpty || resuming { steps.append(.hello) }
        return steps
    }

    static func steps(defaults: UserDefaults = .standard) async -> [Step] {
        plan(account: await Account.status(), missing: Permission.allCases.filter(\.missing),
             resuming: defaults.bool(forKey: resumeKey))
    }

    /// Shows the window. The start closure arms the voice and the brain link:
    /// at the hello step, or when the window closes before it.
    func show(_ steps: [Step], start: @escaping () -> Void) {
        self.steps = steps
        self.start = start
        index = 0
        defaults.set(true, forKey: Self.resumeKey)
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 480, height: 440),
                              styleMask: [.titled, .closable, .fullSizeContentView], backing: .buffered, defer: false)
        window.titlebarAppearsTransparent = true
        window.titleVisibility = .hidden
        window.title = "Set up Remy"
        window.isMovableByWindowBackground = true
        window.isReleasedWhenClosed = false
        window.contentView = NSHostingView(rootView: OnboardingView(model: self))
        window.center()
        self.window = window
        NSApp.activate()
        window.makeKeyAndOrderFront(nil)
        closeObserver = NotificationCenter.default.addObserver(forName: NSWindow.willCloseNotification, object: window, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.closed() }
        }
        activeObserver = NotificationCenter.default.addObserver(forName: NSApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.cameBack() }
        }
        poll = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(1))
                self?.refresh()
            }
        }
        entered()
    }

    // MARK: actions

    func redeem() async {
        guard !redeeming, !code.trimmingCharacters(in: .whitespaces).isEmpty else { return }
        redeeming = true
        codeError = nil
        defer { redeeming = false }
        do {
            try await Account.redeem(code)
            advance()
        } catch {
            codeError = error.message
        }
    }

    func allow(_ permission: Permission) async {
        if permission == .screenRecording { askedScreen = true }
        await permission.ask()
        refresh()
    }

    func advance() {
        advancing?.cancel()
        advancing = nil
        guard index + 1 < steps.count else { return finish() }
        index += 1
        entered()
    }

    func finish() {
        defaults.removeObject(forKey: Self.resumeKey)
        window?.close()
    }

    /// Remy's voice state, from the app. Hearing the wake phrase passes the last step.
    func voiceChanged(_ state: RemyState) {
        voice = state
        if step == .hello, state == .listening { heard = true }
    }

    // MARK: private

    private func entered() {
        if step == .hello { begin() }
        refresh()
    }

    private func begin() {
        let start = self.start
        self.start = nil
        start?()
    }

    /// Ticks off what's allowed, and moves on a beat after the current step's permission is.
    private func refresh() {
        guard case .permission(let current) = step else { return }
        let now = check(current)
        if now { granted.insert(current) } else { granted.remove(current) }
        guard now, advancing == nil else { return }
        let at = index
        advancing = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(700))
            guard let self, !Task.isCancelled, self.index == at else { return }
            self.advance()
        }
    }

    /// Back from System Settings after asking for Screen Recording: relaunch so it applies.
    private func cameBack() {
        guard askedScreen, step == .permission(.screenRecording), !check(.screenRecording) else { return }
        relaunching = true
        let configuration = NSWorkspace.OpenConfiguration()
        configuration.createsNewApplicationInstance = true
        NSWorkspace.shared.openApplication(at: Bundle.main.bundleURL, configuration: configuration) { _, _ in
            DispatchQueue.main.async { NSApp.terminate(nil) }
        }
    }

    private func closed() {
        poll?.cancel()
        advancing?.cancel()
        for observer in [activeObserver, closeObserver].compactMap({ $0 }) { NotificationCenter.default.removeObserver(observer) }
        activeObserver = nil
        closeObserver = nil
        window = nil
        if !relaunching { defaults.removeObject(forKey: Self.resumeKey) }
        begin()
    }
}

struct OnboardingView: View {
    @Bindable var model: Onboarding
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @FocusState private var codeFocused: Bool

    var body: some View {
        VStack(spacing: 0) {
            Spacer(minLength: 0)
            RemyFace(size: 76, state: face, level: model.level)
            ZStack(alignment: .top) {
                content
                    .id(model.index)
                    .transition(reduceMotion ? .opacity : .asymmetric(
                        insertion: .opacity.combined(with: .offset(x: 28)),
                        removal: .opacity.combined(with: .offset(x: -28))))
            }
            .frame(maxWidth: .infinity, minHeight: 130, alignment: .top)
            .padding(.top, 28)
            Spacer(minLength: 0)
            footer
        }
        .frame(width: 480, height: 440)
        .animation(reduceMotion ? .easeOut(duration: 0.18) : .spring(duration: 0.42, bounce: 0), value: model.index)
    }

    private var face: RemyState {
        guard model.step == .hello else { return .idle }
        return model.heard ? .done : model.voice
    }

    @ViewBuilder private var content: some View {
        switch model.step {
        case .signIn:
            VStack(spacing: 18) {
                heading("Welcome to Remy", nil)
                VStack(spacing: 8) {
                    TextField("Invite code", text: $model.code)
                        .textFieldStyle(.roundedBorder)
                        .font(.system(size: 15, design: .monospaced))
                        .multilineTextAlignment(.center)
                        .frame(width: 240)
                        .focused($codeFocused)
                        .onSubmit { Task { await model.redeem() } }
                        .onAppear { codeFocused = true }
                    Text(model.codeError ?? " ")
                        .font(.callout)
                        .foregroundStyle(.red)
                        .opacity(model.codeError == nil ? 0 : 1)
                }
            }
        case .permission(let permission):
            VStack(spacing: 18) {
                heading(permission.title, permission.why)
                status(model.granted.contains(permission) ? "Allowed" : waiting(permission), done: model.granted.contains(permission))
            }
        case .hello:
            VStack(spacing: 18) {
                heading(model.heard ? "You're all set" : "Say “Hey Remy”", nil)
                if !model.heard, case .error(let why) = model.voice {
                    Text(why ?? "Remy can't hear you.").font(.callout).foregroundStyle(.secondary)
                }
            }
        }
    }

    private func waiting(_ permission: Permission) -> String {
        permission == .screenRecording && model.askedScreen ? "Remy restarts when you come back" : "Not allowed"
    }

    private func heading(_ title: String, _ line: String?) -> some View {
        VStack(spacing: 6) {
            Text(title).font(.system(size: 22, weight: .semibold))
            if let line { Text(line).font(.body).foregroundStyle(.secondary) }
        }
        .multilineTextAlignment(.center)
        .padding(.horizontal, 40)
    }

    private func status(_ text: String, done: Bool) -> some View {
        HStack(spacing: 6) {
            Image(systemName: done ? "checkmark.circle.fill" : "circle.dashed")
                .foregroundStyle(done ? Color.green : Color.secondary)
                .contentTransition(.symbolEffect(.replace))
            Text(text).contentTransition(.opacity)
        }
        .font(.callout)
        .foregroundStyle(.secondary)
        .animation(reduceMotion ? nil : .easeOut(duration: 0.2), value: done)
        .accessibilityElement(children: .combine)
    }

    private var footer: some View {
        HStack(spacing: 10) {
            dots
            Spacer()
            switch model.step {
            case .signIn:
                Button {
                    Task { await model.redeem() }
                } label: {
                    if model.redeeming { ProgressView().controlSize(.small).frame(width: 64) } else { Text("Continue").frame(minWidth: 64) }
                }
                .buttonStyle(.borderedProminent)
                .keyboardShortcut(.defaultAction)
                .disabled(model.code.trimmingCharacters(in: .whitespaces).isEmpty || model.redeeming)
            case .permission(let permission):
                if model.granted.contains(permission) {
                    Button("Continue") { model.advance() }
                        .buttonStyle(.borderedProminent)
                        .keyboardShortcut(.defaultAction)
                } else {
                    Button("Not now") { model.advance() }
                        .buttonStyle(.plain)
                        .foregroundStyle(.secondary)
                    Button(model.prompts(permission) ? "Allow" : "Open System Settings") { Task { await model.allow(permission) } }
                        .buttonStyle(.borderedProminent)
                        .keyboardShortcut(.defaultAction)
                }
            case .hello:
                if model.heard {
                    Button("Done") { model.finish() }
                        .buttonStyle(.borderedProminent)
                        .keyboardShortcut(.defaultAction)
                } else {
                    Button("Skip") { model.finish() }
                        .buttonStyle(.plain)
                        .foregroundStyle(.secondary)
                }
            }
        }
        .controlSize(.large)
        .padding(.horizontal, 24)
        .padding(.bottom, 22)
    }

    private var dots: some View {
        HStack(spacing: 5) {
            ForEach(model.steps.indices, id: \.self) { index in
                Capsule()
                    .fill(index <= model.index ? Color.primary.opacity(0.7) : Color.primary.opacity(0.15))
                    .frame(width: index == model.index ? 16 : 6, height: 6)
            }
        }
        .accessibilityElement()
        .accessibilityLabel("Step \(model.index + 1) of \(model.steps.count)")
    }
}
