import AppKit
import AVFoundation
import Contacts
import EventKit
import Security

/// `Remy --release-check`: whether this signed build can use what Remy's
/// permissions already allow, without the UI. It prints one line per check
/// and exits 1 if one fails, so a hardened build with a missing entitlement
/// shows up as a refusal where macOS says the permission is allowed. It
/// never asks for a permission: a check whose permission isn't allowed yet
/// is skipped. It prints counts only, never anything it read.
///
///   open -n -W --stdout /tmp/check.txt --stderr /tmp/check.txt build/Remy.app --args --release-check
enum ReleaseCheck {
    private static var failed = false

    static func run() -> Never {
        signature()
        microphone()
        bundled()
        automation()
        eventKit(.event, "calendars")
        eventKit(.reminder, "reminders")
        contacts()
        report("accessibility", AXIsProcessTrusted() ? true : nil, AXIsProcessTrusted() ? "allowed" : "not allowed yet")
        report("screen recording", CGPreflightScreenCaptureAccess() ? true : nil, CGPreflightScreenCaptureAccess() ? "allowed" : "not allowed yet")
        exit(failed ? 1 : 0)
    }

    private static func report(_ name: String, _ ok: Bool?, _ detail: String) {
        if ok == false { failed = true }
        let status = ok.map { $0 ? "ok  " : "FAIL" } ?? "skip"
        print("\(status) \(name): \(detail)")
        fflush(stdout)
    }

    private static func signature() {
        var code: SecCode?
        var staticCode: SecStaticCode?
        var info: CFDictionary?
        guard SecCodeCopySelf([], &code) == errSecSuccess, let code,
              SecCodeCopyStaticCode(code, [], &staticCode) == errSecSuccess, let staticCode,
              SecCodeCopySigningInformation(staticCode, SecCSFlags(rawValue: kSecCSSigningInformation), &info) == errSecSuccess,
              let info = info as? [String: Any]
        else { return report("signature", false, "unreadable") }
        let flags = (info[kSecCodeInfoFlags as String] as? NSNumber)?.uint32Value ?? 0
        let runtime = flags & 0x10000 != 0
        let entitlements = ((info[kSecCodeInfoEntitlementsDict as String] as? [String: Any]) ?? [:]).keys
            .map { $0.replacingOccurrences(of: "com.apple.security.", with: "") }.sorted()
        report("signature", true, "team \(Keychain.teamID ?? "none"), hardened runtime \(runtime ? "on" : "off"), entitlements: \(entitlements.isEmpty ? "none" : entitlements.joined(separator: ", "))")
    }

    /// One and a half seconds from the default input: frames arrive and aren't all silence.
    private static func microphone() {
        guard AVCaptureDevice.authorizationStatus(for: .audio) == .authorized else {
            return report("microphone", nil, "not allowed yet")
        }
        let engine = AVAudioEngine()
        let format = engine.inputNode.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else { return report("microphone", false, "no input format") }
        let lock = NSLock()
        nonisolated(unsafe) var frames = 0
        nonisolated(unsafe) var peak: Float = 0
        engine.inputNode.installTap(onBus: 0, bufferSize: 4096, format: format) { buffer, _ in
            guard let samples = buffer.floatChannelData?[0] else { return }
            let loudest = (0..<Int(buffer.frameLength)).reduce(Float(0)) { max($0, abs(samples[$1])) }
            lock.withLock {
                frames += Int(buffer.frameLength)
                peak = max(peak, loudest)
            }
        }
        do { try engine.start() } catch { return report("microphone", false, "didn't start: \(error.localizedDescription)") }
        Thread.sleep(forTimeInterval: 1.5)
        engine.stop()
        engine.inputNode.removeTap(onBus: 0)
        lock.withLock {
            report("microphone", frames > 0 && peak > 0, "\(frames) frames at \(Int(format.sampleRate)) Hz, peak \(String(format: "%.4f", peak))")
        }
    }

    /// The dylib and the helper Remy loads and starts, under this signature.
    private static func bundled() {
        guard let executable = CuaDependency.bundledExecutable else { return report("bundle", false, "no Resources") }
        do {
            try withVerifiedDriver(executable) {
                let vosk = executable.deletingLastPathComponent().appending(path: "Vosk/libvosk.dylib").path
                let library = dlopen(vosk, RTLD_NOW | RTLD_LOCAL)
                report("vosk", library != nil, library == nil ? "libvosk did not load" : "libvosk loads")
                if let library { dlclose(library) }
                driverVersion(executable)
            }
        } catch {
            report("bundle", false, "app seal or driver pin verification failed")
        }
    }

    static func withVerifiedDriver(
        _ executable: URL,
        verify: (URL) throws -> Void = { try CuaDependency.verifyExecutable($0) },
        check: () -> Void
    ) throws {
        try verify(executable)
        check()
    }

    private static func driverVersion(_ executable: URL) {
        let driver = Process()
        driver.executableURL = executable
        driver.arguments = ["--version"]
        driver.standardOutput = FileHandle.nullDevice
        driver.standardError = FileHandle.nullDevice
        do {
            try driver.run()
            driver.waitUntilExit()
            report("cua-driver", driver.terminationStatus == 0, "--version exited \(driver.terminationStatus)")
        } catch {
            report("cua-driver", false, error.localizedDescription)
        }
    }

    /// A read-only Apple Event to the first app Remy scripts that is running
    /// and that Automation already allows. Nothing is launched or asked.
    private static func automation() {
        let targets = [("com.apple.systemevents", "count processes"), ("com.spotify.client", "get player state"),
                       ("com.apple.Notes", "count windows"), ("com.apple.mail", "count windows"),
                       ("com.apple.MobileSMS", "count windows"), ("com.apple.Music", "count windows")]
        var seen: [String] = []
        for (bundle, command) in targets {
            let target = NSAppleEventDescriptor(bundleIdentifier: bundle)
            let status = AEDeterminePermissionToAutomateTarget(target.aeDesc, typeWildCard, typeWildCard, false)
            switch status {
            case noErr:
                var error: NSDictionary?
                let result = NSAppleScript(source: "tell application id \"\(bundle)\" to \(command)")?.executeAndReturnError(&error)
                return report("automation", result != nil, result != nil ? "\(bundle) answered an Apple Event"
                              : "\(bundle) refused: \(error?[NSAppleScript.errorNumber] ?? "?")")
            case OSStatus(procNotFound): seen.append("\(bundle) not running")
            case OSStatus(errAEEventWouldRequireUserConsent): seen.append("\(bundle) not allowed yet")
            default: return report("automation", false, "\(bundle) status \(status)")
            }
        }
        report("automation", nil, seen.joined(separator: ", "))
    }

    private static func eventKit(_ type: EKEntityType, _ name: String) {
        guard EKEventStore.authorizationStatus(for: type) == .fullAccess else { return report(name, nil, "not allowed yet") }
        let count = EKEventStore().calendars(for: type).count
        report(name, count > 0, "\(count) lists readable")
    }

    private static func contacts() {
        guard CNContactStore.authorizationStatus(for: .contacts) == .authorized else { return report("contacts", nil, "not allowed yet") }
        let count = (try? CNContactStore().containers(matching: nil).count) ?? 0
        report("contacts", count > 0, "\(count) containers readable")
    }
}
