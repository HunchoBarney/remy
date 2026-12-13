import AppKit
import ApplicationServices

/// "Done" on the Mac is a fresh read of the asked-for target that matches what was asked, never the fact that an
/// action was sent (KAR-435). Each check compares the request with a new observation of that same target: the app in
/// front by process or bundle (never a name that merely contains the asked one), the page a tab shows, the pane a scroll
/// moved, the track a skip changed. Anything short of a match is said plainly and marked unsure, so neither Live nor
/// the brain runs the action again.
enum DoneCheck {
    /// One app as a read shows it.
    struct App: Equatable {
        var pid: Int32
        var name: String
        var bundle: String?

        init(pid: Int32, name: String, bundle: String?) {
            (self.pid, self.name, self.bundle) = (pid, name, bundle)
        }

        init(_ app: NSRunningApplication) {
            self.init(pid: app.processIdentifier, name: app.localizedName ?? "", bundle: app.bundleIdentifier)
        }
    }

    /// Whether `seen` is the asked app: the same process when one is known, else the same bundle when both have one,
    /// else exactly the same name. Apple's Home is never Remy's Home, and "Notes" is never "Sticky Notes".
    static func isAsked(_ seen: App?, pid: Int32? = nil, bundle: String?, name: String) -> Bool {
        guard let seen else { return false }
        if let pid { return seen.pid == pid }
        if let bundle, let other = seen.bundle { return bundle.caseInsensitiveCompare(other) == .orderedSame }
        return !name.isEmpty && seen.name.caseInsensitiveCompare(name) == .orderedSame
    }

    /// Whether a tab shows the asked page after a navigation: that page itself, or another page on its site (a
    /// redirect, a sign-in wall) that wasn't what the same tab showed before. A tab that already showed the site before
    /// proves nothing about a deeper page he asked for.
    static func pageArrived(before: URL?, after: URL?, asked: URL) -> Bool {
        guard let after else { return false }
        if ScriptableBrowser.samePage(after, asked) { return true }
        guard ScriptableBrowser.sameSite(after, asked) else { return false }
        return before.map { !ScriptableBrowser.sameSite($0, asked) || $0.absoluteString != after.absoluteString } ?? true
    }

    enum Scroll: Equatable { case moved, atEdge, still, unread }

    /// What a scroll did, from the pane's position (Panes.position) read before and after it: moved, already at the end
    /// it was heading for (its scroll bar says so), didn't move, or couldn't be read.
    static func scroll(before: String, after: String, down: Bool) -> Scroll {
        guard !before.isEmpty, !after.isEmpty else { return .unread }
        if before != after { return .moved }
        if after.hasPrefix("bar:"), let value = Double(after.dropFirst(4)), abs(value - (down ? 1 : 0)) < 0.001 { return .atEdge }
        return .still
    }

    @MainActor static func scrollToEdge(before: Double?, down: Bool, app: String, samePane: () -> Bool = { true },
                                        position: () -> Double?) async -> NodeResult {
        let edge = down ? "bottom" : "top"
        let goal = down ? 1.0 : 0.0
        var lostPane = false
        guard await settles(within: .milliseconds(600), {
            lostPane = !samePane()
            return lostPane || position() == goal
        }), !lostPane else {
            return .unsure("I couldn't confirm \(app) reached the \(edge).")
        }
        guard let before else { return NodeResult(text: "\(app) is at the \(edge).") }
        return NodeResult(text: before == goal ? "\(app) is already at the \(edge)." : "Went to the \(edge).")
    }

    /// Whether a skip landed on another track: a different track id read after it than before.
    static func skipped(before: PlayerScript.State?, after: PlayerScript.State?) -> Bool {
        guard let after, !after.trackID.isEmpty else { return false }
        return before.map { $0.trackID != after.trackID } ?? false
    }

    // MARK: live reads

    /// The app in front now.
    @MainActor static var front: App? { NSWorkspace.shared.frontmostApplication.map { App($0) } }

    /// Whether the app has an ordinary window showing on the current desktop.
    static func showsWindow(_ pid: Int32) -> Bool {
        let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[CFString: Any]] ?? []
        return windows.contains { window in
            guard window[kCGWindowOwnerPID] as? Int32 == pid, (window[kCGWindowLayer] as? Int) == 0,
                  (window[kCGWindowAlpha] as? Double ?? 1) > 0, let bounds = window[kCGWindowBounds] as? NSDictionary,
                  let frame = CGRect(dictionaryRepresentation: bounds) else { return false }
            return frame.width > 50 && frame.height > 50
        }
    }

    /// Reads `check` every 100 ms until it holds or `limit` passes; false once the task is cancelled.
    @MainActor static func settles(within limit: Duration = .milliseconds(1500), _ check: () -> Bool) async -> Bool {
        let deadline = ContinuousClock.now + limit
        while true {
            if check() { return true }
            guard ContinuousClock.now < deadline, !Task.isCancelled else { return false }
            do { try await Task.sleep(for: .milliseconds(100)) } catch { return false }
        }
    }

    /// The title of the app's focused (else main) window.
    static func windowTitle(_ pid: Int32) -> String? {
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, 0.25)
        for attribute in [kAXFocusedWindowAttribute, kAXMainWindowAttribute] {
            var window: CFTypeRef?
            guard AXUIElementCopyAttributeValue(app, attribute as CFString, &window) == .success, let window,
                  CFGetTypeID(window) == AXUIElementGetTypeID() else { continue }
            var title: CFTypeRef?
            if AXUIElementCopyAttributeValue(window as! AXUIElement, kAXTitleAttribute as CFString, &title) == .success,
               let text = title as? String, !text.isEmpty { return text }
        }
        return nil
    }
}
