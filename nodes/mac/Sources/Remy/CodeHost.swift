import AppKit
import RemyCode
import SystemConfiguration
import WebKit

@MainActor
final class CodeHost: NSObject, WKScriptMessageHandlerWithReply {
    static let channel = "remyCode"
    private weak var page: WKWebView?
    private var sessions: (any CodeServing)? {
        didSet {
            if sessions !== oldValue { tasks = [] }
            if sessions == nil, let owner = account { _ = finishTaskCleanup(owner) }
        }
    }
    var taskCleanupIncomplete: () -> Void = {}
    var taskRunNames: (TaskFileCopies.Folder) throws -> [String] = { try $0.names() }
    var signedInOwner: () -> UUID? = { nil }
    private var warned = false
    private var cleanupRequests: [UUID: TaskFileCopies.Retry] = [:]
    private var cleanupRetry: Task<Void, Never>?

    func forgetTaskFiles(of owner: UUID) {
        warned = false
        cleanupRequests[owner] = nil
        _ = finishTaskCleanup(owner, confirmed: true)
    }

    func resumeTaskCleanup() {
        do {
            let owners = try TaskFileCopies.accounts(in: directory())
            for owner in Set(cleanupRequests.keys).union(owners) { _ = finishTaskCleanup(owner) }
        } catch {
            if !cleanupRequests.isEmpty { warnAboutTaskCleanup() }
            retryTaskCleanup()
        }
    }

    private func finishTaskCleanup(_ owner: UUID, confirmed: Bool = false) -> Bool {
        var canRejoin = false
        do {
            guard let copies = try TaskFileCopies(in: directory(), account: owner) else {
                if cleanupRequests.removeValue(forKey: owner) != nil { warnAboutTaskCleanup() }
                return true
            }
            let creating = confirmed && copies.files != nil
            let marker: TaskFileCopies.Marker?
            if confirmed {
                let request = try copies.confirmedScope(list: taskRunNames)
                cleanupRequests[owner] = request
                marker = request.marker
            } else {
                marker = try copies.pending()
            }
            let marked = marker != nil
            if creating && !marked { warnAboutTaskCleanup() }
            guard confirmed || marked || cleanupRequests[owner] != nil else { return true }
            canRejoin = !confirmed && !marked && (signedInOwner() == owner || brain?.serving == owner)
            if let request = cleanupRequests[owner] {
                guard try copies.harness.sameDirectory(as: request.harness) else {
                    cleanupRequests[owner] = nil
                    warnAboutTaskCleanup()
                    if marked { retryTaskCleanup() }
                    return !marked
                }
            }
            if let marker, cleanupRequests[owner]?.marker != marker {
                cleanupRequests[owner] = nil
                cleanupRequests[owner] = try copies.retryScope(marker: marker, list: taskRunNames)
            }
            guard account != owner || sessions == nil else {
                if !marked { warnAboutTaskCleanup() }
                return canRejoin
            }
            if creating && !marked {
                retryTaskCleanup()
                return false
            }
            let preserved = try copies.finish(retry: cleanupRequests[owner])
            cleanupRequests[owner] = nil
            if preserved { warnAboutTaskCleanup() }
            return true
        } catch {
            warnAboutTaskCleanup()
            retryTaskCleanup()
            return canRejoin
        }
    }

    private func warnAboutTaskCleanup() {
        guard !warned else { return }
        warned = true
        taskCleanupIncomplete()
    }

    private func retryTaskCleanup() {
        guard cleanupRetry == nil else { return }
        cleanupRetry = Task { [weak self] in
            try? await Task.sleep(for: .seconds(5))
            guard let self else { return }
            self.cleanupRetry = nil
            self.resumeTaskCleanup()
            if self.sessions == nil { self.serveBrain() }
        }
    }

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
    var close: @MainActor (any CodeServing) async -> Bool = { await $0.close() }
    /// Stops an account's coding tasks and leaves its sessions open. Tests replace it.
    var stopAll: @MainActor (any CodeServing) async -> Bool = { await $0.stopAll() }
    /// A ChatGPT sign-in started from Code just finished in the browser.
    var signedIn: @MainActor () -> Void = {}
    /// A coding task is running, by the sessions' latest word.
    var working: Bool { sessions != nil && tasksRunning }
    private var tasksRunning = false
    /// Those tasks by title. The harness's go on without a window, so the menu bar shows them.
    private(set) var tasks: [String] = [] {
        didSet { if tasks != oldValue { tasksChanged(tasks) } }
    }
    var tasksChanged: ([String]) -> Void = { _ in }
    /// The person's own Claude Code CLI in a native terminal, opened on a
    /// verified working copy. Its Stop is part of every confirmed close.
    var terminal: (any ClaudeTerminal)?
    /// The bundled Code server helper. Without it Codex stays unavailable and nothing is spawned.
    var helperExecutable: () -> URL? = { Bundle.main.url(forAuxiliaryExecutable: "remy-code-server") }
    /// The coding harness: tasks in worktrees of the person's own repositories. Off unless this hidden default is on.
    var harness: () -> Bool = { UserDefaults.standard.bool(forKey: "code.harness") }
    /// Where the harness keeps an account's worktrees: owner-only, and without spaces in its path, which build tools trip over.
    var worktrees: (UUID) -> URL = {
        FileManager.default.homeDirectoryForCurrentUser.appending(path: "Library/Remy/Worktrees/\($0.uuidString.prefix(8))", directoryHint: .isDirectory)
    }
    /// The person's GitHub connection, through the Brain. Without it GitHub reads unavailable.
    var github: (any GitHubTokens)?
    /// The Brain's coding work for this Mac, which needs no Code page.
    var brain: BrainRunner? {
        didSet { brain?.arrived = { [weak self] _ in self?.serveBrain() } }
    }
    /// What the helper is told of this Mac for the Brain's work. Publishing and merging each have a hidden default of their own, both off.
    static func terms(_ defaults: UserDefaults = .standard) -> BrainRunner.Terms {
        .init(name: SCDynamicStoreCopyComputerName(nil, nil) as String? ?? "This Mac",
              publish: defaults.bool(forKey: "code.publish"), merge: defaults.bool(forKey: "code.merge"))
    }
    /// What the open document was last sent, so the harness sends only what changed since.
    private var sent: (any CodePayload)?

    static func trusted(_ url: URL?) -> Bool {
        url?.absoluteString == "remy-home://app/index.html"
    }

    /// Serves Code to the page for one account. Sessions kept after an unconfirmed
    /// Stop serve only their own account again, so two owners never share a copy.
    func attach(to page: WKWebView, account: UUID) throws {
        guard self.page == nil, closing == nil, !sealed, !terminalRunning else { throw CodeError.unavailable }
        if sessions != nil {
            guard self.account == account, finishTaskCleanup(account) else { throw CodeError.unavailable }
        } else {
            try open(account)
        }
        self.page = page
        attachment = UUID()
        sent = nil
        if documentPage !== page {
            documentPage = page
            documentAccount = nil
        }
        page.configuration.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: Self.channel)
        announce()
    }

    /// Opens Code for the account the Brain has work for, without a page. Another account's sessions must confirm they
    /// stopped first; while a page is open the window sees to that. Kept ones make room once nothing of theirs runs.
    private func serveBrain() {
        guard let account = brain?.serving, closing == nil, !sealed, !terminalRunning, harness() else { return }
        if sessions == nil {
            do { try open(account) } catch { systemCodeLog(.refused(command: "work", reason: "unavailable")) }
        } else if self.account != account {
            if page == nil { retire() }
        } else if kept, !tasksRunning, let sessions { recover(sessions) }
    }

    private func open(_ account: UUID) throws {
        guard finishTaskCleanup(account) else { throw CodeError.unavailable }
        if signedInOwner() != account, brain?.serving != account,
           let cache = try TaskFileCopies(in: directory(), account: account), try cache.hasUnverifiedCopies() {
            throw CodeError.unavailable
        }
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
        let sessions: any CodeServing
        if let executable = helperExecutable() {
            let copies = try CodeSessions.copies(in: directory, account: account)
            let base = copies.deletingLastPathComponent().appending(path: "Helper", directoryHint: .isDirectory)
            try FileManager.default.createDirectory(at: base, withIntermediateDirectories: true,
                                                    attributes: [.posixPermissions: 0o700])
            try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: base.path)
            let place = harness() ? HarnessPlace(worktrees: worktrees(account), userHome: FileManager.default.homeDirectoryForCurrentUser) : nil
            let link = HelperLink { try CodeHelper(executable: executable, baseDirectory: base, allowedRoots: [copies], harness: place) }
            let browse: @Sendable (URL) async -> Void = { @MainActor url in _ = NSWorkspace.shared.open(url) }
            if place != nil {
                let harness = try HarnessSessions(directory: directory, account: account, link: link, github: github, brain: brain,
                                                  pick: pick, open: browse)
                pumpTerminals(harness)
                sessions = harness
            } else {
                sessions = try CodeSessions(
                    directory: directory, account: account, link: link, claude: claude, pick: pick, confirm: confirm,
                    present: present, terminal: terminal, open: browse
                )
            }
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
        sent = nil
        announce()
    }

    func seal() { sealed = true }
    func unseal() {
        sealed = false
        serveBrain()
    }

    private func pump(_ sessions: some CodeServing) {
        Task { [weak self] in
            for await update in sessions.updates {
                guard let self else { break }
                if self.sessions === sessions {
                    self.tasksRunning = !update.working.isEmpty
                    self.tasks = update.working
                    if self.kept, !self.tasksRunning { self.serveBrain() }
                }
                // A reply may have carried this state already.
                guard self.sessions === sessions, let page = self.page, Self.trusted(page.url), self.admits,
                      !(update is HarnessSnapshot) || update.revision > (self.sent?.revision ?? -1),
                      let (value, size) = try? Self.payload(update, since: self.sent) else { continue }
                self.served()
                self.sent = update
                do {
                    _ = try await page.callAsyncJavaScript(
                        "window.dispatchEvent(new CustomEvent(name, {detail: value}))",
                        arguments: ["name": value["since"] == nil ? "remy:code" : "remy:code-update", "value": value], in: nil, contentWorld: .page
                    )
                } catch { self.sent = nil }
                // Larger updates come less often, so a busy page stays under about 1 MB a second.
                try? await Task.sleep(for: .milliseconds(max(40, size / 1000)))
            }
        }
        Task { [weak self] in
            for await _ in sessions.signedIn {
                guard let self else { break }
                if self.sessions === sessions, self.page != nil { self.signedIn() }
            }
        }
    }

    private func pumpTerminals(_ sessions: HarnessSessions) {
        Task { [weak self] in
            for await _ in sessions.terminalSignals {
                let outputs = await sessions.drainTerminals()
                guard let self else { break }
                guard self.sessions === sessions, let page = self.page, Self.trusted(page.url), self.admits,
                      let data = try? JSONEncoder().encode(outputs), let values = try? JSONSerialization.jsonObject(with: data) else { continue }
                _ = try? await page.callAsyncJavaScript(
                    "for (const detail of values) window.dispatchEvent(new CustomEvent('remy:code-terminal', {detail}))",
                    arguments: ["values": values], in: nil, contentWorld: .page
                )
                try? await Task.sleep(for: .milliseconds(16))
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
        panel.message = sessions is HarnessSessions ? "Choose a project folder. Each task works on its own branch."
            : "Choose a project’s main folder. Code works on its own copy of the last Git commit."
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

    private static func payload(_ snapshot: any CodePayload, since old: (any CodePayload)?) throws -> ([String: Any], Int) {
        let data = try snapshot.payload(since: old)
        guard let body = try JSONSerialization.jsonObject(with: data) as? [String: Any] else { throw CodeError.invalid }
        return (body, data.count)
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
        let whole = if case .refresh = request.command { true } else { false }
        // The page takes nothing from a wake's answer, so what it says still has to reach it as an update.
        let read = if case .wake = request.command { false } else { true }
        Task { [weak self] in
            var rejection: String?
            let state: any CodePayload
            if kept && !Self.allowedWhileKept(request.command) {
                state = await sessions.snapshot
                rejection = CodeError.unavailable.localizedDescription
            } else {
                do { state = try await sessions.perform(request) }
                catch {
                    state = await sessions.snapshot
                    rejection = CodeRefusal.message(for: error)
                }
            }
            guard let self, self.attachment == attachment, self.sessions === sessions, let page = self.page else { return replyHandler(nil, "Closed") }
            // The page may have been sent something newer while this was on its way.
            let latest = if state is HarnessSnapshot, let sent = self.sent, sent.revision > state.revision { sent } else { state }
            guard Self.trusted(page.url), var (payload, _) = try? Self.payload(latest, since: whole ? nil : self.sent)
            else { return replyHandler(nil, "Closed") }
            if read { self.sent = latest }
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
    private func recover(_ sessions: any CodeServing) {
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
                    // Theirs count from the start again.
                    self.sent = nil
                    self.attachment = UUID()
                    self.announce()
                } catch {
                    self.detach()
                    self.account = nil
                }
            } else {
                self.account = nil
                self.serveBrain()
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
            if self?.sessions == nil || self?.account == self?.brain?.serving { self?.serveBrain() }
            return stopped && ended
        }
    }

    /// The page went away with its window. The harness's tasks go on, for the
    /// same account's next page to show; anything else stops as it always has.
    func pageClosed() {
        if sessions is HarnessSessions, !kept, !sealed, closing == nil { detach() } else { retire() }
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
