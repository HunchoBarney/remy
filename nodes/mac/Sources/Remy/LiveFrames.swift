import AppKit
import ApplicationServices
import CryptoKit
import Foundation

/// One frame of the live session window's own video as the stream proved it: where it came from, never its pixels.
struct LiveFrame: Equatable, Sendable {
    /// The producer's stream and invalidation epoch: a frame from another scope is never the same view.
    let scope: String
    let sequence: Int
    /// When a stream callback last proved this content still on screen.
    let verified: ContinuousClock.Instant
    let window: ObservedWindow
    /// The producer's token for this frame (`WindowStream`'s view), when the frame came from the window video.
    var view: VideoView?
}

/// The session window's video, read on the main actor. Every read is nil when there is no current, trusted frame of that
/// window (no stream, no grant, another scope, a superseded frame, no proof since the requested instant), and nil
/// always means: use the driver's capture instead. The video never grants control by itself.
@MainActor
protocol LiveFrames: AnyObject {
    /// Whether any read can be answered now: a stream runs for the window, under the grant, and its frames are accepted.
    /// When false, every read returns at once.
    var available: Bool { get }
    func latestFrame(maxAge: Duration) -> LiveFrame?
    /// A frame proved current by a callback strictly after `after`, waiting at most `within`.
    func currentFrame(after: ContinuousClock.Instant, within: Duration) async -> LiveFrame?
    /// A frame proved current by a one-shot capture of the same stream's window, taken now.
    func freshFrame() async -> LiveFrame?
    /// A digest of the frame's own pixel rows, only while it is still the current frame.
    func identity(_ frame: LiveFrame) async -> Data?
    /// The frame as PNG with its long edge at most `maxEdge`, only while it is still the current frame.
    func png(_ frame: LiveFrame, maxEdge: Int) async -> Data?
}

/// Turns the session's video into the watch's views: a look, a binding read and a last check before an input, all from
/// the video alone, so what the model saw and what an input binds to come from one source. Each needs a frame the video
/// proved current after the moment that matters: a stream callback, or when the stream says nothing for a frame's time
/// (it documents no idle cadence) a one-shot capture through the same stream's filter, compared pixel for pixel. Pixels
/// stay in memory only while a view needs them; nothing is kept beyond the last view.
@MainActor
final class FrameReader {
    /// How long a binding read or a last check waits for a stream callback before taking a one-shot capture: one frame.
    static let callbackWait: Duration = .milliseconds(34)
    /// How recent a stream callback must be for a look to take its frame without a one-shot capture.
    static let latestAge: Duration = .milliseconds(40)

    struct Counts: Equatable, Sendable {
        /// Views from a recent callback, from a one-shot capture, none (the driver instead), and ones whose pixels matched
        /// the last view exactly, so its image was reused.
        var callback = 0, still = 0, none = 0, reused = 0
    }

    private let frames: LiveFrames
    private var last: (image: WindowImage, identity: Data)?
    /// Until when looks use the driver: after an input the video can't carry was asked for.
    private var driverUntil: ContinuousClock.Instant?
    private let now: @MainActor () -> ContinuousClock.Instant
    private(set) var counts = Counts()

    init(_ frames: LiveFrames, now: @escaping @MainActor () -> ContinuousClock.Instant = { .now }) {
        self.frames = frames
        self.now = now
    }

    /// The presented view is a driver capture: the watch keeps sampling through the driver, so its comparisons stay within
    /// one source, until a new view is about to be presented.
    private var pinned = false

    /// A view was presented to the model: while it is the driver's, looks stay with the driver.
    func presented(_ image: WindowImage) { pinned = image.frame == nil }

    /// A new view is about to be presented on a plain read: the video may serve it again. Views presented after an input
    /// stay with the source of the view the input was decided on, so whether the input changed anything is always judged
    /// within one source.
    func presenting() { pinned = false }

    /// Whether the next look would come from the video.
    var streaming: Bool { !pinned && frames.available && driverUntil.map { now() >= $0 } != false }

    /// The window as its video shows it now, or nil at once to use the driver.
    func look(_ window: ObservedWindow) async -> WindowImage? {
        if pinned { return nil }
        if let driverUntil, now() < driverUntil { return nil }
        driverUntil = nil
        if let frame = frames.latestFrame(maxAge: Self.latestAge) {
            counts.callback += 1
            return await image(of: frame, window: window)
        }
        guard frames.available, let frame = await frames.freshFrame() else {
            counts.none += 1
            return nil
        }
        counts.still += 1
        return await image(of: frame, window: window)
    }

    /// A binding read: a frame the video proved current after `start`, never the driver's.
    func bind(_ window: ObservedWindow, after start: ContinuousClock.Instant) async -> WindowImage? {
        guard let frame = await proven(after: start) else { return nil }
        return await image(of: frame, window: window)
    }

    /// Whether the video still shows exactly `image`'s pixels, proved after the image was last verified: the same frame,
    /// or a newer frame of the same stream scope whose pixel rows are identical.
    func still(_ image: WindowImage) async -> Bool {
        guard let shown = image.frame, let frame = await proven(after: image.captured) else { return false }
        guard frame.scope == shown.scope, frame.window == shown.window, frame.window == image.window else { return false }
        if frame.sequence == shown.sequence { return true }
        guard let identity = await frames.identity(frame) else { return false }
        return WindowImage.liveDigest(identity) == image.digest
    }

    /// The next looks use the driver for a while: the video's views can't carry the input that was asked for.
    func preferDriver(for span: Duration = .seconds(5)) {
        driverUntil = now() + span
        last = nil
    }

    /// A frame proved current after `start`: the next callback when the stream is calling back, a one-shot capture at once
    /// when it has been quiet for a frame (a still window sends none), or when no callback came in time.
    private func proven(after start: ContinuousClock.Instant) async -> LiveFrame? {
        guard frames.available else { return nil }
        if frames.latestFrame(maxAge: Self.callbackWait) != nil,
           let frame = await frames.currentFrame(after: start, within: Self.callbackWait) { return frame }
        return await frames.freshFrame()
    }

    private func image(of frame: LiveFrame, window: ObservedWindow) async -> WindowImage? {
        guard frame.window == window else { return nil }
        if var known = last?.image, let identity = last?.identity, let shown = known.frame, shown.scope == frame.scope,
           shown.sequence == frame.sequence, known.window == window {
            known.captured = frame.verified
            known.frame = frame
            last = (known, identity)
            return known
        }
        guard let identity = await frames.identity(frame) else { return nil }
        if var known = last?.image, last?.identity == identity, let shown = known.frame, shown.scope == frame.scope, known.window == window {
            known.captured = frame.verified
            known.frame = frame
            last = (known, identity)
            counts.reused += 1
            return known
        }
        guard let png = await frames.png(frame, maxEdge: NodeTools.screenshotEdge),
              let image = WindowImage(window: window, png: png.base64EncodedString(), frame: frame, identity: identity) else { return nil }
        last = (image, identity)
        return image
    }
}

extension NodeResult {
    /// No input ran: the view changed (or can no longer be proved) before it could go out.
    static var stale: NodeResult { NodeResult(ok: false, error: "The window changed before this input.", resultCode: "stale_view") }
}

/// A pointer input Remy posts itself for a view of the session's video, at the screen points its pixels show.
enum PointerInput: Equatable, Sendable {
    case click(CGPoint, count: Int, button: String)
    /// Wheel lines, positive down and right.
    case scroll(CGPoint, dx: Int, dy: Int)
    case move(CGPoint)
    case drag([CGPoint])

    var points: [CGPoint] {
        switch self {
        case .click(let point, _, _), .scroll(let point, _, _), .move(let point): [point]
        case .drag(let path): path
        }
    }

    var report: String {
        switch self {
        case .click(_, let count, _): count > 1 ? "Double-clicked." : "Clicked."
        case .scroll: "Scrolled."
        case .move: "Moved the pointer."
        case .drag: "Dragged."
        }
    }
}

/// The inputs a view of the session's video carries, and the checks each passes on its way out. Pointer inputs are
/// posted by Remy at the screen point of the view's pixel; keys go to the focused field through the driver. Each goes
/// only after the video proves, by a callback or a one-shot capture of the same stream, that it still shows exactly
/// that view, the watch still shows it and accepts input, the grants hold, and nothing but the window lies over any
/// point it touches. The replay swaps in its own grants, cover check and posting; everything else is this.
@MainActor
struct VideoInput {
    static let actions: Set<String> = ["click", "double_click", "type", "keypress", "scroll", "move", "drag"]

    let reader: FrameReader
    let watch: LiveWindow
    var granted: @MainActor () -> Bool = { CGPreflightScreenCaptureAccess() && AXIsProcessTrusted() }
    var uncovered: @MainActor (CGPoint, ObservedWindow) -> Bool = { NativePointer.uncovered($0, window: $1) }
    var post: @MainActor (PointerInput) -> Bool = { NativePointer.post($0) }

    /// The binding for an input on a video view: a frame of the same stream proved current after the request. An input
    /// the video can't carry binds nothing (the next looks use the driver).
    func rebind(_ source: WindowImage, action: String) async -> WindowImage? {
        guard Self.actions.contains(action) else {
            reader.preferDriver()
            return nil
        }
        return await reader.bind(source.window, after: watch.now())
    }

    /// Whether an input may go out on `image` now: checked before and after the video proves it still shows the view.
    func cleared(_ image: WindowImage, live: @MainActor () -> Bool) async -> Bool {
        guard image.frame != nil, live(), watch.stillShowing(image), watch.acceptingInput, granted() else { return false }
        guard await reader.still(image) else { return false }
        return live() && watch.stillShowing(image) && watch.acceptingInput && granted()
    }

    /// The screen point an image pixel shows.
    static func point(_ x: Double, _ y: Double, in image: WindowImage) -> CGPoint {
        let frame = image.window.frame
        return CGPoint(x: frame.minX + x * frame.width / Double(image.width), y: frame.minY + y * frame.height / Double(image.height))
    }

    func pointer(_ input: PointerInput, image: WindowImage, live: @MainActor () -> Bool) async -> NodeResult {
        guard await cleared(image, live: live) else { return .stale }
        guard input.points.allSatisfy({ uncovered($0, image.window) }) else {
            reader.preferDriver()
            return .stale
        }
        guard post(input) else { return .failed("The input couldn't be sent.") }
        return NodeResult(text: input.report, effect: "unverifiable")
    }
}

extension WindowVideo {
    /// The video's trusted frames as the watch reads them.
    var liveFrames: LiveFrames? { VideoFrames(self) }
}

/// `WindowVideo`'s views as `LiveFrames`: its scope and sequence, the window it follows, and its pixels' identity and
/// encoding only on demand and only while the view is still current.
@MainActor
final class VideoFrames: LiveFrames {
    private let video: WindowVideo

    init(_ video: WindowVideo) { self.video = video }

    private func frame(_ observation: VideoObservation) -> LiveFrame {
        let view = observation.view, target = view.target
        return LiveFrame(scope: "\(view.scope.stream).\(view.scope.epoch)", sequence: view.sequence, verified: observation.verified,
                         window: ObservedWindow(pid: target.pid, windowID: target.windowID, frame: target.frame), view: view)
    }

    var available: Bool { video.available }

    func latestFrame(maxAge: Duration) -> LiveFrame? { video.latest(maxAge: maxAge).map(frame) }

    func freshFrame() async -> LiveFrame? { await video.fresh().map(frame) }

    func currentFrame(after: ContinuousClock.Instant, within: Duration) async -> LiveFrame? {
        await video.current(after: after, within: within).map(frame)
    }

    func identity(_ frame: LiveFrame) async -> Data? {
        guard let view = frame.view, let identity = await video.identity(view) else { return nil }
        return Data(identity.digest)
    }

    func png(_ frame: LiveFrame, maxEdge: Int) async -> Data? {
        guard let view = frame.view else { return nil }
        return await video.encoded(view, maxEdge: maxEdge, format: .png)?.data
    }
}

/// Pointer inputs Remy posts itself for a view of the session's video, at the screen points its pixels show.
@MainActor
enum NativePointer {
    /// Whether nothing lies over `point` but `window` itself: the topmost on-screen window there is that window, and the
    /// accessibility hit at that point belongs to its app. Only two kinds of window are looked through: Remy's own
    /// click-through overlays, and the embedded driver's agent-cursor overlay (a window of the bundled driver executable
    /// exactly covering a display, which ignores the mouse by construction). Any other window over the point covers it.
    static func uncovered(_ point: CGPoint, window: ObservedWindow) -> Bool {
        guard window.frame.contains(point),
              let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] else { return false }
        let own = ProcessInfo.processInfo.processIdentifier
        var top: (pid: Int32, id: Int)?
        for info in list {
            guard let bounds = info[kCGWindowBounds as String] as? NSDictionary,
                  let rect = CGRect(dictionaryRepresentation: bounds), rect.contains(point) else { continue }
            if (info[kCGWindowAlpha as String] as? Double ?? 1) <= 0 { continue }
            let owner = (info[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value ?? -1
            let number = (info[kCGWindowNumber as String] as? NSNumber)?.intValue ?? -1
            if owner == own, NSApp?.windows.first(where: { $0.windowNumber == number })?.ignoresMouseEvents == true { continue }
            if owner != window.pid, coversDisplay(rect), driver(owner) { continue }
            top = (owner, number)
            break
        }
        guard let top, top.pid == window.pid, top.id == window.windowID else { return false }
        let system = AXUIElementCreateSystemWide()
        AXUIElementSetMessagingTimeout(system, 0.045)
        var hit: AXUIElement?
        var owner: pid_t = 0
        guard AXUIElementCopyElementAtPosition(system, Float(point.x), Float(point.y), &hit) == .success, let hit,
              AXUIElementGetPid(hit, &owner) == .success else { return false }
        if owner == window.pid { return true }
        guard driver(owner) else { return false }
        let app = AXUIElementCreateApplication(window.pid)
        AXUIElementSetMessagingTimeout(app, 0.045)
        var inApp: AXUIElement?
        return AXUIElementCopyElementAtPosition(app, Float(point.x), Float(point.y), &inApp) == .success && inApp != nil
    }

    /// Whether `rect` is exactly one active display's bounds.
    private static func coversDisplay(_ rect: CGRect) -> Bool {
        var count: UInt32 = 0
        guard CGGetActiveDisplayList(0, nil, &count) == .success, count > 0 else { return false }
        var displays = [CGDirectDisplayID](repeating: 0, count: Int(count))
        guard CGGetActiveDisplayList(count, &displays, &count) == .success else { return false }
        return displays.prefix(Int(count)).contains { display in
            let bounds = CGDisplayBounds(display)
            return abs(bounds.minX - rect.minX) <= 1 && abs(bounds.minY - rect.minY) <= 1
                && abs(bounds.width - rect.width) <= 1 && abs(bounds.height - rect.height) <= 1
        }
    }

    /// Whether `pid` runs the driver executable Remy itself uses.
    private static func driver(_ pid: Int32) -> Bool {
        guard pid > 0 else { return false }
        var buffer = [CChar](repeating: 0, count: Int(MAXPATHLEN) * 4)
        guard proc_pidpath(pid, &buffer, UInt32(buffer.count)) > 0 else { return false }
        let path = URL(fileURLWithPath: String(cString: buffer)).resolvingSymlinksInPath().standardizedFileURL.path
        return path == CuaDependency.executable.resolvingSymlinksInPath().standardizedFileURL.path
    }

    static func post(_ input: PointerInput) -> Bool {
        let source = CGEventSource(stateID: .hidSystemState)
        var events: [CGEvent] = []
        func mouse(_ type: CGEventType, _ point: CGPoint, _ button: CGMouseButton = .left, click: Int64? = nil) -> Bool {
            guard let event = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: point, mouseButton: button) else { return false }
            if let click { event.setIntegerValueField(.mouseEventClickState, value: click) }
            events.append(event)
            return true
        }
        switch input {
        case .click(let point, let count, let button):
            let (down, up, mouseButton): (CGEventType, CGEventType, CGMouseButton) = switch button {
            case "right": (.rightMouseDown, .rightMouseUp, .right)
            case "middle": (.otherMouseDown, .otherMouseUp, .center)
            default: (.leftMouseDown, .leftMouseUp, .left)
            }
            guard mouse(.mouseMoved, point, mouseButton) else { return false }
            for click in 1...max(1, min(count, 3)) {
                guard mouse(down, point, mouseButton, click: Int64(click)), mouse(up, point, mouseButton, click: Int64(click)) else { return false }
            }
        case .scroll(let point, let dx, let dy):
            guard mouse(.mouseMoved, point),
                  let wheel = CGEvent(scrollWheelEvent2Source: source, units: .line, wheelCount: 2,
                                      wheel1: Int32(clamping: -dy), wheel2: Int32(clamping: -dx), wheel3: 0) else { return false }
            wheel.location = point
            events.append(wheel)
        case .move(let point):
            guard mouse(.mouseMoved, point) else { return false }
        case .drag(let path):
            guard let first = path.first, let last = path.last, path.count >= 2,
                  mouse(.mouseMoved, first), mouse(.leftMouseDown, first, click: 1) else { return false }
            for (from, to) in zip(path, path.dropFirst()) {
                for step in 1...8 {
                    let t = CGFloat(step) / 8
                    guard mouse(.leftMouseDragged, CGPoint(x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t)) else { return false }
                }
            }
            guard mouse(.leftMouseUp, last, click: 1) else { return false }
        }
        events.forEach { $0.post(tap: .cghidEventTap) }
        return true
    }
}
