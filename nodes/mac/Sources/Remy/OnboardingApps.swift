import AppKit
import SwiftUI

/// First run's "Connect your apps" step: each app's state, over the same
/// brain bridge Home uses. apps.connect answers with a Composio sign-in URL,
/// which opens in the browser; the brain pushes the fresh app list when the
/// sign-in lands. A sign-in that fails, is refused or never comes back
/// returns its tile to Connect with a quiet note, never a stuck spinner.
@MainActor
@Observable
final class AppConnections {
    enum State: Equatable { case idle, opening, signingIn, connected }

    struct App: Identifiable, Equatable {
        let slug: String
        let name: String
        var id: String { slug }
        var logo: URL { URL(string: "https://logos.composio.dev/api/\(slug)")! }
    }

    /// The core apps first, shown largest.
    static let core = [App(slug: "gmail", name: "Gmail"), App(slug: "googlecalendar", name: "Google Calendar"), App(slug: "slack", name: "Slack")]
    static let more = [App(slug: "notion", name: "Notion"), App(slug: "linear", name: "Linear"), App(slug: "github", name: "GitHub"),
                       App(slug: "googledrive", name: "Google Drive"), App(slug: "todoist", name: "Todoist"), App(slug: "spotify", name: "Spotify")]
    /// Request ids this step owns, so Home never acts on its replies.
    static let prefix = "onboarding-apps"

    private(set) var states: [String: State] = [:]
    /// The latest failure, in one quiet line.
    private(set) var note: String?

    /// Sends a message to the brain; the closure runs when it can't be sent.
    @ObservationIgnored var send: (_ message: [String: Any], _ failed: @escaping () -> Void) -> Void = { _, failed in failed() }
    @ObservationIgnored var open: (URL) -> Void = { NSWorkspace.shared.open($0) }
    @ObservationIgnored private let patience: Duration
    @ObservationIgnored private let grace: Duration
    @ObservationIgnored private var pending: [String: String] = [:]
    @ObservationIgnored private var waits: [String: Task<Void, Never>] = [:]

    /// patience bounds a whole sign-in; grace is how long a sign-in may still
    /// land after the person comes back from the browser.
    init(patience: Duration = .seconds(180), grace: Duration = .seconds(15)) {
        self.patience = patience
        self.grace = grace
    }

    func state(_ slug: String) -> State { states[slug] ?? .idle }

    var anyConnected: Bool { states.values.contains(.connected) }

    func refresh() {
        send(["type": "apps.list", "id": Self.prefix + "-list"]) {}
    }

    func connect(_ slug: String) {
        guard state(slug) == .idle else { return }
        let id = "\(Self.prefix)-\(slug)-\(UUID().uuidString.prefix(8))"
        pending[id] = slug
        states[slug] = .opening
        note = nil
        wait(slug, patience)
        send(["type": "apps.connect", "id": id, "slug": slug]) { [weak self] in
            self?.fail(slug, "Remy can't reach its home. Try again.")
        }
    }

    /// A brain message. Returns true when it answers this step alone.
    @discardableResult
    func fromBrain(_ message: [String: Any]) -> Bool {
        let id = message["id"] as? String
        switch message["type"] as? String {
        case "apps":
            for app in message["apps"] as? [[String: Any]] ?? [] {
                guard let slug = app["slug"] as? String else { continue }
                if app["status"] as? String == "connected" {
                    waits.removeValue(forKey: slug)?.cancel()
                    states[slug] = .connected
                } else if states[slug] == .connected {
                    states[slug] = .idle
                }
            }
        case "apps.connect":
            guard let id, let slug = pending.removeValue(forKey: id) else { break }
            guard state(slug) == .opening else { return true }
            if let link = message["url"] as? String, let url = URL(string: link), ["https", "http"].contains(url.scheme?.lowercased()) {
                states[slug] = .signingIn
                open(url)
            } else {
                fail(slug, refusal(message["error"] as? String, slug))
            }
        default:
            break
        }
        return id?.hasPrefix(Self.prefix) == true
    }

    /// Back from the browser: a sign-in that hasn't landed gets a short grace, then lets go.
    func cameBack() {
        for (slug, state) in states where state == .signingIn { wait(slug, grace) }
    }

    private func wait(_ slug: String, _ duration: Duration) {
        waits[slug]?.cancel()
        waits[slug] = Task { [weak self] in
            try? await Task.sleep(for: duration)
            guard !Task.isCancelled, let self, [.opening, .signingIn].contains(self.state(slug)) else { return }
            self.fail(slug, "\(Self.name(slug)) didn't finish connecting. Try again any time.")
        }
    }

    private func fail(_ slug: String, _ why: String) {
        guard state(slug) != .connected else { return }
        waits.removeValue(forKey: slug)?.cancel()
        states[slug] = .idle
        note = why
    }

    private func refusal(_ error: String?, _ slug: String) -> String {
        switch error {
        case "no_managed_auth", "no_auth": "\(Self.name(slug)) can't connect from here yet."
        case "unavailable": "Connecting apps isn't available right now."
        default: "\(Self.name(slug)) didn't connect. Try again."
        }
    }

    static func name(_ slug: String) -> String {
        (core + more).first { $0.slug == slug }?.name ?? slug
    }
}

/// The apps' logos from Composio's logo service, as Home shows them, kept for the session.
@MainActor
@Observable
final class AppLogos {
    static let shared = AppLogos()

    private(set) var images: [String: NSImage] = [:]
    @ObservationIgnored private var loading: Set<String> = []

    func load(_ app: AppConnections.App) async {
        guard images[app.slug] == nil, loading.insert(app.slug).inserted else { return }
        defer { loading.remove(app.slug) }
        guard let (data, _) = try? await URLSession.shared.data(from: app.logo), let image = NSImage(data: data) else { return }
        images[app.slug] = image
    }
}

struct AppLogo: View {
    let app: AppConnections.App
    let size: CGFloat

    var body: some View {
        Group {
            if let image = AppLogos.shared.images[app.slug] {
                Image(nsImage: image)
                    .resizable()
                    .interpolation(.high)
                    .aspectRatio(contentMode: .fit)
                    .padding(size * 0.14)
                    .background(.white, in: RoundedRectangle(cornerRadius: size * 0.25, style: .continuous))
            } else {
                Text(app.name.prefix(1))
                    .font(.system(size: size * 0.45, weight: .semibold))
                    .foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .background(Color.primary.opacity(0.06), in: RoundedRectangle(cornerRadius: size * 0.25, style: .continuous))
            }
        }
        .frame(width: size, height: size)
        .task { await AppLogos.shared.load(app) }
    }
}

/// The step's grid: Gmail, Google Calendar and Slack large, six more small,
/// and where the rest live. Every tile is a real button; the demo cursor
/// presses Gmail once and steps aside.
struct AppGrid: View {
    static let width: CGFloat = 456
    /// Gmail's Connect, where the cursor presses.
    static let target = CGPoint(x: 80, y: 55)

    let apps: AppConnections
    /// How far the demo cursor has pressed Gmail's Connect.
    let press: Double

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                ForEach(AppConnections.core) { app in large(app) }
            }
            HStack(spacing: 8) {
                ForEach(AppConnections.more) { app in small(app) }
            }
            Text("More apps later in Settings.")
                .font(.system(size: 11))
                .foregroundStyle(.secondary)
                .padding(.top, 2)
        }
        .frame(width: Self.width)
    }

    private func large(_ app: AppConnections.App) -> some View {
        let state = apps.state(app.slug)
        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                AppLogo(app: app, size: 24)
                Text(app.name).font(.system(size: 12, weight: .semibold)).lineLimit(1).minimumScaleFactor(0.85)
            }
            Button { apps.connect(app.slug) } label: {
                Group {
                    switch state {
                    case .idle: Text("Connect")
                    case .opening: ProgressView().controlSize(.mini)
                    case .signingIn: Text("In browser…")
                    case .connected: Label("Connected", systemImage: "checkmark").labelStyle(.titleAndIcon)
                    }
                }
                .font(.system(size: 11, weight: .medium))
                .frame(maxWidth: .infinity, minHeight: 22)
                .foregroundStyle(state == .idle ? Color.white : state == .connected ? Color.green : Color.secondary)
                .background(state == .idle ? Color.accentColor.mix(with: .black, by: app.slug == "gmail" ? 0.2 * min(max(press, 0), 1) : 0) : Color.primary.opacity(0.06), in: Capsule())
                .contentTransition(.opacity)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(state == .connected ? "\(app.name) connected" : "Connect \(app.name)")
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .modifier(Tile())
    }

    private func small(_ app: AppConnections.App) -> some View {
        let state = apps.state(app.slug)
        return Button { apps.connect(app.slug) } label: {
            VStack(spacing: 5) {
                AppLogo(app: app, size: 20)
                    .overlay(alignment: .bottomTrailing) {
                        switch state {
                        case .connected:
                            Image(systemName: "checkmark.circle.fill").font(.system(size: 11)).foregroundStyle(.white, .green).offset(x: 5, y: 4)
                        case .opening, .signingIn:
                            ProgressView().controlSize(.mini).offset(x: 6, y: 5)
                        case .idle:
                            EmptyView()
                        }
                    }
                Text(app.name).font(.system(size: 10)).lineLimit(1).minimumScaleFactor(0.8)
            }
            .frame(maxWidth: .infinity, minHeight: 54)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .modifier(Tile())
        .accessibilityLabel(state == .connected ? "\(app.name) connected" : "Connect \(app.name)")
    }
}

private struct Tile: ViewModifier {
    func body(content: Content) -> some View {
        content
            .background(Color(nsColor: .windowBackgroundColor), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Color.primary.opacity(0.1)))
            .shadow(color: .black.opacity(0.06), radius: 6, y: 2)
    }
}
