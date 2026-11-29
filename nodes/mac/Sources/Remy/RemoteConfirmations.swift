import AppKit
import SwiftUI

@MainActor
@Observable
final class RemoteConfirmations: NSObject, NSWindowDelegate {
    struct Card: Identifiable {
        let id: String
        let prompt: String
        let action: String
        let expires: Date
        let cloud: Bool
    }

    private enum Delivery { case waiting, unconfirmed, tapRequired }
    private enum Outcome: String {
        case yes, no, expired, refused
        case keyRequired = "approval_key_required"
    }

    var current: Card? { cards.first }
    private(set) var notice: String?
    var status: String? {
        switch delivery {
        case .waiting: "Waiting for Remy to confirm your answer…"
        case .unconfirmed: "Remy couldn’t confirm delivery. Check the request before trying again."
        case .tapRequired: "Remy did not accept this approval. It requires a physical click or key press."
        case nil: nil
        }
    }
    private var cards: [Card] = []
    private var delivery: Delivery?
    @ObservationIgnored var send: (_ message: [String: Any], _ failed: @escaping () -> Void) -> Void = { _, failed in failed() }
    @ObservationIgnored var now: () -> Date = Date.init
    @ObservationIgnored var presents = true
    @ObservationIgnored private var seen: [String: (expires: Date, cloud: Bool)] = [:]
    @ObservationIgnored private var window: NSPanel?
    @ObservationIgnored private var deadline: Task<Void, Never>?
    private let isTap: (NSEvent?) -> Bool

    init(isTap: @escaping (NSEvent?) -> Bool = HardwareTap.isPhysical) {
        self.isTap = isTap
    }

    func fromBrain(_ message: [String: Any]) -> Bool {
        switch message["type"] as? String {
        case "confirm" where message["remote"] as? Bool == true:
            guard message["tier"] as? String == "ordinary",
                  let id = message["id"] as? String, !id.isEmpty,
                  let prompt = message["prompt"] as? String, !prompt.isEmpty, prompt.unicodeScalars.count <= 300,
                  let action = message["action"] as? String, action.utf8.count == 64,
                  action.utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) }),
                  let millis = message["expires_at"] as? Double, millis.isFinite else { return true }
            let expires = Date(timeIntervalSince1970: millis / 1000)
            let current = now()
            seen = seen.filter { $0.value.expires.addingTimeInterval(60) > current }
            guard expires > current, seen[id] == nil else { return true }
            let card = Card(id: id, prompt: prompt, action: action, expires: expires, cloud: message["device"] as? String == "cloud")
            seen[id] = (expires, card.cloud)
            cards.append(card)
            update()
            return true
        case "confirm.cleared":
            guard let id = message["id"] as? String, let matched = seen[id] else { return false }
            guard let raw = message["outcome"] as? String, let outcome = Outcome(rawValue: raw) else { return true }
            if current?.id == id {
                switch outcome {
                case .yes, .no: break
                case .expired: notice = expiryNotice
                case .refused: notice = "Remy did not accept this answer."
                case .keyRequired: notice = "Remy did not accept this answer. This action requires an approval key."
                }
                delivery = nil
            }
            cards.removeAll { $0.id == id }
            update()
            return !matched.cloud
        case "error" where message["error"] as? String == "tap_required":
            guard let id = message["id"] as? String, current?.id == id, delivery != nil else { return false }
            delivery = .tapRequired
            update()
            return true
        default:
            return false
        }
    }

    func answer(_ id: String, yes: Bool, event: NSEvent? = nil) {
        guard notice == nil, delivery == nil, let card = current, card.id == id, !yes || isTap(event) else { return }
        guard card.expires > now() else { return update() }
        delivery = .waiting
        update()
        send(["type": "confirm.answer", "id": id, "yes": yes, "action": card.action, "source": "tap"]) { [weak self] in
            guard let self, self.current?.id == id, self.delivery == .waiting else { return }
            self.delivery = .unconfirmed
            self.update()
        }
    }

    func disconnected() {
        if current != nil, notice == nil {
            notice = delivery == nil
                ? "Remy lost its connection. This approval is no longer available."
                : "Remy lost its connection before it could confirm your answer."
        }
        cards.removeAll()
        delivery = nil
        update()
    }

    func dismissNotice() {
        notice = nil
        update()
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        if notice != nil {
            dismissNotice()
        } else if let id = current?.id {
            answer(id, yes: false)
        }
        return false
    }

    private var expiryNotice: String {
        delivery == nil
            ? "This approval expired. Ask Remy to start the request again if you still need it."
            : "This approval expired before Remy could confirm your answer. Check the request before trying again."
    }

    private func closeWindow() {
        let panel = window
        window = nil
        panel?.close()
    }

    private func update() {
        let now = now()
        if let current, current.expires <= now {
            if notice == nil { notice = expiryNotice }
            delivery = nil
        }
        cards.removeAll { $0.expires <= now }
        deadline?.cancel()
        deadline = nil
        if let expires = cards.map(\.expires).min() {
            deadline = Task { [weak self] in
                try? await Task.sleep(for: .seconds(expires.timeIntervalSince(now)))
                guard !Task.isCancelled else { return }
                self?.update()
            }
        }
        guard current != nil || notice != nil else { return closeWindow() }
        guard presents else { return }
        if let window, let host = window.contentView as? NSHostingView<RemoteConfirmPrompt> {
            window.standardWindowButton(.closeButton)?.isEnabled = delivery == nil || notice != nil
            host.layoutSubtreeIfNeeded()
            window.setContentSize(host.fittingSize)
            return
        }
        let host = NSHostingView(rootView: RemoteConfirmPrompt(confirmations: self))
        let panel = NSPanel(contentRect: NSRect(origin: .zero, size: host.fittingSize), styleMask: [.titled, .closable],
                            backing: .buffered, defer: false)
        panel.title = "Remote approval"
        panel.level = .floating
        panel.isReleasedWhenClosed = false
        panel.contentView = host
        panel.delegate = self
        window = panel
        panel.center()
        NSApp.activate()
        panel.makeKeyAndOrderFront(nil)
    }
}

struct RemoteConfirmPrompt: View {
    let confirmations: RemoteConfirmations

    var body: some View {
        Group {
            if let notice = confirmations.notice {
                VStack(alignment: .leading, spacing: 14) {
                    Text(notice).fixedSize(horizontal: false, vertical: true)
                    HStack {
                        Spacer()
                        Button("Done") { confirmations.dismissNotice() }
                            .keyboardShortcut(.defaultAction)
                    }
                }
            } else if let card = confirmations.current {
                prompt(card)
            }
        }
        .padding(22)
        .frame(width: 420, alignment: .leading)
    }

    private func prompt(_ card: RemoteConfirmations.Card) -> some View {
        let status = confirmations.status
        return VStack(alignment: .leading, spacing: 14) {
            Text(verbatim: card.prompt)
                .font(.system(size: 17, weight: .semibold))
                .fixedSize(horizontal: false, vertical: true)
            Text(status ?? "Approve on this Mac to continue. A spoken yes won’t approve this step.")
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            HStack(spacing: 8) {
                Spacer()
                Button("Don’t allow") { confirmations.answer(card.id, yes: false) }
                    .keyboardShortcut(.cancelAction)
                    .disabled(status != nil)
                Button("Approve") {}
                    .buttonStyle(.borderedProminent)
                    .allowsHitTesting(false)
                    .accessibilityHidden(status == nil)
                    .disabled(status != nil)
                    .overlay {
                        if status == nil {
                            PhysicalConsentButton(title: "Approve") { confirmations.answer(card.id, yes: true, event: $0) }
                                .id(card.id)
                        }
                    }
            }
            .controlSize(.large)
        }
    }
}
