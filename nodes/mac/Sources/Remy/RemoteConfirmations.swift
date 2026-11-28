import AppKit
import SwiftUI

@MainActor
@Observable
final class RemoteConfirmations {
    struct Card: Identifiable {
        let id: String
        let prompt: String
        let action: String
        let expires: Date
        let cloud: Bool
    }

    var current: Card? { cards.first }
    private var cards: [Card] = []
    @ObservationIgnored var send: ([String: Any]) -> Void = { _ in }
    @ObservationIgnored var now: () -> Date = Date.init
    @ObservationIgnored var presents = true
    @ObservationIgnored private var answered: [String: (expires: Date, cloud: Bool)] = [:]
    @ObservationIgnored private var window: NSPanel?
    @ObservationIgnored private var closeObserver: NSObjectProtocol?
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
            answered = answered.filter { $0.value.expires > current }
            guard expires > current, answered[id] == nil, !cards.contains(where: { $0.id == id }) else { return true }
            cards.append(Card(id: id, prompt: prompt, action: action, expires: expires, cloud: message["device"] as? String == "cloud"))
            update()
            return true
        case "confirm.cleared":
            guard let id = message["id"] as? String else { return false }
            if let matched = cards.first(where: { $0.id == id }) { answered[id] = (matched.expires, matched.cloud) }
            guard let matched = answered[id] else { return false }
            cards.removeAll { $0.id == id }
            update()
            return !matched.cloud
        default:
            return false
        }
    }

    func answer(_ id: String, yes: Bool, event: NSEvent? = nil) {
        guard let card = current, card.id == id, !yes || isTap(event) else { return }
        cards.removeFirst()
        defer { update() }
        guard card.expires > now() else { return }
        answered[id] = (card.expires, card.cloud)
        send(["type": "confirm.answer", "id": id, "yes": yes, "action": card.action, "source": "tap"])
    }

    func disconnected() {
        cards.removeAll()
        answered.removeAll()
        update()
    }

    private func closeWindow() {
        if let closeObserver { NotificationCenter.default.removeObserver(closeObserver) }
        closeObserver = nil
        let panel = window
        window = nil
        panel?.close()
    }

    private func update() {
        let now = now()
        cards.removeAll { $0.expires <= now }
        deadline?.cancel()
        deadline = nil
        guard let current else { return closeWindow() }
        deadline = Task { [weak self] in
            try? await Task.sleep(for: .seconds(current.expires.timeIntervalSince(now)))
            guard !Task.isCancelled else { return }
            self?.update()
        }
        guard presents else { return }
        if let window, let host = window.contentView as? NSHostingView<RemoteConfirmPrompt> {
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
        window = panel
        closeObserver = NotificationCenter.default.addObserver(forName: NSWindow.willCloseNotification, object: panel, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self else { return }
                if let observer = self.closeObserver { NotificationCenter.default.removeObserver(observer) }
                self.closeObserver = nil
                self.window = nil
                if let id = self.current?.id { self.answer(id, yes: false) }
            }
        }
        panel.center()
        NSApp.activate()
        panel.makeKeyAndOrderFront(nil)
    }
}

struct RemoteConfirmPrompt: View {
    let confirmations: RemoteConfirmations

    var body: some View {
        if let card = confirmations.current {
            VStack(alignment: .leading, spacing: 14) {
                Text(verbatim: card.prompt)
                    .font(.system(size: 17, weight: .semibold))
                    .fixedSize(horizontal: false, vertical: true)
                Text("Approve on this Mac to continue. A spoken yes won’t approve this step.")
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                HStack(spacing: 8) {
                    Spacer()
                    Button("Don’t allow") { confirmations.answer(card.id, yes: false) }
                        .keyboardShortcut(.cancelAction)
                    Button("Approve") {}
                        .buttonStyle(.borderedProminent)
                        .allowsHitTesting(false)
                        .accessibilityHidden(true)
                        .overlay(PhysicalConsentButton(title: "Approve") { confirmations.answer(card.id, yes: true, event: $0) }.id(card.id))
                }
                .controlSize(.large)
            }
            .padding(22)
            .frame(width: 420, alignment: .leading)
        }
    }
}
