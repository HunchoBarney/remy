import AVFoundation
import Foundation
import OSLog
import os

/// The Vosk C API (Alpha Cephei, Apache-2.0) and its small English model,
/// loaded at runtime from `Resources/Vosk` in the app or `build/vendor/Vosk`
/// in a checkout (`ThirdParty/Vosk/fetch.sh`). One model is shared; each
/// recognizer belongs to one thread at a time.
final class Vosk: @unchecked Sendable {
    typealias Handle = OpaquePointer

    private let model: Handle
    private let findWord: @convention(c) (Handle, UnsafePointer<CChar>) -> Int32
    private let newRecognizer: @convention(c) (Handle, Float, UnsafePointer<CChar>) -> Handle?
    private let setWords: @convention(c) (Handle, Int32) -> Void
    private let acceptWaveform: @convention(c) (Handle, UnsafePointer<Int16>, Int32) -> Int32
    private let partialResult: @convention(c) (Handle) -> UnsafePointer<CChar>?
    private let result: @convention(c) (Handle) -> UnsafePointer<CChar>?
    private let finalResult: @convention(c) (Handle) -> UnsafePointer<CChar>?
    private let reset: @convention(c) (Handle) -> Void
    private let freeRecognizer: @convention(c) (Handle) -> Void

    private static let loaded = NSLock()
    nonisolated(unsafe) private static var cached: Vosk?

    static func shared() throws -> Vosk {
        loaded.lock(); defer { loaded.unlock() }
        if let cached { return cached }
        guard let directory = directory() else { throw VoiceError("The wake-word engine is missing from this build.") }
        let vosk = try Vosk(directory: directory)
        cached = vosk
        return vosk
    }

    static func directory() -> URL? {
        let bundle = Bundle.main
        let bundled = bundle.resourceURL?.appendingPathComponent("Vosk", isDirectory: true)
        #if DEBUG
        let checkout = AppBundleLayout.current != nil ? nil : URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("build/vendor/Vosk", isDirectory: true)
        let candidates = [bundled, checkout]
        #else
        let candidates = [bundled]
        #endif
        return candidates.compactMap { $0 }.first {
            FileManager.default.fileExists(atPath: $0.appendingPathComponent("libvosk.dylib").path)
                && FileManager.default.fileExists(atPath: $0.appendingPathComponent("model/am/final.mdl").path)
        }
    }

    private init(directory: URL) throws {
        guard let library = dlopen(directory.appendingPathComponent("libvosk.dylib").path, RTLD_NOW | RTLD_LOCAL) else {
            throw VoiceError("The wake-word engine can't load: \(String(cString: dlerror()))")
        }
        func symbol<T>(_ name: String, _: T.Type) throws -> T {
            guard let pointer = dlsym(library, name) else { throw VoiceError("The wake-word engine is missing \(name).") }
            return unsafeBitCast(pointer, to: T.self)
        }
        try symbol("vosk_set_log_level", (@convention(c) (Int32) -> Void).self)(-1)
        let newModel = try symbol("vosk_model_new", (@convention(c) (UnsafePointer<CChar>) -> Handle?).self)
        findWord = try symbol("vosk_model_find_word", (@convention(c) (Handle, UnsafePointer<CChar>) -> Int32).self)
        newRecognizer = try symbol("vosk_recognizer_new_grm", (@convention(c) (Handle, Float, UnsafePointer<CChar>) -> Handle?).self)
        setWords = try symbol("vosk_recognizer_set_words", (@convention(c) (Handle, Int32) -> Void).self)
        acceptWaveform = try symbol("vosk_recognizer_accept_waveform_s", (@convention(c) (Handle, UnsafePointer<Int16>, Int32) -> Int32).self)
        partialResult = try symbol("vosk_recognizer_partial_result", (@convention(c) (Handle) -> UnsafePointer<CChar>?).self)
        result = try symbol("vosk_recognizer_result", (@convention(c) (Handle) -> UnsafePointer<CChar>?).self)
        finalResult = try symbol("vosk_recognizer_final_result", (@convention(c) (Handle) -> UnsafePointer<CChar>?).self)
        reset = try symbol("vosk_recognizer_reset", (@convention(c) (Handle) -> Void).self)
        freeRecognizer = try symbol("vosk_recognizer_free", (@convention(c) (Handle) -> Void).self)
        guard let model = newModel(directory.appendingPathComponent("model").path) else {
            throw VoiceError("The wake-word model can't load.")
        }
        self.model = model
    }

    /// Whether the model can hear `word`; a grammar silently drops any it can't.
    func knows(_ word: String) -> Bool { findWord(model, word) >= 0 }

    /// A recognizer that may only hear the given phrases, or `[unk]`.
    final class Recognizer {
        private let vosk: Vosk
        private let handle: Handle
        private let sampleRate: Double
        private var fed = 0

        init(_ vosk: Vosk, sampleRate: Double, phrases: [String], words: Bool = false) throws {
            let grammar = String(decoding: try JSONSerialization.data(withJSONObject: phrases + ["[unk]"]), as: UTF8.self)
            guard let handle = vosk.newRecognizer(vosk.model, Float(sampleRate), grammar) else {
                throw VoiceError("The wake-word recognizer can't start.")
            }
            if words { vosk.setWords(handle, 1) }
            self.vosk = vosk
            self.handle = handle
            self.sampleRate = sampleRate
        }

        deinit { vosk.freeRecognizer(handle) }

        /// Feeds audio and returns what the recognizer hears so far: the
        /// finished utterance when one ended, else the partial one.
        func hear(_ samples: [Int16]) -> String {
            accept(samples) ? Self.decode(vosk.result(handle)).text ?? "" : Self.decode(vosk.partialResult(handle)).partial ?? ""
        }

        /// Decodes a whole clip and returns its words, then starts over.
        /// Vosk times words from the recognizer's first sample ever, across
        /// restarts, so each `end` is moved back to the clip's start.
        func words(in samples: [Int16]) -> [Word] {
            let start = Double(fed) / sampleRate
            accept(samples)
            defer { restart() }
            return (Self.decode(vosk.finalResult(handle)).result ?? []).map { word in
                var word = word
                word.end = word.end.map { $0 - start }
                return word
            }
        }

        func restart() { vosk.reset(handle) }

        @discardableResult
        private func accept(_ samples: [Int16]) -> Bool {
            samples.withUnsafeBufferPointer { buffer in
                guard let data = buffer.baseAddress, let count = Int32(exactly: buffer.count) else { return false }
                fed += buffer.count
                return vosk.acceptWaveform(handle, data, count) != 0
            }
        }

        /// `end` is seconds from the start of the clip `words(in:)` decoded.
        struct Word: Decodable { var word: String; var conf: Double; var end: Double? }
        private struct Output: Decodable { var text: String?; var partial: String?; var result: [Word]? }

        private static func decode(_ json: UnsafePointer<CChar>?) -> Output {
            guard let json else { return Output() }
            return (try? JSONDecoder().decode(Output.self, from: Data(String(cString: json).utf8))) ?? Output()
        }
    }
}

/// Hears "Hey <name>" in 16 kHz mono audio, in two passes over Vosk.
/// A listener that knows only the wake phrase runs on every buffer. When it
/// hears the phrase, the 2.5 s before and 1 s after are decoded again by a
/// checker that also knows "Hey <first name>" for every name in the system
/// list (`/usr/share/dict/propernames`), so "Hey Jack" isn't taken for
/// "Hey Jake", plus everyday words that sound like the name ("Hey remedy"
/// for Remy). The phrase counts when each word scores at least 0.6.
/// What the wake word heard. `hit` is the checker's early read of a
/// listener match, 0.7 s before it confirms it or not; `confirmed`
/// carries where the phrase ended (seconds before the audio fed so far,
/// from the spotter; an uptime moment, from the detector).
enum WakeEvent: Sendable, Equatable {
    case hit
    case confirmed(at: TimeInterval)
    case unconfirmed(heardNothing: Bool)
    static func confirmed(phraseEndedBefore back: TimeInterval) -> WakeEvent { .confirmed(at: back) }
}

struct WakeClipDiagnostics {
    private var marks: [(frame: Int, gaps: Int, underruns: Int)] = []
    private var received = 0
    private var previousEnd: TimeInterval?

    var gaps: Int { marks.reduce(0) { $0 + $1.gaps } }
    var underruns: Int { marks.reduce(0) { $0 + $1.underruns } }

    mutating func record(frames: Int, retaining: Int, inputStart: TimeInterval?, inputEnd: TimeInterval?, underrun: Bool) {
        let gap = if let inputStart, let previousEnd { inputStart - previousEnd > 0.002 } else { false }
        previousEnd = inputEnd
        if gap || underrun {
            if let index = marks.indices.last, marks[index].frame == received {
                marks[index].gaps += gap ? 1 : 0
                marks[index].underruns += underrun ? 1 : 0
            } else {
                marks.append((received, gap ? 1 : 0, underrun ? 1 : 0))
            }
        }
        received += frames
        marks.removeAll { $0.frame < received - retaining }
    }

    static func levels(in samples: [Int16]) -> (peakDBFS: Int, rmsDBFS: Int) {
        var peak = 0.0
        var squares = 0.0
        for sample in samples {
            let value = Double(sample) / 32_768
            peak = max(peak, abs(value))
            squares += value * value
        }
        let rms = sqrt(squares / Double(max(1, samples.count)))
        return (Int((20 * log10(max(peak, 1e-6))).rounded()), Int((20 * log10(max(rms, 1e-6))).rounded()))
    }
}

/// What the spotter needs from a recognizer: Vosk's in the app, a scripted one in tests.
protocol WakeRecognizer: AnyObject {
    func hear(_ samples: [Int16]) -> String
    func words(in samples: [Int16]) -> [Vosk.Recognizer.Word]
    func restart()
}

extension Vosk.Recognizer: WakeRecognizer {}

final class WakePhraseSpotter {
    static let sampleRate = 16_000.0
    static let confidence = 0.6

    let phrase: [String]
    private let listener: any WakeRecognizer
    private let checker: any WakeRecognizer
    private let before = Int(sampleRate * 2.5)
    private let after = Int(sampleRate * 1.0)
    /// When the checker takes its early look, after the listener's match;
    /// also the least time between two listener matches that both count.
    private let early = Int(sampleRate * 0.3)
    private var recent: [Int16] = []
    /// Samples fed since the last reset.
    private var fed = 0
    /// The listener's matches the checker hasn't decided yet, oldest first.
    /// The listener keeps hearing while one is checked, so "Hey Remy" said
    /// just after a false "hey <word>" (130 an hour on TV audio, KAR-194)
    /// is checked on its own clip instead of falling in a deaf second (KAR-505).
    private var hits: [Hit] = []
    private var diagnostics = WakeClipDiagnostics()

    private struct Hit {
        let at: Int
        let text: String
        let uptime: TimeInterval
        var previewed = false
    }

    /// The listener heard the phrase and the checker is waiting for the
    /// second after it.
    var confirming: Bool { !hits.isEmpty }

    convenience init(name: String, vosk: Vosk) throws {
        let words = Self.words(name)
        guard !words.isEmpty else { throw VoiceError("The assistant needs a name.") }
        if let unknown = words.first(where: { !vosk.knows($0) }) {
            throw VoiceError("The wake word can't hear \"\(unknown)\". Pick another name.")
        }
        let phrase = ["hey"] + words
        let wake = phrase.joined(separator: " ")
        let listener = try Vosk.Recognizer(vosk, sampleRate: Self.sampleRate, phrases: [wake])
        let checker = try Vosk.Recognizer(vosk, sampleRate: Self.sampleRate,
                                          phrases: [wake] + (Self.rivals(excluding: Set(words + words.flatMap { Self.yields[$0] ?? [] }))
                                                             + words.flatMap { Self.soundAlikes[$0] ?? [] })
                                            .filter(vosk.knows).map { "hey \($0)" }, words: true)
        self.init(phrase: phrase, listener: listener, checker: checker)
    }

    init(phrase: [String], listener: any WakeRecognizer, checker: any WakeRecognizer) {
        self.phrase = phrase
        self.listener = listener
        self.checker = checker
    }

    /// Forgets audio and any phrase still being confirmed, so audio heard
    /// before a stop can't complete a wake after the next start.
    func reset() {
        recent = []
        hits = []
        diagnostics = WakeClipDiagnostics()
        listener.restart()
    }

    /// Lowercased words of a typed name, as the model spells them.
    static func words(_ name: String) -> [String] {
        name.lowercased()
            .components(separatedBy: CharacterSet.letters.union(CharacterSet(charactersIn: "'")).inverted)
            .filter { !$0.isEmpty }
    }

    /// Everyday words the checker must tell apart from a name. Measured on
    /// 20 system voices, "Hey remedy" woke "Hey Remy" 9 times in 20 without
    /// it and never with it; broader lists cost too many real wakes.
    static let soundAlikes = ["remy": ["remedy"]]

    /// System-list names the checker leaves out for a name because they
    /// steal its real wakes. Over 252 clips on 28 system voices (clean, 10
    /// and 5 dB), dropping these five took "Hey Remy" from 79 to 82 of 84
    /// clean and 203 to 220 overall, with no added false wake in 15.8 h of
    /// room audio. Said aloud, "Hey Raman/Winnie/Raymond/Ray/Randy" still
    /// read as a nearer name and woke it 0 times in 420 clips (KAR-102).
    static let yields = ["remy": ["raman", "winnie", "raymond", "ray", "randy"]]

    static func rivals(excluding names: Set<String>) -> [String] {
        guard let list = try? String(contentsOfFile: "/usr/share/dict/propernames", encoding: .utf8) else { return [] }
        return Set(list.split(whereSeparator: \.isNewline).map { $0.lowercased() }
            .filter { $0.allSatisfy(\.isLetter) && !names.contains($0) }).sorted()
    }

    /// Feeds 16 kHz mono audio. Once per heard wake phrase, returns how
    /// many seconds before the end of the audio fed so far the phrase
    /// ended. Confirming takes a second past the listener's hit, which
    /// itself lags when the person goes straight on ("Hey Remy open
    /// Calendar"), so the request starts where the phrase ended.
    func accept(_ samples: [Int16], inputStart: TimeInterval? = nil, inputEnd: TimeInterval? = nil, underrun: Bool = false) -> WakeEvent? {
        diagnostics.record(frames: samples.count, retaining: before + after, inputStart: inputStart, inputEnd: inputEnd, underrun: underrun)
        recent += samples
        if recent.count > before + after { recent.removeFirst(recent.count - before - after) }
        fed += samples.count
        let text = listener.hear(samples)
        if Self.contains(phrase, in: text.split(separator: " ").map(String.init)) {
            listener.restart()
            if hits.last.map({ fed - $0.at >= early }) ?? true {
                hits.append(Hit(at: fed, text: text, uptime: ProcessInfo.processInfo.systemUptime))
            }
        }
        guard let hit = hits.first else { return nil }
        guard fed - hit.at >= after else { return preview(hit) }
        hits.removeFirst()
        let heard = checker.words(in: checkerClip)
        let end = confirmed(heard, window: recent)
        logClip(hit, phase: "confirm", matched: end != nil)
        guard let end else { return .unconfirmed(heardNothing: heard.isEmpty) }
        hits = []
        return .confirmed(phraseEndedBefore: max(0, Double(recent.count) / Self.sampleRate - end))
    }

    /// The listener, which knows only the wake phrase, matches any "hey
    /// <word>": 130 times an hour in 7.3 h of TV and meeting audio. So a
    /// match alone doesn't prewarm Live; `hit` comes only once the checker
    /// already hears the phrase 0.3 s in: once in those 7.3 h, while 294 of
    /// 295 synthetic "Hey Remy" wakes still prewarmed (KAR-194).
    private func preview(_ hit: Hit) -> WakeEvent? {
        guard !hit.previewed, fed - hit.at >= early else { return nil }
        hits[0].previewed = true
        let heard = checker.words(in: checkerClip)
        let matched = Self.contains(phrase, in: heard.map(\.word))
        logClip(hit, phase: "preview", matched: matched)
        return matched ? .hit : nil
    }

    private var checkerClip: [Int16] { recent + [Int16](repeating: 0, count: Int(Self.sampleRate / 2)) }

    func recordUnderrun(inputStart: TimeInterval, inputEnd: TimeInterval) {
        diagnostics.record(frames: 0, retaining: before + after, inputStart: inputStart, inputEnd: inputEnd, underrun: true)
    }

    private func logClip(_ listenerHit: Hit, phase: String, matched: Bool) {
        let levels = WakeClipDiagnostics.levels(in: recent)
        let elapsed = Int((ProcessInfo.processInfo.systemUptime - listenerHit.uptime) * 1_000)
        let paddedFrames = recent.count + Int(Self.sampleRate / 2)
        Self.log.notice("wake_checker_clip phase=\(phase, privacy: .public) matched=\(matched, privacy: .public) clip_frames=\(paddedFrames, privacy: .public) mic_frames=\(self.recent.count, privacy: .public) peak_dbfs=\(levels.peakDBFS, privacy: .public) rms_dbfs=\(levels.rmsDBFS, privacy: .public) gaps=\(self.diagnostics.gaps, privacy: .public) underruns=\(self.diagnostics.underruns, privacy: .public) since_listener_ms=\(elapsed, privacy: .public) listener=\(listenerHit.text, privacy: .public)")
    }

    /// Where in `window` the phrase ended, in seconds, when the checker
    /// hears it; the listener's hit when Vosk gives no word times.
    private func confirmed(_ heard: [Vosk.Recognizer.Word], window: [Int16]) -> TimeInterval? {
        let span = heard.indices.map { heard[$0...].prefix(phrase.count) }
            .first { $0.map(\.word) == phrase && $0.allSatisfy { $0.conf >= Self.confidence } }
        let words = heard.map { "\($0.word):\(($0.conf * 100).rounded() / 100)" }.joined(separator: " ")
        guard let span else {
            Self.log.notice("wake_word_unconfirmed heard=\(words, privacy: .public)")
            return nil
        }
        Self.log.notice("wake_word_confirmed heard=\(words, privacy: .public)")
        return span.last?.end ?? Double(window.count - after) / Self.sampleRate
    }

    private static let log = Logger(subsystem: "com.karanvirkang.remy", category: "wake-word")

    private static func contains(_ phrase: [String], in words: [String]) -> Bool {
        words.count >= phrase.count && (0...(words.count - phrase.count)).contains { Array(words[$0..<$0 + phrase.count]) == phrase }
    }
}

/// The wake-word engine for Standby. It hears the voice lane's own
/// microphone tap (the chosen microphone), converts it to 16 kHz and
/// spots on a background queue. Nothing leaves the Mac.
final class VoskWakeWordDetector: WakeWordDetecting, @unchecked Sendable {
    private let queue = DispatchQueue(label: "com.karanvirkang.remy.wake-word", qos: .userInitiated)
    private let output = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: WakePhraseSpotter.sampleRate,
                                       channels: 1, interleaved: true)
    private let listening = OSAllocatedUnfairLock(initialState: false)
    /// When the engine last looked at a buffer, or was started.
    private let spotted = OSAllocatedUnfairLock(initialState: ProcessInfo.processInfo.systemUptime)
    /// Its model is loading, which can take a while on a busy Mac.
    private let loading = OSAllocatedUnfairLock(initialState: false)
    /// Started, with its model loaded.
    private let ready = OSAllocatedUnfairLock(initialState: false)
    private let available: @Sendable () -> Bool
    private let makeSpotter: @Sendable (String) throws -> WakePhraseSpotter
    private var spotter: WakePhraseSpotter?
    private var spotterName = ""
    private var converter: AVAudioConverter?
    private var heard: (@MainActor (WakeEvent) -> Void)?

    init(available: @escaping @Sendable () -> Bool = { Vosk.directory() != nil },
         makeSpotter: @escaping @Sendable (String) throws -> WakePhraseSpotter = {
             try WakePhraseSpotter(name: $0, vosk: Vosk.shared())
         }) {
        self.available = available
        self.makeSpotter = makeSpotter
    }

    /// The model loads on the detector's queue, so the first start returns
    /// before it's ready and audio heard meanwhile is skipped.
    func start(name: String, heard: @escaping @MainActor (WakeEvent) -> Void) throws {
        try start(name: name, onFailure: { _ in }, heard: heard)
    }

    func start(name: String, onFailure: @escaping @MainActor @Sendable (String) -> Void,
               heard: @escaping @MainActor (WakeEvent) -> Void) throws {
        guard available() else { throw VoiceError("The wake-word engine is missing from this build.") }
        guard output != nil else { throw VoiceError("Couldn't create the wake-word audio format.") }
        spotted.withLock { $0 = ProcessInfo.processInfo.systemUptime }
        listening.withLock { $0 = true }
        ready.withLock { $0 = false }
        queue.async {
            do {
                if let spotter = self.spotter, self.spotterName == name { spotter.reset() }
                else {
                    self.spotter = nil
                    let began = Date()
                    self.loading.withLock { $0 = true }
                    defer { self.loading.withLock { $0 = false } }
                    self.spotter = try self.makeSpotter(name)
                    self.spotterName = name
                    Self.log.notice("wake_word_ready seconds=\(Date().timeIntervalSince(began), privacy: .public)")
                }
                self.converter = nil
                self.heard = heard
                self.spotted.withLock { $0 = ProcessInfo.processInfo.systemUptime }
                self.ready.withLock { $0 = true }
            } catch {
                Self.log.error("wake word unavailable: \(error.localizedDescription, privacy: .private)")
                Task { @MainActor in onFailure("Remy couldn't load the wake-word engine. Starting it again.") }
            }
        }
    }

    private static let log = Logger(subsystem: "com.karanvirkang.remy", category: "wake-word")

    /// Started and not stopped since. A microphone restart leaves it so:
    /// the same recognizers keep hearing across the gap (KAR-505).
    var isListening: Bool { listening.withLock { $0 } }

    /// Listening with its model loaded: a restart that replaced it worked.
    var isReady: Bool { isListening && ready.withLock { $0 } }

    /// When the engine last looked at a buffer (or was started); infinitely
    /// far ahead while it isn't listening or its model is loading, so a slow
    /// load on a busy Mac never reads as stuck.
    var spottedAt: TimeInterval {
        guard listening.withLock({ $0 }), !loading.withLock({ $0 }) else { return .infinity }
        return spotted.withLock { $0 }
    }

    func problem(with name: String) -> String? {
        if let problem = AssistantName.problem(with: name) { return problem }
        guard let vosk = try? Vosk.shared() else { return "The wake-word engine is missing from this build." }
        guard let unknown = WakePhraseSpotter.words(name).first(where: { !vosk.knows($0) }) else { return nil }
        return "Remy can't listen for “\(unknown.capitalized)” reliably yet. Pick a common name, like Nova or Max."
    }

    func stop() {
        listening.withLock { $0 = false }
        ready.withLock { $0 = false }
        queue.async { self.heard = nil }
    }

    func hear(_ buffer: AVAudioPCMBuffer, at time: AVAudioTime) {
        guard listening.withLock({ $0 }), time.isHostTimeValid, let copy = Self.copy(buffer) else { return }
        let ended = AVAudioTime.seconds(forHostTime: time.hostTime) + Double(buffer.frameLength) / buffer.format.sampleRate
        queue.async { self.spot(copy, endingAt: ended) }
    }

    private func spot(_ buffer: AVAudioPCMBuffer, endingAt ended: TimeInterval) {
        guard let spotter, let heard, let output else { return }
        spotted.withLock { $0 = ProcessInfo.processInfo.systemUptime }
        let began = ended - Double(buffer.frameLength) / buffer.format.sampleRate
        if converter?.inputFormat != buffer.format { converter = AVAudioConverter(from: buffer.format, to: output) }
        guard let converter,
              let converted = AVAudioPCMBuffer(pcmFormat: output, frameCapacity:
                AVAudioFrameCount(Double(buffer.frameLength) * output.sampleRate / buffer.format.sampleRate) + 16) else {
            spotter.recordUnderrun(inputStart: began, inputEnd: ended)
            return
        }
        var fed = false
        let status = converter.convert(to: converted, error: nil) { _, status in
            if fed { status.pointee = .noDataNow; return nil }
            fed = true
            status.pointee = .haveData
            return buffer
        }
        guard let channel = converted.int16ChannelData?[0] else {
            spotter.recordUnderrun(inputStart: began, inputEnd: ended)
            return
        }
        let samples = Array(UnsafeBufferPointer(start: channel, count: Int(converted.frameLength)))
        guard let event = spotter.accept(samples, inputStart: began, inputEnd: ended, underrun: status == .error || samples.isEmpty)
        else { return }
        switch event {
        case .confirmed(let back): Task { @MainActor in heard(.confirmed(at: ended - back)) }
        default: Task { @MainActor in heard(event) }
        }
    }

    private static func copy(_ buffer: AVAudioPCMBuffer) -> AVAudioPCMBuffer? {
        guard let copy = AVAudioPCMBuffer(pcmFormat: buffer.format, frameCapacity: buffer.frameLength) else { return nil }
        copy.frameLength = buffer.frameLength
        let source = UnsafeMutableAudioBufferListPointer(buffer.mutableAudioBufferList)
        let target = UnsafeMutableAudioBufferListPointer(copy.mutableAudioBufferList)
        for index in source.indices {
            guard let from = source[index].mData, let to = target[index].mData else { return nil }
            memcpy(to, from, Int(min(source[index].mDataByteSize, target[index].mDataByteSize)))
        }
        return copy
    }
}
