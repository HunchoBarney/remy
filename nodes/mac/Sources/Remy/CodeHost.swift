import AppKit
import RemyCode
import WebKit

@MainActor
final class CodeHost: NSObject, WKScriptMessageHandlerWithReply {
    static let channel = "remyCode"
    private weak var page: WKWebView?
    private var sessions: CodeSessions?
    private(set) var account: UUID?
    private var generation: UUID?
    /// Minted on every attach: a sheet or reply that outlives its attachment is dropped.
    private var attachment: UUID?
    /// The account the open document has been served. A document that saw one
    /// account never hears from another; it must reload first.
    private var documentAccount: UUID?
    private weak var documentPage: WKWebView?
    /// Sessions whose Stop wasn't confirmed: they answer refresh and Stop only.
    private(set) var kept = false
    /// Set once Code has stopped for quit, removal or sign-out, so nothing reconnects before it happens.
    private(set) var sealed = false
    private var closing: Task<Bool, Never>?
    /// The Claude terminal didn't confirm its Stop: nothing attaches or reopens until a retry does.
    private var terminalRunning = false
    private weak var sheet: NSWindow?
    /// Where each account's Code index and working copies live. Tests and the harness replace it.
    var directory: () throws -> URL = {
        try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                    appropriateFor: nil, create: true).appending(path: "Remy/Code")
    }
    /// Closes an account's sessions, confirming every Stop. Tests replace it.
    var close: @MainActor (CodeSessions) async -> Bool = { await $0.close() }
    /// Stops an account's coding tasks and leaves its sessions open. Tests replace it.
    var stopAll: @MainActor (CodeSessions) async -> Bool = { await $0.stopAll() }
    /// A ChatGPT sign-in started from Code just finished in the browser.
    var signedIn: @MainActor () -> Void = {}
    /// A coding task is running, by the sessions' latest word.
    var working: Bool { sessions != nil && tasksRunning }
    private var tasksRunning = false
    /// The person's own Claude Code CLI in a native terminal, opened on a
    /// verified working copy. Its Stop is part of every confirmed close.
    var terminal: (any ClaudeTerminal)?
    /// The bundled Code server helper. Without it Codex stays unavailable and nothing is spawned.
    var helperExecutable: () -> URL? = { Bundle.main.url(forAuxiliaryExecutable: "remy-code-server") }

    static func trusted(_ url: URL?) -> Bool {
        url?.absoluteString == "remy-home://app/index.html"
    }

    /// Serves Code to the page for one account. Sessions kept after an unconfirmed
    /// Stop serve only their own account again, so two owners never share a copy.
    func attach(to page: WKWebView, account: UUID) throws {
        guard self.page == nil, closing == nil, !sealed, !terminalRunning else { throw CodeError.unavailable }
        if sessions != nil {
            guard self.account == account else { throw CodeError.unavailable }
        } else {
            try open(account)
        }
        self.page = page
        attachment = UUID()
        if documentPage !== page {
            documentPage = page
            documentAccount = nil
        }
        page.configuration.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: Self.channel)
        announce()
    }

    private func open(_ account: UUID) throws {
        let generation = UUID()
        let directory = try directory()
        let pick: CodeSessions.PickFolder = { [weak self] in await self?.pick(generation) }
        let confirm: CodeSessions.Confirm = { [weak self] detail in await self?.confirm(detail, generation) ?? false }
        let present: CodeSessions.Present = { [weak self] copy in
            guard let self else { throw CodeError.unavailable }
            try await self.present(copy, generation)
        }
        let terminal: CodeSessions.Terminal = { @MainActor [weak self] in
            (self?.terminal?.state ?? .unavailable, self?.terminal?.workspace)
        }
        let claude = self.terminal?.state ?? .unavailable
        let sessions: CodeSessions
        if let executable = helperExecutable() {
            let copies = try CodeSessions.copies(in: directory, account: account)
            let base = copies.deletingLastPathComponent().appending(path: "Helper", directoryHint: .isDirectory)
            try FileManager.default.createDirectory(at: base, withIntermediateDirectories: true,
                                                    attributes: [.posixPermissions: 0o700])
            try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: base.path)
            let link = HelperLink { try CodeHelper(executable: executable, baseDirectory: base, allowedRoots: [copies]) }
            sessions = try CodeSessions(
                directory: directory, account: account, link: link, claude: claude, pick: pick, confirm: confirm,
                present: present, terminal: terminal, open: { @MainActor url in _ = NSWorkspace.shared.open(url) }
            )
        } else {
            sessions = try CodeSessions(
                directory: directory, account: account, codex: .unavailable, claude: claude, pick: pick, confirm: confirm,
                makeRunner: { throw CodeError.unavailable }, present: present, terminal: terminal
            )
        }
        self.sessions = sessions
        self.account = account
        self.generation = generation
        kept = false
        tasksRunning = false
        pump(sessions)
    }

    private func announce() {
        guard admits else { return }
        page?.evaluateJavaScript("window.dispatchEvent(new Event('remy:code-ready'))")
    }

    func serves(_ account: UUID, on page: WKWebView) -> Bool {
        self.page === page && self.account == account
    }

    /// The open document can be served the attached account.
    private var admits: Bool { account != nil && (documentAccount == nil || documentAccount == account) }

    /// The attached account differs from the one the open document saw.
    var needsNewDocument: Bool { page != nil && !admits }

    /// The open document has now been served the attached account.
    func served() { documentAccount = account }

    /// The page committed a new document: it has seen no account yet.
    func documentChanged(_ page: WKWebView) {
        guard page === documentPage else { return }
        documentAccount = nil
        announce()
    }

    func seal() { sealed = true }
    func unseal() { sealed = false }

    private func pump(_ sessions: CodeSessions) {
        Task { [weak self] in
            for await update in sessions.updates {
                guard let self else { break }
                if self.sessions === sessions { self.tasksRunning = update.threads.contains(where: \.status.active) }
                guard self.sessions === sessions, let page = self.page, Self.trusted(page.url), self.admits,
                      let value = try? Self.payload(update) else { continue }
                self.served()
                _ = try? await page.callAsyncJavaScript(
                    "window.dispatchEvent(new CustomEvent('remy:code', {detail: value}))",
                    arguments: ["value": value], in: nil, contentWorld: .page
                )
                try? await Task.sleep(for: .milliseconds(40))
            }
        }
        Task { [weak self] in
            for await _ in sessions.signedIn {
                guard let self else { break }
                if self.sessions === sessions, self.page != nil { self.signedIn() }
            }
        }
    }

    /// Stops every coding task, wherever the page is; true once none is left running.
    func stopTasks() async -> Bool {
        guard let sessions else { return true }
        let stopped = await stopAll(sessions)
        if self.sessions === sessions { tasksRunning = !stopped }
        if stopped, kept { recover(sessions) }
        return stopped
    }

    private func present(_ copy: URL, _ generation: UUID) throws {
        guard generation == self.generation, !kept, attachment != nil, admits, let terminal else { throw CodeError.unavailable }
        try terminal.presentOfficialCLI(in: copy)
    }

    private func pick(_ generation: UUID) async -> URL? {
        guard generation == self.generation, !kept, let attachment, admits,
              let window = page?.window, window.attachedSheet == nil else { return nil }
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.allowsMultipleSelection = false
        panel.message = "Choose a project’s main folder. Code works on its own copy of the last Git commit."
        sheet = panel
        guard await panel.beginSheetModal(for: window) == .OK, generation == self.generation,
              attachment == self.attachment, window === page?.window else { return nil }
        return panel.url
    }

    private func confirm(_ detail: String, _ generation: UUID) async -> Bool {
        guard generation == self.generation, !kept, let attachment, admits,
              let window = page?.window, window.attachedSheet == nil, detail.utf8.count <= 32_768 else { return false }
        let alert = NSAlert()
        alert.messageText = "Allow this coding request?"
        let scroll = NSScrollView(frame: NSRect(x: 0, y: 0, width: 420, height: 200))
        scroll.hasVerticalScroller = true
        let text = NSTextView(frame: scroll.contentView.bounds)
        text.isEditable = false
        text.isRichText = false
        text.isVerticallyResizable = true
        text.textContainer?.widthTracksTextView = true
        text.string = detail
        scroll.documentView = text
        alert.accessoryView = scroll
        alert.addButton(withTitle: "Cancel")
        alert.addButton(withTitle: "Allow")
        sheet = alert.window
        let result = await alert.beginSheetModal(for: window)
        return result == .alertSecondButtonReturn && generation == self.generation
            && attachment == self.attachment && window === page?.window
    }

    private static func payload(_ snapshot: CodeSnapshot) throws -> [String: Any] {
        let data = try JSONEncoder().encode(snapshot)
        guard let body = try JSONSerialization.jsonObject(with: data) as? [String: Any] else { throw CodeError.invalid }
        return body
    }

    func userContentController(
        _ controller: WKUserContentController, didReceive message: WKScriptMessage,
        replyHandler: @escaping @MainActor @Sendable (Any?, String?) -> Void
    ) {
        guard let page, let sessions, message.webView === page, message.name == Self.channel,
              message.frameInfo.isMainFrame, Self.trusted(message.frameInfo.request.url), Self.trusted(page.url),
              let object = message.body as? [String: Any], JSONSerialization.isValidJSONObject(object),
              let data = try? JSONSerialization.data(withJSONObject: object), data.count <= 320_000,
              let request = try? JSONDecoder().decode(CodeRequest.self, from: data),
              let attachment, admits
        else {
            systemCodeLog(.refused(command: "request", reason: "unavailable"))
            return replyHandler(nil, "Unavailable")
        }
        served()
        let kept = kept
        Task { [weak self] in
            var rejection: String?
            let state: CodeSnapshot
            if kept && !Self.allowedWhileKept(request.command) {
                state = await sessions.snapshot
                rejection = CodeError.unavailable.localizedDescription
            } else {
                do { state = try await sessions.perform(request) }
                catch {
                    state = await sessions.snapshot
                    rejection = (error as? TerminalRefusal)?.message ?? (error as? FolderRefusal)?.message
                        ?? (error as? CodeError ?? .unavailable).localizedDescription
                }
            }
            guard let self, self.attachment == attachment, self.sessions === sessions, let page = self.page,
                  Self.trusted(page.url), var payload = try? Self.payload(state) else { return replyHandler(nil, "Closed") }
            payload["rejection"] = rejection
            replyHandler(payload, nil)
            if kept, request.command.stops, rejection == nil { recover(sessions) }
        }
    }

    static func allowedWhileKept(_ command: CodeRequest.Command) -> Bool {
        switch command {
        case .refresh, .stop, .stopAll: true
        default: false
        }
    }

    /// Kept sessions whose task now stopped: once they close, the same account
    /// gets fresh sessions on the same page.
    private func recover(_ sessions: CodeSessions) {
        guard self.sessions === sessions, kept, closing == nil else { return }
        closing = Task { [weak self, close] in
            let stopped = await close(sessions)
            guard let self else { return stopped }
            self.closing = nil
            guard stopped, self.sessions === sessions, let account = self.account else { return stopped }
            self.sessions = nil
            self.generation = nil
            self.kept = false
            if self.page != nil, !self.sealed, !self.terminalRunning {
                do {
                    try self.open(account)
                    self.attachment = UUID()
                    self.announce()
                } catch {
                    self.detach()
                    self.account = nil
                }
            } else {
                self.account = nil
            }
            return stopped
        }
    }

    /// Detaches from the page at once, ends any open sheet unanswered, and
    /// closes the sessions. They stay with this host if a Stop isn't confirmed.
    func retire() {
        detach()
        guard closing == nil, sessions != nil || terminal != nil else { return }
        let sessions = sessions
        closing = Task { [weak self, close, terminal] in
            let stopped = if let sessions { await close(sessions) } else { true }
            let ended = await terminal?.stop() ?? true
            self?.terminalRunning = !ended
            if let self, let sessions, self.sessions === sessions {
                if stopped {
                    self.sessions = nil
                    self.account = nil
                    self.generation = nil
                    self.kept = false
                } else {
                    self.kept = true
                }
            }
            self?.closing = nil
            return stopped && ended
        }
    }

    private func detach() {
        page?.configuration.userContentController.removeScriptMessageHandler(forName: Self.channel, contentWorld: .page)
        page = nil
        attachment = nil
        if let sheet { sheet.sheetParent?.endSheet(sheet, returnCode: .cancel) }
        sheet = nil
    }

    var installed: Bool { sessions != nil }

    func shutdown() async -> Bool {
        if let closing { _ = await closing.value }
        retire()
        return await closing?.value ?? (sessions == nil)
    }
}
