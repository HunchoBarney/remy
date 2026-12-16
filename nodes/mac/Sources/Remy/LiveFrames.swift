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
/// window (no stream, no grant, another scope, a superseded frame, no callback since the requested instant), and nil
/// always means: use the driver's capture instead. The video never grants control by itself.
@MainActor
protocol LiveFrames: AnyObject {
    func latestFrame(maxAge: Duration) -> LiveFrame?
    /// A frame proved current by a callback strictly after `after`, waiting at most `within`.
    func currentFrame(after: ContinuousClock.Instant, within: Duration) async -> LiveFrame?
    /// A digest of the frame's own pixel rows, only while it is still the current frame.
    func identity(_ frame: LiveFrame) async -> Data?
    /// The frame as PNG with its long edge at most `maxEdge`, only while it is still the current frame.
    func png(_ frame: LiveFrame, maxEdge: Int) async -> Data?
}

/// Turns the session's video into the watch's views: a look, a binding read and a last check before an input, all from
/// the video alone, so what the model saw and what an input binds to come from one source. Pixels stay in memory only
/// while a view needs them; nothing is kept beyond the last view.
@MainActor
final class FrameReader {
    private let frames: LiveFrames
    private var last: WindowImage?
    /// Until when looks use the driver: after an input the video can't carry was asked for.
    private var driverUntil: ContinuousClock.Instant?
    private let now: @MainActor () -> ContinuousClock.Instant

    init(_ frames: LiveFrames, now: @escaping @MainActor () -> ContinuousClock.Instant = { .now }) {
        self.frames = frames
        self.now = now
    }

    /// The window as its video shows it now, or nil to use the driver.
    func look(_ window: ObservedWindow) async -> WindowImage? {
        if let driverUntil, now() < driverUntil { return nil }
        driverUntil = nil
        var frame = frames.latestFrame(maxAge: .milliseconds(40))
        if frame == nil { frame = await frames.currentFrame(after: now(), within: .milliseconds(60)) }
        guard let frame else { return nil }
        return await image(of: frame, window: window)
    }

    /// A binding read: a frame the video proved current after `start`, never the driver's.
    func bind(_ window: ObservedWindow, after start: ContinuousClock.Instant) async -> WindowImage? {
        guard let frame = await frames.currentFrame(after: start, within: .milliseconds(150)) else { return nil }
        return await image(of: frame, window: window)
    }

    /// Whether the video still shows exactly `image`'s frame, proved by a callback after the image was last verified.
    func still(_ image: WindowImage) async -> Bool {
        guard let shown = image.frame, let frame = await frames.currentFrame(after: image.captured, within: .milliseconds(100)) else { return false }
        return frame.scope == shown.scope && frame.sequence == shown.sequence && frame.window == shown.window && frame.window == image.window
    }

    /// The next looks use the driver for a while: the video's views can't carry the input that was asked for.
    func preferDriver(for span: Duration = .seconds(5)) {
        driverUntil = now() + span
        last = nil
    }

    private func image(of frame: LiveFrame, window: ObservedWindow) async -> WindowImage? {
        guard frame.window == window else { return nil }
        if var known = last, let shown = known.frame, shown.scope == frame.scope, shown.sequence == frame.sequence, known.window == window {
            known.captured = frame.verified
            known.frame = frame
            last = known
            return known
        }
        guard let identity = await frames.identity(frame), let png = await frames.png(frame, maxEdge: NodeTools.screenshotEdge),
              let image = WindowImage(window: window, png: png.base64EncodedString(), frame: frame, identity: identity) else { return nil }
        last = image
        return image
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

    func latestFrame(maxAge: Duration) -> LiveFrame? { video.latest(maxAge: maxAge).map(frame) }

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

/// A pointer input Remy posts itself for a view the session's video showed, at the screen point that pixel shows.
@MainActor
enum NativePointer {
    /// Whether nothing lies over `point` but `window` itself: the topmost on-screen window there is that window (Remy's own
    /// click-through overlays aside), and the app's accessibility answers for that point.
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
        return owner == window.pid
    }

    static func click(_ point: CGPoint, count: Int, button: String) -> Bool {
        let (down, up, mouse): (CGEventType, CGEventType, CGMouseButton) = switch button {
        case "right": (.rightMouseDown, .rightMouseUp, .right)
        case "middle": (.otherMouseDown, .otherMouseUp, .center)
        default: (.leftMouseDown, .leftMouseUp, .left)
        }
        let source = CGEventSource(stateID: .hidSystemState)
        guard let move = CGEvent(mouseEventSource: source, mouseType: .mouseMoved, mouseCursorPosition: point, mouseButton: mouse) else { return false }
        var events = [move]
        for click in 1...max(1, min(count, 3)) {
            guard let press = CGEvent(mouseEventSource: source, mouseType: down, mouseCursorPosition: point, mouseButton: mouse),
                  let release = CGEvent(mouseEventSource: source, mouseType: up, mouseCursorPosition: point, mouseButton: mouse) else { return false }
            press.setIntegerValueField(.mouseEventClickState, value: Int64(click))
            release.setIntegerValueField(.mouseEventClickState, value: Int64(click))
            events += [press, release]
        }
        events.forEach { $0.post(tap: .cghidEventTap) }
        return true
    }
}
