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

    var editable: Bool {
        guard field != nil, let selection, selection.location >= 0, selection.location != NSNotFound,
              selection.length >= 0, selection.location <= (characters ?? Int.max) else { return false }
        return selection.length <= (characters ?? Int.max) - selection.location
    }

    var anchored: Bool { characters != nil && editable }

    func matches(_ other: WindowFocus) -> Bool {
        guard selection == other.selection, characters == other.characters, caret == other.caret else { return false }
        if let field, let next = other.field { return CFEqual(field, next) }
        return field == nil && other.field == nil
    }
}

struct WindowStamp: Equatable, Sendable {
    let window: UUID
    let focus: UUID
    let anchored: Bool
}

struct WindowImage: Sendable {
    let window: ObservedWindow
    let png: String
    let width: Int
    let height: Int
    let digest: SHA256.Digest
    let captured: ContinuousClock.Instant
    var captureID: String?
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

    func matches(_ other: WindowImage) -> Bool {
        window == other.window && digest == other.digest
    }

    /// Whether every pixel that differs from `other` lies inside this frame's native caret box: the same window, focus
    /// stamp and caret, so only the blinking insertion point can account for it.
    func caretExplains(_ other: WindowImage) -> Bool {
        guard window == other.window, let stamp, stamp.anchored, stamp == other.stamp, let caret, caret == other.caret,
              width == other.width, height == other.height else { return false }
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

@MainActor
final class LiveWindow {
    static let capability = "desktop.live.v1"
    typealias Capture = @MainActor (ObservedWindow) async throws -> WindowImage?
    typealias Surface = (window: ObservedWindow, focus: WindowFocus)

    private let permitted: @MainActor () -> Bool
    private let current: @MainActor () -> Surface?
    private let capture: Capture
    private let expires: ContinuousClock.Instant
    let now: @MainActor () -> ContinuousClock.Instant
    private var front: Surface?
    private var identity = UUID()
    private var focus = UUID()
    private var stamp: WindowStamp {
        WindowStamp(window: epoch, focus: focus, anchored: front?.focus.anchored == true)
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
    private var inputHold: ContinuousClock.Instant?
    var revoked: (() -> Void)?
    var release: (() -> Void)?

    init(permitted: @escaping @MainActor () -> Bool, current: @escaping @MainActor () -> Surface?,
         lifetime: Duration = .seconds(180), now: @escaping @MainActor () -> ContinuousClock.Instant = { .now },
         capture: @escaping Capture) {
        self.permitted = permitted
        self.current = current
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
                do { try await Task.sleep(for: .milliseconds(interval)) } catch { return }
            }
        }
    }

    func stop() {
        guard active else { return }
        active = false
        cycle?.cancel()
        cycle = nil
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

    /// The focused field's collapsed insertion point in the image's pixels, when the focus is fully anchored.
    func caretBox(in image: WindowImage) -> CGRect? {
        guard let focus = front?.focus, focus.anchored, focus.selection?.length == 0, let caret = focus.caret,
              front?.window == image.window, caret.width >= 0, caret.height > 0 else { return nil }
        let frame = image.window.frame
        let sx = Double(image.width) / frame.width, sy = Double(image.height) / frame.height
        let box = CGRect(x: (caret.minX - frame.minX) * sx, y: (caret.minY - frame.minY) * sy,
                         width: max(1, caret.width * sx), height: caret.height * sy).integral
        return box.intersects(CGRect(x: 0, y: 0, width: image.width, height: image.height)) ? box : nil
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
            image.caret = self.caretBox(in: image)
            if self.latest?.matches(image) != true { self.changes += 1 }
            self.latest = image
            return image
        }
        sampling = read
        let image = await read.value
        sampling = nil
        return image
    }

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
                    staleRead = true
                    await Task.yield()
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

    init(watch: LiveWindow) { self.watch = watch }

    func invalidate() {
        revoked = true
        presented = nil
        effect = nil
    }

    private var live: Bool { !revoked && watch.authorized }

    static func remainingWait(sinceInput elapsed: Duration) -> Duration {
        min(.milliseconds(800), max(.zero, .milliseconds(950) - elapsed))
    }

    func perform(_ args: [String: JSONValue], bind: LiveWindow.Capture,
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
            let view = await watch.observe(after: effect?.at, differentFrom: wait ? known?.image : nil, within: budget)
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
            return present(view, reusing: known, after: effect?.before.ticket)
        }
        guard let before = presented, before.ticket == args["frame_ticket"]?.string, before.image.contains(action) else {
            return .failed("Look again before using this window.")
        }
        presented = nil
        effect = nil
        guard await watch.mayAct(), live else { return .failed("This request was stopped.") }
        let bound = try await binding(before.image, for: action, bind: bind)
        guard live else { return .failed("This request was stopped.") }
        guard let bound, watch.stillShowing(bound), watch.acceptingInput else { return await staleView(in: context) }
        waitedFor = nil
        let epoch = watch.epoch
        var result = try await act(action, bound)
        if !result.ok, result.resultCode == "stale_view", !result.unsure, result.effect == nil { return await staleView(in: context) }
        guard live, result.ok, !result.unsure, result.consent == nil, result.busy == nil else { return result }
        let settled = watch.now()
        effect = (before, settled, epoch)
        guard await watch.mayAct(), live else { return .unsure("A step was already sent. Check whether it went through.") }
        var post = await watch.observe(after: settled, differentFrom: before.image, within: .milliseconds(150))
        if let first = post, Self.settles(action) { post = await settle(first) }
        if let post, live, watch.stillShowing(post), post.window == bound.window, epoch == watch.epoch {
            result = present(post, reusing: before, after: before.ticket, result: result)
        } else if post?.window != nil {
            effect = nil
        }
        return result
    }

    private func binding(_ source: WindowImage, for action: JSONValue, bind: LiveWindow.Capture) async throws -> WindowImage? {
        guard var first = try await bind(source.window), live else { return nil }
        first.stamp = source.stamp
        if first.matches(source) { return first }
        first.caret = watch.caretBox(in: first)
        if watch.currentTarget(first), first.caretExplains(source) { return first }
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

    /// An input's own consequences (a toolbar reflecting a new selection, a modified marker, a save) can land just after
    /// its first changed frame. The frame presented for the next decision is the one that stops changing: the next
    /// sample, at least 90 ms later, matches it, or about 450 ms pass.
    private func settle(_ first: WindowImage) async -> WindowImage {
        var current = first
        let until = watch.now() + .milliseconds(450)
        while live, watch.now() < until {
            do { try await Task.sleep(for: min(.milliseconds(90), until - watch.now())) } catch { break }
            guard live, let next = await watch.observe(after: current.captured), next.window == current.window else { break }
            if next.matches(current) || next.caretExplains(current) { break }
            current = next
        }
        return current
    }

    private static func settles(_ action: JSONValue) -> Bool {
        ["click", "double_click", "type", "keypress", "drag"].contains(action["type"]?.string ?? "")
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
        var wire: [String: JSONValue] = [
            "ticket": .string(ticket), "sequence": .number(Double(sequence)),
            "pid": .number(Double(image.window.pid)), "window_id": .number(Double(image.window.windowID)),
            "width": .number(Double(image.width)), "height": .number(Double(image.height)),
            "age_ms": .number(Double((watch.now() - image.captured).milliseconds)),
        ]
        if let after { wire["after"] = .string(after) }
        var result = result
        if let known, image.matches(known.image) || image.caretExplains(known.image) { wire["unchanged"] = .string(known.ticket) }
        else { result.image = image.png }
        result.frame = wire
        return result
    }
}
