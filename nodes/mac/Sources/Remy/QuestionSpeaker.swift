import AVFoundation
import Foundation

/// Says one question on the Mac (KAR-449) and says when the synthesizer finished it, on the
/// systemUptime clock the microphone timeline uses. A question that was stopped or replaced never reports.
@MainActor
final class QuestionSpeaker: NSObject, AVSpeechSynthesizerDelegate {
    private let synthesizer = AVSpeechSynthesizer()
    private var current: (utterance: AVSpeechUtterance, began: TimeInterval, finished: (TimeInterval, TimeInterval) -> Void)?

    override init() {
        super.init()
        synthesizer.delegate = self
    }

    /// `finished`: when it was asked to speak and when it finished, on systemUptime.
    func speak(_ text: String, finished: @escaping (TimeInterval, TimeInterval) -> Void) {
        stop()
        let utterance = AVSpeechUtterance(string: text)
        current = (utterance, ProcessInfo.processInfo.systemUptime, finished)
        synthesizer.speak(utterance)
    }

    func stop() {
        current = nil
        if synthesizer.isSpeaking { synthesizer.stopSpeaking(at: .immediate) }
    }

    /// Stops the question only if it's this one, so one owner's question can't cut off another's.
    func stop(saying text: String) {
        guard current?.utterance.speechString == text else { return }
        stop()
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        let at = ProcessInfo.processInfo.systemUptime
        let id = ObjectIdentifier(utterance)
        Task { @MainActor [weak self] in
            guard let self, let current = self.current, ObjectIdentifier(current.utterance) == id else { return }
            self.current = nil
            current.finished(current.began, at)
        }
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
        let id = ObjectIdentifier(utterance)
        Task { @MainActor [weak self] in
            guard let self, let current = self.current, ObjectIdentifier(current.utterance) == id else { return }
            self.current = nil
        }
    }
}
