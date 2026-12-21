import AppKit
import SwiftUI

/// First run's "Connect your apps" step, over the same brain bridge Home
/// uses. The tiles are the brain's own catalog with ready set: the apps
/// Remy can use now, a managed sign-in or none needed. apps.connect answers
/// with a Composio sign-in URL, which opens in the browser; the brain pushes
/// the fresh app list when the sign-in lands. A sign-in that fails, is
/// refused or never comes back returns its tile to Connect with a quiet
/// note, never a stuck spinner.
@MainActor
@Observable
final class AppConnections {
    enum State: Equatable { case idle, opening, signingIn, connected }
    enum Catalog: Equatable { case loading, loaded, failed }

    struct App: Identifiable, Equatable {
        let slug: String
        let name: String
        let logo: URL?
        /// Works without connecting: the brain's catalog marks it as needing no sign-in.
        let ready: Bool
        var id: String { slug }
    }

    /// Shown first and largest when the brain lists them: the core use.
    static let featured = ["gmail", "googlecalendar", "slack"]
    /// Request ids this step owns, so Home never acts on its replies.
    static let prefix = "onboarding-apps"
    static let page = 60

    private(set) var apps: [App] = []
    /// Every app the catalog holds for the current search.
    private(set) var total = 0
    private(set) var catalog = Catalog.loading
    private(set) var states: [String: State] = [:]
    /// The latest failure, in one quiet line.
    private(set) var note: String?
    var query = "" {
        didSet { if query != oldValue { search() } }
    }

    /// Sends a message to the brain; the closure runs when it can't be sent.
    @ObservationIgnored var send: (_ message: [String: Any], _ failed: @escaping () -> Void) -> Void = { _, failed in failed() }
    @ObservationIgnored var open: (URL) -> Void = { NSWorkspace.shared.open($0) }
    @ObservationIgnored private let patience: Duration
    @ObservationIgnored private let grace: Duration
    @ObservationIgnored private let loadPatience: Duration
    @ObservationIgnored private var pending: [String: String] = [:]
    @ObservationIgnored private var waits: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var asked: String?
    @ObservationIgnored private var askedFirst = true
    @ObservationIgnored private var next: String?
    @ObservationIgnored private var searching: Task<Void, Never>?
    @ObservationIgnored private var loadWait: Task<Void, Never>?
    @ObservationIgnored private var count = 0

    /// patience bounds a whole sign-in; grace is how long a sign-in may still
    /// land after the person comes back from the browser; loadPatience is how
    /// long the catalog may take before the step says so.
    init(patience: Duration = .seconds(180), grace: Duration = .seconds(15), loadPatience: Duration = .seconds(12)) {
        self.patience = patience
        self.grace = grace
        self.loadPatience = loadPatience
    }

    func state(_ slug: String) -> State { states[slug] ?? .idle }

    var anyConnected: Bool { states.values.contains(.connected) }

    var featured: [App] {
        guard query.isEmpty else { return [] }
        return Self.featured.compactMap { slug in apps.first { $0.slug == slug } }
    }

    /// The grid under the featured apps.
    var rest: [App] {
        let shown = Set(featured.map(\.slug))
        return apps.filter { !shown.contains($0.slug) }
    }

    func reset() {
        query = ""
        resetCatalog()
        for wait in waits.values { wait.cancel() }
        waits.removeAll()
        pending.removeAll()
        states.removeAll()
        note = nil
    }

    func refresh(email: Bool = false) {
        resetCatalog()
        load(cursor: nil, email: email)
    }

    /// The next page, once the grid scrolls to its end.
    func more() {
        guard let next, asked == nil else { return }
        load(cursor: next)
    }

    func connect(_ slug: String) {
        guard state(slug) == .idle, !(app(slug)?.ready ?? false) else { return }
        let id = "\(Self.prefix)-\(slug)-\(UUID().uuidString)"
        pending[slug] = id
        states[slug] = .opening
        note = nil
        wait(slug, patience)
        send(["type": "apps.connect", "id": id, "slug": slug]) { [weak self] in
            guard let self, self.pending[slug] == id, self.state(slug) == .opening else { return }
            self.fail(slug, "Remy can't reach its home. Try again.")
        }
    }

    func cancelConnect(_ slug: String) {
        pending.removeValue(forKey: slug)
        waits.removeValue(forKey: slug)?.cancel()
        if state(slug) == .opening || state(slug) == .signingIn { states[slug] = .idle }
    }

    /// Signs in again to an app that's connected: a fresh sign-in from this Mac, for when the brain wants it from here.
    func reconnect(_ slug: String) {
        if state(slug) == .connected { states[slug] = .idle }
        connect(slug)
    }

    /// A brain message. Returns true when it answers this step alone.
    @discardableResult
    func fromBrain(_ message: [String: Any]) -> Bool {
        let id = message["id"] as? String
        switch message["type"] as? String {
        case "apps":
            if let id, id.hasPrefix("\(Self.prefix)-email-") {
                guard id == asked else { return true }
                guard message["apps"] is [[String: Any]] else { loadFailed(id); return true }
                asked = nil
                loadWait?.cancel()
                catalog = .loaded
            }
            for app in message["apps"] as? [[String: Any]] ?? [] {
                guard let slug = app["slug"] as? String else { continue }
                status(slug, app["status"] as? String)
            }
        case "apps.catalog":
            guard let id, id == asked else { break }
            asked = nil
            loadWait?.cancel()
            let page = (message["apps"] as? [[String: Any]] ?? []).compactMap { entry -> App? in
                guard let slug = entry["slug"] as? String, let auth = entry["auth"] as? String, auth != "unavailable" else { return nil }
                status(slug, entry["status"] as? String)
                return App(slug: slug, name: entry["name"] as? String ?? slug, logo: (entry["logo"] as? String).flatMap(URL.init(string:)), ready: auth == "none")
            }
            apps = askedFirst ? page : apps + page.filter { app in !apps.contains { $0.slug == app.slug } }
            total = message["total"] as? Int ?? apps.count
            next = message["next"] as? String
            catalog = .loaded
        case "apps.connect":
            guard let id, let slug = pending.first(where: { $0.value == id })?.key else { break }
            guard state(slug) == .opening else { return true }
            if let link = message["url"] as? String, let url = URL(string: link), ["https", "http"].contains(url.scheme?.lowercased()) {
                states[slug] = .signingIn
                open(url)
            } else {
                fail(slug, refusal(message["error"] as? String, slug))
            }
        case "error":
            if let id { loadFailed(id) }
        default:
            break
        }
        return id?.hasPrefix(Self.prefix) == true
    }

    /// Back from the browser: a sign-in that hasn't landed gets a short grace, then lets go.
    func cameBack() {
        for (slug, state) in states where state == .signingIn { wait(slug, grace) }
    }

    func name(_ slug: String) -> String {
        app(slug)?.name ?? slug
    }

    private func app(_ slug: String) -> App? {
        apps.first { $0.slug == slug }
    }

    private func status(_ slug: String, _ status: String?) {
        if status == "connected" {
            cancelConnect(slug)
            states[slug] = .connected
        } else if states[slug] == .connected {
            states[slug] = .idle
        }
    }

    private func search() {
        resetCatalog()
        searching = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(250))
            guard !Task.isCancelled else { return }
            self?.load(cursor: nil)
        }
    }

    private func resetCatalog() {
        searching?.cancel()
        loadWait?.cancel()
        asked = nil
        next = nil
        apps = []
        total = 0
        catalog = .loading
    }

    private func load(cursor: String?, email: Bool = false) {
        count += 1
        let id = "\(Self.prefix)-\(email ? "email" : "catalog")-\(count)"
        asked = id
        askedFirst = cursor == nil
        var message: [String: Any] = ["type": "apps.list", "id": id]
        if !email {
            message = ["type": "apps.catalog", "id": id, "ready": true, "limit": Self.page]
            if !query.isEmpty { message["query"] = query }
            if let cursor { message["cursor"] = cursor }
        }
        loadWait?.cancel()
        loadWait = Task { [weak self] in
            try? await Task.sleep(for: self?.loadPatience ?? .seconds(12))
            guard !Task.isCancelled else { return }
            self?.loadFailed(id)
        }
        send(message) { [weak self] in self?.loadFailed(id) }
    }

    private func loadFailed(_ id: String) {
        guard asked == id else { return }
        asked = nil
        next = nil
        loadWait?.cancel()
        catalog = .failed
    }

    private func wait(_ slug: String, _ duration: Duration) {
        waits[slug]?.cancel()
        waits[slug] = Task { [weak self] in
            try? await Task.sleep(for: duration)
            guard !Task.isCancelled, let self, [.opening, .signingIn].contains(self.state(slug)) else { return }
            self.fail(slug, "\(self.name(slug)) didn't finish connecting. Try again any time.")
        }
    }

    private func fail(_ slug: String, _ why: String) {
        guard state(slug) != .connected else { return }
        cancelConnect(slug)
        note = why
    }

    private func refusal(_ error: String?, _ slug: String) -> String {
        switch error {
        case "unavailable": "Connecting apps isn't available right now."
        default: "\(name(slug)) didn't connect. Try again."
        }
    }
}

/// The apps' logos, as the brain's catalog names them, kept for the session.
@MainActor
@Observable
final class AppLogos {
    static let shared = AppLogos()

    private(set) var images: [URL: NSImage] = [:]
    @ObservationIgnored private var loading: Set<URL> = []

    func load(_ url: URL) async {
        guard images[url] == nil, loading.insert(url).inserted else { return }
        defer { loading.remove(url) }
        guard let (data, _) = try? await URLSession.shared.data(from: url), let image = NSImage(data: data) else { return }
        images[url] = image
    }
}

struct AppLogo: View {
    let app: AppConnections.App
    let size: CGFloat

    var body: some View {
        Group {
            if let logo = app.logo, let image = AppLogos.shared.images[logo] {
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
        .task(id: app.logo) { if let logo = app.logo { await AppLogos.shared.load(logo) } }
    }
}

/// The step's tiles: Gmail, Google Calendar and Slack large, then every
/// other app the brain supports in a scrolling grid with a search field.
/// Every tile is a real button; the demo cursor presses Gmail once and steps aside.
struct AppGrid: View {
    static let width: CGFloat = 456
    /// Gmail's Connect, where the cursor presses.
    static let target = CGPoint(x: 80, y: 85)

    @Bindable var apps: AppConnections
    /// How far the demo cursor has pressed Gmail's Connect.
    let press: Double

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
                TextField(apps.total > 0 ? "Search \(apps.total) apps" : "Search apps", text: $apps.query)
                    .textFieldStyle(.plain)
            }
            .font(.system(size: 12))
            .padding(.horizontal, 9)
            .frame(height: 26)
            .modifier(Tile())
            if apps.query.isEmpty, apps.catalog == .loading || !apps.featured.isEmpty {
                HStack(spacing: 8) {
                    if apps.featured.isEmpty {
                        ForEach(0..<3, id: \.self) { _ in placeholder }
                    } else {
                        ForEach(apps.featured) { app in large(app) }
                    }
                }
                .frame(height: 70)
            }
            grid
        }
        .frame(width: Self.width)
    }

    @ViewBuilder private var grid: some View {
        switch apps.catalog {
        case .loading:
            ProgressView().controlSize(.small).frame(maxWidth: .infinity, maxHeight: .infinity)
        case .failed:
            VStack(alignment: .leading, spacing: 6) {
                Text(apps.query.isEmpty ? "Remy can't load your apps right now." : "Remy can't load search results right now.")
                    .font(.system(size: 11))
                    .foregroundStyle(.secondary)
                Button("Retry") { apps.refresh() }.controlSize(.small)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        case .loaded:
            if apps.rest.isEmpty {
                if apps.query.isEmpty && !apps.featured.isEmpty {
                    Spacer(minLength: 0)
                } else {
                    Text(apps.query.isEmpty ? "No apps are available right now." : "No apps match “\(apps.query)”.")
                        .font(.system(size: 11))
                        .foregroundStyle(.secondary)
                        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
                }
            } else {
                ScrollView {
                    LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 8), count: 6), spacing: 8) {
                        ForEach(apps.rest) { app in
                            small(app).onAppear { if app.id == apps.rest.last?.id { apps.more() } }
                        }
                    }
                    .padding(.vertical, 2)
                }
                .scrollIndicators(.automatic)
                .mask(LinearGradient(stops: [.init(color: .black, location: 0.85), .init(color: .clear, location: 1)], startPoint: .top, endPoint: .bottom))
            }
        }
    }

    private var placeholder: some View {
        RoundedRectangle(cornerRadius: 10, style: .continuous)
            .fill(Color.primary.opacity(0.04))
            .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private func large(_ app: AppConnections.App) -> some View {
        let state = apps.state(app.slug)
        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                AppLogo(app: app, size: 22)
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
                .frame(maxWidth: .infinity, minHeight: 20)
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
        let working = app.ready || state == .connected
        return Button { apps.connect(app.slug) } label: {
            VStack(spacing: 5) {
                AppLogo(app: app, size: 20)
                    .overlay(alignment: .bottomTrailing) {
                        if working {
                            Image(systemName: "checkmark.circle.fill").font(.system(size: 11)).foregroundStyle(.white, .green).offset(x: 5, y: 4)
                        } else if state != .idle {
                            ProgressView().controlSize(.mini).offset(x: 6, y: 5)
                        }
                    }
                Text(app.name).font(.system(size: 10)).lineLimit(1).minimumScaleFactor(0.8)
            }
            .padding(.horizontal, 4)
            .frame(maxWidth: .infinity, minHeight: 54)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .allowsHitTesting(!working)
        .modifier(Tile())
        .help(app.ready ? "\(app.name) works without connecting" : state == .connected ? "\(app.name) is connected" : "Connect \(app.name)")
        .accessibilityLabel(app.ready ? "\(app.name), works without connecting" : state == .connected ? "\(app.name) connected" : "Connect \(app.name)")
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
