import AppKit
import ApplicationServices
import CoreBluetooth
import Foundation

/// Bluetooth, Night Shift and Focus with no setup, each read back after it
/// changes. The brain reaches them through JARA-83's system tool. Bluetooth
/// and Night Shift use the system's own frameworks (the calls blueutil and
/// nightlight make); Focus has no API, so its mode is pressed in Control
/// Center through accessibility, which shows Control Center for a moment.
@MainActor
enum SystemToggles {
    static let names: Set<String> = ["set_bluetooth", "set_night_shift", "set_focus"]

    static func run(_ tool: String, _ args: [String: JSONValue], confirm: (String) -> NodeResult?) async -> NodeResult {
        let on = args["on"]?.bool ?? true
        switch tool {
        case "set_bluetooth": return await bluetooth(on, confirm: confirm)
        case "set_night_shift": return nightShift(on)
        default: return await focus(on, mode: args["mode"]?.string)
        }
    }

    // MARK: Bluetooth

    private typealias GetPower = @convention(c) () -> Int32
    private typealias SetPower = @convention(c) (Int32) -> Void

    private static func bluetooth(_ on: Bool, confirm: (String) -> NodeResult?) async -> NodeResult {
        switch CBManager.authorization {
        case .allowedAlways, .notDetermined: break
        default: return .failed("Remy isn't allowed to use Bluetooth. Turn it on for Remy in System Settings → Privacy & Security → Bluetooth.")
        }
        guard let framework = dlopen("/System/Library/Frameworks/IOBluetooth.framework/IOBluetooth", RTLD_LAZY),
              let getter = dlsym(framework, "IOBluetoothPreferenceGetControllerPowerState"),
              let setter = dlsym(framework, "IOBluetoothPreferenceSetControllerPowerState") else {
            return .failed("This Mac's Bluetooth can't be switched from Remy.")
        }
        let get = unsafeBitCast(getter, to: GetPower.self), set = unsafeBitCast(setter, to: SetPower.self)
        if (get() != 0) == on { return NodeResult(text: "Bluetooth is already \(on ? "on" : "off").") }
        if !on, let stop = confirm("Turning Bluetooth off can cut your keyboard, mouse or AirPods. Turn it off?") { return stop }
        set(on ? 1 : 0)
        for _ in 0..<30 {
            try? await Task.sleep(for: .milliseconds(100))
            if (get() != 0) == on { return NodeResult(text: "Bluetooth is \(on ? "on" : "off").") }
        }
        return .failed("Bluetooth is still \(on ? "off" : "on").")
    }

    // MARK: Night Shift

    private typealias SetEnabled = @convention(c) (AnyObject, Selector, Bool) -> Bool
    private typealias GetStatus = @convention(c) (AnyObject, Selector, UnsafeMutableRawPointer) -> Bool

    /// CoreBrightness's CBBlueLightClient, as nightlight (MIT) drives it. Its
    /// status struct starts with two BOOLs: active, then enabled.
    private static func nightShift(_ on: Bool) -> NodeResult {
        guard dlopen("/System/Library/PrivateFrameworks/CoreBrightness.framework/CoreBrightness", RTLD_LAZY) != nil,
              let type = NSClassFromString("CBBlueLightClient") as? NSObject.Type else {
            return .failed("This Mac has no Night Shift.")
        }
        let client = type.init()
        let setSelector = NSSelectorFromString("setEnabled:"), getSelector = NSSelectorFromString("getBlueLightStatus:")
        guard client.responds(to: setSelector), client.responds(to: getSelector) else { return .failed("Night Shift can't be switched from Remy.") }
        let set = unsafeBitCast(client.method(for: setSelector), to: SetEnabled.self)
        let get = unsafeBitCast(client.method(for: getSelector), to: GetStatus.self)
        let enabled = { () -> Bool? in
            var status = [UInt8](repeating: 0, count: 128)
            let read = status.withUnsafeMutableBytes { bytes in
                guard let address = bytes.baseAddress else { return false }
                return get(client, getSelector, address)
            }
            return read ? status[1] != 0 : nil
        }
        guard enabled() != nil else { return .failed("Night Shift isn't available on this display.") }
        _ = set(client, setSelector, on)
        guard enabled() == on else { return .failed("Night Shift is still \(on ? "off" : "on").") }
        return NodeResult(text: "Night Shift is \(on ? "on" : "off").")
    }

    // MARK: Focus

    /// Focus through Control Center: open it from its menu bar item, show the
    /// Focus module's details, press the mode (Do Not Disturb unless one is
    /// named) or, to turn Focus off, every mode that's on, read the toggles
    /// back, and close Control Center again.
    private static func focus(_ on: Bool, mode: String?) async -> NodeResult {
        guard let center = NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.controlcenter").first else {
            return .failed("Control Center isn't running.")
        }
        let app = AXUIElementCreateApplication(center.processIdentifier)
        guard let item = elements(attribute(app, "AXExtrasMenuBar"), kAXChildrenAttribute)
            .first(where: { string($0, kAXIdentifierAttribute) == "com.apple.menuextra.controlcenter" }) else {
            return .failed("I can't find Control Center in the menu bar.")
        }
        let find = { (id: (String) -> Bool) in
            elements(app, kAXWindowsAttribute).compactMap { first(in: $0) { id(string($0, kAXIdentifierAttribute) ?? "") } }.first
        }
        AXUIElementPerformAction(item, kAXPressAction as CFString)
        defer {
            if let shown = find({ $0 == "focus-modes-header" }), let hide = actions(shown).first(where: { $0.contains("hide details") }) {
                AXUIElementPerformAction(shown, hide as CFString)
            }
            if !elements(app, kAXWindowsAttribute).isEmpty { AXUIElementPerformAction(item, kAXPressAction as CFString) }
        }
        var module: AXUIElement?
        for _ in 0..<20 where module == nil {
            try? await Task.sleep(for: .milliseconds(50))
            module = find { $0 == "controlcenter-focus-modes" }
        }
        guard let module, let show = actions(module).first(where: { $0.contains("show details") }) else {
            return .failed("Control Center opened, but I can't find its Focus control.")
        }
        AXUIElementPerformAction(module, show as CFString)
        var modes: [(name: String, toggle: AXUIElement)] = []
        for _ in 0..<20 where modes.isEmpty {
            try? await Task.sleep(for: .milliseconds(50))
            modes = elements(app, kAXWindowsAttribute).flatMap { all(in: $0) { (string($0, kAXIdentifierAttribute) ?? "").hasPrefix("focus-mode-activity-") } }
                .map { (string($0, kAXDescriptionAttribute) ?? "", $0) }
        }
        let isOn = { (toggle: AXUIElement) in (attribute(toggle, kAXValueAttribute) as? NSNumber)?.boolValue == true }
        let targets: [(name: String, toggle: AXUIElement)]
        if on {
            let wanted = mode ?? "Do Not Disturb"
            guard let match = modes.first(where: { $0.name.localizedCaseInsensitiveCompare(wanted) == .orderedSame }) else {
                return .failed("There's no Focus called \(wanted). Focuses: \(modes.map(\.name).joined(separator: ", ")).")
            }
            targets = isOn(match.toggle) ? [] : [match]
            if targets.isEmpty { return NodeResult(text: "\(match.name) is already on.") }
        } else {
            targets = modes.filter { isOn($0.toggle) }
            if targets.isEmpty { return NodeResult(text: "Focus is already off.") }
        }
        for target in targets { AXUIElementPerformAction(target.toggle, kAXPressAction as CFString) }
        for _ in 0..<20 {
            try? await Task.sleep(for: .milliseconds(100))
            if targets.allSatisfy({ isOn($0.toggle) == on }) {
                return NodeResult(text: on ? "\(targets[0].name) is on." : "Turned off \(targets.map(\.name).joined(separator: " and ")).")
            }
        }
        return .failed("Focus didn't change.")
    }

    private static func actions(_ element: AXUIElement) -> [String] {
        var names: CFArray?
        AXUIElementCopyActionNames(element, &names)
        return names as? [String] ?? []
    }

    private static func all(in root: AXUIElement, depth: Int = 0, where matches: (AXUIElement) -> Bool) -> [AXUIElement] {
        guard depth < 15 else { return [] }
        return (matches(root) ? [root] : []) + elements(root, kAXChildrenAttribute).flatMap { all(in: $0, depth: depth + 1, where: matches) }
    }

    private static func attribute(_ element: AXUIElement?, _ name: String) -> CFTypeRef? {
        guard let element else { return nil }
        var value: CFTypeRef?
        return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value : nil
    }

    private static func string(_ element: AXUIElement, _ name: String) -> String? { attribute(element, name) as? String }

    private static func elements(_ element: CFTypeRef?, _ name: String) -> [AXUIElement] {
        guard let element = axElement(element) else { return [] }
        return elements(element, name)
    }

    private static func elements(_ element: AXUIElement, _ name: String) -> [AXUIElement] {
        attribute(element, name) as? [AXUIElement] ?? []
    }

    private static func first(in root: AXUIElement, depth: Int = 0, where matches: (AXUIElement) -> Bool) -> AXUIElement? {
        if matches(root) { return root }
        guard depth < 15 else { return nil }
        for child in elements(root, kAXChildrenAttribute) {
            if let found = first(in: child, depth: depth + 1, where: matches) { return found }
        }
        return nil
    }
}
