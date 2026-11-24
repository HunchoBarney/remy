import AppKit
import ApplicationServices

/// Window control through accessibility: halves, fill, centre, move, resize,
/// another display, full screen, minimize, close, and hide, quit or show the
/// app. Setting a window's frame by accessibility doesn't front it, so this
/// works on a window behind his. Each action reads the frame back.
@MainActor
enum Windows {
    static func run(_ args: [String: JSONValue], confirm: (String) -> NodeResult?) -> NodeResult {
        let action = (args["action"]?.string ?? "").lowercased()
        if action == "quit_app" { return quit(args["app"]?.string, confirm: confirm) }
        guard let app = application(named: args["app"]?.string) else {
            let open = NSWorkspace.shared.runningApplications.filter { $0.activationPolicy == .regular }.compactMap(\.localizedName)
            return .failed(args["app"]?.string.map { "\($0) isn't open. Open apps: \(open.joined(separator: ", "))." } ?? "No app is in front.")
        }
        let name = app.localizedName ?? "The app"
        switch action {
        case "hide_app": return app.hide() ? NodeResult(text: "Hid \(name).") : .failed("\(name) didn't hide.")
        case "show_app": return app.activate() ? NodeResult(text: "\(name) is in front.") : .failed("\(name) didn't come forward.")
        default: break
        }
        guard let window = window(of: app), let frame = frame(of: window) else { return .failed("\(name) has no window to move.") }
        let screens = displays()
        guard let here = screens.first(where: { $0.contains(CGPoint(x: frame.midX, y: frame.midY)) }) ?? screens.first else {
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
            return NodeResult(text: on ? "\(name) is full screen." : "\(name) left full screen.")
        case "minimize", "restore":
            let on = action == "minimize"
            guard AXUIElementSetAttributeValue(window, kAXMinimizedAttribute as CFString, on as CFBoolean) == .success else {
                return .failed("\(name)'s window didn't \(action).")
            }
            return NodeResult(text: on ? "Minimized \(name)." : "Restored \(name).")
        case "close":
            var button: CFTypeRef?
            guard AXUIElementCopyAttributeValue(window, kAXCloseButtonAttribute as CFString, &button) == .success, let button,
                  AXUIElementPerformAction(button as! AXUIElement, kAXPressAction as CFString) == .success else {
                return .failed("\(name)'s window has no close button I can press.")
            }
            return NodeResult(text: "Closed \(name)'s window.")
        default:
            return .failed("Unknown window action \(action).")
        }
    }

    /// Apps he keeps open all day: quitting one asks first.
    private static let alwaysOpen: Set<String> = ["messages", "mail", "aside"]

    /// Quits only the app with exactly that name, else the front app. A near
    /// name is answered with the candidates so the brain asks which one.
    /// Asks first when the app has unsaved changes or is one he keeps open.
    private static func quit(_ name: String?, confirm: (String) -> NodeResult?) -> NodeResult {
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
        if hasUnsavedChanges(app) {
            if let stop = confirm("\(label) has unsaved changes. Quit it anyway?") { return stop }
        } else if alwaysOpen.contains(label.lowercased()), let stop = confirm("Quit \(label)?") {
            return stop
        }
        return app.terminate() ? NodeResult(text: "Asked \(label) to quit.") : .failed("\(label) didn't quit.")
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

    /// The app by name, else the front app that isn't Remy. A name as speech
    /// spells it ("Cappie", "Cappy AI") also finds the one app it sounds like,
    /// but only the whole name: "Codex" never reaches Code, nor "Arcade" Arc.
    private static func application(named name: String?) -> NSRunningApplication? {
        let apps = NSWorkspace.shared.runningApplications.filter { $0.activationPolicy == .regular }
        guard let wanted = name?.lowercased(), !wanted.isEmpty else {
            let front = NSWorkspace.shared.frontmostApplication
            return front?.processIdentifier == ProcessInfo.processInfo.processIdentifier ? nil : front
        }
        if let app = apps.first(where: { $0.localizedName?.lowercased() == wanted }) ?? apps.first(where: { $0.localizedName?.lowercased().contains(wanted) == true }) {
            return app
        }
        let heard = spoken(wanted)
        let alike = apps.filter { app in
            let key = spoken(app.localizedName ?? "")
            return key.count >= 3 && key == heard
        }
        return alike.count == 1 ? alike.first : nil
    }

    /// Letters and digits only, without a trailing "app" or "AI" word, each
    /// doubled letter once, and a final "ie" or "ey" as "y", so the ways
    /// speech spells a name agree.
    private static func spoken(_ name: String) -> String {
        var words = name.lowercased().split { !$0.isLetter && !$0.isNumber }
        while words.count > 1, let last = words.last, ["app", "ai"].contains(last) { words.removeLast() }
        let single = words.joined().reduce(into: "") { if $0.last != $1 { $0.append($1) } }
        return ["ie", "ey"].contains(where: single.hasSuffix) ? single.dropLast(2) + "y" : single
    }

    private static func window(of app: NSRunningApplication) -> AXUIElement? {
        let element = AXUIElementCreateApplication(app.processIdentifier)
        for attribute in [kAXFocusedWindowAttribute, kAXMainWindowAttribute] {
            var value: CFTypeRef?
            if AXUIElementCopyAttributeValue(element, attribute as CFString, &value) == .success, let value { return (value as! AXUIElement) }
        }
        var windows: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, kAXWindowsAttribute as CFString, &windows) == .success else { return nil }
        return (windows as? [AXUIElement])?.first
    }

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
