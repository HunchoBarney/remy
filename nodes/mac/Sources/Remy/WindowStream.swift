import Foundation

/// The one window a live screen session's video follows: the permitted foreground window the watch already chose (its
/// owner, window and frame), never a display, another app or another window.
struct VideoTarget: Equatable, Sendable {
    let pid: Int32
    let windowID: Int
    let frame: CGRect

    func sameWindow(_ other: VideoTarget?) -> Bool {
        other.map { $0.pid == pid && $0.windowID == windowID } ?? false
    }

    /// The stream's output size: the window's pixels at `scale`, shrunk so the long edge is at most `edge`.
    func outputSize(scale: Double, edge: Int) -> (width: Int, height: Int) {
        let width = Double(frame.width) * max(1, scale), height = Double(frame.height) * max(1, scale)
        let factor = min(1, Double(edge) / max(width, height, 1))
        return (max(2, Int((width * factor).rounded())), max(2, Int((height * factor).rounded())))
    }
}

/// What one stream callback says, without its pixels: the frame's status, when it was on screen, and the union of the
/// areas the system reports changed in it (output pixels).
struct VideoFrame: Equatable, Sendable {
    enum Status: Sendable { case complete, idle, blank, suspended, started, stopped }

    let stream: UInt64
    var status: Status
    var displayed: ContinuousClock.Instant
    var dirty: CGRect?
    /// How many callbacks this frame stands for after merging ones the main actor hadn't taken yet.
    var merged = 1

    /// The newer of two frames, keeping every change it stands for: a change followed by idle frames is still that change
    /// (with its own display time), and changed areas add up.
    func merging(_ newer: VideoFrame) -> VideoFrame {
        var next = newer
        next.merged = merged + newer.merged
        guard status == .complete else { return next }
        switch newer.status {
        case .complete:
            next.dirty = [dirty, newer.dirty].compactMap { $0 }.reduce(nil) { $0?.union($1) ?? $1 }
        case .idle, .started:
            next.status = .complete
            next.dirty = dirty
            next.displayed = displayed
        case .blank, .suspended, .stopped:
            break
        }
        return next
    }

    var changes: Bool { status == .complete && dirty.map { !$0.isEmpty } == true }
}

/// The latest-only hand-off from a stream's callback queue to the main actor: at most one frame waits, a newer one merges
/// into it, and after `close` nothing more is left or taken.
final class FrameMailbox: @unchecked Sendable {
    private let lock = NSLock()
    private var waiting: VideoFrame?
    private var closed = false

    /// Leaves a frame; true when none was waiting, so the caller schedules one `take`.
    func put(_ frame: VideoFrame) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        guard !closed else { return false }
        let empty = waiting == nil
        waiting = waiting.map { $0.merging(frame) } ?? frame
        return empty
    }

    func take() -> VideoFrame? {
        lock.lock()
        defer { lock.unlock() }
        guard !closed else { return nil }
        let frame = waiting
        waiting = nil
        return frame
    }

    func close() {
        lock.lock()
        closed = true
        waiting = nil
        lock.unlock()
    }
}

/// What starts and stops the native stream for `WindowStream` (ScreenCaptureKit in `WindowVideo`, a fake in tests).
@MainActor
protocol WindowVideoSource: AnyObject {
    /// Streams `target` as stream `id` once the Screen Recording grant is already there and the window is still that
    /// app's on-screen window; throws otherwise. Never asks for a permission.
    func open(_ target: VideoTarget, id: UInt64) async throws
    /// The same window's frame changed while it streams.
    func resize(_ target: VideoTarget, id: UInt64) async
    func close(_ id: UInt64) async
}

/// The live screen session's video of its foreground window, as change events: each new frame of that window that the
/// system says changed wakes the watch (`changed`), so it samples within a frame of any redraw, including ones no
/// accessibility event reports. It keeps no pixels and is never the image a decision sees or an input binds to; those
/// stay the watch's driver captures. It keeps only the newest change, forgets it at every change of window, frame,
/// focus or grant, and drops any callback from a stream it no longer runs or shown before that.
@MainActor
final class WindowStream {
    enum Reason: String, CaseIterable, Sendable { case stopped, revoked, privacy, window, geometry, focus, blank, failed }

    struct Change: Equatable, Sendable {
        let sequence: Int
        let scope: Int
        let displayed: ContinuousClock.Instant
        let received: ContinuousClock.Instant
        let dirty: CGRect?
    }

    struct Report: Equatable, Sendable {
        var frames = 0, changes = 0, idle = 0, late = 0, coalesced = 0
        var opened = 0, refused = 0, failed = 0
        var invalidated: [String: Int] = [:]
        /// From a frame being on screen to the main actor taking it, over the last `window` changes.
        var latencyP50: Duration?, latencyP95: Duration?, latencyMax: Duration?
        /// Between consecutive changes, over the same window.
        var cadenceP50: Duration?
    }

    /// How long after a refused or failed stream the same window is tried again.
    static let retryGap: Duration = .seconds(2)
    static let window = 64

    private let permitted: @MainActor () -> Bool
    weak var source: WindowVideoSource?
    let now: @MainActor () -> ContinuousClock.Instant
    private(set) var active = true
    private(set) var target: VideoTarget?
    private(set) var running: UInt64?
    private var opening: UInt64?
    private var ids: UInt64 = 0
    private(set) var scope = 0
    private var floor: ContinuousClock.Instant
    private(set) var latest: Change?
    /// Whether this session's own driver capture already succeeded. From macOS 15 the first direct capture by an app
    /// raises a one-time alert ("bypass the system private window picker") that takes the front and the keyboard; the
    /// driver skips captures until it has been answered, so a stream started before one of them landed could raise it
    /// over the person's window.
    private(set) var proven = false
    private var refusal: (target: VideoTarget, at: ContinuousClock.Instant)?
    private var counts = Report()
    private var latencies: [Duration] = []
    private var gaps: [Duration] = []
    var changed: (() -> Void)?

    init(permitted: @escaping @MainActor () -> Bool, now: @escaping @MainActor () -> ContinuousClock.Instant = { .now }) {
        self.permitted = permitted
        self.now = now
        self.floor = now()
    }

    /// Follows the watch's current permitted window; nil (no window, a secure field, a password manager, Remy's own)
    /// closes the stream. Cheap when nothing changed, so the watch calls it with every look.
    func follow(_ next: VideoTarget?, focusChanged: Bool = false) {
        guard active else { return }
        guard let next, permitted() else {
            if target != nil || running != nil || opening != nil { end(next == nil ? .privacy : .revoked) }
            return
        }
        guard next.sameWindow(target) else {
            if target != nil { end(.window) }
            target = next
            open(next)
            return
        }
        if next.frame != target?.frame {
            target = next
            invalidate(.geometry)
            if let running, let source { Task { await source.resize(next, id: running) } }
        } else if focusChanged {
            invalidate(.focus)
        }
        if running == nil, opening == nil { open(next) }
    }

    func deliver(_ frame: VideoFrame) {
        let received = now()
        guard active, let running, frame.stream == running else {
            counts.late += frame.merged
            return
        }
        guard permitted() else {
            end(.revoked)
            changed?()
            return
        }
        guard frame.displayed >= floor else {
            counts.late += frame.merged
            return
        }
        counts.frames += frame.merged
        counts.coalesced += frame.merged - 1
        switch frame.status {
        case .complete where frame.changes:
            if let last = latest { Self.keep(&gaps, frame.displayed - last.displayed) }
            Self.keep(&latencies, max(.zero, received - frame.displayed))
            counts.changes += 1
            latest = Change(sequence: counts.changes, scope: scope, displayed: frame.displayed, received: received, dirty: frame.dirty)
            changed?()
        case .complete, .idle, .started:
            counts.idle += 1
        case .blank, .suspended, .stopped:
            invalidate(.blank)
            changed?()
        }
    }

    /// The watch's driver capture of this window succeeded: the stream may start.
    func captured() {
        guard active, !proven else { return }
        proven = true
        if let target, running == nil, opening == nil { open(target) }
    }

    /// The stream stopped on its own (the window closed, the grant went, the system ended it).
    func ended(_ id: UInt64) {
        guard active, id == running || id == opening else { return }
        if id == running { running = nil }
        if id == opening { opening = nil }
        counts.failed += 1
        if let target { refusal = (target, now()) }
        invalidate(.failed)
        if let source { Task { await source.close(id) } }
        changed?()
    }

    /// Ends the video for good: the session stopped, expired or lost its grant.
    func stop() {
        guard active else { return }
        end(.stopped)
        active = false
        changed = nil
    }

    func age(at instant: ContinuousClock.Instant) -> Duration? {
        latest.map { instant - $0.displayed }
    }

    var report: Report {
        var report = counts
        let sorted = latencies.sorted()
        report.latencyP50 = Self.percentile(sorted, 50)
        report.latencyP95 = Self.percentile(sorted, 95)
        report.latencyMax = sorted.last
        report.cadenceP50 = Self.percentile(gaps.sorted(), 50)
        return report
    }

    private func open(_ next: VideoTarget) {
        guard proven else { return }
        if let refusal, refusal.target.sameWindow(next), now() - refusal.at < Self.retryGap { return }
        guard let source else { return }
        ids += 1
        let id = ids
        opening = id
        Task { [weak self] in
            let opened: Bool
            do {
                try await source.open(next, id: id)
                opened = true
            } catch {
                opened = false
            }
            guard let self, self.opening == id else {
                if opened { await source.close(id) }
                return
            }
            self.opening = nil
            guard opened, self.active, self.target?.sameWindow(next) == true, self.permitted() else {
                if opened { await source.close(id) }
                self.counts.refused += 1
                self.refusal = (next, self.now())
                return
            }
            self.running = id
            self.counts.opened += 1
            if let target = self.target, target.frame != next.frame { await source.resize(target, id: id) }
        }
    }

    private func end(_ reason: Reason) {
        let closing = [running, opening].compactMap { $0 }
        running = nil
        opening = nil
        target = nil
        invalidate(reason)
        guard let source else { return }
        for id in closing { Task { await source.close(id) } }
    }

    private func invalidate(_ reason: Reason) {
        scope += 1
        floor = now()
        latest = nil
        counts.invalidated[reason.rawValue, default: 0] += 1
    }

    private static func keep(_ values: inout [Duration], _ value: Duration) {
        values.append(value)
        if values.count > window { values.removeFirst(values.count - window) }
    }

    private static func percentile(_ sorted: [Duration], _ p: Int) -> Duration? {
        guard !sorted.isEmpty else { return nil }
        return sorted[min(sorted.count - 1, (sorted.count * p + 99) / 100 - 1)]
    }
}

/// The live-session menu's window video choice, from what the Mac already knows: it asks for and changes no permission.
/// Off by default; when on, it applies from the next live session, and without either grant the session samples the
/// window as before.
struct WindowVideoOption: Equatable, Sendable {
    let on: Bool
    let available: Bool
    let subtitle: String

    init(chosen: Bool, screen: Bool, accessibility: Bool, packaged: Bool, session: Bool) {
        guard packaged else {
            on = false
            available = false
            subtitle = "Only in the installed Remy app."
            return
        }
        on = chosen
        available = true
        if !chosen {
            subtitle = "Off: live sessions look at the front window only when Remy reads it."
        } else if !screen || !accessibility {
            subtitle = "Waits for Screen Recording and Accessibility; until then sessions work as before."
        } else if session {
            subtitle = "Applies from the next live session."
        } else {
            subtitle = "Live sessions watch the front window for changes. Nothing is kept, recorded or sent."
        }
    }
}
