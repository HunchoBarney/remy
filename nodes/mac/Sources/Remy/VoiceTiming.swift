import AppKit
import Foundation
import os

/// The brain's own time for one request (`reply.ms`) and its `reply.marks`: whole ms after it began the request when
/// its context was ready, its first model call answered and its first tool call went out (docs/node-protocol.md).
struct BrainMarks: Equatable {
    static let keys: Set<String> = ["context_ms", "first_model_ms", "first_call_ms"]
    let ms: Int
    let marks: [String: Int]

    init(ms: Int, marks: [String: Int]) {
        self.ms = ms
        self.marks = marks.filter { Self.keys.contains($0.key) && $0.value >= 0 }
    }

    init?(reply: JSONValue) {
        guard let ms = reply["ms"]?.integer, ms >= 0 else { return nil }
        self.init(ms: ms, marks: (reply["marks"]?.object ?? [:]).compactMapValues(\.integer))
    }
}

/// Each voice turn's timeline (`TurnTiming.timeline`, KAR-506): one content-free JSON line per turn in
/// ~/Library/Logs/Remy/voice-timing.jsonl, and voice-timing.txt, a readout of the latest turns with each mark's median
/// and 90th percentile, rewritten after every turn so an acceptance session can read it. The same line goes to the
/// unified log as `voice_timing`. Marks are ms after his last word; nothing he said is in either file.
final class VoiceTimingLog: @unchecked Sendable {
    static let shared = VoiceTimingLog()
    private static let log = Logger(subsystem: "com.karanvirkang.remy", category: "voice")
    /// How many of the latest turns the readout covers.
    static let keep = 40
    private static let limit = 1 << 20
    /// The order marks happen in, for the readout.
    static let order = ["end_of_speech", "delegated", "transcript_tail", "transcript_final", "request_sent", "brain_received",
                        "context_ready", "planner_first", "tool_dispatch", "tool_start", "quick_ack", "first_audio", "tool_end",
                        "done", "reply_received", "result_spoken"]

    let file: URL
    let readout: URL
    private let queue = DispatchQueue(label: "com.karanvirkang.remy.voice-timing", qos: .utility)
    /// The latest timelines and interruptions, touched only on `queue`.
    private var rows: [[String: Any]] = []
    private var interruptions: [Int] = []

    init(directory: URL = RequestLog.folder) {
        file = directory.appending(path: "voice-timing.jsonl")
        readout = directory.appending(path: "voice-timing.txt")
    }

    func write(_ timeline: [String: Any]) {
        var line = timeline
        line["at"] = ISO8601DateFormatter.string(from: Date(), timeZone: .current, formatOptions: [.withInternetDateTime, .withFractionalSeconds])
        guard JSONSerialization.isValidJSONObject(line), var data = try? JSONSerialization.data(withJSONObject: line, options: [.sortedKeys]) else { return }
        data.append(0x0A)
        Self.log.notice("voice_timing \(Self.line(timeline), privacy: .public)")
        let file = file, readout = readout, row = line, bytes = data
        queue.async {
            let manager = FileManager.default
            try? manager.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
            if let size = (try? manager.attributesOfItem(atPath: file.path))?[.size] as? Int, size > Self.limit {
                let old = file.deletingPathExtension().appendingPathExtension("1.jsonl")
                try? manager.removeItem(at: old)
                try? manager.moveItem(at: file, to: old)
            }
            if let handle = try? FileHandle(forWritingTo: file) {
                defer { try? handle.close() }
                _ = try? handle.seekToEnd()
                try? handle.write(contentsOf: bytes)
            } else {
                manager.createFile(atPath: file.path, contents: bytes, attributes: [.posixPermissions: 0o600])
            }
            if let ms = row["interrupt_ms"] as? Int {
                self.interruptions = Array((self.interruptions + [ms]).suffix(Self.keep))
            } else {
                self.rows = Array((self.rows + [row]).suffix(Self.keep))
            }
            try? Data(Self.readout(self.rows, interruptions: self.interruptions).utf8).write(to: readout, options: .atomic)
        }
    }

    /// Waits for the writes so far (tests).
    func flush() { queue.sync {} }

    static func marks(_ row: [String: Any]) -> [String: Int] { row["marks"] as? [String: Int] ?? [:] }

    /// One turn on one line, its marks in the order they happened.
    static func line(_ row: [String: Any]) -> String {
        var parts = ["path=\(row["path"] as? String ?? "?")"]
        if let heard = row["heard_ms"] as? Int { parts.append("heard=\(heard)") }
        if let interrupt = row["interrupt_ms"] as? Int { parts.append("interrupt=\(interrupt)") }
        parts += marks(row).sorted { ($0.value, rank($0.key)) < ($1.value, rank($1.key)) }.map { "\($0.key)=\($0.value)" }
        return parts.joined(separator: " ")
    }

    private static func rank(_ mark: String) -> Int { order.firstIndex(of: mark) ?? order.count }

    /// Nearest-rank percentile of `values`.
    static func percentile(_ values: [Int], _ p: Double) -> Int? {
        guard !values.isEmpty else { return nil }
        let sorted = values.sorted()
        return sorted[min(sorted.count - 1, max(0, Int((p * Double(sorted.count)).rounded(.up)) - 1))]
    }

    /// The readout: how many turns were heard within the ack target, each mark's median and 90th percentile, and the latest turns.
    static func readout(_ rows: [[String: Any]], interruptions: [Int] = []) -> String {
        let judged = rows.compactMap { $0["within_budget"] as? Bool }
        var lines = ["Remy voice timing: the latest \(rows.count) turns, in ms after his last word.",
                     "Heard within \(TurnTiming.ackBudgetMs) ms (a quick ack, Live's first word, or a Mac command done): \(judged.filter { $0 }.count) of \(judged.count) turns."]
        let heard = rows.compactMap { $0["heard_ms"] as? Int }
        if let p50 = percentile(heard, 0.5), let p90 = percentile(heard, 0.9) { lines.append("heard: p50 \(p50), p90 \(p90)") }
        if let p50 = percentile(interruptions, 0.5), let p90 = percentile(interruptions, 0.9) {
            lines.append("Quiet after he talked over Remy: p50 \(p50), p90 \(p90), n \(interruptions.count)")
        }
        func cell(_ value: Int, _ width: Int) -> String { String(repeating: " ", count: max(0, width - String(value).count)) + String(value) }
        lines += ["", "mark".padding(toLength: 18, withPad: " ", startingAt: 0) + "   p50    p90     n"]
        let names = Set(rows.flatMap { marks($0).keys }).sorted { rank($0) == rank($1) ? $0 < $1 : rank($0) < rank($1) }
        for name in names {
            let values = rows.compactMap { marks($0)[name] }
            guard let p50 = percentile(values, 0.5), let p90 = percentile(values, 0.9) else { continue }
            lines.append(name.padding(toLength: 18, withPad: " ", startingAt: 0) + cell(p50, 6) + cell(p90, 7) + cell(values.count, 6))
        }
        lines += ["", "Newest first:"] + rows.reversed().map { line($0) }
        return lines.joined(separator: "\n") + "\n"
    }
}

/// How long Live's voice went on after he began talking over it, from the two sounds themselves: the end of the loud
/// part of Live's incoming audio, less the start of his speech as the relay heard it. Both are on the uptime clock.
/// Playout after the audio arrives isn't included. A sentence Live finished on its own just after he spoke counts too:
/// nothing on the wire tells the two apart. One that ends less than `settle` before the talk closes isn't counted.
struct InterruptionMeter {
    /// One stretch of Live's voice, without a pause as long as `settle`.
    struct Spoke: Sendable {
        let from: TimeInterval
        let to: TimeInterval

        /// The milliseconds Live went on after he began talking over it, or nil if he didn't.
        func interrupted(by his: SpeechTimeline) -> Int? {
            his.runs.first {
                $0.lowerBound > from && $0.lowerBound <= to && to - $0.lowerBound <= InterruptionMeter.longest
                    && $0.upperBound - $0.lowerBound >= LiveInputRelay.shortestWord
            }.map { Int(((to - $0.lowerBound) * 1000).rounded()) }
        }
    }

    /// Live's voice has stopped, not paused between sentences, after this long without sound.
    static let settle: TimeInterval = 0.7
    /// Live talking on for longer than this wasn't interrupted: it took his words for agreement, or the room.
    static let longest: TimeInterval = 3
    /// Quieter than this is silence.
    static let audible: Float = 0.003

    private var began: TimeInterval?
    private var lastLoud: TimeInterval = 0

    /// One buffer of Live's voice, on the thread that plays it, so nothing here waits. Returns what Live said once it has stopped.
    mutating func voice(level: Float, at now: TimeInterval) -> Spoke? {
        var stopped: Spoke?
        if let start = began, now - lastLoud >= Self.settle {
            stopped = Spoke(from: start, to: lastLoud)
            began = nil
        }
        if level >= Self.audible {
            if began == nil { began = now }
            lastLoud = now
        }
        return stopped
    }
}

/// A short sound once Remy has heard a request it can't answer within about a second (KAR-506): a command running on
/// the Mac that isn't done `after` seconds past his last word, or a request the Mac hands to Live once he has paused,
/// which still has to connect before it can say anything. A request Live hears itself gets Live's own "On it." instead.
/// On unless `defaults write com.karanvirkang.remy voice.quickAck -bool false`.
enum QuickAck {
    static let key = "voice.quickAck"
    /// Seconds after his last word: with the sound's own start, this keeps the ack inside the 1.5 s target.
    static let after: TimeInterval = 1.2

    static func enabled(_ defaults: UserDefaults = .standard) -> Bool { defaults.object(forKey: key) as? Bool ?? true }

    /// A command that starts late (the Mac's words took a while) still gets this long to finish before the sound.
    static let grace: TimeInterval = 0.15

    /// How long from `now` until a command still running should be acknowledged.
    static func delay(lastWord: TimeInterval, now: TimeInterval) -> TimeInterval { max(grace, lastWord + after - now) }

    @MainActor static func play() {
        guard let sound = NSSound(named: NSSound.Name("Tink")) else { return }
        sound.volume = 0.4
        sound.play()
    }
}

/// The brain link's reconnect backoff, which a request waiting for a connection cuts short (KAR-506): a request said
/// while the link sleeps between attempts (after the Mac wakes, or the network comes back) goes out on an attempt made
/// now, not after the rest of a backoff that can reach 30 s, longer than the 20 s a request is held.
@MainActor
final class RetryWait {
    private let pause: @Sendable (Duration) async -> Void
    private var sleeping: Task<Void, Never>?
    /// How many waits were cut short.
    private(set) var cut = 0
    var waiting: Bool { sleeping != nil }

    init(pause: @escaping @Sendable (Duration) async -> Void = { _ = try? await Task.sleep(for: $0) }) {
        self.pause = pause
    }

    /// Waits `duration`, or until `now()`. False when the calling task was cancelled.
    func wait(_ duration: Duration) async -> Bool {
        let sleep = Task { [pause] in await pause(duration) }
        sleeping = sleep
        await withTaskCancellationHandler { await sleep.value } onCancel: { sleep.cancel() }
        if sleeping == sleep { sleeping = nil }
        return !Task.isCancelled
    }

    func now() {
        guard let sleeping else { return }
        self.sleeping = nil
        cut += 1
        sleeping.cancel()
    }
}
