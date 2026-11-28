import AppKit
import SwiftUI

/// Send Feedback: what the person types plus the ids of their last
/// requests (ids only, never what was said), posted to the brain, which the
/// owner joins with its own logs.
enum Feedback {
    struct Failed: Error {}

    /// The eye tracker's diagnostics (flags and counts, never frames, gaze
    /// points or screen text), set by the app and sent with each report.
    static var gaze: () -> [String: Any] = { [:] }

    @MainActor
    static func send(_ text: String) async throws {
        let token = try await Services.installToken()
        let info = Bundle.main.infoDictionary ?? [:]
        let body: [String: Any] = [
            "text": String(text.trimmingCharacters(in: .whitespacesAndNewlines).prefix(4000)),
            "requests": RequestLog.shared.recentRequests(),
            "app": ["version": info["CFBundleShortVersionString"] as? String ?? "", "build": info["CFBundleVersion"] as? String ?? ""],
            "os": ProcessInfo.processInfo.operatingSystemVersionString,
            "sentAt": ISO8601DateFormatter().string(from: Date()),
            "gaze": gaze(),
        ]
        var request = URLRequest(url: Services.brain.appending(path: "v1/feedback"), timeoutInterval: 10)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.httpBody = try JSONSerialization.data(withJSONObject: body)
        let (_, response) = try await URLSession.shared.data(for: request)
        guard let status = (response as? HTTPURLResponse)?.statusCode, (200..<300).contains(status) else { throw Failed() }
    }
}

@MainActor
@Observable
final class FeedbackForm {
    var text = ""
    var sending = false
    var sent = false
    var error: String?
    @ObservationIgnored var close: (() -> Void)?
    @ObservationIgnored private let send: (String) async throws -> Void

    init(send: @escaping (String) async throws -> Void = Feedback.send) {
        self.send = send
    }

    var canSend: Bool { !sending && !sent && !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

    func submit() async {
        guard canSend else { return }
        sending = true
        error = nil
        defer { sending = false }
        do {
            try await send(text)
            sent = true
            try? await Task.sleep(for: .milliseconds(900))
            close?()
        } catch {
            self.error = "Couldn't send. Try again."
        }
    }
}

/// The menu bar's feedback window. One at a time; a new one starts empty.
@MainActor
final class FeedbackWindow {
    private var window: NSWindow?
    private var observer: NSObjectProtocol?

    func show() {
        NSApp.activate()
        if let window { return window.makeKeyAndOrderFront(nil) }
        let form = FeedbackForm()
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 420, height: 260),
                              styleMask: [.titled, .closable], backing: .buffered, defer: false)
        window.title = "Send Feedback"
        window.isReleasedWhenClosed = false
        window.contentView = NSHostingView(rootView: FeedbackView(form: form))
        window.center()
        form.close = { [weak window] in window?.close() }
        observer = NotificationCenter.default.addObserver(forName: NSWindow.willCloseNotification, object: window, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self else { return }
                if let observer = self.observer { NotificationCenter.default.removeObserver(observer) }
                self.observer = nil
                self.window = nil
            }
        }
        self.window = window
        window.makeKeyAndOrderFront(nil)
    }
}

struct FeedbackView: View {
    @Bindable var form: FeedbackForm
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @FocusState private var focused: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            TextEditor(text: $form.text)
                .font(.body)
                .scrollContentBackground(.hidden)
                .focused($focused)
                .padding(8)
                .background(RoundedRectangle(cornerRadius: 10).fill(Color(nsColor: .textBackgroundColor)))
                .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(Color.primary.opacity(0.12)))
                .overlay(alignment: .topLeading) {
                    if form.text.isEmpty {
                        Text("What happened?").foregroundStyle(.tertiary).padding(.horizontal, 13).padding(.vertical, 8).allowsHitTesting(false)
                    }
                }
                .disabled(form.sent)
            Text("Sent with your name so the Remy team can follow up.")
                .font(.caption)
                .foregroundStyle(.secondary)
                .padding(.top, -6)
            HStack {
                Text(form.error ?? " ").font(.callout).foregroundStyle(.red).opacity(form.error == nil ? 0 : 1)
                Spacer()
                Button {
                    Task { await form.submit() }
                } label: {
                    HStack(spacing: 5) {
                        if form.sent { Image(systemName: "checkmark").transition(.opacity) }
                        Text(form.sent ? "Sent" : "Send")
                    }
                    .frame(minWidth: 56)
                }
                .buttonStyle(.borderedProminent)
                .keyboardShortcut(.return, modifiers: .command)
                .disabled(!form.canSend && !form.sent)
                .animation(reduceMotion ? nil : .spring(duration: 0.3, bounce: 0), value: form.sent)
            }
        }
        .padding(16)
        .frame(width: 420, height: 260)
        .onAppear { focused = true }
    }
}
