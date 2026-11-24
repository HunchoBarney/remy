import AppKit
import CoreWLAN
import IOKit.ps

/// The Mac's own settings: volume to a level or a step, mute, built-in
/// display brightness, Wi-Fi power, lock, display sleep, and a status read
/// (volume, brightness, Wi-Fi, battery). Nothing here fronts an app.
@MainActor
enum SystemControls {
    /// Turns Wi-Fi back on after the given time. Checks every 10 seconds and
    /// stops as soon as Wi-Fi is on, so once he turns it on by hand, a later
    /// off by hand stays off.
    private static func restoreWifi(after seconds: Int) async {
        for _ in 0..<(seconds / 10) {
            try? await Task.sleep(for: .seconds(10))
            guard !Task.isCancelled, let interface = CWWiFiClient.shared().interface(), !interface.powerOn() else { return }
        }
        try? CWWiFiClient.shared().interface()?.setPower(true)
    }

    /// Brings back Wi-Fi that Remy turned off, unless it comes on sooner.
    private static var wifiRestore: Task<Void, Never>?

    static func run(_ args: [String: JSONValue], confirm: (String) -> NodeResult?) -> NodeResult {
        let level = args["level"]?.double
        switch (args["action"]?.string ?? "").lowercased() {
        case "volume":
            guard let level else { return .failed("Say a volume from 0 to 100.") }
            return setVolume(Int(level))
        case "volume_up": return setVolume((volume() ?? 50) + 10)
        case "volume_down": return setVolume((volume() ?? 50) - 10)
        case "mute", "unmute":
            let on = args["action"]?.string?.lowercased() == "mute"
            _ = script("set volume output muted \(on)")
            return NodeResult(text: on ? "Muted." : "Unmuted, volume \(volume() ?? 0).")
        case "brightness":
            guard let level else { return .failed("Say a brightness from 0 to 100.") }
            return setBrightness(level)
        case "brightness_up": return setBrightness((brightness() ?? 50) + 10)
        case "brightness_down": return setBrightness((brightness() ?? 50) - 10)
        case "wifi":
            guard let on = args["on"]?.bool else { return .failed("Say Wi-Fi on or off.") }
            guard let interface = CWWiFiClient.shared().interface() else { return .failed("This Mac has no Wi-Fi.") }
            if !on, let stop = confirm("Turning Wi-Fi off takes me offline until it's back. I'll turn it on again in 10 minutes. Turn it off?") {
                return stop
            }
            wifiRestore?.cancel()
            wifiRestore = nil
            do { try interface.setPower(on) } catch { return .failed("Wi-Fi didn't turn \(on ? "on" : "off"): \(error.localizedDescription)") }
            if !on { wifiRestore = Task { await restoreWifi(after: 600) } }
            return NodeResult(text: "Wi-Fi is \(interface.powerOn() ? "on" : "off").")
        case "lock":
            guard let lock = lockScreen else { return .failed("I can't lock this Mac.") }
            lock()
            return NodeResult(text: "Locked.")
        case "sleep_display":
            let process = Process()
            process.executableURL = URL(fileURLWithPath: "/usr/bin/pmset")
            process.arguments = ["displaysleepnow"]
            do { try process.run() } catch { return .failed("The display didn't sleep.") }
            return NodeResult(text: "Display is asleep.")
        case "status", "battery":
            return NodeResult(text: status())
        default:
            return .failed("Unknown system action.")
        }
    }

    // MARK: volume, through Standard Additions (no app, so no Automation prompt)

    static func volume() -> Int? { script("output volume of (get volume settings)").map { Int($0.int32Value) } }

    static func setVolume(_ level: Int) -> NodeResult {
        let level = min(max(level, 0), 100)
        _ = script("set volume output volume \(level) without output muted")
        guard let now = volume() else { return .failed("The volume didn't change.") }
        return NodeResult(text: "Volume \(now).")
    }

    private static func script(_ source: String) -> NSAppleEventDescriptor? {
        var error: NSDictionary?
        return NSAppleScript(source: source)?.executeAndReturnError(&error)
    }

    // MARK: brightness, the built-in display through DisplayServices

    private typealias GetBrightness = @convention(c) (CGDirectDisplayID, UnsafeMutablePointer<Float>) -> Int32
    private typealias SetBrightness = @convention(c) (CGDirectDisplayID, Float) -> Int32
    private static let display: (get: GetBrightness, set: SetBrightness)? = {
        guard let handle = dlopen("/System/Library/PrivateFrameworks/DisplayServices.framework/DisplayServices", RTLD_NOW),
              let get = dlsym(handle, "DisplayServicesGetBrightness"), let set = dlsym(handle, "DisplayServicesSetBrightness") else { return nil }
        return (unsafeBitCast(get, to: GetBrightness.self), unsafeBitCast(set, to: SetBrightness.self))
    }()

    private static var builtIn: CGDirectDisplayID? {
        var ids = [CGDirectDisplayID](repeating: 0, count: 8), count: UInt32 = 0
        CGGetOnlineDisplayList(8, &ids, &count)
        return ids.prefix(Int(count)).first { CGDisplayIsBuiltin($0) != 0 }
    }

    static func brightness() -> Double? {
        guard let display, let id = builtIn else { return nil }
        var value: Float = 0
        return display.get(id, &value) == 0 ? Double(value * 100).rounded() : nil
    }

    static func setBrightness(_ level: Double) -> NodeResult {
        guard let display, let id = builtIn else { return .failed("I can only set the built-in display's brightness.") }
        _ = display.set(id, Float(min(max(level, 0), 100) / 100))
        guard let now = brightness() else { return .failed("The brightness didn't change.") }
        return NodeResult(text: "Brightness \(Int(now)).")
    }

    // MARK: lock, through the login framework's SACLockScreenImmediate

    private typealias Lock = @convention(c) () -> Int32
    private static let lockScreen: (() -> Void)? = {
        guard let handle = dlopen("/System/Library/PrivateFrameworks/login.framework/Versions/Current/login", RTLD_NOW),
              let symbol = dlsym(handle, "SACLockScreenImmediate") else { return nil }
        let lock = unsafeBitCast(symbol, to: Lock.self)
        return { _ = lock() }
    }()

    // MARK: status

    private static func status() -> String {
        var parts: [String] = []
        if let volume = volume() { parts.append("volume \(volume)") }
        if let brightness = brightness() { parts.append("brightness \(Int(brightness))") }
        if let interface = CWWiFiClient.shared().interface() { parts.append("Wi-Fi \(interface.powerOn() ? "on" : "off")") }
        if let info = IOPSCopyPowerSourcesInfo()?.takeRetainedValue(),
           let sources = IOPSCopyPowerSourcesList(info)?.takeRetainedValue() as? [CFTypeRef],
           let source = sources.first,
           let battery = IOPSGetPowerSourceDescription(info, source)?.takeUnretainedValue() as? [String: Any],
           let percent = battery[kIOPSCurrentCapacityKey] as? Int {
            let charging = battery[kIOPSIsChargingKey] as? Bool ?? false
            let minutes = battery[charging ? kIOPSTimeToFullChargeKey : kIOPSTimeToEmptyKey] as? Int ?? -1
            parts.append("battery \(percent)%\(charging ? ", charging" : "")\(minutes > 0 ? ", about \(minutes / 60)h \(minutes % 60)m \(charging ? "to full" : "left")" : "")")
        }
        return parts.isEmpty ? "I couldn't read the Mac's status." : parts.joined(separator: "; ").prefix(1).uppercased() + parts.joined(separator: "; ").dropFirst() + "."
    }
}
