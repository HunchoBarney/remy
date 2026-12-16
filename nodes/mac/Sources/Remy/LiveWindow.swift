import ApplicationServices
import CryptoKit
import Foundation
import ImageIO

struct ObservedWindow: Equatable, Sendable {
    let pid: Int32
    let windowID: Int
    let frame: CGRect
}

@MainActor
struct WindowFocus {
    var field: CFTypeRef?
    var selection: NSRange?
    var characters: Int?
    var caret: CGRect?
    /// A digest of the field's exposed text and formatting, taken and compared only in memory: an edit that keeps the range
    /// and count (another value, a homoglyph, bold) still changes the focus. Nil when the field doesn't expose it.
    var content: SHA256.Digest?

    var editable: Bool {
        guard field != nil, let selection, selection.location >= 0, selection.location != NSNotFound,
              selection.length >= 0, selection.location <= (characters ?? Int.max) else { return false }
        return selection.length <= (characters ?? Int.max) - selection.location
    }

    var anchored: Bool { characters != nil && editable }

    /// A reported insertion point is attested only when it is a thin bar inside the focused field's own frame: an editor
    /// that reports its caret somewhere else (LibreOffice Calc's in-cell editor) or no frame at all gets no caret.
    static func attested(_ caret: CGRect, in field: CGRect?) -> CGRect? {
        guard let field, !field.isEmpty, caret.height > 0, caret.width >= 0, caret.width <= 8,
              field.insetBy(dx: -2, dy: -2).contains(caret) else { return nil }
        return caret
    }

    func matches(_ other: WindowFocus) -> Bool {
        guard selection == other.selection, characters == other.characters, caret == other.caret, content == other.content else { return false }
        return sameElement(other)
    }

    func sameElement(_ other: WindowFocus) -> Bool {
        if let field, let next = other.field { return CFEqual(field, next) }
        return field == nil && other.field == nil
    }
}

struct WindowStamp: Equatable, Sendable {
    let window: UUID
    let focus: UUID
    let anchored: Bool
    /// Changes only when another element takes the focus.
    var element = UUID()
}

struct WindowImage: Sendable {
    let window: ObservedWindow
    let png: String
    let width: Int
    let height: Int
    private(set) var digest: SHA256.Digest
    var captured: ContinuousClock.Instant
    var captureID: String?
    /// The session video's frame this view is, or nil for the driver's capture. Views from the two never match.
    var frame: LiveFrame?
    var stamp: WindowStamp?
    var caret: CGRect?

    init?(window: ObservedWindow, png: String, captured: ContinuousClock.Instant, captureID: String? = nil) {
        guard png.utf8.count <= 6_000_000, png.hasPrefix("iVBORw0KGgo"),
              let data = Data(base64Encoded: png),
              let source = CGImageSourceCreateWithData(data as CFData, nil),
              let size = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              let w = size[kCGImagePropertyPixelWidth] as? Int, let h = size[kCGImagePropertyPixelHeight] as? Int,
              w > 1, h > 1, max(w, h) <= 1280, window.frame.width > 0, window.frame.height > 0,
              abs(Double(w) * window.frame.height - Double(h) * window.frame.width) <= max(window.frame.width, window.frame.height) * 2 else { return nil }
        self.window = window
        self.png = png
        self.width = w
        self.height = h
        self.digest = SHA256.hash(data: data)
        self.captured = captured
        self.captureID = captureID
    }

    /// A view of the session's own video: its identity is the digest of the frame's own pixel rows, kept apart from a
    /// driver capture's PNG digest, and it is fresh as of the last callback that proved the frame current.
    init?(window: ObservedWindow, png: String, frame: LiveFrame, identity: Data) {
        guard frame.window == window, !identity.isEmpty else { return nil }
        self.init(window: window, png: png, captured: frame.verified)
        self.frame = frame
        digest = Self.liveDigest(identity)
    }

    /// A video view's digest: its frame's pixel-row identity, kept apart from a driver capture's PNG digest.
    static func liveDigest(_ identity: Data) -> SHA256.Digest {
        var hash = SHA256()
        hash.update(data: Data("remy.live-frame".utf8))
        hash.update(data: identity)
        return hash.finalize()
    }

    func matches(_ other: WindowImage) -> Bool {
        window == other.window && digest == other.digest && sameSource(other)
    }

    /// Both from the driver, or both from the same stream scope of the window video.
    func sameSource(_ other: WindowImage) -> Bool {
        (frame == nil && other.frame == nil) || (frame != nil && frame?.scope == other.frame?.scope)
    }

    /// Whether every pixel that differs from `other` lies inside this frame's native caret box: the same window, focus
    /// stamp and caret, so only the blinking insertion point can account for it.
    func caretExplains(_ other: WindowImage) -> Bool {
        guard window == other.window, let stamp, stamp.anchored, stamp == other.stamp, let caret, caret == other.caret,
              width == other.width, height == other.height, sameSource(other) else { return false }
        if digest == other.digest { return true }
        guard let a = rgba(), let b = other.rgba() else { return false }
        let box = caret.insetBy(dx: -2, dy: -2).intersection(CGRect(x: 0, y: 0, width: width, height: height))
        guard !box.isNull, box.width * box.height <= 4_096 else { return false }
        for y in 0..<height {
            for x in 0..<width where a[y * width + x] != b[y * width + x] {
                guard box.contains(CGPoint(x: Double(x) + 0.5, y: Double(y) + 0.5)) else { return false }
            }
        }
        return true
    }

    /// The bounding box of every pixel that differs from `other`, in image pixels; nil when nothing differs or it can't tell.
    func changedBox(from other: WindowImage) -> CGRect? {
        guard window == other.window, width == other.width, height == other.height, digest != other.digest,
              sameSource(other), let a = rgba(), let b = other.rgba() else { return nil }
        var minX = width, minY = height, maxX = -1, maxY = -1
        for y in 0..<height {
            for x in 0..<width where a[y * width + x] != b[y * width + x] {
                minX = min(minX, x); maxX = max(maxX, x); minY = min(minY, y); maxY = max(maxY, y)
            }
        }
        return maxX < 0 ? nil : CGRect(x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1)
    }

    private func rgba() -> [UInt32]? {
        guard let data = Data(base64Encoded: png), let source = CGImageSourceCreateWithData(data as CFData, nil),
              let image = CGImageSourceCreateImageAtIndex(source, 0, nil), image.width == width, image.height == height else { return nil }
        var pixels = [UInt32](repeating: 0, count: width * height)
        let drawn = pixels.withUnsafeMutableBytes { raw -> Bool in
            guard let context = CGContext(data: raw.baseAddress, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4,
                                          space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return false }
            context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
            return true
        }
        return drawn ? pixels : nil
    }

    static func captured(_ result: CuaToolResult, window: ObservedWindow, preview: Bool, at start: ContinuousClock.Instant) -> WindowImage? {
        let metadata = result.structured
        let id = metadata["capture_id"]?.string
        guard metadata["screenshot_frame_valid"]?.bool == true, preview || id?.isEmpty == false,
              let bounds = metadata["window_bounds"], bounds["x"]?.double == window.frame.minX,
              bounds["y"]?.double == window.frame.minY, bounds["width"]?.double == window.frame.width,
              bounds["height"]?.double == window.frame.height,
              let png = result.content.first(where: { $0["type"]?.string == "image" })?["data"]?.string,
              let image = WindowImage(window: window, png: png, captured: start, captureID: id),
              metadata["screenshot_width"]?.integer == image.width,
              metadata["screenshot_height"]?.integer == image.height else { return nil }
        return image
    }

    func fresh(at now: ContinuousClock.Instant) -> Bool {
        captured <= now && now - captured <= .milliseconds(600)
    }

    func contains(_ action: JSONValue) -> Bool {
        func valid(_ x: Double?, _ y: Double?) -> Bool {
            guard let x, let y else { return false }
            return (0..<Double(width)).contains(x) && (0..<Double(height)).contains(y)
        }
        switch action["type"]?.string {
        case "click", "double_click", "move", "scroll":
            return valid(action["x"]?.double, action["y"]?.double)
        case "drag":
            guard let points = action["path"]?.array, points.count >= 2 else { return false }
            return points.allSatisfy { point in
                if let pair = point.array, pair.count == 2 { return valid(pair[0].double, pair[1].double) }
                return valid(point["x"]?.double, point["y"]?.double)
            }
        case "type", "keypress": return true
        default: return false
        }
    }
}

/// Accessibility events from the app whose window the live session watches (a value, selection, focus, layout or window
/// change), so the watch samples at once instead of at its next poll. Only the app the watch already observes, under the
/// Accessibility permission it already needs; nothing leaves the Mac.
@MainActor
final class WindowEvents {
    private static let names = [kAXValueChangedNotification, kAXSelectedTextChangedNotification, kAXFocusedUIElementChangedNotification,
                                 kAXFocusedWindowChangedNotification, kAXLayoutChangedNotification, kAXCreatedNotification,
                                 kAXUIElementDestroyedNotification, kAXWindowMovedNotification, kAXWindowResizedNotification,
                                 kAXTitleChangedNotification, kAXMenuOpenedNotification, kAXMenuClosedNotification,
                                 kAXSelectedChildrenChangedNotification, kAXRowCountChangedNotification]
    private var observer: AXObserver?
    private var pid: pid_t?
    var changed: (() -> Void)?

    func follow(_ next: pid_t?) {
        guard next != pid else { return }
        if let observer { CFRunLoopRemoveSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(observer), .defaultMode) }
        observer = nil
        pid = next
        guard let next else { return }
        var made: AXObserver?
        let callback: AXObserverCallback = { _, _, _, context in
            guard let context else { return }
            let events = Unmanaged<WindowEvents>.fromOpaque(context).takeUnretainedValue()
            MainActor.assumeIsolated { events.changed?() }
        }
        guard AXObserverCreate(next, callback, &made) == .success, let made else { return }
        let app = AXUIElementCreateApplication(next)
        let context = Unmanaged.passUnretained(self).toOpaque()
        for name in Self.names { AXObserverAddNotification(made, app, name as CFString, context) }
        CFRunLoopAddSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(made), .defaultMode)
        observer = made
    }
}

@MainActor
final class LiveWindow {
    static let capability = "desktop.live.v1"
    static let outdatedCapability = "desktop.live.outdated.v1"
    typealias Capture = @MainActor (ObservedWindow) async throws -> WindowImage?
    typealias Surface = (window: ObservedWindow, focus: WindowFocus)

    private let permitted: @MainActor () -> Bool
    private let current: @MainActor () -> Surface?
    /// Whether the app itself vouches that a changed area (screen points) is only its own interface chrome (a toolbar, a
    /// status text, an image or button) with no text, scroll, web, table or document content around it. Defaults to no.
    private let incidental: @MainActor (ObservedWindow, CGRect) -> Bool
    private let capture: Capture
    private let expires: ContinuousClock.Instant
    let now: @MainActor () -> ContinuousClock.Instant
    private var front: Surface?
    private var identity = UUID()
    private var focus = UUID()
    private var element = UUID()
    private var stamp: WindowStamp {
        WindowStamp(window: epoch, focus: focus, anchored: front?.focus.anchored == true, element: element)
    }
    private(set) var epoch = UUID()
    private var cycle: Task<Void, Never>?
    private var expiry: Task<Void, Never>?
    private var sampling: Task<WindowImage?, Never>?
    private(set) var latest: WindowImage?
    private(set) var active = true
    private(set) var samples = 0
    private(set) var changes = 0
    private(set) var failures = 0
    /// When the window last changed other than by its attested caret blink.
    private(set) var changedAt: ContinuousClock.Instant?
    /// The time between the last two such changes, when both were recent: how long a window that keeps changing pauses.
    private(set) var changeGap: Duration?
    /// An insertion point the field doesn't report (LibreOffice Calc's in-cell editor): the same thin bar seen to switch
    /// between the same two frames, at least `blinked` times, at least 250 ms apart, with the field, range and count unchanged.
    private var toggle: (stamp: WindowStamp, frames: Set<SHA256.Digest>, box: CGRect, count: Int, at: ContinuousClock.Instant)?
    static let blinked = 2
    private var inputHold: ContinuousClock.Instant?
    private var listeners: [UUID: @MainActor (WindowImage) -> Void] = [:]
    private var nap: Task<Void, Never>?
    private var woken = false
    /// Samples taken early because the window said it changed.
    private(set) var wakes = 0
    /// The least time between a wake and its sample, so a burst of events costs one capture.
    static let wakeGap: Duration = .milliseconds(40)
    var revoked: (() -> Void)?
    var release: (() -> Void)?
    /// The session video's views, when the person turned it on and it has a current frame; the driver otherwise.
    var frames: FrameReader?

    init(permitted: @escaping @MainActor () -> Bool, current: @escaping @MainActor () -> Surface?,
         lifetime: Duration = .seconds(180), now: @escaping @MainActor () -> ContinuousClock.Instant = { .now },
         incidental: @escaping @MainActor (ObservedWindow, CGRect) -> Bool = { _, _ in false },
         capture: @escaping Capture) {
        self.permitted = permitted
        self.current = current
        self.incidental = incidental
        self.now = now
        self.expires = now() + min(.seconds(180), lifetime)
        self.capture = capture
    }

    func start() {
        guard active, cycle == nil else { return }
        expiry = Task { [weak self, expires] in
            do { try await Task.sleep(until: expires, clock: .continuous) } catch { return }
            self?.stop()
        }
        cycle = Task { [weak self] in
            var quiet = 0
            while !Task.isCancelled, let self, self.active {
                let changes = self.changes
                let image = await self.sample()
                quiet = self.changes == changes ? min(5, quiet + 1) : 0
                let interval = image == nil ? 400 : quiet < 3 ? 100 : 280
                if !self.woken {
                    let nap = Task { _ = try? await Task.sleep(for: .milliseconds(interval)) }
                    self.nap = nap
                    await nap.value
                    self.nap = nil
                }
                guard !Task.isCancelled, self.active else { return }
                if self.woken {
                    self.woken = false
                    self.wakes += 1
                    do { try await Task.sleep(for: Self.wakeGap) } catch { return }
                }
            }
        }
    }

    func stop() {
        guard active else { return }
        active = false
        cycle?.cancel()
        cycle = nil
        nap?.cancel()
        nap = nil
        expiry?.cancel()
        expiry = nil
        sampling?.cancel()
        sampling = nil
        latest = nil
        front = nil
        inputHold = nil
        release?()
        release = nil
        let callback = revoked
        revoked = nil
        callback?()
    }

    func holdInput() { if inputHold == nil { inputHold = now() } }
    func releaseInput() { inputHold = nil }
    var holdingInput: Bool { inputHold != nil }
    var acceptingInput: Bool { authorized && inputHold == nil }

    func mayAct() async -> Bool {
        while let since = inputHold {
            guard authorized, now() - since < .seconds(8) else { return false }
            do { try await Task.sleep(for: .milliseconds(15)) } catch { return false }
        }
        return authorized
    }

    var authorized: Bool {
        guard active, !Task.isCancelled else { return false }
        guard now() < expires, permitted() else {
            stop()
            return false
        }
        return true
    }

    private func foreground() -> ObservedWindow? {
        let next = current()
        if front?.window != next?.window {
            epoch = UUID()
            if front?.window.pid != next?.window.pid || front?.window.windowID != next?.window.windowID {
                identity = UUID()
            }
        } else if let next, front?.focus.matches(next.focus) != true {
            focus = UUID()
            if front?.focus.sameElement(next.focus) != true { element = UUID() }
        }
        front = next
        return next?.window
    }

    var context: String? {
        context(for: nil)
    }

    func context(for pid: Int32?) -> String? {
        guard authorized, let window = foreground(), pid == nil || window.pid == pid else { return nil }
        return identity.uuidString.lowercased()
    }

    func stillShowing(_ image: WindowImage) -> Bool {
        currentTarget(image)
            && (latest.map { $0.captured <= image.captured || $0.matches(image) } ?? true)
    }

    /// The focused field's insertion point (at the selection's end) in the image's pixels, when the focus is fully anchored:
    /// its native bounds, or else a blink the watch saw (`toggle`) at this same focus stamp.
    func caretBox(in image: WindowImage) -> CGRect? {
        guard let focus = front?.focus, focus.anchored, front?.window == image.window else { return nil }
        guard let caret = focus.caret else {
            guard let toggle, toggle.count >= Self.blinked, let stamp = image.stamp, stamp == toggle.stamp, stamp == self.stamp else { return nil }
            return toggle.box
        }
        guard caret.width >= 0, caret.height > 0 else { return nil }
        let frame = image.window.frame
        let sx = Double(image.width) / frame.width, sy = Double(image.height) / frame.height
        let box = CGRect(x: (caret.minX - frame.minX) * sx, y: (caret.minY - frame.minY) * sy,
                         width: max(1, caret.width * sx), height: caret.height * sy).integral
        return CGRect(x: 0, y: 0, width: image.width, height: image.height).contains(box) ? box : nil
    }

    /// Whether everything that differs between two frames of this window lies in chrome the app itself vouches for.
    func onlyChrome(_ image: WindowImage, from other: WindowImage) -> Bool {
        guard image.window == other.window, let box = image.changedBox(from: other) else { return false }
        let frame = image.window.frame
        let sx = frame.width / Double(image.width), sy = frame.height / Double(image.height)
        let area = CGRect(x: frame.minX + box.minX * sx, y: frame.minY + box.minY * sy, width: box.width * sx, height: box.height * sy)
        return authorized && incidental(image.window, area)
    }

    func currentTarget(_ image: WindowImage) -> Bool {
        authorized && foreground() == image.window && image.stamp == stamp && image.fresh(at: now())
    }

    private func sample() async -> WindowImage? {
        guard authorized, let window = foreground() else {
            latest = nil
            return nil
        }
        if let sampling {
            let image = await sampling.value
            guard let image, stillShowing(image) else { return nil }
            return image
        }
        let read = Task { [weak self] () -> WindowImage? in
            guard let self, self.authorized, self.foreground() == window else { return nil }
            let stamp = self.stamp
            let image = try? await self.capture(window)
            self.samples += 1
            guard var image, self.authorized, image.window == window, image.fresh(at: self.now()),
                  self.foreground() == window, self.stamp == stamp else {
                self.failures += 1
                self.latest = nil
                return nil
            }
            image.stamp = stamp
            self.learnBlink(image)
            image.caret = self.caretBox(in: image)
            if self.latest?.matches(image) != true { self.changes += 1 }
            let last = self.latest
            if let last, !image.matches(last), !image.caretExplains(last) {
                if let previous = self.changedAt, image.captured - previous <= .seconds(2) { self.changeGap = image.captured - previous } else { self.changeGap = nil }
                self.changedAt = image.captured
            }
            self.latest = image
            if last.map({ $0.window != image.window || (!image.matches($0) && !image.caretExplains($0)) }) ?? true {
                for heard in self.listeners.values { heard(image) }
            }
            return image
        }
        sampling = read
        let image = await read.value
        sampling = nil
        return image
    }

    private func learnBlink(_ image: WindowImage) {
        guard let stamp = image.stamp, stamp.anchored, let focus = front?.focus, focus.caret == nil,
              let last = latest, last.window == image.window, last.stamp == stamp else {
            toggle = nil
            return
        }
        guard !image.matches(last) else { return }
        guard let box = image.changedBox(from: last), box.width <= 6, box.height >= 6, box.height <= 64 else { return }
        let frames: Set = [image.digest, last.digest]
        if var seen = toggle, seen.stamp == stamp, seen.box == box, image.captured - seen.at >= .milliseconds(250),
           seen.count >= Self.blinked || seen.frames == frames {
            seen.count += 1
            seen.frames = frames
            seen.at = image.captured
            toggle = seen
        } else {
            toggle = (stamp, frames, box, 1, image.captured)
        }
    }

    /// The window says something in it changed (an accessibility event): sample now instead of at the next poll.
    func wake() {
        guard active else { return }
        woken = true
        nap?.cancel()
    }

    /// Called with each sample that changed beyond the caret, or shows another window.
    func listen(_ handler: @escaping @MainActor (WindowImage) -> Void) -> UUID {
        let id = UUID()
        listeners[id] = handler
        return id
    }

    func unlisten(_ id: UUID) { listeners[id] = nil }

    /// An input may change what blinks; the next blink is learned again.
    func forgetBlink() { toggle = nil }

    func observe(after: ContinuousClock.Instant? = nil, differentFrom previous: WindowImage? = nil,
                 within wait: Duration = .zero) async -> WindowImage? {
        let deadline = now() + wait
        var staleRead = false
        if let latest, stillShowing(latest), now() - latest.captured <= .milliseconds(180),
           after.map({ latest.captured > $0 }) ?? true, previous?.matches(latest) != true { return latest }
        repeat {
            guard authorized else { return nil }
            if let image = await sample(), stillShowing(image) {
                if let after, image.captured <= after {
                    if staleRead && now() >= deadline {
                        if let latest, latest.captured <= after { self.latest = nil }
                        return nil
                    }
                    if staleRead {
                        do { try await Task.sleep(for: .milliseconds(8)) } catch { return nil }
                    } else {
                        await Task.yield()
                    }
                    staleRead = true
                    continue
                }
                if previous?.matches(image) != true || now() >= deadline { return image }
            } else if now() >= deadline {
                return nil
            }
            do { try await Task.sleep(for: min(.milliseconds(32), max(.zero, deadline - now()))) } catch { return nil }
        } while !Task.isCancelled
        return nil
    }
}

@MainActor
final class WindowControl {
    private struct Presentation {
        let ticket: String
        let image: WindowImage
    }

    private let watch: LiveWindow
    private var presented: Presentation?
    private var effect: (before: Presentation, at: ContinuousClock.Instant, epoch: UUID)?
    private var sequence = 0
    private var revoked = false
    private var inFlight = false
    private var waitedFor: WindowStamp?
    /// The view presented after an input, and when that input went out: later chrome redraws can still be bound.
    private var afterInput: (ticket: String, at: ContinuousClock.Instant)?
    /// Told once per presented view when the window no longer shows it, other than by its caret or by a chrome-only redraw
    /// soon after the last input, so a decision about it can be dropped before it acts. Carries no pixels.
    var outdated: ((String) -> Void)?
    private var listening: UUID?
    private var reported: String?

    init(watch: LiveWindow) {
        self.watch = watch
        listening = watch.listen { [weak self] image in self?.saw(image) }
    }

    func invalidate() {
        revoked = true
        presented = nil
        effect = nil
        outdated = nil
        if let listening { watch.unlisten(listening) }
        listening = nil
    }

    private func saw(_ image: WindowImage) {
        guard let outdated, live, !inFlight, let presented, reported != presented.ticket else { return }
        if image.window == presented.image.window {
            let shown = attested(presented.image)
            if image.matches(shown) || image.caretExplains(shown) { return }
            if let input = afterInput, input.ticket == presented.ticket, image.captured <= input.at + .milliseconds(1500),
               watch.onlyChrome(image, from: shown) { return }
        }
        reported = presented.ticket
        outdated(presented.ticket)
    }

    private var live: Bool { !revoked && watch.authorized }

    static func remainingWait(sinceInput elapsed: Duration) -> Duration {
        min(.milliseconds(800), max(.zero, .milliseconds(950) - elapsed))
    }

    func perform(_ args: [String: JSONValue], bind: LiveWindow.Capture,
                 rebind: (@MainActor (WindowImage) async throws -> WindowImage?)? = nil,
                 confirm: (@MainActor (NodeResult) -> NodeResult)? = nil,
                 act: @MainActor (JSONValue, WindowImage) async throws -> NodeResult) async throws -> NodeResult {
        guard !inFlight, live, let action = args["action"] else { return .failed("This screen session isn't available.") }
        inFlight = true
        defer { inFlight = false }
        let context = args["window_context"]?.string
        if let context, context != watch.context {
            presented = nil
            return .failed("That window is no longer active.")
        }
        if action["type"]?.string == "screenshot" {
            let known = presented.flatMap { $0.ticket == args["known_ticket"]?.string ? $0 : nil }
            let wait = args["wait_for_change"]?.bool == true
            var budget: Duration = wait ? .milliseconds(800) : .zero
            if let source = args["verify_after"]?.string {
                guard await watch.mayAct(), live, let effect, effect.before.ticket == source,
                      known?.image.window == effect.before.image.window, effect.epoch == watch.epoch else {
                    return .failed("The original window observation is no longer available.")
                }
                budget = min(budget, Self.remainingWait(sinceInput: watch.now() - effect.at))
            }
            var after = effect?.at
            if args["verify_after"] == nil, !wait, let frames = watch.frames {
                frames.presenting()
                if watch.latest?.frame == nil, frames.streaming { after = watch.now() - FrameReader.latestAge }
            }
            var view = await watch.observe(after: after, differentFrom: wait ? known?.image : nil, within: budget)
            if args["verify_after"] != nil, let first = view, let known, !first.matches(known.image), !first.caretExplains(attested(known.image)) {
                view = await settle(first)
            } else if args["settle_view"]?.bool == true, let first = view {
                let paused = watch.changeGap.map { $0 * 3 / 2 } ?? .zero
                view = await settle(first, quiet: min(.seconds(1), max(.milliseconds(250), paused)), cap: .seconds(2))
            }
            guard let view, live, watch.stillShowing(view), context == nil || context == watch.context else {
                presented = nil
                return .failed("No recent view of the active window is available.")
            }
            if let prior = effect, prior.before.image.window != view.window || prior.epoch != watch.epoch {
                effect = nil
                if args["verify_after"] != nil {
                    presented = nil
                    return .failed("The original window changed before verification.")
                }
            }
            let chained = effect.flatMap { view.sameSource($0.before.image) ? $0 : nil }
            let result = present(view, reusing: known, after: chained?.before.ticket)
            if let chained, let ticket = presented?.ticket { afterInput = (ticket, chained.at) }
            return result
        }
        guard let before = presented, before.ticket == args["frame_ticket"]?.string, before.image.contains(action) else {
            return .failed("Look again before using this window.")
        }
        presented = nil
        effect = nil
        let input = afterInput.flatMap { $0.ticket == before.ticket ? $0.at : nil }
        afterInput = nil
        guard await watch.mayAct(), live else { return .failed("This request was stopped.") }
        let source = attested(before.image)
        let bound = try await binding(source, for: action, bind: { window in
            if let rebind { return try await rebind(source) }
            return try await bind(window)
        }, after: input)
        guard live else { return .failed("This request was stopped.") }
        guard let bound, watch.stillShowing(bound), watch.acceptingInput else { return await staleView(in: context) }
        waitedFor = nil
        let epoch = watch.epoch
        watch.forgetBlink()
        var result = try await act(action, bound)
        if !result.ok, result.resultCode == "stale_view", !result.unsure, result.effect == nil { return await staleView(in: context) }
        guard live, result.ok, !result.unsure, result.consent == nil, result.busy == nil else { return result }
        let settled = watch.now()
        effect = (before, settled, epoch)
        guard await watch.mayAct(), live else { return .unsure("A step was already sent. Check whether it went through.") }
        var post = await watch.observe(after: settled, differentFrom: before.image, within: .milliseconds(150))
        if let first = post, first.window == bound.window, first.stamp?.element != bound.stamp?.element, live {
            post = await settle(first, quiet: .milliseconds(400), cap: .milliseconds(1200))
        }
        if let post, live, watch.stillShowing(post), post.window == bound.window, epoch == watch.epoch {
            let chained = post.sameSource(before.image)
            result = present(post, reusing: before, after: chained ? before.ticket : nil, result: result)
            if chained, let ticket = presented?.ticket { afterInput = (ticket, settled) }
        } else if post?.window != nil {
            effect = nil
        }
        return confirm.map { $0(result) } ?? result
    }

    private func binding(_ source: WindowImage, for action: JSONValue, bind: LiveWindow.Capture,
                         after input: ContinuousClock.Instant?) async throws -> WindowImage? {
        guard var first = try await bind(source.window), live else { return nil }
        first.stamp = source.stamp
        if first.matches(source) { return first }
        first.caret = watch.caretBox(in: first)
        if watch.currentTarget(first), first.caretExplains(source) { return first }
        if let input, watch.currentTarget(first), watch.acceptingInput, redrawn(source, as: first, after: input, for: action) { return first }
        guard Self.textEdit(action), let stamp = source.stamp, stamp.anchored, waitedFor != stamp,
              watch.currentTarget(first), watch.acceptingInput else { return nil }
        waitedFor = stamp
        let deadline = watch.now() + .milliseconds(600)
        var after = first.captured
        for _ in 0..<12 {
            guard live, watch.acceptingInput, watch.now() < deadline else { return nil }
            try await Task.sleep(for: min(.milliseconds(48), deadline - watch.now()))
            guard live, watch.acceptingInput, watch.now() < deadline,
                  let preview = await watch.observe(after: after), preview.stamp == source.stamp,
                  live, watch.acceptingInput, watch.now() < deadline else { return nil }
            after = preview.captured
            if preview.matches(source) || preview.caretExplains(source) {
                guard var bound = try await bind(source.window), watch.now() <= deadline else { return nil }
                bound.stamp = source.stamp
                bound.caret = watch.caretBox(in: bound)
                guard bound.matches(source) || bound.caretExplains(source) else { return nil }
                return bound
            }
        }
        return nil
    }

    /// A redraw after the previous input's view was presented (a toolbar showing the new selection, a modified or saved
    /// marker, a status text) can be bound without another decision only when the app itself vouches that everything that
    /// changed is its interface chrome, not content (`LiveWindow.onlyChrome`): timing or distance is no evidence of where a
    /// change came from, and a keypress or Save must never commit content the model wasn't shown. It also needs the same
    /// window, epoch and focus stamp (element, range, count, caret and exposed content), every change the watch saw since
    /// within 1.5 s of that input and steady since, the bound frame being what the watch last saw, a pointer target outside
    /// everything that changed, and a text edit going to an anchored field. Anything else is looked at again.
    private func redrawn(_ source: WindowImage, as bound: WindowImage, after input: ContinuousClock.Instant, for action: JSONValue) -> Bool {
        guard let changed = watch.changedAt, changed > source.captured, changed <= input + .milliseconds(1500),
              watch.now() - changed >= .milliseconds(150), let latest = watch.latest, latest.window == bound.window,
              latest.matches(bound) || bound.caretExplains(latest) else { return false }
        if Self.textEdit(action) && source.stamp?.anchored != true { return false }
        guard ["type", "keypress"].contains(action["type"]?.string ?? "") || !Self.points(action).isEmpty,
              watch.onlyChrome(bound, from: source), let box = bound.changedBox(from: source)?.insetBy(dx: -6, dy: -6) else { return false }
        return Self.points(action).allSatisfy { !box.contains($0) }
    }

    private static func points(_ action: JSONValue) -> [CGPoint] {
        func point(_ value: JSONValue) -> CGPoint? {
            if let pair = value.array, pair.count == 2, let x = pair[0].double, let y = pair[1].double { return CGPoint(x: x, y: y) }
            guard let x = value["x"]?.double, let y = value["y"]?.double else { return nil }
            return CGPoint(x: x, y: y)
        }
        if action["type"]?.string == "drag" { return (action["path"]?.array ?? []).compactMap(point) }
        return point(action).map { [$0] } ?? []
    }

    /// A verification read that found a changed frame presents the frame the window settles on: no change other than the
    /// attested caret for 450 ms, sampled at least every 90 ms, for at most 1.2 s.
    private func settle(_ first: WindowImage, quiet: Duration = .milliseconds(450), cap: Duration = .milliseconds(1200)) async -> WindowImage {
        var current = first
        var steadySince = watch.now()
        let until = watch.now() + cap
        while live, watch.now() < until, watch.now() - steadySince < quiet {
            do { try await Task.sleep(for: min(.milliseconds(90), until - watch.now())) } catch { break }
            guard live, let next = await watch.observe(after: current.captured), next.window == current.window else { break }
            if !next.matches(current) && !next.caretExplains(current) { steadySince = watch.now() }
            current = next
        }
        return current
    }

    /// A view presented before the watch had learned its field's blink, given that blink's box when it is still the same focus.
    private func attested(_ image: WindowImage) -> WindowImage {
        guard image.caret == nil else { return image }
        var image = image
        image.caret = watch.caretBox(in: image)
        return image
    }

    private static func textEdit(_ action: JSONValue) -> Bool {
        if action["type"]?.string == "type" { return action["text"]?.string?.isEmpty == false }
        guard action["type"]?.string == "keypress", let keys = action["keys"]?.array else { return false }
        let names = keys.compactMap { $0.string?.lowercased() }
        guard names.count == keys.count, let key = names.last else { return false }
        if names.count == 2, ["cmd", "command", "meta", "super"].contains(names[0]) { return key == "a" }
        if names.count == 1, ["delete", "backspace"].contains(key) { return true }
        return (names.count == 1 || (names.count == 2 && names[0] == "shift"))
            && ["arrowleft", "arrowright", "arrowup", "arrowdown", "left", "right", "up", "down", "home", "end"].contains(key)
    }

    private func staleView(in context: String?) async -> NodeResult {
        let result = NodeResult(ok: false, error: "The window changed. No input was sent.", resultCode: "stale_view")
        guard live, context == nil || context == watch.context, let fresh = await watch.observe(after: watch.now()),
              live, watch.stillShowing(fresh), context == nil || context == watch.context else { return result }
        return present(fresh, reusing: nil, result: result)
    }

    private func present(_ image: WindowImage, reusing known: Presentation?, after: String? = nil, result: NodeResult = NodeResult()) -> NodeResult {
        sequence += 1
        let ticket = UUID().uuidString.lowercased()
        presented = Presentation(ticket: ticket, image: image)
        watch.frames?.presented(image)
        var wire: [String: JSONValue] = [
            "ticket": .string(ticket), "sequence": .number(Double(sequence)),
            "pid": .number(Double(image.window.pid)), "window_id": .number(Double(image.window.windowID)),
            "width": .number(Double(image.width)), "height": .number(Double(image.height)),
            "age_ms": .number(Double((watch.now() - image.captured).milliseconds)),
        ]
        if let after { wire["after"] = .string(after) }
        var result = result
        if let known, image.matches(known.image) || image.caretExplains(attested(known.image)) { wire["unchanged"] = .string(known.ticket) }
        else { result.image = image.png }
        result.frame = wire
        return result
    }
}
