import ApplicationServices
import CoreGraphics
import Foundation

/// Mac desktops (Spaces). Mission Control only takes its shortcuts from the
/// HID event stream, never from an app-targeted key, so a switch posts
/// Control-arrow ("Move left/right a space", on by default) there: a key
/// press, never the pointer. Those arrows do nothing while Mission Control
/// is open, so then the switch presses its desktop button instead. The
/// layout is read from SkyLight, read only.
/// Moving a window to another desktop has no API short of disabling SIP or
/// dragging it with the real pointer, so Remy doesn't offer it.
enum Desktops {
    private typealias Connection = @convention(c) () -> Int32
    private typealias CopySpaces = @convention(c) (Int32) -> Unmanaged<CFArray>?
    private typealias ActiveSpace = @convention(c) (Int32) -> UInt64

    private static let symbols: (Connection, CopySpaces, ActiveSpace)? = {
        guard let handle = dlopen("/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics", RTLD_NOW),
              let connection = dlsym(handle, "CGSMainConnectionID"), let copy = dlsym(handle, "CGSCopyManagedDisplaySpaces"),
              let active = dlsym(handle, "CGSGetActiveSpace") else { return nil }
        return (unsafeBitCast(connection, to: Connection.self), unsafeBitCast(copy, to: CopySpaces.self), unsafeBitCast(active, to: ActiveSpace.self))
    }()

    /// The spaces of the display showing the active one, in Mission Control
    /// order, each marked whether it is a desktop (not a full-screen app).
    static func layout() -> (spaces: [(id: UInt64, desktop: Bool)], active: UInt64)? {
        guard let (connection, copy, active) = symbols else { return nil }
        let id = connection()
        let current = active(id)
        for display in (copy(id)?.takeRetainedValue() as? [[String: Any]]) ?? [] {
            let spaces = ((display["Spaces"] as? [[String: Any]]) ?? []).compactMap { space -> (id: UInt64, desktop: Bool)? in
                guard let spaceID = (space["ManagedSpaceID"] as? NSNumber)?.uint64Value else { return nil }
                return (spaceID, (space["type"] as? NSNumber)?.intValue == 0)
            }
            if spaces.contains(where: { $0.id == current }) { return (spaces, current) }
        }
        return nil
    }

    /// Goes to "next", "previous" or desktop `n` (1-based), and reports where it
    /// landed. With Mission Control open, or when the arrows don't arrive,
    /// it presses Mission Control's own button for that desktop.
    @MainActor
    static func go(to: String) async -> NodeResult {
        guard let (spaces, active) = layout(), let from = spaces.firstIndex(where: { $0.id == active }) else {
            return .failed("I can't read this Mac's desktops.")
        }
        let desktops = spaces.indices.filter { spaces[$0].desktop }
        let target: Int
        switch to.lowercased() {
        case "next", "right": target = from + 1
        case "previous", "prev", "left", "back": target = from - 1
        default:
            guard let number = Int(to), number >= 1, number <= desktops.count else {
                return .failed("This Mac has \(desktops.count) desktops.")
            }
            target = desktops[number - 1]
        }
        guard spaces.indices.contains(target) else { return .failed("There's no desktop \(target > from ? "after" : "before") this one.") }
        let wanted = spaces[target].id
        let number = (desktops.firstIndex(of: target) ?? 0) + 1
        let landed = spaces[target].desktop ? "On desktop \(number) of \(desktops.count)." : "On the full-screen app's space."
        if target == from {
            guard MissionControl.isOpen else { return NodeResult(text: "Already on that desktop.") }
            return await MissionControl.close() ? NodeResult(text: "Closed Mission Control. " + landed) : .failed("I'm on that desktop, but Mission Control is still open.")
        }
        if !MissionControl.isOpen {
            for _ in 0..<abs(target - from) {
                press(target > from ? 124 : 123)
                try? await Task.sleep(for: .milliseconds(120))
            }
            if await arrived(at: wanted) { return NodeResult(text: landed) }
            if !MissionControl.isOpen { _ = await MissionControl.open() }
        }
        guard let button = MissionControl.spaceButton(at: target, of: spaces.count) else {
            return .failed("I couldn't switch desktops" + (MissionControl.isOpen ? ", and Mission Control is still open." : "."))
        }
        AXUIElementPerformAction(button, kAXPressAction as CFString)
        guard await arrived(at: wanted), await MissionControl.settle(open: false) else {
            return .failed("I pressed desktop \(number) in Mission Control, but the Mac didn't switch" + (MissionControl.isOpen ? " and Mission Control is still open." : "."))
        }
        return NodeResult(text: landed)
    }

    private static func arrived(at space: UInt64) async -> Bool {
        for _ in 0..<20 {
            if layout()?.active == space { return true }
            try? await Task.sleep(for: .milliseconds(100))
        }
        return layout()?.active == space
    }

    private static func press(_ key: CGKeyCode) {
        let source = CGEventSource(stateID: .hidSystemState)
        for down in [true, false] {
            guard let event = CGEvent(keyboardEventSource: source, virtualKey: key, keyDown: down) else { continue }
            event.flags = [.maskControl, .maskSecondaryFn, .maskNumericPad]
            event.post(tap: .cghidEventTap)
        }
    }
}
