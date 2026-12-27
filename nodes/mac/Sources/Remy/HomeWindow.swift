import AppKit
import UniformTypeIdentifiers
import WebKit
import os

/// Remy's Home window: the React app built into Resources/Home, in a web view
/// that loads none of its code from the network. The page posts to
/// `webkit.messageHandlers.remy` and hears back through `window.remy.receive`.
/// Closing the window drops the web view, so nothing runs while it's shut.
@MainActor
final class HomeWindow: NSObject, NSWindowDelegate, WKScriptMessageHandler, WKNavigationDelegate, WKUIDelegate {
    private static let log = Logger(subsystem: "com.karanvirkang.remy", category: "home")
    private static let scheme = "remy-home"

    enum View: String {
        case home, settings, chat, activity

        var title: String { rawValue.capitalized }
    }

    var onMessage: (([String: Any]) -> Void)?
    /// The page he sees went away: the window closed, or its page crashed and loads again.
    var onClose: (() -> Void)?
    let notes = NotesBridge()
    private var window: NSWindow?
    /// Which page is showing, so something a closed one asked for never starts.
    private(set) var page = 0
    private(set) var webView: WKWebView?
    private(set) var pageReady = false
    private var requestedView: (view: View, live: () -> Bool)?
    private var renderedView: (view: View, revision: Int)?
    private var showRevision = 0
    private var requestedOffer: String?
    private var requestedNeeds: NeedsAlerts.Target?
    private var renderedThread: String?
    let surface: AppSurface?
    let codeHost = CodeHost()
    private var cleanupNotice = false

    init(appOnly: Bool = false) {
        surface = appOnly ? AppSurface() : nil
        super.init()
        codeHost.signedInOwner = { [weak self] in self?.codeAccount() }
        codeHost.taskCleanupIncomplete = { [weak self] in
            self?.cleanupNotice = true
            Task { [weak self] in self?.showCleanupNotice() }
        }
        codeHost.signedIn = { [weak self] in
            guard let self, window != nil else { return }
            show()
        }
        for name in [NSApplication.didBecomeActiveNotification, NSApplication.didResignActiveNotification] {
            NotificationCenter.default.addObserver(self, selector: #selector(appActivityChanged), name: name, object: nil)
        }
    }

    /// Whether the page may run its idle motion and clocks: `visible` while some of the window is on screen, `key`
    /// while it's also the window in front of the active app. The page trusts this over WebKit's own guess.
    struct Attention: Equatable {
        var key: Bool
        var visible: Bool

        init(key: Bool, appActive: Bool, ordered: Bool, occlusionVisible: Bool, miniaturized: Bool) {
            visible = ordered && occlusionVisible && !miniaturized
            self.key = key && appActive && visible
        }
    }

    private var sentAttention: Attention?

    /// Tells the page; tests replace it.
    var sendAttention: @MainActor (WKWebView, Attention) -> Void = { webView, attention in
        webView.evaluateJavaScript("window.dispatchEvent(new CustomEvent(\"remy:window\", {detail: {key: \(attention.key), visible: \(attention.visible)}}))")
    }

    /// Sends the window's attention when it changes, once the page has said hello. Only for the page in this window:
    /// the off-display harness stage is left to WebKit.
    func updateAttention(appActive: Bool? = nil) {
        guard pageReady, let webView, let window, webView.window === window else { return }
        let now = Attention(key: window.isKeyWindow, appActive: appActive ?? NSApp.isActive, ordered: window.isVisible,
                            occlusionVisible: window.occlusionState.contains(.visible), miniaturized: window.isMiniaturized)
        guard now != sentAttention else { return }
        sentAttention = now
        sendAttention(webView, now)
    }

    var visible: Bool { window?.isVisible == true && window?.isMiniaturized == false }

    @objc private func appActivityChanged(_ notification: Notification) {
        updateAttention(appActive: notification.name == NSApplication.didBecomeActiveNotification)
    }

    private func showCleanupNotice() {
        guard cleanupNotice, let window, window.isVisible, window.attachedSheet == nil else { return }
        cleanupNotice = false
        let alert = NSAlert()
        alert.messageText = "Some task files may still be on this Mac"
        alert.informativeText = "Remy couldn’t safely finish removing its copies. Signing out still stops access to the account. Cleanup may not resume if you quit."
        alert.addButton(withTitle: "OK")
        alert.beginSheetModal(for: window, completionHandler: nil)
    }

    func windowDidBecomeKey(_ notification: Notification) {
        updateAttention()
        showCleanupNotice()
    }
    func windowDidResignKey(_ notification: Notification) { updateAttention() }
    func windowDidMiniaturize(_ notification: Notification) { updateAttention() }
    func windowDidDeminiaturize(_ notification: Notification) { updateAttention() }
    func windowDidChangeOcclusionState(_ notification: Notification) { updateAttention() }

    func present(_ page: AppSurface.Page) {
        guard let surface else { return }
        if case .home = page, case .home = surface.page, webView != nil { return }
        if case .setup(let model) = surface.page { model.hideSetup() }
        surface.page = page
        if window == nil, case .setup(let model) = page { model.hideSetup() }
        if let window {
            retirePage()
            loadContent(in: window)
        }
    }

    #if DEBUG
    private var offDisplay: NSWindow?
    #endif
    private var dataStore: WKWebsiteDataStore?

    func show() {
        let window = window ?? make()
        NSApp.activate()
        if window.isMiniaturized { window.deminiaturize(nil) }
        window.makeKeyAndOrderFront(nil)
    }

    func showSettings() { open(.settings) }

    /// Where due reminders wait, from a notification of one.
    func showHome() { open(.home) }

    private func open(_ view: View) {
        showRevision += 1
        requestedView = (view, { true })
        show()
        deliverViewRequest()
    }

    func showVerified(_ view: View, live: @escaping () -> Bool) async -> NodeResult {
        guard live(), !Task.isCancelled else { return .failed("This request was stopped.") }
        showRevision += 1
        let revision = showRevision
        defer { if showRevision == revision { requestedView = nil } }
        requestedView = (view, live)
        show()
        guard let target = window else { return .failed("I couldn't open Remy's window.") }
        deliverViewRequest()
        let deadline = ContinuousClock.now + .seconds(4)
        while ContinuousClock.now < deadline {
            guard live(), !Task.isCancelled else { return .failed("This request was stopped.") }
            guard window === target, showRevision == revision else {
                return .failed("I couldn't finish opening Remy \(view.title); its window was closed or the request changed.")
            }
            if renderedView?.view == view, renderedView?.revision == revision,
               NSApp.isActive, target.isVisible, target.isKeyWindow, target.isOnActiveSpace, !target.isMiniaturized, !MissionControl.isOpen,
               let number = CGWindowID(exactly: target.windowNumber),
               let windows = CGWindowListCopyWindowInfo(.optionOnScreenOnly, kCGNullWindowID) as? [[String: Any]],
               windows.contains(where: { $0[kCGWindowNumber as String] as? CGWindowID == number }) {
                return NodeResult(text: "Remy \(view.title) is open and in front.")
            }
            do { try await Task.sleep(for: .milliseconds(50)) } catch { break }
        }
        return .failed("I couldn't verify Remy \(view.title) was visible. Open Remy with Control–Option–Space.")
    }

    /// A notification's Open: Home in front with that offer's card open, where its actions still ask before acting.
    func showOffer(_ id: String) {
        showRevision += 1
        requestedView = nil
        requestedOffer = id
        show()
        deliverViewRequest()
    }

    /// A notification about a request: that conversation, or everything that needs him.
    func showNeeds(_ target: NeedsAlerts.Target) {
        showRevision += 1
        requestedView = nil
        requestedNeeds = target
        show()
        deliverViewRequest()
    }

    func isShowing(thread: String) -> Bool {
        NSApp.isActive && window?.isKeyWindow == true && renderedThread == thread
    }

    static func needsRequest(_ target: NeedsAlerts.Target, revision: Int) -> [String: Any] {
        var detail: [String: Any] = ["type": "navigate", "view": "home", "needs": true, "revision": revision]
        if case .thread(let id) = target { detail["thread"] = id }
        return detail
    }

    private func deliverViewRequest() {
        if let target = requestedNeeds, pageReady, let webView,
           let data = try? JSONSerialization.data(withJSONObject: Self.needsRequest(target, revision: showRevision)),
           let detail = String(data: data, encoding: .utf8) {
            requestedNeeds = nil
            webView.evaluateJavaScript("window.dispatchEvent(new CustomEvent(\"remy:navigate\", {detail: \(detail)}))")
        }
        if let offer = requestedOffer, pageReady, let webView,
           let data = try? JSONSerialization.data(withJSONObject: ["type": "navigate", "view": "home", "offer": offer, "revision": showRevision]),
           let detail = String(data: data, encoding: .utf8) {
            requestedOffer = nil
            webView.evaluateJavaScript("window.dispatchEvent(new CustomEvent(\"remy:navigate\", {detail: \(detail)}))")
        }
        guard let (view, live) = requestedView, pageReady, let webView else { return }
        requestedView = nil
        guard live() else { return }
        webView.evaluateJavaScript("""
            window.dispatchEvent(new CustomEvent("remy:navigate", {detail: {type: "navigate", view: "\(view.rawValue)", revision: \(showRevision)}}))
            """)
    }

    /// The hot key: opens Home, or closes it when it's already in front.
    func toggle() {
        if window?.isKeyWindow == true { close() } else { show() }
    }

    func close() { window?.performClose(nil) }

    func closeForSignOut() { window?.close() }

    func send(_ message: [String: Any]) {
        guard let webView, let data = try? JSONSerialization.data(withJSONObject: message),
              let json = String(data: data, encoding: .utf8) else { return }
        webView.evaluateJavaScript("window.remy?.receive(\(json))")
    }

    /// Wipes what the page keeps between opens: the saved Home, the last
    /// forecast, and the files he added to a message and hasn't sent. Tests
    /// replace it.
    var forgetStoredPage: @MainActor () -> Void = {
        WKWebsiteDataStore.default().removeData(ofTypes: [WKWebsiteDataTypeLocalStorage, WKWebsiteDataTypeIndexedDBDatabases], modifiedSince: .distantPast) {}
    }

    /// The signed-in home's key for the page's saved Home, read each time the
    /// page loads; the page shows a saved Home only when it was saved under
    /// this key. nil (signed out, or a sign-in problem) shows none.
    var savedHomeKey: @MainActor () -> String? = { nil }

    /// The signed-in Remy account's stable Code identity, the same on every
    /// sign-in to that account; nil signed out or held. Code serves only it.
    var codeAccount: @MainActor () -> UUID? = { nil }

    /// The saved Home's key as the page sees it from its first line of script.
    static func savedHomeKeyScript(_ key: String?) -> WKUserScript {
        let value = key.flatMap { try? JSONSerialization.data(withJSONObject: $0, options: .fragmentsAllowed) }
            .flatMap { String(data: $0, encoding: .utf8) } ?? "null"
        return WKUserScript(source: "window.remyHomeKey = \(value);", injectionTime: .atDocumentStart, forMainFrameOnly: true)
    }

    private func installSavedHomeKey(_ controller: WKUserContentController) {
        controller.removeAllUserScripts()
        if surface != nil {
            controller.addUserScript(WKUserScript(source: "window.remyAppOnly = true;", injectionTime: .atDocumentStart, forMainFrameOnly: true))
        }
        controller.addUserScript(Self.savedHomeKeyScript(savedHomeKey()))
    }

    /// Signed out, another account or a home no longer valid: the caller has
    /// already dropped the key, so a page loaded from here on shows nothing
    /// saved; then the open page lets go of it and the stored copy is purged.
    func forgetSavedHome() {
        cancelClose()
        if codeHost.installed {
            codeHost.retire()
            webView?.reload()
        }
        if let controller = webView?.configuration.userContentController { installSavedHomeKey(controller) }
        send(["type": "snapshot.clear"])
        forgetStoredPage()
    }

    /// Tells the open page the key of the home just signed in to, so words
    /// typed before it came are kept too, also after that page loads again.
    /// Tests replace it.
    lazy var sendHomeKey: @MainActor (String) -> Void = { [weak self] key in
        if let self, let controller = webView?.configuration.userContentController { installSavedHomeKey(controller) }
        self?.send(["type": "home.key", "key": key])
    }

    /// What a press on the page's title areas does, as on any title bar: one
    /// moves the window, a double-click follows his choice in System Settings.
    enum TitlePress: Equatable {
        case drag, zoom, minimize, nothing

        init(clicks: Int, doubleClick: String?) {
            guard clicks == 2 else { self = .drag; return }
            switch doubleClick {
            case "Minimize": self = .minimize
            case "None": self = .nothing
            default: self = .zoom
            }
        }
    }

    /// Answers a press on the page's title areas, with the mouse-down the page
    /// just saw. Each one is answered once, however late the page's word is.
    func drag() {
        guard let window, !window.styleMask.contains(.fullScreen), let page = webView as? HomeWebView, let event = page.lastMouseDown else { return }
        page.lastMouseDown = nil
        switch TitlePress(clicks: event.clickCount, doubleClick: UserDefaults.standard.string(forKey: "AppleActionOnDoubleClick")) {
        case .drag: window.performDrag(with: event)
        case .zoom: window.performZoom(nil)
        case .minimize: window.performMiniaturize(nil)
        case .nothing: break
        }
    }

    private func make(dataStore: WKWebsiteDataStore? = nil) -> NSWindow {
        self.dataStore = dataStore
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1080, height: 720),
                              styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
                              backing: .buffered, defer: false)
        window.title = "Remy"
        window.titlebarAppearsTransparent = true
        window.titleVisibility = .hidden
        window.toolbar = NSToolbar()
        window.toolbarStyle = .unified
        window.isReleasedWhenClosed = false
        window.minSize = NSSize(width: 720, height: 540)
        loadContent(in: window)
        window.delegate = self
        window.center()
        window.setFrameAutosaveName("RemyHome")
        self.window = window
        return window
    }

    /// The page's own background (Home/index.html), so the window doesn't change colour as the page loads. It follows the Mac: a look he picked in Remy alone comes with the page.
    static let pageBackground = NSColor(name: nil) {
        $0.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua
            ? NSColor(srgbRed: 0x1d / 255, green: 0x1e / 255, blue: 0x22 / 255, alpha: 1)
            : NSColor(srgbRed: 1, green: 1, blue: 1, alpha: 1)
    }

    private func loadContent(in window: NSWindow) {
        window.backgroundColor = Self.pageBackground
        if let surface {
            if case .setup(let model) = surface.page { model.reopenSetup() }
            switch surface.page {
            case .waiting, .setup:
                window.contentView = surface.host(webView: nil)
                return
            case .home: break
            }
        }
        let config = WKWebViewConfiguration()
        if let dataStore { config.websiteDataStore = dataStore }
        config.setURLSchemeHandler(BundledFiles(), forURLScheme: Self.scheme)
        config.userContentController.add(self, name: "remy")
        config.userContentController.addScriptMessageHandler(notes, contentWorld: .page, name: "remyNotes")
        installSavedHomeKey(config.userContentController)
        let webView = HomeWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.setValue(false, forKey: "drawsBackground")
        self.webView = webView
        notes.webView = webView
        window.contentView = surface?.host(webView: webView) ?? webView
        guard let url = URL(string: "\(Self.scheme)://app/index.html") else { return }
        guard surface != nil, codeAccount() != nil else {
            webView.load(URLRequest(url: url))
            return
        }
        Task { [weak self, weak webView] in
            guard let self, let webView, self.webView === webView else { return }
            await connectCode(webView)
            guard self.webView === webView else { return }
            webView.load(URLRequest(url: url))
        }
    }

    /// The signed-in account changed or arrived: Code follows it on the open
    /// page without waiting for the window to reopen.
    func codeAccountChanged() {
        guard surface != nil, let webView else { return }
        Task { [weak self, weak webView] in
            guard let self, let webView else { return }
            await connectCode(webView)
        }
    }

    /// Serves Code for the current account on this page, after the previous
    /// account's sessions confirm they stopped. Signed out, Code stays off.
    private func connectCode(_ webView: WKWebView) async {
        guard surface != nil, self.webView === webView, !codeHost.sealed else { return }
        if let account = codeAccount() {
            if codeHost.serves(account, on: webView) { return }
            if (try? codeHost.attach(to: webView, account: account)) != nil { return reloadForCode(webView) }
        }
        guard await codeHost.shutdown(), self.webView === webView, let account = codeAccount() else { return }
        if (try? codeHost.attach(to: webView, account: account)) != nil { reloadForCode(webView) }
    }

    /// A document that was served another account reloads before Code answers it.
    private func reloadForCode(_ webView: WKWebView) {
        if codeHost.needsNewDocument { webView.reload() }
    }

    /// Asks whether to try a refused Stop again. It needs no Code page, so a
    /// task kept for an account that's no longer signed in can still be stopped.
    /// Tests replace it.
    var retryStop: (@MainActor () async -> Bool)?

    private func askToRetryStop() async -> Bool {
        let alert = NSAlert()
        alert.messageText = "Code couldn’t confirm its task stopped."
        alert.informativeText = "Remy keeps the task until it confirms it stopped. Try stopping it again, or cancel and keep Remy as it is."
        alert.addButton(withTitle: "Try Again")
        alert.addButton(withTitle: "Cancel")
        if let window, window.isVisible {
            show()
            return await alert.beginSheetModal(for: window) == .alertFirstButtonReturn
        }
        NSApp.activate()
        return alert.runModal() == .alertFirstButtonReturn
    }

    /// Stops every Code session, offering Try Again until it's confirmed or declined.
    private func stopCodeForExit() async -> Bool {
        await confirmed { [codeHost] in await codeHost.shutdown() && !codeHost.installed }
    }

    /// Stops every coding task and leaves Code open, offering Try Again until it's confirmed or declined.
    @discardableResult
    func stopCode() async -> Bool {
        await confirmed { [codeHost] in await codeHost.stopTasks() }
    }

    private func confirmed(_ stop: @MainActor () async -> Bool) async -> Bool {
        while true {
            if await stop() { return true }
            let again = if let retryStop { await retryStop() } else { await askToRetryStop() }
            guard again else { return false }
        }
    }

    #if DEBUG
    /// For the app-only check: the window renders but stays transparent, off
    /// screen and never takes focus.
    func showHidden() {
        let window = window ?? make()
        window.alphaValue = 0
        window.ignoresMouseEvents = true
        window.setFrameOrigin(NSPoint(x: -6000, y: -6000))
        window.orderBack(nil)
    }

    /// For the harnesses: the page in a borderless window placed off
    /// every display, which macOS never pulls back onto a screen the way it
    /// does a titled one, and never ordered to the front. WebKit stops
    /// painting a page whose window is occluded, as one off every display
    /// is, so the web view is told not to watch occlusion.
    func showOffDisplay() {
        let titled = window ?? make(dataStore: .nonPersistent())
        guard let webView else { return }
        let frame = Self.offDisplayFrame(CGSize(width: 1080, height: 720), screens: NSScreen.screens.map(\.frame))
        let stage = NSWindow(contentRect: frame, styleMask: [.borderless], backing: .buffered, defer: false)
        stage.isReleasedWhenClosed = false
        stage.ignoresMouseEvents = true
        stage.appearance = NSAppearance(named: .aqua)
        titled.contentView = NSView()
        stage.contentView = webView
        if webView.responds(to: NSSelectorFromString("_setWindowOcclusionDetectionEnabled:")) {
            webView.setValue(false, forKey: "windowOcclusionDetectionEnabled")
        }
        precondition(stage.frame == frame && !NSScreen.screens.contains { $0.frame.intersects(stage.frame) }, "the harness's Home must stay off every display")
        stage.orderBack(nil)
        offDisplay = stage
    }
    #endif

    /// A frame left of and below every display, by twice its own size, so nothing of it can show on any of them.
    nonisolated static func offDisplayFrame(_ size: CGSize, screens: [CGRect]) -> CGRect {
        let left = screens.map(\.minX).min() ?? 0
        let bottom = screens.map(\.minY).min() ?? 0
        return CGRect(x: left - 2 * size.width - 1000, y: bottom - 2 * size.height - 1000, width: size.width, height: size.height)
    }

    private let closing = HomeClose()
    private weak var discardSheet: NSWindow?

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        guard sender === window, let webView, pageReady else { return true }
        requestClose(sender, webView)
        return false
    }

    func shouldTerminate(_ app: NSApplication) -> NSApplication.TerminateReply {
        requestQuit { app.reply(toApplicationShouldTerminate: $0) }
    }

    /// Quit: Notes saves or is let go, then Notes and Code reconnects are
    /// sealed and Code must confirm every Stop. Later answers through reply.
    func requestQuit(_ reply: @escaping @MainActor (Bool) -> Void) -> NSApplication.TerminateReply {
        guard !leaving else { return .terminateCancel }
        guard codeHost.installed || codeHost.terminal != nil || closeNotes != nil || (window != nil && webView != nil && pageReady)
        else { return .terminateNow }
        leaving = true
        leave { [self] stopped in
            if !stopped { leaving = false }
            reply(stopped)
        }
        return .terminateLater
    }

    /// Removal starts only after Notes is saved or let go and Code confirms
    /// every Stop, and only once; otherwise nothing is removed.
    func closeBeforeRemoval(_ remove: @escaping @MainActor () -> Void) {
        guard !leaving, closing.pending == nil else { return }
        leaving = true
        leave { [self] stopped in
            leaving = false
            guard stopped else { return }
            window?.close()
            remove()
            unsealExit()
        }
    }

    /// Sign-out goes ahead only once Notes is saved or let go and Code
    /// confirms every Stop; both stay sealed until signOutFinished. nil when
    /// it may go ahead, else why not.
    func prepareSignOut() async -> String? {
        var codeRefused = false
        let ready = await withCheckedContinuation { (done: CheckedContinuation<Bool, Never>) in
            HomeClose.leave(notes: notesStep, seal: { [self] in sealExit() }, unseal: { [self] in unsealExit() },
                            stop: { [self] in
                                let stopped = await stopCodeForExit()
                                codeRefused = !stopped
                                return stopped
                            }, reply: { done.resume(returning: $0) })
        }
        if ready {
            signOutHolds += 1
            return nil
        }
        return codeRefused ? "Code couldn’t confirm its task stopped, so you’re still signed in."
            : "Notes is still open, so you’re still signed in."
    }

    func signOutFinished() {
        guard signOutHolds > 0 else { return }
        signOutHolds -= 1
        unsealExit()
    }

    private var signOutHolds = 0

    /// Set from the moment quit or removal starts until it finishes or is cancelled.
    private(set) var leaving = false

    /// The Notes step of quit, removal and sign-out. Tests replace it.
    var closeNotes: (@MainActor (@escaping @MainActor (Bool) -> Void) -> Void)?

    private var notesStep: @MainActor (@escaping @MainActor (Bool) -> Void) -> Void {
        if let closeNotes { return closeNotes }
        return { [weak self] finish in
            guard let self, let window, let webView, pageReady else { return finish(true) }
            if !requestClose(window, webView, quit: { finish($0) }) { Task { finish(false) } }
        }
    }

    private func leave(_ done: @escaping @MainActor (Bool) -> Void) {
        HomeClose.leave(notes: notesStep, seal: { [weak self] in self?.sealExit() },
                        unseal: { [weak self] in self?.unsealExit() },
                        stop: { [weak self] in await self?.stopCodeForExit() ?? false }, reply: done)
    }

    /// Each exit under way holds the seals; they lift only when the last one
    /// is cancelled or finished, so one exit never opens another's.
    private var exitHolds = 0

    private func sealExit() {
        exitHolds += 1
        guard exitHolds == 1 else { return }
        sealNotes(true)
        codeHost.seal()
    }

    /// Quit, removal or sign-out didn't happen: Notes opens again and Code
    /// reconnects for whoever is signed in, kept sessions included.
    private func unsealExit() {
        guard exitHolds > 0 else { return }
        exitHolds -= 1
        guard exitHolds == 0 else { return }
        sealNotes(false)
        codeHost.unseal()
        codeAccountChanged()
    }

    private var notesSeal: NSView?

    /// Once Notes has saved for an exit, the page takes no more input until
    /// the exit happens or is cancelled, so no edit is lost meanwhile.
    private func sealNotes(_ on: Bool) {
        if on {
            guard notesSeal == nil, let content = window?.contentView else { return }
            let seal = InputSeal(frame: content.bounds)
            seal.autoresizingMask = [.width, .height]
            content.addSubview(seal, positioned: .above, relativeTo: nil)
            window?.makeFirstResponder(seal)
            notesSeal = seal
        } else {
            guard let seal = notesSeal else { return }
            notesSeal = nil
            seal.removeFromSuperview()
            if let webView, webView.window === window { window?.makeFirstResponder(webView) }
        }
    }

    var notesSealed: Bool { notesSeal != nil }

    #if DEBUG
    /// The harness keeps running after a quit it answered yes to.
    func resumeAfterQuitCheck() {
        leaving = false
        unsealExit()
    }
    #endif

    @discardableResult
    private func requestClose(_ sender: NSWindow, _ webView: WKWebView, quit: ((Bool) -> Void)? = nil) -> Bool {
        closing.request(quit: quit, flush: {
            let saved = try? await webView.callAsyncJavaScript(
                "return window.remyFlushNotes === undefined || (await window.remyFlushNotes()) === true",
                in: nil, contentWorld: .page)
            return saved as? Bool == true
        }, confirmDiscard: { [self] in
            show()
            let alert = NSAlert()
            alert.messageText = "Notes still has unsaved changes."
            alert.informativeText = "Return to Notes to save them, or close and lose those edits."
            alert.addButton(withTitle: "Keep Open")
            alert.addButton(withTitle: "Close Without Saving")
            discardSheet = alert.window
            return await alert.beginSheetModal(for: sender) == .alertSecondButtonReturn
        }, close: { sender.close() })
    }

    private func cancelClose() {
        closing.cancel()
        if let discardSheet { discardSheet.sheetParent?.endSheet(discardSheet, returnCode: .cancel) }
    }

    func windowWillClose(_ notification: Notification) {
        if let sender = notification.object as? NSWindow, sender !== window { return }
        onClose?()
        if case .setup(let model) = surface?.page { model.hideSetup() }
        retirePage()
        window = nil
    }

    private func retirePage() {
        page += 1
        cancelClose()
        codeHost.pageClosed()
        webView?.stopLoading()
        webView?.navigationDelegate = nil
        webView?.uiDelegate = nil
        webView?.configuration.userContentController.removeScriptMessageHandler(forName: "remy")
        webView?.configuration.userContentController.removeScriptMessageHandler(forName: "remyNotes", contentWorld: .page)
        notes.webView = nil
        webView = nil
        pageReady = false
        requestedView = nil
        requestedOffer = nil
        requestedNeeds = nil
        renderedView = nil
        renderedThread = nil
        sentAttention = nil
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let webView, message.webView === webView, message.frameInfo.isMainFrame,
              let url = message.frameInfo.request.url, url.scheme == Self.scheme, url.host == "app",
              let body = message.body as? [String: Any] else { return }
        if body["type"] as? String == "view.rendered" {
            renderedThread = body["thread"] as? String
            if let revision = body["revision"] as? Int,
               let view = (body["view"] as? String).flatMap(View.init(rawValue:)) {
                renderedView = (view, revision)
            } else {
                renderedView = nil
            }
            return
        }
        if body["type"] as? String == "hello" {
            pageReady = true
            sentAttention = nil
            updateAttention()
            deliverViewRequest()
        }
        onMessage?(body)
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        codeHost.documentChanged(webView)
    }

    /// The page never navigates away: a web link opens in the browser. A mail's own frame holds only the cleaned
    /// message Home wrote into it, and nothing in it opens unless he clicks it.
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
        if surface != nil, action.request.url?.scheme == Self.scheme {
            return CodeHost.trusted(action.request.url) && action.targetFrame?.isMainFrame == true ? .allow : .cancel
        }
        guard let url = action.request.url, url.scheme != Self.scheme else { return .allow }
        let framed = action.targetFrame?.isMainFrame == false
        if framed, url.absoluteString == "about:srcdoc" { return .allow }
        if ["http", "https", "mailto"].contains(url.scheme), !framed || action.navigationType == .linkActivated { NSWorkspace.shared.open(url) }
        return .cancel
    }

    /// The Mac's own file picker, for a file he attaches.
    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo,
                 completionHandler: @escaping @MainActor @Sendable ([URL]?) -> Void) {
        guard webView === self.webView, frame.isMainFrame, let window else { return completionHandler(nil) }
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.canChooseDirectories = false
        panel.beginSheetModal(for: window) { completionHandler($0 == .OK ? panel.urls : nil) }
    }

    /// Writes a file from a mail where he says, marked as one that came from somewhere else. Choosing nowhere is fine too.
    func save(_ bytes: Data, name: String, done: @escaping @MainActor (Bool) -> Void) {
        guard let window else { return done(false) }
        let panel = NSSavePanel()
        panel.nameFieldStringValue = name.replacingOccurrences(of: "/", with: "-")
        panel.canCreateDirectories = true
        panel.beginSheetModal(for: window) { answer in
            guard answer == .OK, var url = panel.url else { return done(true) }
            guard (try? bytes.write(to: url, options: .atomic)) != nil else { return done(false) }
            do {
                var values = URLResourceValues()
                values.quarantineProperties = [kLSQuarantineTypeKey as String: kLSQuarantineTypeEmailAttachment as String]
                try url.setResourceValues(values)
                done(true)
            } catch {
                try? FileManager.default.removeItem(at: url)
                done(false)
            }
        }
    }

    func pageCrashed() {
        onClose?()
        page += 1
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        guard webView === self.webView else { return }
        Self.log.error("home_web_process_terminated")
        pageCrashed()
        cancelClose()
        pageReady = false
        renderedView = nil
        renderedThread = nil
        webView.reload()
    }
}

@MainActor
final class HomeClose {
    private(set) var pending: Task<Void, Never>?
    private var replyToQuit: ((Bool) -> Void)?
    var flushLimit: Duration = .seconds(5)

    func request(quit: ((Bool) -> Void)? = nil, flush: @escaping @MainActor () async -> Bool,
                 confirmDiscard: @escaping @MainActor () async -> Bool, close: @escaping () -> Void) -> Bool {
        guard replyToQuit == nil else { return false }
        replyToQuit = quit
        guard pending == nil else { return true }
        pending = Task { [flushLimit] in
            guard !Task.isCancelled else { return }
            var allowed = await Self.answer(flush, within: flushLimit)
            if !allowed && !Task.isCancelled { allowed = await confirmDiscard() }
            guard !Task.isCancelled else { return }
            finish(allowed, close: close)
        }
        return true
    }

    /// Quit, removal and sign-out: Notes saves or is let go first, the only
    /// step a person can cancel and one with no side effects, so cancelling
    /// it changes nothing else. Then Notes and Code reconnects are sealed and
    /// Code must confirm every Stop; an unconfirmed Stop unseals and answers
    /// false with Code still running.
    static func leave(notes: @MainActor (@escaping @MainActor (Bool) -> Void) -> Void,
                      seal: @escaping @MainActor () -> Void, unseal: @escaping @MainActor () -> Void,
                      stop: @escaping @MainActor () async -> Bool, reply: @escaping @MainActor (Bool) -> Void) {
        notes { allowed in
            guard allowed else { return reply(false) }
            seal()
            Task { @MainActor in
                let stopped = await stop()
                if !stopped { unseal() }
                reply(stopped)
            }
        }
    }

    func cancel() {
        guard let pending else { return }
        pending.cancel()
        finish(false)
    }

    private static func answer(_ flush: @escaping @MainActor () async -> Bool, within limit: Duration) async -> Bool {
        let first = FirstAnswer()
        return await withCheckedContinuation { continuation in
            first.continuation = continuation
            Task { @MainActor in first.give(await flush()) }
            Task { @MainActor in
                try? await Task.sleep(for: limit)
                first.give(false)
            }
        }
    }

    private func finish(_ allowed: Bool, close: () -> Void = {}) {
        pending = nil
        if let replyToQuit {
            replyToQuit(allowed)
            self.replyToQuit = nil
        } else if allowed {
            close()
        }
    }
}

@MainActor
private final class FirstAnswer {
    var continuation: CheckedContinuation<Bool, Never>?

    func give(_ saved: Bool) {
        continuation?.resume(returning: saved)
        continuation = nil
    }
}

/// Keeps the last mouse-down, so a drag the page asks for can start from it.
private final class HomeWebView: WKWebView {
    var lastMouseDown: NSEvent?

    override func mouseDown(with event: NSEvent) {
        lastMouseDown = event
        super.mouseDown(with: event)
    }
}

/// Serves remy-home://app/<path> from Resources/Home in the app bundle, and
/// nothing outside it.
private final class BundledFiles: NSObject, WKURLSchemeHandler {
    private let root = Bundle.main.resourceURL?.appending(path: "Home", directoryHint: .isDirectory).standardizedFileURL

    func webView(_ webView: WKWebView, start task: any WKURLSchemeTask) {
        guard let root, let url = task.request.url else { return task.didFailWithError(URLError(.badURL)) }
        let file = root.appending(path: String(url.path.drop { $0 == "/" })).standardizedFileURL
        guard file.path.hasPrefix(root.path + "/"), let data = try? Data(contentsOf: file) else {
            return task.didFailWithError(URLError(.fileDoesNotExist))
        }
        let type = UTType(filenameExtension: file.pathExtension)?.preferredMIMEType ?? "application/octet-stream"
        guard let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1",
                                             headerFields: ["Content-Type": type, "Content-Length": String(data.count)]) else {
            return task.didFailWithError(URLError(.badServerResponse))
        }
        task.didReceive(response)
        task.didReceive(data)
        task.didFinish()
    }

    func webView(_ webView: WKWebView, stop task: any WKURLSchemeTask) {}
}

/// Covers the Home page while an exit is under way: it takes every click and
/// key, so nothing reaches the page.
private final class InputSeal: NSView {
    override func hitTest(_ point: NSPoint) -> NSView? { frame.contains(point) ? self : nil }
    override var acceptsFirstResponder: Bool { true }
    override func mouseDown(with event: NSEvent) {}
    override func rightMouseDown(with event: NSEvent) {}
    override func otherMouseDown(with event: NSEvent) {}
    override func keyDown(with event: NSEvent) {}
    override func scrollWheel(with event: NSEvent) {}
}
