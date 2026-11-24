import AVFoundation
import Foundation

// The few small pieces the copied files (Live*, WakeWordDetector, CuaPolicy,
// Consequence, AppIntegrations) reach for, taken from the old app's larger
// files that Remy doesn't otherwise need.

struct VoiceError: LocalizedError {
    let message: String
    init(_ message: String) { self.message = message }
    var errorDescription: String? { message }
}

enum MicrophoneTestGuard {
    static let blocksRealMicrophone = NSClassFromString("XCTestCase") != nil
        && ProcessInfo.processInfo.environment["JARVIS_LIVE_MIC"] != "1"
}

/// Unused in Remy: LiveMicrophone keeps an optional copy of what Live heard.
final class RecentSpeechAudio: @unchecked Sendable {
    func append(_ pcm16: Data) {}
}

protocol WakeWordDetecting: AnyObject, Sendable {
    func start(name: String, heard: @escaping @MainActor (TimeInterval) -> Void) throws
    func stop()
    func hear(_ buffer: AVAudioPCMBuffer, at time: AVAudioTime)
    func problem(with name: String) -> String?
}

enum AssistantName {
    static let standard = "Remy"

    static func problem(with name: String) -> String? {
        let name = name.trimmingCharacters(in: .whitespacesAndNewlines)
        if name.isEmpty { return "Type a name, like \(standard)." }
        if name.count > 20 { return "Keep the name to 20 letters or fewer." }
        let allowed = CharacterSet.letters.union(CharacterSet(charactersIn: " '’-"))
        if name.unicodeScalars.contains(where: { !allowed.contains($0) }) {
            return "Use only letters, spaces, apostrophes and hyphens."
        }
        return nil
    }
}

enum DriveCandidates {
    static func isSecure(role: String, label: String) -> Bool {
        if role.lowercased().contains("secure") { return true }
        let normalized = role.lowercased().replacingOccurrences(of: "ax", with: "")
        if ["statictext", "heading", "paragraph", "label"].contains(normalized) { return false }
        let text = (role + " " + label).lowercased()
        return text.contains("secure") || text.contains("password")
    }
}

enum OutcomeWording {
    static func consentQuestion(tool: String, target: String) -> String {
        let verbs: [String: (named: String, alone: String)] = [
            "click": ("click", "click there"), "double_click": ("double-click", "double-click there"),
            "right_click": ("right-click", "right-click there"), "type_text": ("type in", "type that"),
            "set_value": ("change", "change that"), "press_key": ("press keys in", "press those keys"),
            "hotkey": ("press keys in", "press those keys"), "scroll": ("scroll", "scroll"),
            "drag": ("drag", "drag that"), "launch_app": ("open", "open that"),
            "invoke_menu": ("use the menu in", "use that menu"),
        ]
        let verb = verbs[tool] ?? ("do that in", "do that")
        let name = String(target.trimmingCharacters(in: .whitespacesAndNewlines).prefix(48))
        return name.isEmpty ? "Can I \(verb.alone) for you?" : "Can I \(verb.named) “\(name)”?"
    }
}

enum DriveLoop {
    struct ApplicationNotInstalled: Error {}

    static func affirmative(_ answer: String?) -> Bool {
        guard let answer, !Consequence.hasNegation(answer) else { return false }
        let a = CuaPolicy.normalize(answer.lowercased()) + " "
        return ["yes", "yeah", "yep", "sure", "ok", "okay", "go ahead", "do it",
                "confirm", "allow", "approve", "run it", "fine"].contains { a.hasPrefix($0 + " ") }
    }
}

/// Remy offers no undo yet, so every consequential press asks first.
enum UndoRegistry {
    struct Route: Sendable, Equatable {
        func covers(_ consequence: Consequence) -> Bool { false }
    }
}

extension JSONValue {
    var double: Double? {
        if case .number(let value) = self { return value }
        return nil
    }

    /// The value as Foundation JSON, for JSONSerialization.
    var foundation: Any {
        switch self {
        case .null: return NSNull()
        case .bool(let value): return value
        case .number(let value): return value
        case .string(let value): return value
        case .array(let items): return items.map(\.foundation)
        case .object(let fields): return fields.mapValues(\.foundation)
        }
    }
}
