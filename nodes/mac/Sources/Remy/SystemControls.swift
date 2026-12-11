import AppKit
import AudioToolbox
import CoreAudio
import CoreWLAN
import IOKit.ps

/// The Mac's own settings: volume to a level or a step, mute, built-in
/// display brightness, Wi-Fi power, lock, display sleep, and a status read
/// (volume, brightness, Wi-Fi, battery). Nothing here fronts an app.
@MainActor
enum SystemControls {
    /// When Wi-Fi that Remy turned off comes back on. Kept on disk so a
    /// restart of Remy still brings it back.
    private static let wifiRestoreKey = "wifiRestoreAt"

    /// Brings back Wi-Fi that Remy turned off, unless it comes on sooner.
    private static var wifiRestore: Task<Void, Never>?

    /// Resumes a Wi-Fi restore that was still waiting when Remy quit.
    static func resumeWifiRestore() {
        guard let deadline = UserDefaults.standard.object(forKey: wifiRestoreKey) as? Date else { return }
        wifiRestore = Task { await restoreWifi(at: deadline) }
    }

    /// Turns Wi-Fi back on at the deadline. Checks every 10 seconds and
    /// stops as soon as Wi-Fi is on, so once he turns it on by hand, a later
    /// off by hand stays off.
    private static func restoreWifi(at deadline: Date) async {
        while true {
            try? await Task.sleep(for: .seconds(min(10, max(deadline.timeIntervalSinceNow, 0))))
            if Task.isCancelled { return }
            guard let interface = CWWiFiClient.shared().interface(), !interface.powerOn() else { break }
            if deadline.timeIntervalSinceNow <= 0 {
                try? interface.setPower(true)
                break
            }
        }
        UserDefaults.standard.removeObject(forKey: wifiRestoreKey)
    }

    static func run(_ args: [String: JSONValue], confirm: (String) -> NodeResult?) async -> NodeResult {
        let level = args["level"]?.double
        switch (args["action"]?.string ?? "").lowercased() {
        case "volume":
            guard let level else { return .failed("Say a volume from 0 to 100.") }
            return setVolume(Int(level))
        case "volume_up": return setVolume((volume() ?? 50) + 10)
        case "volume_down": return setVolume((volume() ?? 50) - 10)
        case "mute", "unmute":
            let on = args["action"]?.string?.lowercased() == "mute"
            guard setMuted(on) else { return .failed(on ? "This output can't mute." : "This output can't unmute.") }
            guard muted() == on else { return .unsure("I asked the Mac to \(on ? "mute" : "unmute"), but its sound still reads as \(on ? "on" : "muted").") }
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
            UserDefaults.standard.removeObject(forKey: wifiRestoreKey)
            do { try interface.setPower(on) } catch { return .failed("Wi-Fi didn't turn \(on ? "on" : "off"): \(error.localizedDescription)") }
            if !on {
                let deadline = Date().addingTimeInterval(600)
                UserDefaults.standard.set(deadline, forKey: wifiRestoreKey)
                wifiRestore = Task { await restoreWifi(at: deadline) }
            }
            return NodeResult(text: "Wi-Fi is \(interface.powerOn() ? "on" : "off").")
        case "lock":
            guard let lock = lockScreen else { return .failed("I can't lock this Mac.") }
            lock()
            guard await DoneCheck.settles(within: .seconds(2), { screenLocked() }) else {
                return .unsure("I asked macOS to lock the screen, but it doesn't read as locked, so I can't confirm it did.")
            }
            return NodeResult(text: "Locked.")
        case "sleep_display":
            let process = Process()
            process.executableURL = URL(fileURLWithPath: "/usr/bin/pmset")
            process.arguments = ["displaysleepnow"]
            do { try process.run() } catch { return .failed("The display didn't sleep.") }
            guard await DoneCheck.settles(within: .seconds(3), { CGDisplayIsAsleep(CGMainDisplayID()) != 0 }) else {
                return .unsure("I asked the display to sleep, but it still reads as awake, so I can't confirm it did.")
            }
            return NodeResult(text: "Display is asleep.")
        case "status", "battery":
            return NodeResult(text: status())
        default:
            return .failed("Unknown system action.")
        }
    }

    // MARK: volume and mute of the default output, through Core Audio

    static func volume() -> Int? {
        guard let device = outputDevice() else { return nil }
        var value: Float32 = 0
        return read(device, kAudioHardwareServiceDeviceProperty_VirtualMainVolume, &value) ? Int((value * 100).rounded()) : nil
    }

    static func setVolume(_ level: Int) -> NodeResult {
        let level = min(max(level, 0), 100)
        guard let device = outputDevice() else { return .failed("This Mac has no sound output.") }
        var value = Float32(level) / 100
        guard write(device, kAudioHardwareServiceDeviceProperty_VirtualMainVolume, &value) else { return .failed("This output's volume can't be set.") }
        _ = setMuted(false)
        guard let now = volume() else { return .unsure("I set the volume to \(level), but couldn't read it back to confirm.") }
        guard abs(now - level) <= 3 else { return .unsure("I asked for volume \(level), but it reads \(now).") }
        return NodeResult(text: "Volume \(now).")
    }

    /// Whether the default output is muted; nil when it can't say.
    static func muted() -> Bool? {
        guard let device = outputDevice() else { return nil }
        var value: UInt32 = 0
        return read(device, kAudioDevicePropertyMute, &value) ? value != 0 : nil
    }

    private static func screenLocked() -> Bool {
        (CGSessionCopyCurrentDictionary() as? [String: Any])?["CGSSessionScreenIsLocked"] as? Bool == true
    }

    private static func setMuted(_ on: Bool) -> Bool {
        guard let device = outputDevice() else { return false }
        var value: UInt32 = on ? 1 : 0
        return write(device, kAudioDevicePropertyMute, &value)
    }

    private static func outputDevice() -> AudioObjectID? {
        var device = AudioObjectID(kAudioObjectUnknown)
        var size = UInt32(MemoryLayout<AudioObjectID>.size)
        var address = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDefaultOutputDevice,
                                                 mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
        guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size, &device) == noErr,
              device != kAudioObjectUnknown else { return nil }
        return device
    }

    private static func read<T: BitwiseCopyable>(_ device: AudioObjectID, _ selector: AudioObjectPropertySelector, _ value: inout T) -> Bool {
        var address = AudioObjectPropertyAddress(mSelector: selector, mScope: kAudioDevicePropertyScopeOutput, mElement: kAudioObjectPropertyElementMain)
        var size = UInt32(MemoryLayout<T>.size)
        return AudioObjectHasProperty(device, &address) && AudioObjectGetPropertyData(device, &address, 0, nil, &size, &value) == noErr
    }

    private static func write<T: BitwiseCopyable>(_ device: AudioObjectID, _ selector: AudioObjectPropertySelector, _ value: inout T) -> Bool {
        var address = AudioObjectPropertyAddress(mSelector: selector, mScope: kAudioDevicePropertyScopeOutput, mElement: kAudioObjectPropertyElementMain)
        var settable: DarwinBoolean = false
        guard AudioObjectHasProperty(device, &address), AudioObjectIsPropertySettable(device, &address, &settable) == noErr, settable.boolValue else { return false }
        return AudioObjectSetPropertyData(device, &address, 0, nil, UInt32(MemoryLayout<T>.size), &value) == noErr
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
