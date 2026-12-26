#if DEBUG
import AVFoundation
import AppKit
import ApplicationServices
import Contacts
import CoreBluetooth
import EventKit
import Foundation
import UserNotifications

/// Debug builds only: runs node tools in this process, with Remy's own
/// permissions, for one real check on the Mac without the installed app.
///
///     open -n -W Remy.app --args --tool steps.json --out result.jsonl [--keep "Remy test"] [--shots dir]
///
/// steps.json is a list of {"tool", "args", "approve"}. A string argument
/// "$find:<regex>" becomes the regex's first group in the earlier results,
/// so a later step can use an id an earlier one returned; "{find:<regex>}"
/// does the same inside a longer string, once per placeholder. A found
/// whole number goes in as a number. "approve": true
/// repeats a step that asked for consent as the yes run a tap on Approve starts:
/// only for things the run itself made, and with "approve_if" only when the
/// question contains that text (the run's own recipient). Messages never asks
/// for Automation here, so a run raises no prompt. With --keep, every "; "-separated
/// part of a result that doesn't contain that text is redacted, so the
/// person's own events, mail or chats never reach the output. The step
/// "permissions" reports Remy's access without asking for any; "mail_me" and
/// "messages_me" return his own address and iMessage handle, to send a test
/// to himself; "front_tab" names only the host of a browser's front tab
/// ("bundle"), as open_url reads it; "ax_dump" outlines an app's windows ("bundle", text kept only
/// when it contains "keep", "*" for all), optionally after opening Control
/// Center ("open_control_center", "details_of": a module id, "leave_open").
@MainActor
enum Harness {
    struct Step: Decodable {
        let tool: String; var args: [String: JSONValue]?; var approve: Bool?
        /// Approve only a question that contains this text, such as the run's own recipient.
        var approveIf: String?
        enum CodingKeys: String, CodingKey { case tool, args, approve, approveIf = "approve_if" }
    }

    static func run(_ arguments: [String]) -> Never {
        func value(_ flag: String) -> String? {
            arguments.firstIndex(of: flag).flatMap { arguments.indices.contains($0 + 1) ? arguments[$0 + 1] : nil }
        }
        guard let stepsPath = value("--tool"), let outPath = value("--out"),
              let data = FileManager.default.contents(atPath: stepsPath),
              let steps = try? JSONDecoder().decode([Step].self, from: data) else {
            print("usage: --tool steps.json --out result.jsonl [--keep text]")
            exit(2)
        }
        let keep = value("--keep")
        let shots = value("--shots")
        MessagesTool.asksForAutomation = false
        FileManager.default.createFile(atPath: outPath, contents: nil)
        guard let out = FileHandle(forWritingAtPath: outPath) else {
            print("Can't write \(outPath).")
            exit(2)
        }
        Task { @MainActor in
            let tools = NodeTools()
            var seen: [String] = []
            for step in steps {
                let started = ContinuousClock.now
                let args = (step.args ?? [:]).mapValues { resolve($0, seen) }
                var result: NodeResult
                switch step.tool {
                case "permissions": result = await permissions()
                case "wake_file": result = wakeFile(args["path"]?.string ?? "")
                case "mail_me": result = NodeResult(text: await AppIntegrations.live.script(
                    "tell application id \"com.apple.mail\" to return item 1 of email addresses of account 1", []) ?? "")
                case "messages_me": result = NodeResult(text: ((UserDefaults(suiteName: "com.apple.madrid")?.dictionary(forKey: "IMD-IDS-Aliases")?["selectedAliases"] as? [String])?.first) ?? "")
                case "osascript_errors":
                    let process = Process()
                    process.executableURL = URL(fileURLWithPath: "/usr/bin/osascript")
                    process.arguments = ["-e", args["source"]?.string ?? ""] + ["remy"] + (args["argv"]?.array ?? []).compactMap(\.string)
                    let err = Pipe(), out = Pipe()
                    process.standardError = err
                    process.standardOutput = out
                    try? process.run()
                    process.waitUntilExit()
                    let e = String(decoding: err.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
                    let o = String(decoding: out.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
                    result = NodeResult(text: "exit \(process.terminationStatus); stderr \(e); stdout chars \(o.count)")
                case "front_tab":
                    let app = NSRunningApplication.runningApplications(withBundleIdentifier: args["bundle"]?.string ?? "").first
                    result = NodeResult(text: "front tab host: " + (app.flatMap(NodeTools.frontTabURL(of:))?.host() ?? "none"))
                case "ax_dump":
                    var item: AXUIElement?
                    if args["open_control_center"]?.bool == true, let pid = NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.controlcenter").first?.processIdentifier {
                        var bar: CFTypeRef?, kids: CFTypeRef?
                        AXUIElementCopyAttributeValue(AXUIElementCreateApplication(pid), "AXExtrasMenuBar" as CFString, &bar)
                        if let bar = axElement(bar) { AXUIElementCopyAttributeValue(bar, kAXChildrenAttribute as CFString, &kids) }
                        item = (kids as? [AXUIElement])?.first { e in
                            var id: CFTypeRef?
                            AXUIElementCopyAttributeValue(e, kAXIdentifierAttribute as CFString, &id)
                            return id as? String == "com.apple.menuextra.controlcenter"
                        }
                        if let item { AXUIElementPerformAction(item, kAXPressAction as CFString) }
                        try? await Task.sleep(for: .milliseconds(700))
                        if let details = args["details_of"]?.string {
                            var windows: CFTypeRef?
                            AXUIElementCopyAttributeValue(AXUIElementCreateApplication(pid), kAXWindowsAttribute as CFString, &windows)
                            func find(_ e: AXUIElement) -> AXUIElement? {
                                var id: CFTypeRef?, kids: CFTypeRef?
                                AXUIElementCopyAttributeValue(e, kAXIdentifierAttribute as CFString, &id)
                                if id as? String == details { return e }
                                AXUIElementCopyAttributeValue(e, kAXChildrenAttribute as CFString, &kids)
                                return (kids as? [AXUIElement] ?? []).lazy.compactMap(find).first
                            }
                            if let module = (windows as? [AXUIElement] ?? []).lazy.compactMap(find).first {
                                var names: CFArray?
                                AXUIElementCopyActionNames(module, &names)
                                if let show = (names as? [String])?.first(where: { $0.contains("show details") }) {
                                    AXUIElementPerformAction(module, show as CFString)
                                }
                                try? await Task.sleep(for: .milliseconds(700))
                            }
                        }
                    }
                    var search: AXUIElement?
                    if let query = args["search"]?.string, let pid = NSRunningApplication.runningApplications(withBundleIdentifier: args["bundle"]?.string ?? "").first?.processIdentifier {
                        func find(_ e: AXUIElement, _ depth: Int) -> AXUIElement? {
                            var sub: CFTypeRef?, kids: CFTypeRef?
                            AXUIElementCopyAttributeValue(e, kAXSubroleAttribute as CFString, &sub)
                            if sub as? String == "AXSearchField" { return e }
                            guard depth < 12 else { return nil }
                            AXUIElementCopyAttributeValue(e, kAXChildrenAttribute as CFString, &kids)
                            return (kids as? [AXUIElement] ?? []).lazy.compactMap { find($0, depth + 1) }.first
                        }
                        var windows: CFTypeRef?
                        AXUIElementCopyAttributeValue(AXUIElementCreateApplication(pid), kAXWindowsAttribute as CFString, &windows)
                        search = (windows as? [AXUIElement] ?? []).lazy.compactMap { find($0, 0) }.first
                        if let search { AXUIElementSetAttributeValue(search, kAXValueAttribute as CFString, query as CFTypeRef) }
                        try? await Task.sleep(for: .milliseconds(1200))
                    }
                    result = NodeResult(text: axDump(bundle: args["bundle"]?.string ?? "", keep: args["keep"]?.string ?? "\u{0}"))
                    if let search { AXUIElementSetAttributeValue(search, kAXValueAttribute as CFString, "" as CFTypeRef) }
                    if let item, args["leave_open"]?.bool != true { AXUIElementPerformAction(item, kAXPressAction as CFString) }
                default: result = await tools.run(step.tool, args)
                }
                if step.approve == true, let question = result.consent, step.approveIf.map(question.contains) ?? true {
                    let yes = "harness-" + UUID().uuidString
                    LocalConsent.shared.tapped(run: yes)
                    result = await NodeTools(run: AgentRun(id: yes, label: "Harness", slot: 0))
                        .run(step.tool, args.merging(["approval": .string(result.consentToken ?? "")]) { $1 })
                }
                let ms = (ContinuousClock.now - started).components
                var line: [String: Any] = ["tool": step.tool, "ms": Int(ms.seconds * 1000 + ms.attoseconds / 1_000_000_000_000_000)]
                for (key, text) in [("text", result.text), ("error", result.error), ("consent", result.consent)] {
                    guard let text else { continue }
                    seen.append(text)
                    line[key] = redact(text, keep: keep)
                }
                line["ok"] = result.ok
                if let shots, let image = result.image.flatMap({ Data(base64Encoded: $0) }) {
                    let path = (shots as NSString).appendingPathComponent("\(step.tool)-\(seen.count).png")
                    FileManager.default.createFile(atPath: path, contents: image)
                    line["image"] = path
                }
                guard let data = try? JSONSerialization.data(withJSONObject: line) else {
                    print("Can't encode the tool result.")
                    exit(1)
                }
                out.write(data + Data("\n".utf8))
            }
            try? out.close()
            exit(0)
        }
        dispatchMain()
    }

    private static func resolve(_ value: JSONValue, _ seen: [String]) -> JSONValue {
        guard var text = value.string else { return value }
        if text.hasPrefix("$find:") { text = find(String(text.dropFirst(6)), in: seen) ?? "" }
        while let start = text.range(of: "{find:"), let end = text.range(of: "}", range: start.upperBound..<text.endIndex) {
            let pattern = String(text[start.upperBound..<end.lowerBound])
            text.replaceSubrange(start.lowerBound..<end.upperBound, with: find(pattern, in: seen) ?? "")
        }
        if text != value.string, let number = Int(text) { return .number(Double(number)) }
        return .string(text)
    }

    private static func find(_ pattern: String, in seen: [String]) -> String? {
        guard let regex = try? NSRegularExpression(pattern: pattern) else { return nil }
        for earlier in seen.reversed() {
            let range = NSRange(earlier.startIndex..., in: earlier)
            if let match = regex.firstMatch(in: earlier, range: range), match.numberOfRanges > 1,
               let group = Range(match.range(at: 1), in: earlier) { return String(earlier[group]) }
        }
        return nil
    }

    private static func redact(_ text: String, keep: String?) -> String {
        guard let keep else { return text }
        return text.components(separatedBy: "; ").map { $0.contains(keep) ? $0 : "[\($0.count) chars redacted]" }.joined(separator: "; ")
    }

    /// An app's accessibility outline, one element per line, for designing a
    /// tool against it: role, subrole, identifier, actions and child count,
    /// with any text that doesn't contain `keep` reduced to its length.
    private static func axDump(bundle: String, keep: String) -> String {
        guard let app = NSRunningApplication.runningApplications(withBundleIdentifier: bundle).first else { return "not running" }
        func attr(_ e: AXUIElement, _ name: String) -> CFTypeRef? {
            var value: CFTypeRef?
            return AXUIElementCopyAttributeValue(e, name as CFString, &value) == .success ? value : nil
        }
        func text(_ value: CFTypeRef?) -> String {
            guard let value else { return "" }
            let s = (value as? String) ?? (value as? NSNumber)?.stringValue ?? (value as? NSAttributedString)?.string ?? ""
            if s.isEmpty { return "" }
            return keep == "*" || s.contains(keep) ? s : "<\(s.count)>"
        }
        var lines: [String] = []
        func walk(_ e: AXUIElement, _ depth: Int) {
            guard depth < 40, lines.count < 1500 else { return }
            let children = (attr(e, kAXChildrenAttribute) as? [AXUIElement]) ?? []
            var names: CFArray?
            AXUIElementCopyActionNames(e, &names)
            let actions = ((names as? [String]) ?? []).filter { !$0.hasPrefix("AXScroll") && $0 != "AXShowMenu" }
            var parts = [text(attr(e, kAXRoleAttribute)).isEmpty ? "?" : (attr(e, kAXRoleAttribute) as? String ?? "?")]
            if let sub = attr(e, kAXSubroleAttribute) as? String { parts.append(sub) }
            if let id = attr(e, kAXIdentifierAttribute) as? String, !id.isEmpty { parts.append("id=" + id) }
            for key in [kAXTitleAttribute, kAXDescriptionAttribute, kAXValueAttribute, kAXHelpAttribute] {
                let t = text(attr(e, key as String)); if !t.isEmpty { parts.append(String(key.dropFirst(2)) + "=" + t) }
            }
            if !actions.isEmpty { parts.append("[" + actions.joined(separator: ",") + "]") }
            if !children.isEmpty { parts.append("(\(children.count))") }
            lines.append(String(repeating: " ", count: depth) + parts.joined(separator: " "))
            for child in children { walk(child, depth + 1) }
        }
        let root = AXUIElementCreateApplication(app.processIdentifier)
        for window in (attr(root, kAXWindowsAttribute) as? [AXUIElement]) ?? [] { walk(window, 0) }
        return lines.joined(separator: "\n")
    }

    /// Runs the wake word over an audio file, as the microphone would feed
    /// it, then a second of silence: what each pass heard, and the events.
    private static func wakeFile(_ path: String) -> NodeResult {
        guard let file = try? AVAudioFile(forReading: URL(fileURLWithPath: path)),
              let input = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(file.length)),
              (try? file.read(into: input)) != nil,
              let output = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: WakePhraseSpotter.sampleRate, channels: 1, interleaved: true),
              let converter = AVAudioConverter(from: file.processingFormat, to: output),
              let converted = AVAudioPCMBuffer(pcmFormat: output, frameCapacity: AVAudioFrameCount(Double(input.frameLength) * 16_000 / file.processingFormat.sampleRate) + 1024)
        else { return .failed("Can't read \(path).") }
        var fed = false
        converter.convert(to: converted, error: nil) { _, status in
            if fed { status.pointee = .endOfStream; return nil }
            fed = true
            status.pointee = .haveData
            return input
        }
        guard let channels = converted.int16ChannelData else { return .failed("Can't read \(path).") }
        let samples = Array(UnsafeBufferPointer(start: channels[0], count: Int(converted.frameLength)))
            + [Int16](repeating: 0, count: 24_000)
        do {
            let spotter = try WakePhraseSpotter(name: Voice.name, vosk: try Vosk.shared())
            var events: [String] = []
            for start in stride(from: 0, to: samples.count, by: 1_600) {
                if let event = spotter.accept(Array(samples[start..<min(start + 1_600, samples.count)])) { events.append("\(event)") }
            }
            return NodeResult(text: "\(samples.count) samples; events: \(events.isEmpty ? "none" : events.joined(separator: ", "))")
        } catch {
            return .failed(error.localizedDescription)
        }
    }

    private static func permissions() async -> NodeResult {
        func name(_ status: EKAuthorizationStatus) -> String {
            switch status {
            case .fullAccess: "full"
            case .writeOnly: "write-only"
            case .notDetermined: "not asked"
            case .denied: "denied"
            case .restricted: "restricted"
            @unknown default: "unknown"
            }
        }
        let notifications: String = switch await UNUserNotificationCenter.current().notificationSettings().authorizationStatus {
        case .authorized: "allowed"
        case .provisional, .ephemeral: "quiet"
        case .notDetermined: "not asked"
        case .denied: "denied"
        @unknown default: "unknown"
        }
        let automation = ["com.apple.mail", "com.apple.MobileSMS", "com.apple.systemevents", "at.studio.AsideBrowser"].map { bundle -> String in
            let target = NSAppleEventDescriptor(bundleIdentifier: bundle)
            let status = AEDeterminePermissionToAutomateTarget(target.aeDesc, typeWildCard, typeWildCard, false)
            let word = switch status {
            case noErr: "allowed"
            case OSStatus(errAEEventNotPermitted): "denied"
            case OSStatus(errAEEventWouldRequireUserConsent): "not asked"
            case OSStatus(procNotFound): "app not running"
            default: "status \(status)"
            }
            return "\(bundle) \(word)"
        }
        return NodeResult(text: "calendar \(name(EKEventStore.authorizationStatus(for: .event))); reminders \(name(EKEventStore.authorizationStatus(for: .reminder))); notifications \(notifications); bluetooth \(CBManager.authorization == .allowedAlways ? "allowed" : CBManager.authorization == .notDetermined ? "not asked" : "denied"); contacts \(CNContactStore.authorizationStatus(for: .contacts) == .authorized ? "allowed" : CNContactStore.authorizationStatus(for: .contacts) == .notDetermined ? "not asked" : "limited or denied"); accessibility \(AXIsProcessTrusted() ? "allowed" : "not allowed"); automation: \(automation.joined(separator: ", "))")
    }
}
#endif
