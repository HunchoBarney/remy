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

/// What one stream callback says: the frame's status, when it was on screen, the union of the areas the system reports
/// changed in it (output pixels), and for a Complete frame its pixels and what the callback said about them.
struct VideoFrame: Equatable, Sendable {
    enum Status: Sendable { case complete, idle, blank, suspended, started, stopped }

    let stream: UInt64
    var status: Status
    var displayed: ContinuousClock.Instant
    var dirty: CGRect?
    /// How many callbacks this frame stands for after merging ones the main actor hadn't taken yet.
    var merged = 1
    var pixels: VideoPixels?
    var info: VideoFrameInfo?
    /// When the newest callback this frame stands for arrived: proof the stream was still delivering.
    var heard: ContinuousClock.Instant?

    /// The newer of two frames, keeping every change it stands for: a change followed by idle frames is still that change
    /// (with its own display time and pixels), and changed areas add up. Only the newest pixels are kept.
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
            next.pixels = pixels
            next.info = info
            next.heard = newer.heard ?? newer.displayed
        case .blank, .suspended, .stopped:
            break
        }
        return next
    }

    var changes: Bool { status == .complete && dirty.map { !$0.isEmpty } == true }

    static func == (a: VideoFrame, b: VideoFrame) -> Bool {
        a.stream == b.stream && a.status == b.status && a.displayed == b.displayed && a.dirty == b.dirty && a.merged == b.merged
            && a.pixels === b.pixels && a.info == b.info && a.heard == b.heard
    }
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
    /// One still frame of stream `id`'s window through the stream's own filter and configuration, captured now, with its
    /// pixels and the capture's own description of them; nil when it can't be taken.
    func snapshot(id: UInt64) async -> VideoFrame?
}

extension WindowVideoSource {
    func snapshot(id: UInt64) async -> VideoFrame? { nil }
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
        /// Frames that became views, and Complete frames whose pixels could not be trusted.
        var views = 0, rejected = 0
        /// One-shot captures asked for when the stream said nothing, and how many of them became the current view.
        var snapshots = 0, snapshotViews = 0
        var invalidated: [String: Int] = [:]
        /// From a frame being on screen to the main actor taking it, over the last `window` changes.
        var latencyP50: Duration?, latencyP95: Duration?, latencyMax: Duration?
        /// Between consecutive changes, over the same window.
        var cadenceP50: Duration?
    }

    /// How long after a refused or failed stream the same window is tried again.
    static let retryGap: Duration = .seconds(2)
    static let window = 64
    /// Identity and encode jobs that may hold the current view's pixels at once.
    static let jobs = 3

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
    /// The running stream's last Complete frame with pixels was refused: until one is accepted, reads don't wait for it.
    private var rejecting = false
    private var counts = Report()
    private var latencies: [Duration] = []
    private var gaps: [Duration] = []
    var changed: (() -> Void)?
    /// Whether the followed window is still on screen in the current Space (a window off it can stream blank Complete
    /// frames); every read asks.
    var visible: @MainActor (VideoTarget) -> Bool = { _ in true }
    /// SHA-256 of a view's pixels (`VideoIdentity.of`), run off the main actor.
    var identify: (@Sendable (VideoPixels) -> VideoIdentity?)?
    /// sRGB PNG or JPEG of a downscaled view, run off the main actor.
    var encode: (@Sendable (VideoBitmap, VideoFormat) -> Data?)?
    /// A view's pixels shrunk to a long edge of at most the given size, run off the main actor (area averaging here;
    /// Accelerate in the app, where an unoptimized build would otherwise spend seconds per view).
    var scale: @Sendable (VideoPixels, Int) -> VideoBitmap? = { VideoBitmap.downscaled($0, maxEdge: $1) }
    /// The only pixels the stream keeps: the current view's.
    private var held: (view: VideoView, pixels: VideoPixels)?
    private var verified: ContinuousClock.Instant?
    private var sequence = 0
    private var identityJob: (sequence: Int, task: Task<VideoIdentity?, Never>)?
    private var encodeJobs: [EncodeKey: Task<EncodedView?, Never>] = [:]
    private var busy = 0
    private var waiters: [UUID: (resume: CheckedContinuation<Void, Never>, timer: Task<Void, Never>)] = [:]

    private struct EncodeKey: Hashable {
        let sequence: Int
        let maxEdge: Int
        let format: VideoFormat
    }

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
        defer { signal() }
        if frame.status == .complete, frame.pixels != nil || frame.changes || held == nil {
            adopt(frame, running: running)
        }
        switch frame.status {
        case .complete where frame.changes:
            if let last = latest { Self.keep(&gaps, frame.displayed - last.displayed) }
            Self.keep(&latencies, max(.zero, received - frame.displayed))
            counts.changes += 1
            latest = Change(sequence: counts.changes, scope: scope, displayed: frame.displayed, received: received, dirty: frame.dirty)
            changed?()
        case .complete, .idle, .started:
            counts.idle += 1
            if held != nil, frame.pixels == nil {
                verified = max(verified ?? frame.displayed, frame.heard ?? frame.displayed)
            }
        case .blank, .suspended, .stopped:
            invalidate(.blank)
            changed?()
        }
    }

    /// Makes a Complete frame the current view when its pixels are exactly the configured window and newer than the
    /// current view; otherwise the current view goes too, since what the window shows may have changed. Only a frame that
    /// reports no changed area and brings no pixels proves the current view still holds: a frame with pixels always
    /// becomes the new view, whatever its changed areas say, so old content is never re-attested by metadata.
    private func adopt(_ frame: VideoFrame, running: UInt64) {
        if frame.pixels == nil, frame.dirty?.isEmpty == true, held != nil { return }
        guard let pixels = frame.pixels, let info = frame.info, let target, info.accepts(pixels),
              held.map({ frame.displayed > $0.view.presented }) ?? true else {
            if frame.pixels != nil || frame.changes || held != nil {
                counts.rejected += 1
                if frame.pixels != nil { rejecting = true }
                drop()
            }
            return
        }
        rejecting = false
        hold(pixels, presented: frame.displayed, heard: frame.heard, running: running, target: target)
        if !frame.changes { changed?() }
    }

    private func hold(_ pixels: VideoPixels, presented: ContinuousClock.Instant, heard: ContinuousClock.Instant?, running: UInt64,
                      target: VideoTarget) {
        sequence += 1
        counts.views += 1
        let view = VideoView(scope: VideoScope(stream: running, epoch: scope), sequence: sequence, presented: presented,
                             target: target, geometry: VideoGeometry(window: target.frame, width: pixels.width, height: pixels.height))
        held = (view, pixels)
        verified = max(presented, heard ?? presented)
        identityJob = nil
        encodeJobs = [:]
    }

    /// Whether reads can be answered at all: a stream runs for the current window after the session's own capture, under
    /// the grant, on screen, and its frames aren't being refused. When false every read returns at once, so the caller
    /// uses the driver without waiting.
    var available: Bool {
        guard active, proven, running != nil, let target, !rejecting, permitted() else { return false }
        return visible(target)
    }

    /// A one-shot capture of the streamed window through the stream's own filter and configuration, for a window the
    /// stream says nothing about (ScreenCaptureKit documents no idle cadence): when its pixels are exactly the configured
    /// window it becomes the current view, proven by pixels captured after the call, never by the stream's silence. A
    /// capture that can't be trusted leaves the current view as it was; none is taken while the stream's own frames are
    /// refused, and only an accepted stream frame ends that.
    func fresh() async -> VideoObservation? {
        guard available, let running, let source, let target else { return nil }
        let epoch = scope
        counts.snapshots += 1
        guard let frame = await source.snapshot(id: running), active, self.running == running, scope == epoch,
              self.target == target, permitted(), visible(target), frame.status == .complete,
              let pixels = frame.pixels, let info = frame.info, info.acceptsStill(pixels), frame.displayed >= floor,
              held.map({ frame.displayed > $0.view.presented }) ?? true else { return nil }
        counts.snapshotViews += 1
        hold(pixels, presented: frame.displayed, heard: frame.heard, running: running, target: target)
        signal()
        guard let held, let verified else { return nil }
        return VideoObservation(view: held.view, verified: verified)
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
        signal()
    }

    /// The current view when everything still vouches for it and a stream callback proved it current within `maxAge`.
    func latest(maxAge: Duration) -> VideoObservation? {
        guard let held, let verified, trusted(held.view), now() - verified <= maxAge else { return nil }
        return VideoObservation(view: held.view, verified: verified)
    }

    /// A fresh read: the current view once a stream callback after `after` proved it, or nil when none does within
    /// `within` (a stream that stalls on static content), or the scope it started in, the grant or the session goes.
    func current(after: ContinuousClock.Instant, within: Duration) async -> VideoObservation? {
        let deadline = ContinuousClock.now + within, epoch = scope
        while true {
            if let held, let verified, verified > after, trusted(held.view) {
                return VideoObservation(view: held.view, verified: verified)
            }
            let left = deadline - ContinuousClock.now
            guard available, scope == epoch, left > .zero, !Task.isCancelled else { return nil }
            await wait(left)
        }
    }

    /// Whether `view` is still the current view, still trusted, and a stream callback after `after` proved it.
    func still(_ view: VideoView, after: ContinuousClock.Instant) -> Bool {
        guard let held, held.view == view, let verified, verified > after else { return false }
        return trusted(view)
    }

    /// The exact identity of `view`'s pixels, only while it is the current, trusted view before and after hashing.
    func identity(_ view: VideoView) async -> VideoIdentity? {
        guard let held, held.view == view, trusted(view), let identify else { return nil }
        let task: Task<VideoIdentity?, Never>, started: Bool
        if let job = identityJob, job.sequence == view.sequence {
            (task, started) = (job.task, false)
        } else {
            guard busy < Self.jobs else { return nil }
            let pixels = held.pixels
            busy += 1
            (task, started) = (Task.detached(priority: .userInitiated) { identify(pixels) }, true)
            identityJob = (view.sequence, task)
        }
        let result = await task.value
        if started { busy -= 1 }
        guard let current = self.held, current.view == view, trusted(view) else { return nil }
        return result
    }

    /// `view` encoded on demand at a long edge of at most `maxEdge`, only while it is the current, trusted view before
    /// and after encoding; cached for that view.
    func encoded(_ view: VideoView, maxEdge: Int = 1280, format: VideoFormat = .png) async -> EncodedView? {
        guard let held, held.view == view, trusted(view), let encode, maxEdge > 0 else { return nil }
        let key = EncodeKey(sequence: view.sequence, maxEdge: maxEdge, format: format)
        let task: Task<EncodedView?, Never>, started: Bool
        if let job = encodeJobs[key] {
            (task, started) = (job, false)
        } else {
            guard busy < Self.jobs else { return nil }
            let pixels = held.pixels
            busy += 1
            if encodeJobs.count >= Self.jobs { encodeJobs = [:] }
            let scale = scale
            task = Task.detached(priority: .userInitiated) {
                guard let bitmap = scale(pixels, maxEdge), let data = encode(bitmap, format) else { return nil }
                return EncodedView(view: view, format: format, data: data, width: bitmap.width, height: bitmap.height)
            }
            started = true
            encodeJobs[key] = task
        }
        let result = await task.value
        if started { busy -= 1 }
        guard let current = self.held, current.view == view, trusted(view) else { return nil }
        return result
    }

    private func trusted(_ view: VideoView) -> Bool {
        guard active, proven, running == view.scope.stream, scope == view.scope.epoch, let target, target == view.target,
              permitted() else { return false }
        return visible(target)
    }

    private func drop() {
        held = nil
        verified = nil
        identityJob = nil
        encodeJobs = [:]
    }

    private func wait(_ limit: Duration) async {
        let id = UUID()
        await withCheckedContinuation { (resume: CheckedContinuation<Void, Never>) in
            let timer = Task { [weak self] in
                try? await Task.sleep(for: limit)
                self?.waiters.removeValue(forKey: id)?.resume.resume()
            }
            waiters[id] = (resume, timer)
        }
    }

    private func signal() {
        let waiting = waiters
        waiters = [:]
        for waiter in waiting.values {
            waiter.timer.cancel()
            waiter.resume.resume()
        }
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
            self.rejecting = false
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
        drop()
        counts.invalidated[reason.rawValue, default: 0] += 1
        signal()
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
            subtitle = "Live sessions watch the front window as video while they run. Nothing is recorded or saved."
        }
    }
}
