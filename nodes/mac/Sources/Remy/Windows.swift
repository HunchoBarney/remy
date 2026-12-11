import AppKit
import ApplicationServices

/// Window control through accessibility: halves, fill, centre, move, resize,
/// another display, full screen, minimize, close, and hide, quit or show the
/// app. Setting a window's frame by accessibility doesn't front it, so this
/// works on a window behind his. Each action reads the frame back.
@MainActor
enum Windows {
    struct MinimizedWindow {
        let element: AXUIElement
        let app: String

        @MainActor func restore() -> NodeResult {
            var minimized: CFTypeRef?
            guard AXUIElementCopyAttributeValue(element, kAXMinimizedAttribute as CFString, &minimized) == .success,
                  let wasMinimized = minimized as? Bool else { return .failed("I can't find the window I just minimized.") }
            if !wasMinimized { return NodeResult(text: "\(app)'s window is already restored.") }
            guard AXUIElementSetAttributeValue(element, kAXMinimizedAttribute as CFString, false as CFBoolean) == .success,
                  AXUIElementCopyAttributeValue(element, kAXMinimizedAttribute as CFString, &minimized) == .success,
                  (minimized as? Bool) == false else { return .failed("I couldn't confirm that \(app)'s window was restored.") }
            let note = MissionControl.isOpen ? MissionControl.coveringNote : ""
            return NodeResult(text: "Restored \(app)." + note)
        }
    }

    /// `live` is false once the request was stopped or ended: nothing more is pressed or hidden after that.
    static func run(_ args: [String: JSONValue], onMinimized: ((MinimizedWindow) -> Void)? = nil, live: () -> Bool = { true },
                    confirm: (String, LocalConsent.Tier) -> NodeResult?) async -> NodeResult {
        let action = (args["action"]?.string ?? "").lowercased()
        if action == "quit_app" { return await quit(args["app"]?.string, confirm: confirm) }
        let app: NSRunningApplication
        switch application(named: args["app"]?.string) {
        case .success(let found): app = found
        case .failure(let error): return .failed(error.message)
        }
        let name = app.localizedName ?? "The app"
        switch action {
        case "hide_app":
            guard app.hide() else { return .failed("\(name) didn't hide.") }
            guard await DoneCheck.settles({ app.isHidden }) else { return .unsure("I asked \(name) to hide, but it still shows, so I can't confirm it did.") }
            return NodeResult(text: "Hid \(name).")
        case "show_app":
            if app.isHidden { app.unhide() }
            guard app.activate() else { return .failed("\(name) didn't come forward.") }
            guard await DoneCheck.settles({ DoneCheck.front?.pid == app.processIdentifier }) else {
                return .unsure("I asked \(name) to come forward, but \(DoneCheck.front?.name ?? "another app") is still in front, so I can't confirm it did.")
            }
            let showing = await DoneCheck.settles(within: .milliseconds(700), { DoneCheck.showsWindow(app.processIdentifier) })
            return NodeResult(text: showing ? "\(name) is in front." : "\(name) is in front, but it has no window showing.")
        default: break
        }
        if action == "minimize" {
            let element = AXUIElementCreateApplication(app.processIdentifier)
            let usable = { (window: AXUIElement) in
                (value(window, kAXMinimizedAttribute) as? Bool) != true && frame(of: window).map { $0.width > 1 && $0.height > 1 } != false
            }
            let front = [kAXFocusedWindowAttribute, kAXMainWindowAttribute].compactMap { value(element, $0) }
                .filter { CFGetTypeID($0) == AXUIElementGetTypeID() }.map { $0 as! AXUIElement }
            let standard = (value(element, kAXWindowsAttribute) as? [AXUIElement] ?? [])
                .filter { (value($0, kAXSubroleAttribute) as? String) == kAXStandardWindowSubrole }
            var tried: [AXUIElement] = []
            for window in front + standard where usable(window) && !tried.contains(where: { CFEqual($0, window) }) {
                tried.append(window)
                switch await minimize(window, live: live) {
                case .done:
                    onMinimized?(MinimizedWindow(element: window, app: name))
                    return NodeResult(text: "Minimized \(name).")
                case .unverified(let accepted):
                    if accepted { onMinimized?(MinimizedWindow(element: window, app: name)) }
                    return NodeResult(ok: false, error: "I asked \(name) to minimize, but couldn't confirm it did, so I left it at that.", unsure: true,
                                      legacyDone: accepted ? "Minimized \(name)." : nil)
                case .refused: continue
                }
            }
            guard live(), !Task.isCancelled else { return .failed("This request was stopped.") }
            guard app.hide() else { return .failed("\(name) has no window I could minimize, and \(name) didn't hide.") }
            return NodeResult(text: "\(name)'s window wouldn't minimize, so I hid \(name). Say “show \(name)” to bring it back.")
        }
        guard let window = action == "close" ? frontWindow(of: app) : window(of: app, minimized: action == "restore"), let frame = frame(of: window) else {
            return .failed("\(name) has no window to move.")
        }
        let screens = displays()
        guard let here = display(containing: frame, in: screens) else {
            return .failed("I can't read this Mac's displays.")
        }
        switch action {
        case "left", "right", "top", "bottom", "fill", "maximize", "center", "centre":
            let target: CGRect
            switch action {
            case "left": target = CGRect(x: here.minX, y: here.minY, width: here.width / 2, height: here.height)
            case "right": target = CGRect(x: here.midX, y: here.minY, width: here.width / 2, height: here.height)
            case "top": target = CGRect(x: here.minX, y: here.minY, width: here.width, height: here.height / 2)
            case "bottom": target = CGRect(x: here.minX, y: here.midY, width: here.width, height: here.height / 2)
            case "fill", "maximize": target = here
            default:
                let size = CGSize(width: min(frame.width, here.width), height: min(frame.height, here.height))
                target = CGRect(x: here.midX - size.width / 2, y: here.midY - size.height / 2, width: size.width, height: size.height)
            }
            return place(window, at: target, name: name, what: action == "fill" || action == "maximize" ? "filled the screen" : "moved to the \(action)")
        case "move", "resize":
            let width = args["width"]?.double ?? Double(frame.width), height = args["height"]?.double ?? Double(frame.height)
            let x = args["x"]?.double.map { Double(here.minX) + $0 } ?? Double(frame.minX)
            let y = args["y"]?.double.map { Double(here.minY) + $0 } ?? Double(frame.minY)
            return place(window, at: CGRect(x: x, y: y, width: width, height: height), name: name, what: action == "move" ? "moved" : "resized")
        case "display":
            guard screens.count > 1 else { return .failed("This Mac has one display.") }
            let current = screens.firstIndex(of: here) ?? 0
            let to = args["display"]?.string ?? args["display"]?.double.map { String(Int($0)) } ?? "next"
            let index = to == "next" ? (current + 1) % screens.count : (Int(to) ?? 0) - 1
            guard screens.indices.contains(index) else { return .failed("There's no display \(to); this Mac has \(screens.count).") }
            let there = screens[index]
            let target = CGRect(x: there.minX + (frame.minX - here.minX) / here.width * there.width,
                                y: there.minY + (frame.minY - here.minY) / here.height * there.height,
                                width: min(frame.width / here.width * there.width, there.width),
                                height: min(frame.height / here.height * there.height, there.height))
            return place(window, at: target, name: name, what: "moved to display \(index + 1)")
        case "full_screen", "exit_full_screen":
            let on = action == "full_screen"
            guard AXUIElementSetAttributeValue(window, "AXFullScreen" as CFString, on as CFBoolean) == .success else {
                return .failed("\(name) can't go \(on ? "full screen" : "out of full screen").")
            }
            guard await DoneCheck.settles(within: .seconds(2), { value(window, "AXFullScreen") as? Bool == on }) else {
                return .unsure("I asked \(name) to \(on ? "go full screen" : "leave full screen"), but its window doesn't read that way, so I can't confirm it did.")
            }
            return NodeResult(text: on ? "\(name) is full screen." : "\(name) left full screen.")
        case "restore":
            guard AXUIElementSetAttributeValue(window, kAXMinimizedAttribute as CFString, false as CFBoolean) == .success else {
                return .failed("\(name)'s window didn't restore.")
            }
            guard await DoneCheck.settles({ value(window, kAXMinimizedAttribute) as? Bool == false }) else {
                return .unsure("I asked \(name)'s window to restore, but it still reads as minimized, so I can't confirm it did.")
            }
            return NodeResult(text: "Restored \(name).")
        case "close":
            var button: CFTypeRef?
            guard AXUIElementCopyAttributeValue(window, kAXCloseButtonAttribute as CFString, &button) == .success, let button,
                  AXUIElementPerformAction(button as! AXUIElement, kAXPressAction as CFString) == .success else {
                return .failed("\(name)'s window has no close button I can press.")
            }
            guard await DoneCheck.settles({ closed(window, of: app) }) else {
                return .unsure("I pressed \(name)'s close button, but the window is still open (it may be asking to save), so I can't confirm it closed.")
            }
            return NodeResult(text: "Closed \(name)'s window.")
        default:
            return .failed("Unknown window action \(action).")
        }
    }

    static func sideBySide(left: String?, right: String?, claim: (Int32) throws -> Void) throws -> NodeResult {
        guard let left, !left.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              let right, !right.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return .failed("Name the two apps to place side by side.")
        }
        let leftApp: NSRunningApplication
        let rightApp: NSRunningApplication
        switch application(named: left) {
        case .success(let app): leftApp = app
        case .failure(let error): return .failed(error.message)
        }
        switch application(named: right) {
        case .success(let app): rightApp = app
        case .failure(let error): return .failed(error.message)
        }
        guard leftApp.processIdentifier != rightApp.processIdentifier else { return .failed("Choose two different apps.") }
        let leftName = leftApp.localizedName ?? left
        let rightName = rightApp.localizedName ?? right
        try claim(leftApp.processIdentifier)
        try claim(rightApp.processIdentifier)
        guard let leftWindow = window(of: leftApp), let leftFrame = frame(of: leftWindow) else {
            return .failed("\(leftName) has no window to move.")
        }
        guard let rightWindow = window(of: rightApp), frame(of: rightWindow) != nil else {
            return .failed("\(rightName) has no window to move.")
        }
        guard let area = display(containing: leftFrame, in: displays()) else { return .failed("I can't read this Mac's displays.") }
        let (leftHalf, rightHalf) = area.divided(atDistance: area.width / 2, from: .minXEdge)
        let first = place(leftWindow, at: leftHalf, name: leftName, what: "moved to the left")
        guard first.ok else { return first }
        let second = place(rightWindow, at: rightHalf, name: rightName, what: "moved to the right")
        guard second.ok else { return .failed("\(leftName) moved to the left. \(second.error ?? "\(rightName) didn't move.")") }
        return NodeResult(text: "\(leftName) and \(rightName) are side by side.")
    }

    static func waitForWindow(_ app: NSRunningApplication) async throws {
        for _ in 0..<10 {
            try Task.checkCancellation()
            if app.isTerminated { return }
            if let ready = window(of: app), frame(of: ready) != nil { return }
            try await Task.sleep(for: .milliseconds(100))
        }
        try Task.checkCancellation()
    }

    private static func display(containing frame: CGRect, in screens: [CGRect]) -> CGRect? {
        screens.first { $0.contains(CGPoint(x: frame.midX, y: frame.midY)) } ?? screens.first
    }

    /// Quits only the app with exactly that name, else the front app. A near
    /// name is answered with the candidates so the brain asks which one.
    /// Asks first, for a tap, only when quitting would throw away unsaved changes (owner, KAR-353: app control needs no approval).
    private static func quit(_ name: String?, confirm: (String, LocalConsent.Tier) -> NodeResult?) async -> NodeResult {
        let me = ProcessInfo.processInfo.processIdentifier
        let apps = NSWorkspace.shared.runningApplications.filter { $0.activationPolicy == .regular && $0.processIdentifier != me }
        let app: NSRunningApplication
        if let name = name?.trimmingCharacters(in: .whitespaces), !name.isEmpty {
            let exact = apps.filter { $0.localizedName?.compare(name, options: .caseInsensitive) == .orderedSame }
            if exact.count > 1 { return .failed("\(exact.count) open apps are called \(name). Ask him which one to quit.") }
            guard let match = exact.first else {
                let near = apps.compactMap(\.localizedName).filter { $0.localizedCaseInsensitiveContains(name) || name.localizedCaseInsensitiveContains($0) }
                return .failed(near.isEmpty ? "No open app is called \(name)." : "No open app is called exactly \(name). Ask him if he means \(near.joined(separator: " or ")).")
            }
            app = match
        } else {
            guard let front = NSWorkspace.shared.frontmostApplication, front.processIdentifier != me else { return .failed("No app is in front.") }
            app = front
        }
        let label = app.localizedName ?? "The app"
        if hasUnsavedChanges(app), let stop = confirm("\(label) has unsaved changes. Quit it anyway?", .tap) { return stop }
        guard app.terminate() else { return .failed("\(label) didn't quit.") }
        guard await DoneCheck.settles(within: .seconds(3), { app.isTerminated }) else {
            return .unsure("I asked \(label) to quit, but it's still open (it may be asking to save), so I can't confirm it quit.")
        }
        return NodeResult(text: "Quit \(label).")
    }

    /// Whether any of the app's windows shows a document with unsaved edits.
    private static func hasUnsavedChanges(_ app: NSRunningApplication) -> Bool {
        var windows: CFTypeRef?
        guard AXUIElementCopyAttributeValue(AXUIElementCreateApplication(app.processIdentifier), kAXWindowsAttribute as CFString, &windows) == .success,
              let list = windows as? [AXUIElement] else { return false }
        return list.contains { window in
            var edited: CFTypeRef?
            return AXUIElementCopyAttributeValue(window, kAXEditedAttribute as CFString, &edited) == .success && (edited as? Bool) == true
        }
    }

    /// The app by name (see AppNames), else the front app that isn't Remy.
    static func application(named name: String?) -> Result<NSRunningApplication, VoiceError> {
        guard let asked = name, !asked.isEmpty else {
            guard let front = NSWorkspace.shared.frontmostApplication, front.processIdentifier != ProcessInfo.processInfo.processIdentifier else {
                return .failure(VoiceError("No app is in front."))
            }
            return .success(front)
        }
        let apps = AppNames.running
        switch AppNames.match(asked, among: apps.compactMap(\.localizedName), besides: AppNames.installed) {
        case .one(let found): return .success(apps.first { $0.localizedName == found }!)
        case .ask(let names): return .failure(VoiceError("No open app is called exactly \(asked). Ask him if he means \(names.joined(separator: " or "))."))
        case .none: return .failure(VoiceError("\(asked) isn't open. Open apps: \(apps.compactMap(\.localizedName).joined(separator: ", "))."))
        }
    }

    /// The window an action means, as on main: the focused one, else the main one, else the first listed, whatever its
    /// kind (a floating panel moves, not the document behind it). Each must be (with `minimized`) or not be minimized,
    /// and have a size: Electron apps (Capy, Slack) report no focused window while they're behind, and can list a hidden
    /// or zero-size helper window first.
    private static func window(of app: NSRunningApplication, minimized: Bool = false) -> AXUIElement? {
        let element = AXUIElementCreateApplication(app.processIdentifier)
        let usable = { (window: AXUIElement) in
            (value(window, kAXMinimizedAttribute) as? Bool ?? false) == minimized
                && (minimized || frame(of: window).map { $0.width > 1 && $0.height > 1 } == true)
        }
        for attribute in [kAXFocusedWindowAttribute, kAXMainWindowAttribute] {
            if let found = value(element, attribute), CFGetTypeID(found) == AXUIElementGetTypeID(), usable(found as! AXUIElement) { return (found as! AXUIElement) }
        }
        let windows = value(element, kAXWindowsAttribute) as? [AXUIElement] ?? []
        return windows.first(where: usable) ?? (minimized ? nil : windows.first { (value($0, kAXMinimizedAttribute) as? Bool) != true })
    }

    /// Whether a window is gone after Close: it no longer answers, or isn't among its app's windows.
    private static func closed(_ window: AXUIElement, of app: NSRunningApplication) -> Bool {
        var role: CFTypeRef?
        if app.isTerminated || AXUIElementCopyAttributeValue(window, kAXRoleAttribute as CFString, &role) == .invalidUIElement { return true }
        var list: CFTypeRef?
        guard AXUIElementCopyAttributeValue(AXUIElementCreateApplication(app.processIdentifier), kAXWindowsAttribute as CFString, &list) == .success,
              let windows = list as? [AXUIElement] else { return false }
        return !windows.contains { CFEqual($0, window) }
    }

    /// The window Close means, as on main: the focused one whatever its kind (a floating panel he's in closes, not the
    /// document behind it), else the main one, else the first.
    private static func frontWindow(of app: NSRunningApplication) -> AXUIElement? {
        let element = AXUIElementCreateApplication(app.processIdentifier)
        for attribute in [kAXFocusedWindowAttribute, kAXMainWindowAttribute] {
            if let found = value(element, attribute), CFGetTypeID(found) == AXUIElementGetTypeID() { return (found as! AXUIElement) }
        }
        return (value(element, kAXWindowsAttribute) as? [AXUIElement])?.first
    }

    private static func value(_ element: AXUIElement, _ attribute: String) -> CFTypeRef? {
        var value: CFTypeRef?
        return AXUIElementCopyAttributeValue(element, attribute as CFString, &value) == .success ? value : nil
    }

    /// `accepted`: the window took the AXMinimized write itself, which main reported as done.
    enum Minimizing { case done, refused, unverified(accepted: Bool) }

    /// Minimizes by AXMinimized, reading it back for up to `settle`, since Electron apps take it a beat after they
    /// accept it. Only a write the window refused outright moves on to its minimize button, and only a press it refused
    /// outright moves on to hiding the app. A write it accepted, or one whose status can't say (a messaging error or
    /// timeout may still have landed), is never tried again (KAR-353).
    private static func minimize(_ window: AXUIElement, live: () -> Bool) async -> Minimizing {
        guard live(), !Task.isCancelled else { return .refused }
        let set = AXUIElementSetAttributeValue(window, kAXMinimizedAttribute as CFString, kCFBooleanTrue)
        if await minimized(window) { return .done }
        guard refused(set) else { return .unverified(accepted: set == .success) }
        guard live(), !Task.isCancelled, let button = value(window, kAXMinimizeButtonAttribute), CFGetTypeID(button) == AXUIElementGetTypeID() else { return .refused }
        let pressed = AXUIElementPerformAction(button as! AXUIElement, kAXPressAction as CFString)
        if await minimized(window) { return .done }
        return refused(pressed) ? .refused : .unverified(accepted: false)
    }

    /// An accessibility status that means the write didn't happen: anything else, success included, may have landed.
    nonisolated static func refused(_ status: AXError) -> Bool {
        [.attributeUnsupported, .actionUnsupported, .notImplemented, .illegalArgument].contains(status)
    }

    private static func minimized(_ window: AXUIElement) async -> Bool {
        let deadline = ContinuousClock.now + settle
        repeat {
            if value(window, kAXMinimizedAttribute) as? Bool == true { return true }
            try? await Task.sleep(for: .milliseconds(50))
        } while ContinuousClock.now < deadline
        return false
    }

    private static let settle: Duration = .milliseconds(1200)

    /// Each display's usable area (no menu bar or Dock) in accessibility
    /// coordinates, top-left origin: the main display first, then left to right.
    static func displays() -> [CGRect] {
        guard let primary = NSScreen.screens.first?.frame else { return [] }
        let areas = NSScreen.screens.map { screen in
            CGRect(x: screen.visibleFrame.minX, y: primary.maxY - screen.visibleFrame.maxY,
                   width: screen.visibleFrame.width, height: screen.visibleFrame.height)
        }
        return [areas[0]] + areas.dropFirst().sorted { $0.minX < $1.minX }
    }

    private static func frame(of window: AXUIElement) -> CGRect? { Panes.frame(of: window) }

    /// Size, position, then size again, since a window may refuse a size
    /// that doesn't fit where it still is; then reads the frame back.
    private static func place(_ window: AXUIElement, at target: CGRect, name: String, what: String) -> NodeResult {
        var size = target.size, origin = target.origin
        let sizeValue = AXValueCreate(.cgSize, &size)!, originValue = AXValueCreate(.cgPoint, &origin)!
        AXUIElementSetAttributeValue(window, kAXSizeAttribute as CFString, sizeValue)
        AXUIElementSetAttributeValue(window, kAXPositionAttribute as CFString, originValue)
        AXUIElementSetAttributeValue(window, kAXSizeAttribute as CFString, sizeValue)
        guard let now = frame(of: window) else { return .failed("\(name)'s window didn't answer.") }
        let close = abs(now.minX - target.minX) < 40 && abs(now.minY - target.minY) < 40
            && abs(now.width - target.width) < 40 && abs(now.height - target.height) < 40
        let text = "\(name) \(what): \(Int(now.width))×\(Int(now.height)) at \(Int(now.minX)),\(Int(now.minY))."
        return close ? NodeResult(text: text) : .failed("\(name) didn't fully move; it's \(Int(now.width))×\(Int(now.height)) at \(Int(now.minX)),\(Int(now.minY)).")
    }
}
