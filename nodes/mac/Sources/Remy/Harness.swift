#if DEBUG
import ApplicationServices
import EventKit
import Foundation
import UserNotifications

/// Debug builds only: runs node tools in this process, with Remy's own
/// permissions, for one real check on the Mac without the installed app.
///
///     open -n -W Remy.app --args --tool steps.json --out result.jsonl [--keep "Remy test"]
///
/// steps.json is a list of {"tool", "args", "approve"}. A string argument
/// "$find:<regex>" becomes the regex's first group in the earlier results,
/// so a later step can use an id an earlier one returned. "approve": true
/// repeats a step that asked for consent with its own question approved:
/// only for things the run itself made. With --keep, every "; "-separated
/// part of a result that doesn't contain that text is redacted, so the
/// person's own events, mail or chats never reach the output. The step
/// "permissions" reports Remy's access without asking for any.
@MainActor
enum Harness {
    struct Step: Decodable { let tool: String; var args: [String: JSONValue]?; var approve: Bool? }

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
        FileManager.default.createFile(atPath: outPath, contents: nil)
        let out = FileHandle(forWritingAtPath: outPath)!
        Task { @MainActor in
            let tools = NodeTools()
            var seen: [String] = []
            for step in steps {
                let started = ContinuousClock.now
                let args = (step.args ?? [:]).mapValues { resolve($0, seen) }
                var result = step.tool == "permissions" ? await permissions() : await tools.run(step.tool, args)
                if step.approve == true, let question = result.consent {
                    result = await tools.run(step.tool, args.merging(["approved": .string(question)]) { $1 })
                }
                let ms = (ContinuousClock.now - started).components
                var line: [String: Any] = ["tool": step.tool, "ms": Int(ms.seconds * 1000 + ms.attoseconds / 1_000_000_000_000_000)]
                for (key, text) in [("text", result.text), ("error", result.error), ("consent", result.consent)] {
                    guard let text else { continue }
                    seen.append(text)
                    line[key] = redact(text, keep: keep)
                }
                line["ok"] = result.ok
                out.write((try! JSONSerialization.data(withJSONObject: line)) + Data("\n".utf8))
            }
            try? out.close()
            exit(0)
        }
        dispatchMain()
    }

    private static func resolve(_ value: JSONValue, _ seen: [String]) -> JSONValue {
        guard let text = value.string, text.hasPrefix("$find:"),
              let regex = try? NSRegularExpression(pattern: String(text.dropFirst(6))) else { return value }
        for earlier in seen.reversed() {
            let range = NSRange(earlier.startIndex..., in: earlier)
            if let match = regex.firstMatch(in: earlier, range: range), match.numberOfRanges > 1,
               let group = Range(match.range(at: 1), in: earlier) { return .string(String(earlier[group])) }
        }
        return value
    }

    private static func redact(_ text: String, keep: String?) -> String {
        guard let keep else { return text }
        return text.components(separatedBy: "; ").map { $0.contains(keep) ? $0 : "[\($0.count) chars redacted]" }.joined(separator: "; ")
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
        let automation = ["com.apple.mail", "com.apple.MobileSMS", "com.apple.systemevents"].map { bundle -> String in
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
        return NodeResult(text: "calendar \(name(EKEventStore.authorizationStatus(for: .event))); reminders \(name(EKEventStore.authorizationStatus(for: .reminder))); notifications \(notifications); accessibility \(AXIsProcessTrusted() ? "allowed" : "not allowed"); automation: \(automation.joined(separator: ", "))")
    }
}
#endif
