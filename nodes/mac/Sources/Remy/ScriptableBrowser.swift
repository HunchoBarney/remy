import AppKit
import Foundation

/// The Chromium browsers that share Chrome's AppleScript dictionary (Aside
/// copies it): windows and tabs by id, URL and active tab index. Opening a
/// URL the ordinary way makes Chromium add a window on the current desktop
/// whenever its windows are on another one, so Remy works through the
/// existing window instead: it switches to a tab already showing the page,
/// goes there in the tab he's on when that tab is on the same site (a video
/// on the YouTube page he's looking at), or adds a tab to the front window,
/// then brings that window forward, which takes the person to its desktop.
enum ScriptableBrowser {
    static let bundles: Set<String> = ["at.studio.AsideBrowser", "com.google.Chrome", "com.brave.Browser", "com.microsoft.edgemac"]

    private struct Tab { let window: Int; let index: Int; let active: Bool; let url: String }

    /// Shows `url` in the running browser: its open tab when one already
    /// shows that page (the same site for a bare address); in front, the
    /// front window's own tab when it is on the same site; otherwise a new
    /// tab in the front window. Nil when it has no window or Remy may not
    /// script it, and the caller opens the URL the ordinary way.
    /// Once a select ran, the result is never nil, so the caller never opens the URL a second time: a tab or window
    /// that doesn't read back as asked is reported as unconfirmed (KAR-435).
    static func show(_ url: URL, in app: NSRunningApplication, front: Bool) async -> NodeResult? {
        guard let bundle = app.bundleIdentifier, bundles.contains(bundle),
              let tabs = await tabs(of: bundle), let window = tabs.first?.window else { return nil }
        let name = app.localizedName ?? "the browser"
        let active = { (window: Int) in tabs.first { $0.window == window && $0.active }.flatMap { URL(string: $0.url) } }
        if let open = tabs.first(where: { samePage(URL(string: $0.url), url) }) {
            guard await select(bundle, window: open.window, tab: open.index, adding: nil, front: front) else { return nil }
            if let doubt = await unconfirmed(url, in: app, bundle: bundle, window: open.window, before: nil, front: front) { return doubt }
            return NodeResult(text: "Switched to the \(url.host() ?? "page") tab already open in \(name)\(await place(front)).")
        }
        if front, let current = tabs.first(where: { $0.window == window && $0.active }), sameSite(URL(string: current.url), url) {
            guard await select(bundle, window: window, tab: current.index, adding: url.absoluteString, front: true) else { return nil }
            if let doubt = await unconfirmed(url, in: app, bundle: bundle, window: window, before: URL(string: current.url), front: true) { return doubt }
            return NodeResult(text: "Opened \(url.absoluteString) in the \(url.host() ?? "same site") tab he was already on in \(name)\(await place(true)).")
        }
        guard await select(bundle, window: window, tab: nil, adding: url.absoluteString, front: front) else { return nil }
        if let doubt = await unconfirmed(url, in: app, bundle: bundle, window: window, before: active(window), front: front) { return doubt }
        return NodeResult(text: "Opened \(url.absoluteString) in a new tab in \(name)'s window\(await place(front)).")
    }

    /// Reads the window's tabs again: nil once its active tab shows the asked page (and the browser is in front when
    /// it should be), else what it couldn't confirm, as an unsure result.
    @MainActor
    private static func unconfirmed(_ url: URL, in app: NSRunningApplication, bundle: String, window: Int, before: URL?, front: Bool) async -> NodeResult? {
        let name = app.localizedName ?? "the browser"
        var shown: URL?
        let deadline = ContinuousClock.now + .seconds(2)
        repeat {
            shown = await tabs(of: bundle)?.first { $0.window == window && $0.active }.flatMap { URL(string: $0.url) }
            if DoneCheck.pageArrived(before: before, after: shown, asked: url),
               !front || DoneCheck.front?.pid == app.processIdentifier { return nil }
            do { try await Task.sleep(for: .milliseconds(150)) } catch { break }
        } while ContinuousClock.now < deadline
        if front, let other = DoneCheck.front, other.pid != app.processIdentifier {
            return .unsure("I asked \(name) to show \(url.absoluteString), but \(other.name) is still in front, so I can't confirm it's showing.")
        }
        let seen = shown.map { "its tab shows \($0.host() ?? $0.absoluteString)" } ?? "I couldn't read its tabs"
        return .unsure("I asked \(name) to show \(url.absoluteString), but \(seen), so I can't confirm the page opened.")
    }

    /// Brings the browser's front window forward on the tab it shows, with
    /// no new window or tab. Nil as for `show`.
    static func bringForward(_ app: NSRunningApplication) async -> NodeResult? {
        guard let bundle = app.bundleIdentifier, bundles.contains(bundle),
              let window = await tabs(of: bundle)?.first?.window,
              await select(bundle, window: window, tab: nil, adding: nil, front: true) else { return nil }
        return NodeResult(text: "\(app.localizedName ?? "The browser") is in front\(await place(true)).")
    }

    /// Whether Remy may send the browser Apple Events: nil when it may or
    /// hasn't been asked yet, otherwise what to tell him.
    static func refusal(_ app: NSRunningApplication) -> String? {
        guard let bundle = app.bundleIdentifier, bundles.contains(bundle) else { return nil }
        guard consent(bundle) == OSStatus(errAEEventNotPermitted) else { return nil }
        return "Remy isn't allowed to control \(app.localizedName ?? "the browser")'s tabs, so it may have opened a new window. He can allow it in System Settings, Privacy & Security, Automation."
    }

    /// The same site, with or without www.
    static func sameSite(_ tab: URL?, _ asked: URL) -> Bool {
        guard let tabHost = tab?.host()?.lowercased(), let host = asked.host()?.lowercased() else { return false }
        func bare(_ host: String) -> String { host.hasPrefix("www.") ? String(host.dropFirst(4)) : host }
        return bare(tabHost) == bare(host)
    }

    /// A search on a site (Google's q, YouTube's search_query), which asks
    /// for new results rather than something already on his screen.
    static func isSearch(_ url: URL) -> Bool {
        let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        return items.contains { ["q", "query", "search_query"].contains($0.name) && !($0.value ?? "").isEmpty }
    }

    static func samePage(_ tab: URL?, _ asked: URL) -> Bool {
        guard let tab, sameSite(tab, asked) else { return false }
        let path = asked.path()
        if (path.isEmpty || path == "/") && asked.query() == nil && asked.fragment() == nil { return true }
        func trimmed(_ url: URL) -> String {
            var text = url.path() + (url.query().map { "?" + $0 } ?? "")
            while text.hasSuffix("/") { text.removeLast() }
            return text
        }
        return trimmed(tab) == trimmed(asked) && (asked.fragment() == nil || tab.fragment() == asked.fragment())
    }

    private static func consent(_ bundle: String) -> OSStatus {
        AEDeterminePermissionToAutomateTarget(NSAppleEventDescriptor(bundleIdentifier: bundle).aeDesc, typeWildCard, typeWildCard, false)
    }

    /// A first use asks him for Automation, so it waits long enough to answer.
    private static func run(_ script: String, _ bundle: String, _ arguments: [String]) async -> String? {
        let status = consent(bundle)
        if status == OSStatus(errAEEventNotPermitted) { return nil }
        let wait: Duration = status == OSStatus(errAEEventWouldRequireUserConsent) ? .seconds(60) : .seconds(8)
        return await AppIntegrations.runAppleScript(script, arguments: [bundle] + arguments, timeout: wait)
    }

    /// Tabs of the normal windows, front window first.
    private static func tabs(of bundle: String) async -> [Tab]? {
        guard let output = await run(listScript, bundle, []) else { return nil }
        let tabs = output.split(separator: "\n").compactMap { line -> Tab? in
            let fields = line.split(separator: "\t", maxSplits: 3, omittingEmptySubsequences: false)
            guard fields.count == 4, let window = Int(fields[0]), let index = Int(fields[1]) else { return nil }
            return Tab(window: window, index: index, active: fields[2] == "true", url: String(fields[3]))
        }
        return tabs.isEmpty ? nil : tabs
    }

    private static func select(_ bundle: String, window: Int, tab: Int?, adding url: String?, front: Bool) async -> Bool {
        await run(selectScript, bundle, [String(window), tab.map(String.init) ?? "", url ?? "", front ? "front" : ""]) != nil
    }

    private static func place(_ front: Bool) async -> String {
        guard front else { return " in the background" }
        try? await Task.sleep(for: .milliseconds(700))
        guard let (spaces, active) = Desktops.layout(), let index = spaces.filter(\.desktop).firstIndex(where: { $0.id == active }) else { return "" }
        return ", on desktop \(index + 1)"
    }

    // The target app is only known at run time, so AppleScript can't load its
    // dictionary when it compiles: the Chromium terms are raw codes (CrTb tab,
    // URL, mode, acTI active tab index, pmnd minimized). Window ids are text.
    // A tab index with a URL loads the URL in that tab; a URL alone adds a tab.
    private static let listScript = """
        on run argv
            set separator to character id 9
            set out to ""
            tell application id (item 2 of argv)
                repeat with theWindow in windows
                    if «property mode» of theWindow is "normal" then
                        set windowID to id of theWindow
                        set activeIndex to «property acTI» of theWindow
                        set tabIndex to 0
                        repeat with theURL in («property URL » of every «class CrTb» of theWindow)
                            set tabIndex to tabIndex + 1
                            set out to out & windowID & separator & tabIndex & separator & (tabIndex = activeIndex) & separator & theURL & linefeed
                        end repeat
                    end if
                end repeat
            end tell
            return out
        end run
        """

    private static let selectScript = """
        on run argv
            set windowID to item 3 of argv
            set tabIndex to item 4 of argv
            set newURL to item 5 of argv
            set toFront to (item 6 of argv) is "front"
            tell application id (item 2 of argv)
                set theWindow to window id windowID
                if newURL is not "" and tabIndex is not "" then
                    set «property URL » of «class CrTb» (tabIndex as integer) of theWindow to newURL
                    set «property acTI» of theWindow to (tabIndex as integer)
                else if newURL is not "" then
                    make new «class CrTb» at end of every «class CrTb» of theWindow with properties {«property URL »:newURL}
                    set «property acTI» of theWindow to (count of every «class CrTb» of theWindow)
                else if tabIndex is not "" then
                    set «property acTI» of theWindow to (tabIndex as integer)
                end if
                if toFront then
                    if «property pmnd» of theWindow then set «property pmnd» of theWindow to false
                    set index of theWindow to 1
                    activate
                end if
            end tell
            return "ok"
        end run
        """
}
