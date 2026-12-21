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
    private var closing: Task<Bool, Never>?
    private weak var sheet: NSWindow?
    /// Where each account's Code index and working copies live. Tests and the harness replace it.
    var directory: () throws -> URL = {
        try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                    appropriateFor: nil, create: true).appending(path: "Remy/Code")
    }
    /// Closes an account's sessions, confirming every Stop. Tests replace it.
    var close: @MainActor (CodeSessions) async -> Bool = { await $0.close() }

    static func trusted(_ url: URL?) -> Bool {
        url?.absoluteString == "remy-home://app/index.html"
    }

    /// Serves Code to the page for one account. Sessions kept after an unconfirmed
    /// Stop serve only their own account again, so two owners never share a copy.
    func attach(to page: WKWebView, account: UUID) throws {
        guard self.page == nil, closing == nil else { throw CodeError.unavailable }
        if sessions != nil {
            guard self.account == account else { throw CodeError.unavailable }
        } else {
            let generation = UUID()
            let sessions = try CodeSessions(
                directory: directory(), account: account, codex: .unavailable,
                pick: { [weak self] in await self?.pick(generation) },
                confirm: { [weak self] detail in await self?.confirm(detail, generation) ?? false },
                makeRunner: { throw CodeError.unavailable }
            )
            self.sessions = sessions
            self.account = account
            self.generation = generation
            pump(sessions)
        }
        self.page = page
        page.configuration.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: Self.channel)
        page.evaluateJavaScript("window.dispatchEvent(new Event('remy:code-ready'))")
    }

    func serves(_ account: UUID, on page: WKWebView) -> Bool {
        self.page === page && self.account == account && closing == nil
    }

    private func pump(_ sessions: CodeSessions) {
        Task { [weak self] in
            for await update in sessions.updates {
                guard let self else { break }
                guard self.sessions === sessions, let page = self.page, Self.trusted(page.url),
                      let value = try? Self.payload(update) else { continue }
                _ = try? await page.callAsyncJavaScript(
                    "window.dispatchEvent(new CustomEvent('remy:code', {detail: value}))",
                    arguments: ["value": value], in: nil, contentWorld: .page
                )
                try? await Task.sleep(for: .milliseconds(40))
            }
        }
    }

    private func pick(_ generation: UUID) async -> URL? {
        guard generation == self.generation, let window = page?.window, window.attachedSheet == nil else { return nil }
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.allowsMultipleSelection = false
        panel.message = "Use the last Git commit in a separate working copy."
        sheet = panel
        guard await panel.beginSheetModal(for: window) == .OK, generation == self.generation, window === page?.window
        else { return nil }
        return panel.url
    }

    private func confirm(_ detail: String, _ generation: UUID) async -> Bool {
        guard generation == self.generation, let window = page?.window, window.attachedSheet == nil,
              detail.utf8.count <= 32_768 else { return false }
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
        return result == .alertSecondButtonReturn && generation == self.generation && window === page?.window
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
              let request = try? JSONDecoder().decode(CodeRequest.self, from: data)
        else { return replyHandler(nil, "Unavailable") }
        Task { [weak self, weak page] in
            var rejection: String?
            let state: CodeSnapshot
            do { state = try await sessions.perform(request) }
            catch {
                state = await sessions.snapshot
                rejection = (error as? CodeError ?? .unavailable).localizedDescription
            }
            guard let page, self?.page === page, self?.sessions === sessions, Self.trusted(page.url),
                  var payload = try? Self.payload(state) else { return replyHandler(nil, "Closed") }
            payload["rejection"] = rejection
            replyHandler(payload, nil)
        }
    }

    /// Detaches from the page at once, ends any open sheet unanswered, and
    /// closes the sessions. They stay with this host if a Stop isn't confirmed.
    func retire() {
        page?.configuration.userContentController.removeScriptMessageHandler(forName: Self.channel, contentWorld: .page)
        page = nil
        if let sheet { sheet.sheetParent?.endSheet(sheet, returnCode: .cancel) }
        sheet = nil
        guard let sessions, closing == nil else { return }
        closing = Task { [weak self, close] in
            let stopped = await close(sessions)
            if stopped, let self, self.sessions === sessions {
                self.sessions = nil
                self.account = nil
                self.generation = nil
            }
            self?.closing = nil
            return stopped
        }
    }

    var installed: Bool { sessions != nil }

    func shutdown() async -> Bool {
        retire()
        return await closing?.value ?? (sessions == nil)
    }
}
