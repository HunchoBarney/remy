import AppKit
import ApplicationServices
import CoreGraphics

/// Mission Control, which the Dock draws over every app. While it is open
/// the front app and its windows are still reported as in front, and a key
/// sent to an app's pid never reaches it, so every check here reads the
/// Dock's own accessibility tree: an `mc` group under the Dock app is
/// Mission Control on screen, and `mc.spaces.list` holds one button per
/// desktop or full-screen app, in Mission Control order. Opening goes
/// through Apple's Mission Control app; closing presses the current
/// desktop's own button, which leaves Mission Control where he already is.
/// (On macOS 26.2 pressing another desktop's button also only closes it, so
/// desktops switch with the arrows once it's closed: see Desktops.)
@MainActor
enum MissionControl {
    static var isOpen: Bool {
        guard let dock else { return false }
        return children(dock).contains { identifier($0) == "mc" }
    }

    /// Opens Mission Control and reports it from the Dock's tree.
    static func open() async -> NodeResult {
        if !isOpen {
            guard await launch() else { return .failed("Mission Control didn't open.") }
            guard await settle(open: true) else { return .failed("I asked macOS for Mission Control, but it didn't open.") }
        }
        let desktops = Desktops.layout().map { layout in (layout.spaces.filter(\.desktop).count, layout.spaces.filter(\.desktop).firstIndex { $0.id == layout.active }) }
        guard let (count, current) = desktops else { return NodeResult(text: "Mission Control is open.") }
        return NodeResult(text: "Mission Control is open, showing \(count) desktop\(count == 1 ? "" : "s") along the top" + (current.map { "; he's on desktop \($0 + 1)." } ?? "."))
    }

    /// Closes Mission Control and reports what is in front afterwards.
    static func closeReport() async -> NodeResult {
        guard isOpen else { return NodeResult(text: "Mission Control isn't open. \(front()) is in front.") }
        guard await close() else { return .failed("I tried to close Mission Control, but it's still open.") }
        return NodeResult(text: "Closed Mission Control. \(front()) is in front.")
    }

    /// Leaves Mission Control on the current desktop: the desktop's own
    /// button, then Escape, and only if both fail the Mission Control app,
    /// which toggles it. True once the Dock's tree shows it gone.
    static func close() async -> Bool {
        await close(isOpen: { isOpen }, settle: { await settle(open: false) }, attempts: [
            {
                guard let layout = Desktops.layout(), let index = layout.spaces.firstIndex(where: { $0.id == layout.active }),
                      let button = spaceButton(at: index, of: layout.spaces.count) else { return false }
                AXUIElementPerformAction(button, kAXPressAction as CFString)
                return true
            },
            { pressEscape(); return true },
            launch,
        ])
    }

    static func close(isOpen: () -> Bool, settle: @MainActor () async -> Bool,
                      attempts: [@MainActor () async -> Bool]) async -> Bool {
        for attempt in attempts {
            guard !Task.isCancelled else { return false }
            guard isOpen() else { return true }
            if await attempt(), await settle() { return true }
        }
        return !Task.isCancelled && !isOpen()
    }

    /// Mission Control's button for the space at `index` of the active
    /// display's `count` spaces, or nil when Mission Control is closed or
    /// shows another number of spaces.
    private static func spaceButton(at index: Int, of count: Int) -> AXUIElement? {
        guard let dock, let mc = children(dock).first(where: { identifier($0) == "mc" }) else { return nil }
        for display in children(mc) where identifier(display) == "mc.display" {
            guard let spaces = children(display).first(where: { identifier($0) == "mc.spaces" }),
                  let list = children(spaces).first(where: { identifier($0) == "mc.spaces.list" }) else { continue }
            let buttons = children(list).filter { string($0, kAXRoleAttribute) == kAXButtonRole }
            if buttons.count == count, buttons.indices.contains(index) { return buttons[index] }
        }
        return nil
    }

    /// Said after a screen action while Mission Control covers the screen.
    static let coveringNote = " Mission Control is still open over the whole screen, so he can't see this yet: close it with the window tool's close_mission_control."

    /// Waits up to 1.5 s for Mission Control to reach the state.
    static func settle(open: Bool) async -> Bool {
        for _ in 0..<15 {
            guard !Task.isCancelled else { return false }
            if isOpen == open { return true }
            do { try await Task.sleep(for: .milliseconds(100)) } catch { return false }
        }
        return isOpen == open
    }

    private static func front() -> String {
        NSWorkspace.shared.frontmostApplication?.localizedName ?? "Nothing"
    }

    /// Apple's Mission Control app, which shows or hides Mission Control.
    private static func launch() async -> Bool {
        guard !Task.isCancelled else { return false }
        let launcher = URL(fileURLWithPath: "/System/Applications/Mission Control.app")
        guard Bundle(url: launcher)?.bundleIdentifier == "com.apple.exposelauncher" else { return false }
        return (try? await NSWorkspace.shared.openApplication(at: launcher, configuration: NSWorkspace.OpenConfiguration())) != nil
    }

    /// Escape through the HID stream, which Mission Control reads while it
    /// is open; sent only after a read shows it open.
    private static func pressEscape() {
        let source = CGEventSource(stateID: .hidSystemState)
        for down in [true, false] {
            guard let event = CGEvent(keyboardEventSource: source, virtualKey: 53, keyDown: down) else { continue }
            HandsFreeTouchOrigin.stamp(event)
            event.post(tap: .cghidEventTap)
        }
    }

    private static var dock: AXUIElement? {
        guard AXIsProcessTrusted(),
              let app = NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.dock").first else { return nil }
        let element = AXUIElementCreateApplication(app.processIdentifier)
        AXUIElementSetMessagingTimeout(element, 0.25)
        return element
    }

    private static func children(_ element: AXUIElement) -> [AXUIElement] {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, kAXChildrenAttribute as CFString, &value) == .success else { return [] }
        return value as? [AXUIElement] ?? []
    }

    private static func string(_ element: AXUIElement, _ key: String) -> String? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, key as CFString, &value) == .success else { return nil }
        return value as? String
    }

    private static func identifier(_ element: AXUIElement) -> String? { string(element, kAXIdentifierAttribute) }
}
