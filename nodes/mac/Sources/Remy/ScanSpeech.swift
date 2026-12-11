/// A short line spoken on this Mac. Tests use a fake, so they never reach the speaker.
@MainActor
protocol LocalSpeaking: AnyObject {
    var speaking: Bool { get }
    func speak(_ text: String)
}

/// The scan count plays on the same on-device voice as offer lines and briefing
/// items, so Pause, sign-out, Stop and a new wake cut it off the same way.
extension LocalSpeech: LocalSpeaking {
    func speak(_ text: String) { say(text) }
}

/// First run's spoken count after a connection scan (KAR-439): the brain's
/// count-only `speak` line, played on this Mac's own voice. ScanProgress
/// decides when a line is due (a pushed terminal frame, count mode, once per
/// scan); this only plays it, and only while Remy may make a sound and
/// nothing else is speaking on this Mac. A line it can't play is dropped,
/// never queued: a count heard late is stale.
@MainActor
enum ScanSpeech {
    static func attach(_ speech: LocalSpeaking, to scans: ScanProgress, allowed: @escaping @MainActor () -> Bool = { true }) {
        scans.onSpeak = { [weak speech] text in
            guard let speech, allowed(), !speech.speaking else { return }
            speech.speak(text)
        }
    }
}
