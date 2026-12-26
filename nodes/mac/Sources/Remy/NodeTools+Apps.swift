import AppKit
import ApplicationServices
import CoreServices
import Foundation
import os

extension NodeTools {
    private static let clipboardTools: Set<String> = ["type_focused", "type_text", "clipboard_read", "clipboard_write",
                                                       "run_steps", "computer", "click", "double_click", "right_click",
                                                       "press_key", "hotkey", "invoke_menu"]

    func run(_ tool: String, _ args: [String: JSONValue], onMinimized: ((Windows.MinimizedWindow) -> Void)? = nil) async -> NodeResult {
        guard !finished, !Task.isCancelled else { return .failed("This request was stopped or ended.") }
        if Self.passthrough.contains(tool), namesOwnWindow(tool, args) { return .failed(Self.ownWindowRefusal) }
        if tool == "messages_send" || messagesRefusal(tool, args) { return .failed(MessagesVoiceLane.plannerRefusal) }
        let usesClipboard = Self.clipboardTools.contains(tool) || Phone.names.contains(tool)
        if usesClipboard {
            guard await InputTurns.shared.take(live: { [weak self] in self?.finished == false }) else {
                return finished ? .failed("This request was stopped or ended.")
                    : .failed("Another Remy agent was still mid-step for \(InputTurns.patience.components.seconds) s, so this step didn't start. Try it again.")
            }
        }
        defer { if usesClipboard { InputTurns.shared.end() } }
        guard !finished, !Task.isCancelled else { return .failed("This request was stopped or ended.") }
        approvedDelete = nil
        approvedPress = nil
        if usesClipboard, messagesRefusal(tool, args) { return .failed(MessagesVoiceLane.plannerRefusal) }
        var result = await perform(tool, args, onMinimized: onMinimized)
        if result.ok, let item = approvedDelete {
            result.text = (result.text.map { $0 + " " } ?? "") + "That delete was for \u{201C}\(item)\u{201D}; most apps move deleted items to Trash or Recently Deleted, where they can be restored."
        }
        approvedDelete = nil
        approvedPress = nil
        if result.ok, Self.screenTools.contains(tool) || Self.passthrough.contains(tool),
           result.text?.contains("Mission Control") != true, MissionControl.isOpen {
            result.text = (result.text ?? "Done.") + MissionControl.coveringNote
        }
        return result
    }

    /// Tools whose effect he sees on screen, so a report after one says when
    /// Mission Control covers it.
    private static let screenTools: Set<String> = ["computer", "open_app", "open_url", "window", "scroll_page", "scroll_until"]

    private func perform(_ tool: String, _ args: [String: JSONValue], onMinimized: ((Windows.MinimizedWindow) -> Void)?) async -> NodeResult {
        var args = args
        let agent = (args.removeValue(forKey: "agent")?.bool ?? false) || run != nil
        args.removeValue(forKey: "private")
        args.removeValue(forKey: "approved")
        let approval = args.removeValue(forKey: "approval")?.string
        let tier: LocalConsent.Tier = Self.tapSteps.contains(tool) ? .tap : .spoken
        let stopped = NodeResult.failed("This request was stopped or ended.")
        let confirm = { [weak self] (question: String) -> NodeResult? in
            guard let self else { return stopped }
            return self.confirm(question, step: tool, approval: approval, tier: tier)
        }
        let live = { [weak self] in self?.finished == false && !Task.isCancelled }
        if let stop = await prepareDriver(tool, args, agent: agent) { return stop }
        do {
            switch tool {
            case "computer": return try await computer(args["action"] ?? .null, approval: approval)
            case "open_app":
                let name = args["name"]?.string ?? ""
                if Self.namesRemy(name) { return .failed(Self.ownWindowRefusal) }
                return try await openApp(name, background: args["background"]?.bool ?? false)
            case "remy_show_view":
                guard let view = args["view"]?.string.flatMap(HomeWindow.View.init(rawValue:)) else { return .failed("Choose Remy Home, Settings, Chat, or Activity.") }
                guard let showRemyView else { return .failed("Remy's window isn't available here.") }
                return await showRemyView(view) { [weak self] in self?.finished == false }
            case "open_url":
                return try await openURL(args["url"]?.string ?? "", app: args["app"]?.string, background: args["background"]?.bool ?? false, newTab: args["new_tab"]?.bool ?? false,
                                         approval: approval)
            case "spotify_play":
                let query = args["query"]?.string ?? ""
                return await spotifyPlay(uri: args["uri"]?.string, query: query, track: args["track"]?.string ?? query)
            case "media": return await media(args["key"]?.string ?? "")
            case "now_playing": return await nowPlaying()
            case "dark_mode": return await darkMode(args["on"]?.bool ?? true)
            case "new_note": return await newNote(title: args["title"]?.string ?? "", body: args["body"]?.string ?? "")
            case "new_event": return await CalendarTool.add(args, integrations)
            case "scroll_page":
                return try await scrollPage(args["direction"]?.string ?? "down", amount: args["amount"]?.string ?? "screen", pane: args["pane"]?.string)
            case "scroll_until":
                return try await scrollUntil(args["text"]?.string ?? "", direction: args["direction"]?.string ?? "down", pane: args["pane"]?.string)
            case "type_focused": return try await typeFocused(args["text"]?.string ?? "", approval: approval)
            case "switch_desktop": return await Desktops.go(to: args["to"]?.string ?? "next")
            case "mission_control": return args["open"]?.bool == false ? await MissionControl.closeReport() : await MissionControl.open()
            case "window":
                if Self.namesRemy(args["app"]?.string) || Self.namesRemy(args["other_app"]?.string)
                    || (args["app"] == nil && NSWorkspace.shared.frontmostApplication?.processIdentifier == ProcessInfo.processInfo.processIdentifier) {
                    return .failed(Self.ownWindowRefusal)
                }
                let wait = args["wait_for_window"]?.bool == true
                if args["action"]?.string == "side_by_side" {
                    return try Windows.sideBySide(left: args["app"]?.string, right: args["other_app"]?.string) { try claim($0) }
                }
                if wait, let name = args["app"]?.string, Self.isBrowser(name), let browser = Self.handler(for: "https://example.com") {
                    args["app"] = .string(browser)
                }
                if (run != nil || wait), case .success(let app) = Windows.application(named: args["app"]?.string) {
                    if wait { try await Windows.waitForWindow(app) }
                    guard !finished else { throw RunEnded() }
                    try claim(app.processIdentifier)
                }
                return await Windows.run(args, onMinimized: onMinimized, live: live) { [weak self] question, tier in
                    guard let self else { return stopped }
                    return self.confirm(question, step: tool, approval: approval, tier: tier)
                }
            case "system": return await SystemControls.run(args, confirm: confirm)
            case _ where ShortcutsTool.names.contains(tool): return await ShortcutsTool.run(tool, args, confirm: confirm)
            case _ where CalendarTool.names.contains(tool): return await CalendarTool.run(tool, args, confirm: confirm)
            case _ where RemindersTool.names.contains(tool): return await RemindersTool.run(tool, args, integrations)
            case _ where TimersTool.names.contains(tool): return await TimersTool.run(tool, args)
            case _ where SystemToggles.names.contains(tool): return await SystemToggles.run(tool, args, confirm: confirm)
            case _ where MailTool.names.contains(tool):
                return await MailTool.run(tool, args, integrations) { [weak self] question, send in
                    guard let self else { return stopped }
                    return self.confirm(question, step: "\(tool)|\(Self.digest(send))", approval: approval, tier: tier, quiet: false)
                }
            case _ where MessagesTool.names.contains(tool):
                return await MessagesTool.run(tool, args, confirm: { [weak self] question, send in
                                                  guard let self else { return stopped }
                                                  return self.confirm(question, step: "\(tool)|\(Self.digest(send))", approval: approval, tier: tier, quiet: false)
                                              },
                                              live: live,
                                              script: { await AppIntegrations.runAppleScriptOutcome($0, arguments: $1) }) { pid, window in
                    guard !finished, !Task.isCancelled else { throw RunEnded() }
                    try claim(pid)
                    _ = try await cuaCall("press_key", ["pid": .number(Double(pid)), "window_id": .number(Double(window)), "key": .string("return"), "session": .string(session)])
                }
            case _ where Phone.names.contains(tool):
                let hands = LivePhoneHands(session: session) { [weak self] name, arguments in
                    guard let self else { throw RunEnded() }
                    return try await self.cua().callResult(name, arguments: arguments)
                }
                return await Phone.shared.run(tool, args, hands: hands, settings: PhoneSettings(.standard),
                                              confirm: { [weak self] question in
                                                  guard let self else { return stopped }
                                                  return self.confirm(question, step: tool, approval: approval, tier: Self.phoneTier(question))
                                              }, claim: { [weak self] pid in
                                                  guard let self else { throw RunEnded() }
                                                  try self.claim(pid)
                                              })
            case "tv_screen":
                try claimTV()
                return await TVScreens.run(args, settings: { TVSettings(.standard) }, active: { !self.finished },
                                           shell: { try await TVLink.shared.screenShell($0, authorize: $1) })
            case _ where TV.names.contains(tool):
                if !TV.reads.contains(tool) { try claimTV() }
                let settings = TVSettings(.standard)
                if settings.brand == TVFound.Brand.samsung.rawValue {
                    return await SamsungTV.run(tool, args, runIsActive: { !self.finished }) { question, step in
                        self.confirm(question, step: step, approval: approval)
                    }
                }
                if settings.brand == TVFound.Brand.lg.rawValue {
                    return await LGWebOS.run(tool, args, runIsActive: { !self.finished }) { question, step in
                        self.confirm(question, step: step, approval: approval)
                    }
                }
                if settings.brand == TVFound.Brand.googleTV.rawValue {
                    return await GoogleTV.run(tool, args, runIsActive: { !self.finished }) { question, step in
                        self.confirm(question, step: step, approval: approval)
                    }
                }
                if tool == "tv_setup", settings.enabled, let address = args["host"]?.string.flatMap(TV.cleanHost),
                   address != settings.host {
                    async let google = GoogleTV.answers(address)
                    async let lg = LGWebOS.answers(address)
                    async let samsung = SamsungTV.identify(address)
                    if await google { return .failed(GoogleTVError.notPaired.localizedDescription) }
                    if await lg { return .failed(LGWebOSError.notPaired.localizedDescription) }
                    if await samsung != nil { return .failed(TizenError.notPaired.localizedDescription) }
                }
                if await Roku.meant(tool, args, settings: settings) { return await Roku.run(tool, args, link: RokuHTTP(), settings: settings, confirm: confirm) }
                return await TV.run(tool, args, tv: TVLink.shared, settings: settings, confirm: confirm)
            case _ where Self.passthrough.contains(tool):
                return try await passthrough(tool, args, approval: approval, dispatch: callDriver)
            default: return .failed("This Mac has no tool called \(tool).")
            }
        } catch let taken as AppTaken {
            return NodeResult(ok: false, error: taken.errorDescription, busy: (taken.app, taken.run))
        } catch let uncertain as CuaUncertainOutcome {
            return .unsure(uncertain.localizedDescription)
        } catch {
            Self.log.error("tool_failed \(tool, privacy: .public) \(error.localizedDescription, privacy: .public)")
            return .failed(error.localizedDescription)
        }
    }

    // MARK: apps and links

    private func open(_ arguments: [String]) async -> Bool {
        guard !finished, !Task.isCancelled else { return false }
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/open")
        process.arguments = arguments
        do { try process.run() } catch { return false }
        await Task.detached { process.waitUntilExit() }.value
        return process.terminationStatus == 0
    }

    /// Opens an app. In the background it launches without activating, and
    /// Remy works in it there while the person keeps the front.
    private func openApp(_ asked: String, background: Bool) async throws -> NodeResult {
        guard !asked.isEmpty else { return .failed("Which app?") }
        if asked.contains("/") || CodeSurfaces.isRunnable(asked) { return .failed(Self.pathRefusal) }
        let name: String
        if Self.isBrowser(asked) {
            name = Self.handler(for: "https://example.com") ?? asked
        } else {
            switch AppNames.match(asked, among: AppNames.running.compactMap(\.localizedName) + AppNames.installed) {
            case .one(let found): name = found
            case .ask(let names): return .failed("No app is called exactly \(asked). Ask him if he means \(names.prefix(4).joined(separator: " or ")).")
            case .none: name = asked
            }
        }
        if Self.namesRemy(name) { return .failed(Self.ownWindowRefusal) }
        if let why = CuaPolicy.neverReason(text: name) { return .failed(why) }
        if name.localizedCaseInsensitiveCompare("Mission Control") == .orderedSame { return await MissionControl.open() }
        if !background, MissionControl.isOpen, !(await MissionControl.close()) {
            return .failed("Mission Control is open over the screen and didn't close, so \(name) can't come forward.")
        }
        if !background, let running = AppNames.running.first(where: { $0.localizedName == name }),
           let shown = await ScriptableBrowser.bringForward(running) {
            workingPID = running.processIdentifier
            guard await DoneCheck.settles(within: .seconds(1), { DoneCheck.front?.pid == running.processIdentifier }) else {
                return .unsure("I asked \(name) to come forward, but \(DoneCheck.front?.name ?? "another app") is still in front, so I can't confirm it did.")
            }
            return shown
        }
        let bundle = AppNames.bundleID(named: name)
        guard await open((background ? ["-g"] : []) + ["-a", name]) else { return .failed("There's no app called \(name) on this Mac.") }
        let isAsked = { (app: DoneCheck.App?) in DoneCheck.isAsked(app, bundle: bundle, name: name) }
        if background {
            guard await DoneCheck.settles(within: .seconds(3), { NSWorkspace.shared.runningApplications.contains { isAsked(DoneCheck.App($0)) } }),
                  let app = NSWorkspace.shared.runningApplications.first(where: { isAsked(DoneCheck.App($0)) }) else {
                return .unsure("I asked macOS to open \(name) in the background, but it isn't running yet, so I can't confirm it opened.")
            }
            workingPID = app.processIdentifier
            return NodeResult(text: "\(app.localizedName ?? name) is open in the background.")
        }
        let showing = await DoneCheck.settles(within: .seconds(3)) {
            guard let front = DoneCheck.front, isAsked(front) else { return false }
            return DoneCheck.showsWindow(front.pid)
        }
        guard let front = DoneCheck.front, isAsked(front) else {
            return .unsure("I asked macOS to open \(name), but \(DoneCheck.front?.name ?? "another app") is still in front, so I can't confirm \(name) came forward.")
        }
        workingPID = front.pid
        let shown = front.name.isEmpty ? name : front.name
        return NodeResult(text: showing ? "\(shown) is open and in front." : "\(shown) is in front, but it has no window showing.")
    }

    static func isBrowser(_ name: String) -> Bool {
        ["browser", "my browser", "the browser", "default browser", "web browser"].contains(name.lowercased().trimmingCharacters(in: .whitespaces))
    }

    private func openURL(_ url: String, app asked: String?, background: Bool, newTab: Bool, approval: String? = nil) async throws -> NodeResult {
        let app = asked.flatMap { Self.isBrowser($0) ? nil : $0 }
        guard let parsed = URL(string: url), let scheme = parsed.scheme?.lowercased(),
              ["http", "https", "x-apple.systempreferences"].contains(scheme) else {
            return .failed("Only web addresses and Settings pages open this way.")
        }
        if let stop = await check("browser_navigate", ["url": .string(url)], label: app, pid: nil, approval: nil) { return stop }
        if Self.carriesCopied(url),
           let stop = confirm("Open \(parsed.host() ?? "that page") with what you copied in its address? Say \u{201C}yes\u{201D}, or \u{201C}not yet\u{201D}.",
                              step: "open_url|\(url)", approval: approval) { return stop }
        if !background, MissionControl.isOpen, !(await MissionControl.close()) {
            return .failed("Mission Control is open over the screen and didn't close, so the page can't come forward.")
        }
        if scheme == "x-apple.systempreferences" {
            guard await open([parsed.absoluteString]) else { return .failed("That Settings page didn't open.") }
            let settings = "com.apple.systempreferences"
            guard await DoneCheck.settles(within: .seconds(3), { DoneCheck.front?.bundle == settings }), let front = DoneCheck.front else {
                return .unsure("I asked System Settings to open that page, but it didn't come forward, so I can't confirm it's showing.")
            }
            workingPID = front.pid
            return NodeResult(text: DoneCheck.windowTitle(front.pid).map { "System Settings is in front, showing \u{201C}\($0)\u{201D}." }
                ?? "System Settings is in front, but I couldn't read which page it shows.")
        }
        let running = Self.browser(app, for: parsed)
        try claim(running?.processIdentifier)
        if let running, let shown = await ScriptableBrowser.show(parsed, in: running, front: !background) {
            workingPID = running.processIdentifier
            return shown
        }
        if !background, !newTab, !ScriptableBrowser.isSearch(parsed), let running, let shown = Self.frontTabURL(of: running), ScriptableBrowser.sameSite(shown, parsed) {
            let name = running.localizedName ?? "The browser"
            if ScriptableBrowser.samePage(shown, parsed) {
                running.activate()
                return NodeResult(text: "\(name)'s front tab already shows that page.")
            }
            return .failed("\(name)'s front tab is already on \(parsed.host() ?? "that site"), so I didn't open another tab. Click what he means on that page (get_window_state with a query of its words); open a new tab only if he asks for one (new_tab: true).")
        }
        let refusal = running.flatMap(ScriptableBrowser.refusal)
        if refusal != nil, !background, let running {
            running.activate()
            try? await Task.sleep(for: .seconds(1))
        }
        let before = running.flatMap { browser -> URL? in
            Self.exposeWebContent(of: browser)
            return Self.frontTabURL(of: browser)
        }
        guard await open((background ? ["-g"] : []) + (app.map { ["-a", $0] } ?? []) + [url]) else { return .failed("The page didn't open.") }
        var browser = Self.browser(app, for: parsed)
        var shown: URL?
        let arrived = await DoneCheck.settles(within: .seconds(4)) {
            browser = browser ?? Self.browser(app, for: parsed)
            guard let found = browser, background || DoneCheck.front?.pid == found.processIdentifier else { return false }
            Self.exposeWebContent(of: found)
            shown = Self.frontTabURL(of: found)
            return DoneCheck.pageArrived(before: before, after: shown, asked: parsed)
        }
        if let browser { workingPID = browser.processIdentifier }
        let name = browser?.localizedName ?? app ?? "the browser"
        let note = refusal.map { " " + $0 } ?? ""
        guard arrived else {
            let seen: String
            if let browser, !background, let front = DoneCheck.front, front.pid != browser.processIdentifier {
                seen = "\(front.name) is in front"
            } else if browser == nil {
                seen = "I couldn't find the browser that took it"
            } else {
                seen = shown.map { "its front tab shows \($0.host() ?? $0.absoluteString)" } ?? "I couldn't read its address"
            }
            return .unsure("I asked \(name) to open \(url), but \(seen), so I can't confirm the page opened.\(note)")
        }
        if background { return NodeResult(text: "Opened \(url) in \(name) in the background.\(note)") }
        return NodeResult(text: "Opened \(url); \(name) is in front showing it.\(note)")
    }

    /// The page a browser's front window shows, from its web area's AXURL;
    /// nil when it shows no page or doesn't say.
    static func frontTabURL(of app: NSRunningApplication) -> URL? {
        let root = AXUIElementCreateApplication(app.processIdentifier)
        AXUIElementSetMessagingTimeout(root, 0.5)
        var window: CFTypeRef?
        if AXUIElementCopyAttributeValue(root, kAXFocusedWindowAttribute as CFString, &window) != .success {
            AXUIElementCopyAttributeValue(root, kAXMainWindowAttribute as CFString, &window)
        }
        guard let window = axElement(window) else { return nil }
        return webArea(in: window, url(of:))
    }

    /// The first of a window's web areas, within ten levels, that `read` gets a value from.
    static func webArea<T>(in element: AXUIElement, depth: Int = 0, _ read: (AXUIElement) -> T?) -> T? {
        if attribute(element, kAXRoleAttribute) == "AXWebArea" { return read(element) }
        guard depth < 10 else { return nil }
        for child in children(of: element) {
            if let value = webArea(in: child, depth: depth + 1, read) { return value }
        }
        return nil
    }

    static func url(of webArea: AXUIElement) -> URL? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(webArea, kAXURLAttribute as CFString, &value) == .success else { return nil }
        return value as? URL ?? (value as? String).flatMap(URL.init(string:))
    }

    /// Asks a Chromium browser or an Electron app to build its accessibility
    /// tree for web content; true when the app took the request.
    @discardableResult
    static func exposeWebContent(of app: NSRunningApplication) -> Bool {
        let chromium = app.bundleIdentifier.map {
            $0.hasPrefix("com.google.Chrome") || ["company.thebrowser.Browser", "com.brave.Browser", "com.microsoft.edgemac"].contains($0)
        } == true
        let element = AXUIElementCreateApplication(app.processIdentifier)
        AXUIElementSetMessagingTimeout(element, 0.12)
        return AXUIElementSetAttributeValue(element, (chromium ? "AXEnhancedUserInterface" : "AXManualAccessibility") as CFString, kCFBooleanTrue) == .success
    }

    /// The running browser a URL goes to: the asked app when he named one,
    /// otherwise the URL's handler.
    private static func browser(_ app: String?, for url: URL) -> NSRunningApplication? {
        if let app { return NSWorkspace.shared.runningApplications.first { $0.localizedName?.localizedCaseInsensitiveContains(app) == true } }
        return NSWorkspace.shared.urlForApplication(toOpen: url).flatMap { Bundle(url: $0)?.bundleIdentifier }
            .flatMap { NSRunningApplication.runningApplications(withBundleIdentifier: $0).first }
    }

    // MARK: music

    private func spotifyPlay(uri: String?, query: String, track: String) async -> NodeResult {
        let spotify = PlayerScript.spotify
        if NSRunningApplication.runningApplications(withBundleIdentifier: spotify.bundleID).isEmpty {
            _ = await open(["-g", "-b", spotify.bundleID])
            for _ in 0..<40 where await spotify.state(integrations) == nil { try? await Task.sleep(for: .milliseconds(250)) }
        }
        guard let uri else { return await spotifySearchAndPlay(query: query, track: track) }
        let played = await integrations.script("""
            on run argv
                tell application id "com.spotify.client" to play track (item 2 of argv)
                return "ok"
            end run
            """, [uri])
        guard played == "ok" else { return .failed("Spotify didn't take the request (is Automation allowed for Remy?).") }
        let id = uri.split(separator: ":").last.map(String.init) ?? uri
        for _ in 0..<20 {
            if let state = await spotify.state(integrations), state.playing, state.trackID.hasSuffix(id) {
                return NodeResult(text: Self.verdict(state, track: track))
            }
            try? await Task.sleep(for: .milliseconds(150))
        }
        return await nowPlaying()
    }

    /// What plays, read back from Spotify, and whether its title is the one asked for.
    private static func verdict(_ state: PlayerScript.State, track: String) -> String {
        let matches = plain(state.track).hasPrefix(plain(track)) || plain(track).hasPrefix(plain(state.track))
        return "Spotify is playing \(PlayerScript.describe(state)), which \(matches ? "matches" : "does NOT match") “\(track)”."
    }

    private static func plain(_ text: String) -> String {
        text.folding(options: [.caseInsensitive, .diacriticInsensitive], locale: nil)
            .unicodeScalars.filter { CharacterSet.alphanumerics.contains($0) }
            .map(String.init).joined()
    }

    /// Without a track URI: Spotify's own search, then Play on the result
    /// titled as asked (never just the top hit), read back afterwards.
    /// From the old app's agent branch (jara-81).
    private func spotifySearchAndPlay(query: String, track: String) async -> NodeResult {
        let spotify = PlayerScript.spotify
        let uri = "spotify:search:" + (query.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? query)
        guard await open([uri]), let app = NSRunningApplication.runningApplications(withBundleIdentifier: spotify.bundleID).first else {
            return .failed("Spotify didn't open its search.")
        }
        guard !Task.isCancelled else { return .failed("The Spotify request was stopped.") }
        let element = AXUIElementCreateApplication(app.processIdentifier)
        AXUIElementSetAttributeValue(element, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)
        var results: [(name: String, element: AXUIElement)] = []
        for attempt in 0..<56 where results.isEmpty {
            results = Self.spotifyPlayButtons(element)
            guard results.isEmpty else { break }
            if attempt == 16 { _ = await open([uri]) }
            do { try await Task.sleep(for: .milliseconds(250)) } catch { return .failed("The Spotify request was stopped.") }
        }
        let shown = results.prefix(8).map(\.name).joined(separator: "; ")
        guard !results.isEmpty else { return .failed("Spotify searched for “\(query)” but showed no results.") }
        let title = Self.plain(track)
        guard let chosen = results.first(where: { Self.plain($0.name).hasPrefix(title) }) else {
            return .failed("No result is titled “\(track)”, so nothing played. Results: \(shown).")
        }
        let before: PlayerScript.State?
        do {
            before = try await Self.pressSpotifyResult(state: { await spotify.state(integrations) }) {
                _ = AXUIElementPerformAction(chosen.element, kAXPressAction as CFString)
            }
        } catch { return .failed("The Spotify request was stopped.") }
        for _ in 0..<24 {
            if let now = await spotify.state(integrations), now.playing, now.trackID != before?.trackID || before?.playing == false {
                return NodeResult(text: Self.verdict(now, track: track) + " Other results: \(shown).")
            }
            do { try await Task.sleep(for: .milliseconds(250)) } catch { return .failed("The Spotify request was stopped.") }
        }
        return .failed("I pressed Play on “\(chosen.name)”, but Spotify didn't start it.")
    }

    static func pressSpotifyResult(state: () async -> PlayerScript.State?, press: () -> Void) async throws -> PlayerScript.State? {
        let before = await state()
        try Task.checkCancellation()
        press()
        return before
    }

    /// The Play buttons inside Spotify's search results, without their "Play " prefix.
    private static func spotifyPlayButtons(_ app: AXUIElement) -> [(name: String, element: AXUIElement)] {
        func children(_ element: AXUIElement, _ name: String = kAXChildrenAttribute) -> [AXUIElement] {
            var value: AnyObject?
            guard AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success, let value else { return [] }
            if let element = axElement(value) { return [element] }
            return value as? [AXUIElement] ?? []
        }
        func text(_ element: AXUIElement, _ name: String) -> String { attribute(element, name) ?? "" }
        func label(_ element: AXUIElement) -> String {
            [kAXTitleAttribute, kAXDescriptionAttribute].lazy.map { text(element, $0) }.first { !$0.isEmpty } ?? ""
        }
        func find(_ root: AXUIElement, _ matches: (AXUIElement) -> Bool) -> [AXUIElement] {
            var found: [AXUIElement] = []
            func walk(_ element: AXUIElement, _ depth: Int) {
                guard depth < 60 else { return }
                if matches(element) { found.append(element) }
                for child in children(element) { walk(child, depth + 1) }
            }
            walk(root, 0)
            return found
        }
        guard let window = children(app, kAXMainWindowAttribute).first,
              let results = find(window, { label($0) == "Search results" }).first else { return [] }
        return find(results) { text($0, kAXRoleAttribute) == kAXButtonRole && label($0).hasPrefix("Play ") }
            .map { (String(label($0).dropFirst(5)), $0) }
    }

    private func nowPlaying() async -> NodeResult {
        for player in PlayerScript.all {
            if let state = await player.state(integrations), !state.track.isEmpty {
                return NodeResult(text: "\(player.name) is \(state.playing ? "playing" : "paused on") \(PlayerScript.describe(state)).")
            }
        }
        return NodeResult(text: "Nothing is playing.")
    }

    func media(_ key: String) async -> NodeResult {
        if ["volume_up", "volume_down"].contains(key) { return await SystemControls.run(["action": .string(key)]) { _ in nil } }
        if key == "mute" {
            guard let muted = SystemControls.muted() else { return .failed("This Mac has no sound output I can mute.") }
            return await SystemControls.run(["action": .string(muted ? "unmute" : "mute")]) { _ in nil }
        }
        let command: PlayerScript.Command? = ["play": .play, "pause": .pause, "next": .next, "previous": .previous][key]
        guard let command else { return .failed("Unknown media key \(key).") }
        for player in PlayerScript.all {
            guard !finished, !Task.isCancelled else { return .failed("This request was stopped.") }
            var earlier: PlayerScript.State?
            if command == .next || command == .previous { earlier = await player.state(integrations) }
            let before = earlier
            guard await player.send(command, integrations) else { continue }
            let landed = { (state: PlayerScript.State?) -> Bool in
                switch command {
                case .pause: return state?.playing == false
                case .play: return state?.playing == true
                default: return DoneCheck.skipped(before: before, after: state)
                }
            }
            var state = await player.state(integrations)
            for _ in 0..<8 where !landed(state) {
                try? await Task.sleep(for: .milliseconds(150))
                state = await player.state(integrations)
            }
            guard let state else { return .unsure("I asked \(player.name) to \(key), but it stopped answering, so I can't confirm it did.") }
            if command == .pause && state.playing { return .unsure("I asked \(player.name) to pause, but it's still playing \(PlayerScript.describe(state)).") }
            if command == .play && !state.playing { return .unsure("I asked \(player.name) to play, but it's still paused on \(PlayerScript.describe(state)).") }
            if before != nil, !DoneCheck.skipped(before: before, after: state) {
                let restarted = command == .previous ? ", so it may have gone back to its start" : ""
                return .unsure("I asked \(player.name) for the \(command == .next ? "next" : "previous") track, but it's still on \(PlayerScript.describe(state))\(restarted).")
            }
            return NodeResult(text: "\(player.name) is \(state.playing ? "playing" : "paused on") \(PlayerScript.describe(state)).")
        }
        return .failed("Neither Spotify nor Music is open.")
    }

    // MARK: settings, notes

    private func darkMode(_ on: Bool) async -> NodeResult {
        let now = await integrations.script("""
            tell application "System Events" to tell appearance preferences
                set dark mode to \(on)
                return dark mode as string
            end tell
            """, [])
        return now == String(on) ? NodeResult(text: "Dark mode is \(on ? "on" : "off").") : .failed("The appearance didn't change.")
    }

    private func newNote(title: String, body: String) async -> NodeResult {
        let html = "<h1>\(Self.escape(title))</h1>" + body.split(separator: "\n", omittingEmptySubsequences: false)
            .map { "<div>\(Self.escape(String($0)))</div>" }.joined()
        guard let id = await integrations.script(AppIntegrations.noteScript, [html]), !id.isEmpty else {
            return .failed("Notes didn't make the note (is Automation allowed for Remy?).")
        }
        _ = await integrations.script("""
            on run argv
                tell application id "com.apple.Notes"
                    show note id (item 2 of argv)
                    activate
                end tell
                return "ok"
            end run
            """, [id])
        guard await DoneCheck.settles(within: .seconds(2), { DoneCheck.front?.bundle == "com.apple.Notes" }) else {
            return NodeResult(text: "Made a note titled \(title), but Notes didn't come forward to show it.")
        }
        return NodeResult(text: "Made a note titled \(title) and opened it.")
    }

    private static func escape(_ text: String) -> String {
        text.replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(of: "<", with: "&lt;")
            .replacingOccurrences(of: ">", with: "&gt;")
    }
}
