import AVFoundation
import Foundation

/// Remy's on-device voice, for words that must not leave this Mac: an important offer's one line and the items in
/// "What should I know?". Apple's speech synthesizer runs locally; nothing here goes to Live.
@MainActor
final class LocalSpeech {
    private let synthesizer = AVSpeechSynthesizer()

    /// Whether this Mac has a voice to speak with, which the brain hears as `speech.local`.
    static var available: Bool { !AVSpeechSynthesisVoice.speechVoices().isEmpty }

    var speaking: Bool { synthesizer.isSpeaking }

    func say(_ text: String) {
        synthesizer.stopSpeaking(at: .immediate)
        let utterance = AVSpeechUtterance(string: text)
        utterance.voice = Self.voice()
        synthesizer.speak(utterance)
    }

    func stop() {
        guard synthesizer.isSpeaking else { return }
        synthesizer.stopSpeaking(at: .immediate)
    }

    /// The best installed voice for his language, never a Personal Voice or a novelty one.
    private static func voice() -> AVSpeechSynthesisVoice? {
        let language = AVSpeechSynthesisVoice.currentLanguageCode()
        let voices = AVSpeechSynthesisVoice.speechVoices().filter {
            $0.language == language && !$0.voiceTraits.contains(.isPersonalVoice) && !$0.voiceTraits.contains(.isNoveltyVoice)
        }
        return voices.max { $0.quality.rawValue < $1.quality.rawValue } ?? AVSpeechSynthesisVoice(language: language)
    }

    /// The items a reply carries to say on this Mac (`speak {mode: "items"}`), unless they've expired.
    static func items(_ speak: JSONValue?, now: Date = Date()) -> String? {
        guard speak?["mode"]?.string == "items", let text = speak?["text"]?.string, !text.isEmpty,
              case .number(let expires)? = speak?["expires_at"], now.timeIntervalSince1970 * 1000 < expires else { return nil }
        return text
    }
}
