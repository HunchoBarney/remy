import AppKit
import SwiftUI

/// A request that stopped for an app's sign-in, offered back once he's signed in
/// (the brain's "resume"). Remy asks in its own small window, and only his own
/// click or key runs it: never voice, the agent, or Home's web view, whose
/// clicks prove nothing about who made them. The answer names the exact offer.
@MainActor
@Observable
final class ResumeOffers {
    struct Offer: Equatable, Identifiable {
        let id: String
        let name: String
        /** The signed-in account's name or email, when Composio gave exactly one safe one. */
        let account: String?
        let request: String
        let expires: Date
    }

    static let prefix = "resume"
    /** The brain keeps no longer request, and the prompt always shows the whole of what Finish it runs. */
    static let maxRequest = 280
    static let maxLines = 6

    private(set) var offers: [Offer] = []
    var current: Offer? { offers.first }
    private(set) var note: String?

    @ObservationIgnored var send: (_ message: [String: Any], _ failed: @escaping () -> Void) -> Void = { _, failed in failed() }
    @ObservationIgnored var now: () -> Date = Date.init
    /// Off for tests and the harness, which have no windows.
    @ObservationIgnored var presents = true
    private let isHardwareTap: (NSEvent?) -> Bool
    @ObservationIgnored private var window: NSPanel?
    @ObservationIgnored private var closeObserver: NSObjectProtocol?
    @ObservationIgnored private var pruning: Task<Void, Never>?

    init(isHardwareTap: @escaping (NSEvent?) -> Bool = HardwareTap.isPhysical) {
        self.isHardwareTap = isHardwareTap
    }

    /// Finish it runs only from a person's own click or key; Not now just drops the offer here.
    func answer(offer id: String, finish: Bool, event: NSEvent? = nil) {
        guard let offer = current, offer.id == id, !finish || isHardwareTap(event) else { return }
        offers.removeFirst()
        note = nil
        defer { update() }
        guard finish, offer.expires > now() else { return }
        send(["type": "resume.run", "id": "\(Self.prefix)-\(UUID().uuidString)", "offer": offer.id, "source": "tap"]) { [weak self] in
            self?.note = "Remy can't reach its home. Ask again in a moment."
            self?.update()
        }
    }

    func dismissNote() {
        note = nil
        update()
    }

    func disconnected() {
        offers.removeAll()
        note = nil
        update()
    }

    /// A brain message. Returns true when it was about an offer, which nothing else needs.
    @discardableResult
    func fromBrain(_ message: [String: Any]) -> Bool {
        switch message["type"] as? String {
        case "resume":
            guard let id = message["offer"] as? String, !id.isEmpty,
                  let request = message["request"] as? String, !request.isEmpty, request.count <= Self.maxRequest,
                  request.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline).count <= Self.maxLines,
                  let millis = message["expires_at"] as? Double, millis.isFinite else { return true }
            let expires = Date(timeIntervalSince1970: millis / 1000)
            guard expires > now() else { return true }
            let name = message["name"] as? String ?? message["app"] as? String ?? "the app"
            offers.removeAll { $0.id == id }
            let account = (message["account"] as? String).flatMap { $0.isEmpty || $0.count > 64 ? nil : $0 }
            offers.append(Offer(id: id, name: name, account: account, request: request, expires: expires))
            update()
            return true
        case "resume.cleared":
            guard let id = message["offer"] as? String else { return true }
            offers.removeAll { $0.id == id }
            update()
            return true
        case "error":
            guard let request = message["id"] as? String, request.hasPrefix("\(Self.prefix)-") else { return false }
            let error = message["error"] as? String ?? ""
            note = error == "tap_required" ? "Remy needs your own click to finish that." : error
            update()
            return true
        case "ok":
            return (message["id"] as? String)?.hasPrefix("\(Self.prefix)-") == true
        default:
            return false
        }
    }

    /// Drops offers that ran out, shows the window while an offer or a note is left, and checks again at the next expiry.
    private func update() {
        let now = now()
        offers.removeAll { $0.expires <= now }
        pruning?.cancel()
        if let next = offers.map(\.expires).min() {
            pruning = Task { [weak self] in
                try? await Task.sleep(for: .seconds(max(next.timeIntervalSince(now), 0.5)))
                guard !Task.isCancelled else { return }
                self?.update()
            }
        }
        guard presents else { return }
        if offers.isEmpty && note == nil {
            window?.close()
            window = nil
            return
        }
        if window == nil {
            let panel = NSPanel(contentRect: NSRect(x: 0, y: 0, width: ResumePrompt.width, height: 170), styleMask: [.titled, .closable, .fullSizeContentView],
                                backing: .buffered, defer: false)
            panel.titlebarAppearsTransparent = true
            panel.titleVisibility = .hidden
            panel.title = "Finish a request"
            panel.level = .floating
            panel.isReleasedWhenClosed = false
            panel.contentView = NSHostingView(rootView: ResumePrompt(offers: self))
            if let size = panel.contentView?.fittingSize { panel.setContentSize(size) }
            panel.center()
            closeObserver = NotificationCenter.default.addObserver(forName: NSWindow.willCloseNotification, object: panel, queue: .main) { [weak self, weak panel] _ in
                MainActor.assumeIsolated {
                    guard let self, let panel, self.window === panel else { return }
                    self.closePrompt()
                }
            }
            window = panel
        }
        if let window, let size = window.contentView?.fittingSize, size != window.contentLayoutRect.size { window.setContentSize(size) }
        window?.orderFront(nil)
    }

    func closePrompt() {
        if let closeObserver { NotificationCenter.default.removeObserver(closeObserver) }
        closeObserver = nil
        window = nil
        note = nil
        if let offer = current { answer(offer: offer.id, finish: false) }
    }
}

/// The offer: Remy's mark, which app he's signed in to, his own words, and two buttons in Home's style.
struct ResumePrompt: View {
    static let width: CGFloat = 360

    let offers: ResumeOffers

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            RemyBrand()
                .padding(.bottom, 4)
            if let offer = offers.current {
                Text("You're signed in to \(offer.name)")
                    .font(.system(size: 15, weight: .semibold))
                    .fixedSize(horizontal: false, vertical: true)
                if let account = offer.account {
                    Text("as \(account)")
                        .font(.system(size: 12))
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                        .textSelection(.enabled)
                }
                Text("Finish this request?")
                    .font(.system(size: 12))
                    .foregroundStyle(.secondary)
                Text(offer.request)
                    .font(.system(size: 13))
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 8)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(.quaternary.opacity(0.5), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                    .accessibilityLabel("The request: \(offer.request)")
            }
            if let note = offers.note {
                Text(note).font(.system(size: 11)).foregroundStyle(.secondary)
            }
            HStack(spacing: 8) {
                Spacer()
                if let offer = offers.current {
                    Button("Not now") { offers.answer(offer: offer.id, finish: false) }
                        .buttonStyle(RemyButtonStyle(primary: false))
                        .keyboardShortcut(.cancelAction)
                    Button("Finish it") {}
                        .buttonStyle(RemyButtonStyle(primary: true))
                        .allowsHitTesting(false)
                        .accessibilityHidden(true)
                        .overlay(PhysicalConsentButton(title: "Finish it") { offers.answer(offer: offer.id, finish: true, event: $0) }.id(offer.id))
                } else {
                    Button("OK") { offers.dismissNote() }
                        .buttonStyle(RemyButtonStyle(primary: true))
                        .keyboardShortcut(.defaultAction)
                }
            }
            .padding(.top, 4)
        }
        .padding(.horizontal, 22)
        .padding(.top, 30)
        .padding(.bottom, 20)
        .frame(width: Self.width, alignment: .leading)
        .background(alignment: .top) { DitherBand(still: true).frame(height: 220).ignoresSafeArea() }
    }
}

/// Home's two buttons in SwiftUI: the raised ink pill for the main action (.btn-raised) and the quiet white pill
/// beside it (.btn-pill), each turned round in dark mode as Home does.
struct RemyButtonStyle: ButtonStyle {
    let primary: Bool
    @Environment(\.colorScheme) private var scheme

    func makeBody(configuration: Configuration) -> some View {
        let dark = scheme == .dark
        configuration.label
            .font(.system(size: 13, weight: .medium))
            .foregroundStyle(primary ? (dark ? Color(red: 0x14 / 255, green: 0x14 / 255, blue: 0x16 / 255) : .white) : Color.primary)
            .padding(.horizontal, 14)
            .frame(height: 30)
            .background {
                ZStack {
                    if primary {
                        Capsule().fill(edge(dark: dark))
                        Capsule().inset(by: 1).fill(fill(dark: dark))
                    } else {
                        Capsule().fill(fill(dark: dark))
                        PillRing().fill(edge(dark: dark), style: FillStyle(eoFill: true))
                    }
                    if primary {
                        Capsule().inset(by: 1).fill(LinearGradient(colors: [.white.opacity(dark ? 0.9 : 0.22), .clear], startPoint: .top, endPoint: UnitPoint(x: 0.5, y: 0.12)))
                    }
                }
            }
            .shadow(color: primary ? .black.opacity(dark ? 0.5 : 0.25) : (dark ? Color.black.opacity(0.35) : Color(red: 30 / 255, green: 50 / 255, blue: 80 / 255).opacity(0.15)), radius: 5, y: 3)
            .opacity(configuration.isPressed ? 0.85 : 1)
    }

    private func fill(dark: Bool) -> AnyShapeStyle {
        if primary {
            return dark
                ? AnyShapeStyle(LinearGradient(stops: [.init(color: .white, location: 0), .init(color: Color(red: 0xDC / 255, green: 0xDC / 255, blue: 0xE2 / 255), location: 0.7)], startPoint: .top, endPoint: .bottom))
                : AnyShapeStyle(LinearGradient(stops: [.init(color: Color(red: 0x3A / 255, green: 0x3A / 255, blue: 0x40 / 255), location: 0),
                                                       .init(color: Color(red: 0x14 / 255, green: 0x14 / 255, blue: 0x16 / 255), location: 0.6)], startPoint: .top, endPoint: .bottom))
        }
        return AnyShapeStyle(dark ? Color.white.opacity(0.08) : .white)
    }

    private func edge(dark: Bool) -> Color {
        if primary { return dark ? .black.opacity(0.6) : Color(red: 0x0B / 255, green: 0x0B / 255, blue: 0x0C / 255) }
        return dark ? .white.opacity(0.1) : Color(red: 0xEC / 255, green: 0xEE / 255, blue: 0xF2 / 255)
    }
}

/// A 1-point ring just inside a capsule, filled even-odd, so a translucent pill's ring sits over its fill as in Home.
private struct PillRing: Shape {
    func path(in rect: CGRect) -> Path {
        var path = Path()
        path.addRoundedRect(in: rect, cornerSize: CGSize(width: rect.height / 2, height: rect.height / 2))
        let inner = rect.insetBy(dx: 1, dy: 1)
        path.addRoundedRect(in: inner, cornerSize: CGSize(width: inner.height / 2, height: inner.height / 2))
        return path
    }
}
