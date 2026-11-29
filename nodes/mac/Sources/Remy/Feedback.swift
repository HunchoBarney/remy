import AppKit
import SwiftUI

/// Send Feedback: what the person types plus the ids of their last
/// requests (ids only, never what was said), posted to the brain, which the
/// owner joins with its own logs.
enum Feedback {
    struct Failed: Error {}

    static let limit = 4_000
    private static let payloadLimit = 16 * 1024
    static let support = URL(string: "https://remy-website.gokayakusa.workers.dev/support")!

    enum Rejection: LocalizedError {
        case length, size, signIn, rateLimited

        var errorDescription: String? {
            switch self {
            case .length: "Keep your feedback to 4,000 characters or fewer."
            case .size: "This draft fits the character limit, but the full report exceeds the 16 KB send limit. Shorten your draft or open Remy Support."
            case .signIn: "Sign in to send feedback, or open Remy Support."
            case .rateLimited: "Feedback limit reached. Try again tomorrow or open Remy Support."
            }
        }
    }

    /// The eye tracker's diagnostics (flags and counts, never frames, gaze
    /// points or screen text), set by the app and sent with each report.
    static var gaze: () -> [String: Any] = { [:] }

    @MainActor
    static func send(_ text: String) async throws {
        try await send(text, installToken: Services.installToken, perform: { try await URLSession.shared.data(for: $0) },
                       diagnostics: { (RequestLog.shared.recentRequests(), gaze()) })
    }

    @MainActor
    static func send(_ text: String, installToken: () async throws -> String,
                     perform: (URLRequest) async throws -> (Data, URLResponse),
                     diagnostics: () -> (requests: [String], gaze: [String: Any])) async throws {
        guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { throw Failed() }
        guard text.utf16.count <= limit else { throw Rejection.length }
        let token = try await installToken()
        var account = URLRequest(url: Services.brain.appending(path: "v1/account"), timeoutInterval: 10)
        account.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        let (_, accountResponse) = try await perform(account)
        switch (accountResponse as? HTTPURLResponse)?.statusCode {
        case 200: break
        case 401, 403, 404, 410: throw Rejection.signIn
        default: throw Failed()
        }

        let info = Bundle.main.infoDictionary ?? [:]
        let details = diagnostics()
        let body: [String: Any] = [
            "text": text,
            "requests": details.requests,
            "app": ["version": info["CFBundleShortVersionString"] as? String ?? "", "build": info["CFBundleVersion"] as? String ?? ""],
            "os": ProcessInfo.processInfo.operatingSystemVersionString,
            "sentAt": ISO8601DateFormatter().string(from: Date()),
            "gaze": details.gaze,
        ]
        let payload = try JSONSerialization.data(withJSONObject: body)
        guard payload.count <= payloadLimit else { throw Rejection.size }
        var request = URLRequest(url: Services.brain.appending(path: "v1/feedback"), timeoutInterval: 10)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.httpBody = payload
        let (_, response) = try await perform(request)
        guard let status = (response as? HTTPURLResponse)?.statusCode else { throw Failed() }
        switch status {
        case 200..<300: return
        case 401, 403, 410: throw Rejection.signIn
        case 413: throw Rejection.size
        case 429: throw Rejection.rateLimited
        default: throw Failed()
        }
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

    var count: Int { text.utf16.count }
    var canSend: Bool {
        !sending && !sent && count <= Feedback.limit && !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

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
        } catch let rejection as Feedback.Rejection {
            error = rejection.errorDescription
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
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 420, height: 280),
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
                .accessibilityLabel("Feedback")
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
                .disabled(form.sending || form.sent)
                .onChange(of: form.text) { form.error = nil }
            HStack(alignment: .top) {
                Text("Sent with your name so the Remy team can follow up.")
                    .foregroundStyle(.secondary)
                Spacer()
                Text("\(form.count.formatted()) / \(Feedback.limit.formatted())")
                    .monospacedDigit()
                    .foregroundStyle(form.count > Feedback.limit ? Color.red : .secondary)
                    .accessibilityLabel("\(form.count) of \(Feedback.limit) characters")
            }
            .font(.caption)
            .padding(.top, -6)
            if let error = form.error {
                Text(error).font(.callout).foregroundStyle(.red)
                    .fixedSize(horizontal: false, vertical: true)
            }
            HStack {
                Link("Remy Support", destination: Feedback.support)
                    .help("Opens the support site. Doesn't send your draft.")
                Spacer()
                Button {
                    Task { await form.submit() }
                } label: {
                    HStack(spacing: 5) {
                        if form.sent { Image(systemName: "checkmark").transition(.opacity) }
                        Text(form.sent ? "Sent" : form.sending ? "Sending…" : "Send")
                    }
                    .frame(minWidth: 56)
                }
                .buttonStyle(.borderedProminent)
                .keyboardShortcut(.return, modifiers: .command)
                .disabled(!form.canSend)
                .animation(reduceMotion ? nil : .spring(duration: 0.3, bounce: 0), value: form.sent)
            }
        }
        .padding(16)
        .frame(width: 420, height: 280)
        .onAppear { focused = true }
    }
}
