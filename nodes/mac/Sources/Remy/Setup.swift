import AppKit
import ApplicationServices
import AVFoundation
import SwiftUI

/// The permissions Remy can't work without. A Mac that already allowed the
/// old Remy (same bundle id and signature) has them all and never sees this.
enum Permission: CaseIterable, Identifiable {
    case microphone, accessibility, screenRecording

    var id: Self { self }

    var title: String {
        switch self {
        case .microphone: "Microphone"
        case .accessibility: "Accessibility"
        case .screenRecording: "Screen Recording"
        }
    }

    var why: String {
        switch self {
        case .microphone: "To hear “Hey Remy” and what you ask."
        case .accessibility: "To click and type in your apps when you ask."
        case .screenRecording: "To see the screen when a task needs it."
        }
    }

    var granted: Bool {
        switch self {
        case .microphone: AVCaptureDevice.authorizationStatus(for: .audio) == .authorized
        case .accessibility: AXIsProcessTrusted()
        case .screenRecording: CGPreflightScreenCaptureAccess()
        }
    }

    private var pane: String {
        switch self {
        case .microphone: "Privacy_Microphone"
        case .accessibility: "Privacy_Accessibility"
        case .screenRecording: "Privacy_ScreenCapture"
        }
    }

    /// The system's own prompt when it still has one, else the Settings pane.
    @MainActor
    func ask() async {
        switch self {
        case .microphone where AVCaptureDevice.authorizationStatus(for: .audio) == .notDetermined:
            _ = await AVCaptureDevice.requestAccess(for: .audio)
            return
        case .screenRecording:
            CGRequestScreenCaptureAccess()
        default:
            break
        }
        NSWorkspace.shared.open(URL(string: "x-apple.systempreferences:com.apple.preference.security?\(pane)")!)
    }
}

/// One window for whatever is missing: each permission with why, ticked off
/// as it's allowed. Continue opens the next missing one. Screen Recording
/// takes effect only in a new process, so Remy relaunches itself once it's
/// been asked for and the person comes back.
@MainActor
final class Setup: ObservableObject {
    @Published private(set) var granted: Set<Permission> = []
    @Published private(set) var askedScreen = false
    private var window: NSWindow?
    private var poll: Task<Void, Never>?
    private var finished: (() -> Void)?

    static var missing: [Permission] { Permission.allCases.filter { !$0.granted } }

    func show(then finished: @escaping () -> Void) {
        self.finished = finished
        refresh()
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 420, height: 300),
                              styleMask: [.titled, .closable], backing: .buffered, defer: false)
        window.title = "Set up Remy"
        window.contentView = NSHostingView(rootView: SetupView(setup: self))
        window.center()
        window.isReleasedWhenClosed = false
        self.window = window
        NSApp.activate()
        window.makeKeyAndOrderFront(nil)
        poll = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(1))
                self?.refresh()
            }
        }
        NotificationCenter.default.addObserver(forName: NSApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.cameBack() }
        }
    }

    func next() async {
        guard let permission = Permission.allCases.first(where: { !granted.contains($0) }) else { return done() }
        if permission == .screenRecording { askedScreen = true }
        await permission.ask()
        refresh()
    }

    private func refresh() {
        granted = Set(Permission.allCases.filter(\.granted))
        let core: Set<Permission> = [.microphone, .accessibility]
        if granted.isSuperset(of: core) && granted.contains(.screenRecording) { done() }
    }

    /// Back from System Settings after asking for Screen Recording: relaunch so it applies.
    private func cameBack() {
        guard askedScreen, granted.isSuperset(of: [.microphone, .accessibility]) else { return }
        let app = Bundle.main.bundleURL
        let configuration = NSWorkspace.OpenConfiguration()
        configuration.createsNewApplicationInstance = true
        NSWorkspace.shared.openApplication(at: app, configuration: configuration) { _, _ in
            DispatchQueue.main.async { NSApp.terminate(nil) }
        }
    }

    private func done() {
        poll?.cancel()
        window?.close()
        window = nil
        let finished = self.finished
        self.finished = nil
        finished?()
    }
}

private struct SetupView: View {
    @ObservedObject var setup: Setup

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text("Remy needs a few permissions").font(.title3.weight(.semibold))
            ForEach(Permission.allCases) { permission in
                HStack(alignment: .top, spacing: 10) {
                    Image(systemName: setup.granted.contains(permission) ? "checkmark.circle.fill" : "circle")
                        .foregroundStyle(setup.granted.contains(permission) ? .green : .secondary)
                        .font(.system(size: 16))
                    VStack(alignment: .leading, spacing: 2) {
                        Text(permission.title).font(.body.weight(.medium))
                        Text(permission.why).font(.callout).foregroundStyle(.secondary)
                    }
                }
            }
            if setup.askedScreen && !setup.granted.contains(.screenRecording) {
                Text("After you turn on Screen Recording, come back and Remy restarts by itself.")
                    .font(.callout).foregroundStyle(.secondary)
            }
            HStack {
                Spacer()
                Button("Continue") { Task { await setup.next() } }
                    .keyboardShortcut(.defaultAction)
            }
        }
        .padding(24)
        .frame(width: 420)
    }
}
