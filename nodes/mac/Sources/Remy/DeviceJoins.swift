import AppKit
import SwiftUI

/// Another device took one of this Mac's link codes and waits for a yes here
/// (devices.join). Remy asks in its own small window, wherever the person is,
/// and only their own click or key answers Allow: never voice, the agent, or
/// Home's web view, whose clicks prove nothing about who made them.
@MainActor
@Observable
final class DeviceJoins {
    struct Join: Equatable, Identifiable {
        let id: String
        let name: String
        let kind: DeviceLinks.Kind?
        /// The new device's key in short, shown on its own screen too, so the person can compare.
        /// The answer echoes it, so a stale or swapped claimant can't ride on a yes.
        let fingerprint: String
        let expires: Date
    }

    static let prefix = "device-join"

    private(set) var joins: [Join] = []
    var current: Join? { joins.first }
    var note: String? {
        guard let current, retrying.contains(current.id) else { return nil }
        return "Remy can't reach its home. Try again."
    }

    @ObservationIgnored var send: (_ message: [String: Any], _ failed: @escaping () -> Void) -> Void = { _, failed in failed() }
    @ObservationIgnored var now: () -> Date = Date.init
    /// Off for tests and the harness, which have no windows.
    @ObservationIgnored var presents = true
    private let isHardwareTap: (NSEvent?) -> Bool
    @ObservationIgnored private var answered: [String: Date] = [:]
    @ObservationIgnored private var sending: [String: Join] = [:]
    private var retrying: Set<String> = []
    @ObservationIgnored private var window: NSPanel?
    @ObservationIgnored private var closeObserver: NSObjectProtocol?
    @ObservationIgnored private var pruning: Task<Void, Never>?

    init(isHardwareTap: @escaping (NSEvent?) -> Bool = HardwareTap.isPhysical) {
        self.isHardwareTap = isHardwareTap
    }

    /// A Don't allow counts from anything; an Allow only from a person's own click or key.
    func answer(join id: String, allow: Bool, event: NSEvent? = nil) {
        guard let join = current, join.id == id, !allow || isHardwareTap(event) else { return }
        joins.removeFirst()
        defer { update() }
        guard join.expires > now() else { return }
        answered[id] = join.expires
        retrying.remove(id)
        let request = "\(Self.prefix)-\(UUID().uuidString)"
        sending[request] = join
        send(["type": "devices.join.answer", "id": request, "join": id, "fingerprint": join.fingerprint, "allow": allow]) { [weak self] in
            self?.retry(request)
        }
    }

    private func retry(_ request: String) {
        guard let join = sending.removeValue(forKey: request) else { return }
        answered[join.id] = nil
        if join.expires > now() {
            joins.insert(join, at: 0)
            retrying.insert(join.id)
        }
        update()
    }

    func disconnected(clearPending: Bool = false) {
        for join in sending.values { answered[join.id] = nil }
        sending.removeAll()
        if clearPending {
            joins.removeAll()
            update()
        }
    }

    /// A brain message. Returns true when it was about a join, which nothing else needs.
    @discardableResult
    func fromBrain(_ message: [String: Any]) -> Bool {
        switch message["type"] as? String {
        case "devices.join":
            guard let id = message["join"] as? String, let device = message["device"] as? [String: Any],
                  let fingerprint = device["fingerprint"] as? String, !fingerprint.isEmpty,
                  let millis = message["expires_at"] as? Double, millis.isFinite else { return true }
            let expires = Date(timeIntervalSince1970: millis / 1000)
            let now = now()
            answered = answered.filter { $0.value > now }
            guard expires > now, answered[id] == nil, !joins.contains(where: { $0.id == id }) else { return true }
            joins.append(Join(id: id, name: device["name"] as? String ?? "New device", kind: (device["kind"] as? String).flatMap(DeviceLinks.Kind.init(rawValue:)),
                              fingerprint: fingerprint, expires: expires))
            update()
            return true
        case "devices.join.cleared":
            guard let id = message["join"] as? String else { return true }
            answered[id] = answered[id] ?? joins.first(where: { $0.id == id })?.expires ?? now().addingTimeInterval(10 * 60)
            sending = sending.filter { $0.value.id != id }
            retrying.remove(id)
            joins.removeAll { $0.id == id }
            update()
            return true
        case "error":
            guard let request = message["id"] as? String, request.hasPrefix("\(Self.prefix)-") else { return false }
            retry(request)
            return true
        default:
            return false
        }
    }

    /// Drops joins that ran out, shows the window while any is left, and checks again at the next expiry.
    private func update() {
        let now = now()
        joins.removeAll { $0.expires <= now }
        retrying.formIntersection(joins.map(\.id))
        answered = answered.filter { $0.value > now }
        sending = sending.filter { $0.value.expires > now }
        pruning?.cancel()
        if let next = (joins.map(\.expires) + answered.values).min() {
            pruning = Task { [weak self] in
                try? await Task.sleep(for: .seconds(max(next.timeIntervalSince(now), 0.5)))
                guard !Task.isCancelled else { return }
                self?.update()
            }
        }
        guard presents else { return }
        if joins.isEmpty {
            window?.close()
            window = nil
            return
        }
        if window == nil {
            let panel = NSPanel(contentRect: NSRect(x: 0, y: 0, width: 360, height: 210), styleMask: [.titled, .closable, .fullSizeContentView],
                                backing: .buffered, defer: false)
            panel.titlebarAppearsTransparent = true
            panel.titleVisibility = .hidden
            panel.title = "Add a device"
            panel.level = .floating
            panel.isReleasedWhenClosed = false
            panel.contentView = NSHostingView(rootView: JoinPrompt(joins: self))
            panel.center()
            closeObserver = NotificationCenter.default.addObserver(forName: NSWindow.willCloseNotification, object: panel, queue: .main) { [weak self, weak panel] _ in
                MainActor.assumeIsolated {
                    guard let self, let panel, self.window === panel else { return }
                    self.closePrompt()
                }
            }
            window = panel
        }
        NSApp.activate()
        window?.makeKeyAndOrderFront(nil)
    }

    func closePrompt() {
        if let closeObserver { NotificationCenter.default.removeObserver(closeObserver) }
        closeObserver = nil
        window = nil
        if let join = current { answer(join: join.id, allow: false) }
    }
}

/// The ask itself: who wants in, the fingerprint to compare with its screen, and two buttons.
struct JoinPrompt: View {
    static let width: CGFloat = 360

    let joins: DeviceJoins

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            if let join = joins.current {
                Text("Add \(join.name)?")
                    .font(.system(size: 15, weight: .semibold))
                    .lineLimit(2)
                Text("\(kind(join)) is asking to join your home with this Mac's code. Allow it only if it's yours and its screen shows:")
                    .font(.system(size: 12))
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                Text(join.fingerprint)
                    .font(.system(size: 16, weight: .semibold, design: .monospaced))
                    .tracking(0.5)
                    .lineLimit(1)
                    .minimumScaleFactor(0.7)
                    .textSelection(.enabled)
                    .accessibilityLabel("Its code, \(join.fingerprint)")
                if let note = joins.note {
                    Text(note).font(.system(size: 11)).foregroundStyle(.secondary)
                }
                HStack(spacing: 8) {
                    Spacer()
                    Button("Don't allow") { joins.answer(join: join.id, allow: false) }
                        .keyboardShortcut(.cancelAction)
                    Button("Allow") {}
                        .buttonStyle(.borderedProminent)
                        .allowsHitTesting(false)
                        .accessibilityHidden(true)
                        .overlay(PhysicalConsentButton(title: "Allow") { joins.answer(join: join.id, allow: true, event: $0) }.id(join.id))
                }
                .controlSize(.large)
                .padding(.top, 4)
            }
        }
        .padding(.horizontal, 22)
        .padding(.top, 30)
        .padding(.bottom, 20)
        .frame(width: Self.width, alignment: .leading)
    }

    private func kind(_ join: DeviceJoins.Join) -> String {
        switch join.kind {
        case .mac: "A Mac"
        case .windows: "A PC"
        case .ios: "An iPhone"
        case .tv: "A TV"
        case nil: "A device"
        }
    }
}

struct PhysicalConsentButton: NSViewRepresentable {
    let title: String
    let onAllow: (NSEvent) -> Void

    func makeNSView(context: Context) -> DeviceJoinAllowButton {
        let button = DeviceJoinAllowButton(frame: .zero)
        button.title = title
        button.isTransparent = true
        return button
    }

    func updateNSView(_ button: DeviceJoinAllowButton, context: Context) {
        button.onAllow = onAllow
    }
}

final class DeviceJoinAllowButton: NSButton {
    var onAllow: ((NSEvent) -> Void)?
    private var pressed: ((NSEvent) -> Void)?

    override func mouseDown(with event: NSEvent) {
        pressed = nil
        if isEnabled, let window, event.window === window, HardwareTap.isPhysical(event),
           bounds.contains(convert(event.locationInWindow, from: nil)) {
            pressed = onAllow
        }
        highlight(pressed != nil)
    }

    override func mouseDragged(with event: NSEvent) {
        highlight(pressed != nil && bounds.contains(convert(event.locationInWindow, from: nil)))
    }

    override func mouseUp(with event: NSEvent) {
        let allow = pressed
        pressed = nil
        highlight(false)
        guard isEnabled, let window, event.window === window,
              bounds.contains(convert(event.locationInWindow, from: nil)) else { return }
        allow?(event)
    }

    override func keyDown(with event: NSEvent) {
        guard event.charactersIgnoringModifiers == " " else { return super.keyDown(with: event) }
        guard isEnabled, let window, event.window === window, window.isKeyWindow, window.firstResponder === self,
              !event.isARepeat, event.modifierFlags.intersection([.command, .control, .option]).isEmpty else { return }
        onAllow?(event)
    }
}
