import Foundation
import Testing
@testable import Remy

@MainActor
struct WindowStreamViewTests {
    private static let window = VideoTarget(pid: 50, windowID: 301, frame: CGRect(x: 100, y: 60, width: 64, height: 40))
    private static let expected = VideoExpectation(target: window, scale: 2, maxEdge: 3072)

    /// Counts the fixture buffers still alive, so a test can see what the stream retains.
    final class Tracker: @unchecked Sendable {
        private let lock = NSLock()
        private var count = 0
        var alive: Int { lock.lock(); defer { lock.unlock() }; return count }
        func add(_ n: Int) { lock.lock(); count += n; lock.unlock() }
    }

    /// An in-memory BGRA buffer with row padding, like a CVPixelBuffer's.
    final class Pixels: VideoPixels, @unchecked Sendable {
        let width: Int
        let height: Int
        let stride: Int
        var bytes: [UInt8]
        var readable = true
        let tracker: Tracker?

        init(width: Int, height: Int, padding: Int = 16, fill: (Int, Int) -> (UInt8, UInt8, UInt8, UInt8), pad: UInt8 = 0xEE, tracker: Tracker? = nil) {
            self.width = width
            self.height = height
            stride = width * 4 + padding
            bytes = [UInt8](repeating: pad, count: stride * height)
            for y in 0..<height {
                for x in 0..<width {
                    let (b, g, r, a) = fill(x, y)
                    let at = y * stride + x * 4
                    bytes[at] = b; bytes[at + 1] = g; bytes[at + 2] = r; bytes[at + 3] = a
                }
            }
            self.tracker = tracker
            tracker?.add(1)
        }

        deinit { tracker?.add(-1) }

        func read<R>(_ body: (UnsafeRawBufferPointer, Int) throws -> R) rethrows -> R? {
            guard readable else { return nil }
            return try bytes.withUnsafeBytes { try body($0, stride) }
        }
    }

    struct Digest: VideoDigest {
        var state: UInt64 = 0xcbf29ce484222325
        init() {}
        mutating func update(_ bytes: UnsafeRawBufferPointer) {
            for byte in bytes { state = (state ^ UInt64(byte)) &* 0x100000001b3 }
        }
        mutating func finish() -> [UInt8] { withUnsafeBytes(of: state.bigEndian) { Array($0) } }
    }

    @MainActor
    final class Source: WindowVideoSource {
        var still: ((UInt64) -> VideoFrame?)?
        var stills = 0
        func open(_ target: VideoTarget, id: UInt64) async throws {}
        func resize(_ target: VideoTarget, id: UInt64) async {}
        func close(_ id: UInt64) async {}
        func snapshot(id: UInt64) async -> VideoFrame? {
            stills += 1
            return still?(id)
        }
    }

    /// Holds a detached job until the test lets it go.
    final class Gate: @unchecked Sendable {
        private let semaphore = DispatchSemaphore(value: 0)
        private let lock = NSLock()
        private var entered = 0
        var waiting: Int { lock.lock(); defer { lock.unlock() }; return entered }
        func pass() {
            lock.lock(); entered += 1; lock.unlock()
            semaphore.wait()
        }
        func open(_ n: Int = 1) { for _ in 0..<n { semaphore.signal() } }
    }

    final class Calls: @unchecked Sendable {
        private let lock = NSLock()
        private var n = 0
        var count: Int { lock.lock(); defer { lock.unlock() }; return n }
        func hit() { lock.lock(); n += 1; lock.unlock() }
    }

    @MainActor
    final class Scene {
        var now = ContinuousClock.now
        var permitted = true
        var visible = true
        var wakes = 0
        let source = Source()
        let tracker = Tracker()
        let hashes = Calls()
        let encodes = Calls()
        var hashGate: Gate?
        var encodeGate: Gate?
        var encodeFails = false
        lazy var stream: WindowStream = {
            let stream = WindowStream(permitted: { self.permitted }, now: { self.now })
            stream.source = source
            stream.changed = { self.wakes += 1 }
            stream.visible = { _ in self.visible }
            let hashes = hashes, gate = { self.hashGate }()
            stream.identify = { pixels in
                gate?.pass()
                hashes.hit()
                return VideoIdentity.of(pixels, using: Digest.self)
            }
            let encodes = encodes, encodeGate = { self.encodeGate }(), fails = encodeFails
            stream.encode = { bitmap, _ in
                encodeGate?.pass()
                encodes.hit()
                return fails ? nil : Data(bitmap.bytes)
            }
            stream.captured()
            now += .seconds(1)
            return stream
        }()

        func settle() async { for _ in 0..<30 { await Task.yield() } }

        func run() async {
            stream.follow(WindowStreamViewTests.window)
            await settle()
            #expect(stream.running == 1)
        }

        func pixels(_ shade: UInt8 = 40, padding: Int = 16, width: Int = 128, height: Int = 80) -> Pixels {
            Pixels(width: width, height: height, padding: padding, fill: { x, y in (shade, UInt8(x & 0xFF), UInt8(y & 0xFF), 255) }, tracker: tracker)
        }

        func info(_ change: (inout (bgra: Bool, contentScale: Double?, scaleFactor: Double?, contentRect: CGRect?)) -> Void = { _ in }) -> VideoFrameInfo {
            var fields: (bgra: Bool, contentScale: Double?, scaleFactor: Double?, contentRect: CGRect?) =
                (true, 1, 2, CGRect(x: 0, y: 0, width: 128, height: 80))
            change(&fields)
            return VideoFrameInfo(expected: WindowStreamViewTests.expected, bgra: fields.bgra, contentScale: fields.contentScale,
                                  scaleFactor: fields.scaleFactor, contentRect: fields.contentRect, screenRect: nil)
        }

        func frame(_ pixels: VideoPixels?, info: VideoFrameInfo? = nil, shownAgo: Duration = .milliseconds(4),
                   dirty: CGRect? = CGRect(x: 0, y: 0, width: 128, height: 80)) -> VideoFrame {
            VideoFrame(stream: stream.running ?? 0, status: .complete, displayed: now - shownAgo, dirty: dirty,
                       pixels: pixels, info: pixels == nil ? nil : (info ?? self.info()), heard: now)
        }

        func idle() -> VideoFrame {
            VideoFrame(stream: stream.running ?? 0, status: .idle, displayed: now, dirty: nil, heard: now)
        }

        @discardableResult
        func show(_ shade: UInt8 = 40) -> VideoView? {
            stream.deliver(frame(pixels(shade)))
            return stream.latest(maxAge: .milliseconds(50))?.view
        }
    }

    @Test func aTrustedFrameBecomesAViewWithItsGeometryAndCoordinates() async throws {
        let scene = Scene()
        await scene.run()
        #expect(scene.stream.latest(maxAge: .seconds(10)) == nil)
        let shown = scene.now - .milliseconds(4)
        let view = try #require(scene.show())
        #expect(view.sequence == 1)
        #expect(view.presented == shown)
        #expect(view.scope == VideoScope(stream: 1, epoch: scene.stream.scope))
        #expect(view.target == Self.window)
        #expect(view.geometry.width == 128 && view.geometry.height == 80)
        #expect(view.geometry.scale == 2)
        let point = CGPoint(x: 110, y: 65)
        #expect(view.geometry.pixel(for: point) == CGPoint(x: 20, y: 10))
        #expect(view.geometry.point(forPixel: CGPoint(x: 20, y: 10)) == point)
        #expect(scene.wakes == 1)
        #expect(scene.stream.report.views == 1)
        scene.now += .milliseconds(16)
        let next = try #require(scene.show(41))
        #expect(next.sequence == 2)
        #expect(next.presented > view.presented)
        #expect(!scene.stream.still(view, after: .now - .seconds(60)))
    }

    @Test(arguments: ["size", "format", "shrunk", "scale", "cropped", "offset", "missing", "no pixels", "unreadable", "points", "older"])
    func untrustedPixelsAreNeverAViewAndTakeTheLastOneWithThem(_ fault: String) async throws {
        let scene = Scene()
        await scene.run()
        let first = try #require(scene.show())
        scene.now += .milliseconds(30)
        var frame = scene.frame(scene.pixels(90))
        switch fault {
        case "size": frame.pixels = scene.pixels(90, width: 127)
        case "format": frame.info = scene.info { $0.bgra = false }
        case "shrunk": frame.info = scene.info { $0.contentScale = 0.5 }
        case "scale": frame.info = scene.info { $0.scaleFactor = 1 }
        case "cropped": frame.info = scene.info { $0.contentRect = CGRect(x: 0, y: 0, width: 128, height: 60) }
        case "offset": frame.info = scene.info { $0.contentRect = CGRect(x: 8, y: 0, width: 128, height: 80) }
        case "missing": frame.info = nil
        case "no pixels": frame.pixels = nil
        case "unreadable":
            let pixels = scene.pixels(90)
            pixels.readable = false
            frame.pixels = pixels
        case "points": frame.info = scene.info { $0.contentRect = CGRect(x: 0, y: 0, width: 64, height: 40) }
        default: frame.displayed = first.presented - .milliseconds(1)
        }
        scene.stream.deliver(frame)
        let accepted = fault == "points" || fault == "unreadable"
        #expect((scene.stream.latest(maxAge: .seconds(1)) != nil) == accepted)
        #expect(!scene.stream.still(first, after: first.presented - .seconds(1)))
        #expect(scene.stream.report.rejected == (accepted ? 0 : 1))
        if fault == "unreadable", let view = scene.stream.latest(maxAge: .seconds(1))?.view {
            #expect(await scene.stream.identity(view) == nil)
            #expect(await scene.stream.encoded(view) == nil)
        }
    }

    @Test func idleCallbacksProveAStillViewAndAStaticStreamWithoutThemProvesNothing() async throws {
        let scene = Scene()
        await scene.run()
        let view = try #require(scene.show())
        let shownAt = scene.now
        scene.now += .milliseconds(100)
        #expect(scene.stream.latest(maxAge: .milliseconds(50)) == nil)
        #expect(!scene.stream.still(view, after: shownAt))
        scene.stream.deliver(scene.idle())
        let proven = try #require(scene.stream.latest(maxAge: .milliseconds(50)))
        #expect(proven.view == view)
        #expect(proven.verified == scene.now)
        #expect(scene.stream.still(view, after: shownAt))
        scene.now += .milliseconds(300)
        #expect(scene.stream.latest(maxAge: .milliseconds(250)) == nil)
        #expect(!scene.stream.still(view, after: scene.now - .milliseconds(10)))
        let started = ContinuousClock.now
        #expect(await scene.stream.current(after: scene.now, within: .milliseconds(80)) == nil)
        #expect(ContinuousClock.now - started >= .milliseconds(80))
        #expect(scene.stream.latest(maxAge: .seconds(1))?.view == view)
    }

    @Test(arguments: [40, 77] as [UInt8])
    func aFrameWithPixelsAndNoChangedAreaIsANewViewNeverProofOfTheOldOne(_ shade: UInt8) async throws {
        let scene = Scene()
        await scene.run()
        let view = try #require(scene.show(40))
        let old = try #require(await scene.stream.identity(view))
        let shownAt = scene.now
        scene.now += .milliseconds(20)
        scene.stream.deliver(scene.frame(scene.pixels(shade), dirty: .zero))
        let next = try #require(scene.stream.latest(maxAge: .milliseconds(50)))
        #expect(next.view.sequence == view.sequence + 1, "the new pixels are consumed as a view of their own")
        #expect(!scene.stream.still(view, after: shownAt), "metadata never re-attests the old view")
        #expect(await scene.stream.identity(view) == nil)
        let identity = try #require(await scene.stream.identity(next.view))
        #expect((identity == old) == (shade == 40), "only identical pixel rows carry the same identity")
    }

    @Test(arguments: ["not proven", "not running", "rejecting", "off screen", "stopped"])
    func readsOnAStreamThatCannotAnswerReturnAtOnce(_ state: String) async throws {
        let scene = Scene()
        if state == "not proven" {
            let stream = WindowStream(permitted: { true }, now: { scene.now })
            stream.source = scene.source
            stream.follow(Self.window)
            await scene.settle()
            #expect(!stream.available)
            let started = ContinuousClock.now
            #expect(await stream.current(after: scene.now, within: .seconds(2)) == nil)
            #expect(await stream.fresh() == nil)
            #expect(ContinuousClock.now - started < .milliseconds(50))
            return
        }
        if state != "not running" { await scene.run() }
        if state != "not running" { _ = try #require(scene.show()) }
        switch state {
        case "rejecting": scene.stream.deliver(scene.frame(scene.pixels(), info: scene.info { $0.scaleFactor = 1 }))
        case "off screen": scene.visible = false
        case "stopped": scene.stream.stop()
        default: _ = scene.stream
        }
        #expect(!scene.stream.available)
        let started = ContinuousClock.now
        #expect(await scene.stream.current(after: scene.now, within: .seconds(2)) == nil)
        #expect(await scene.stream.fresh() == nil)
        #expect(ContinuousClock.now - started < .milliseconds(50), "no wait on a source known not to answer")
        #expect(scene.source.stills == 0)
        if state == "rejecting" {
            scene.source.still = { _ in scene.frame(scene.pixels(), shownAgo: .zero, dirty: nil) }
            #expect(await scene.stream.fresh() == nil, "no one-shot capture stands in for a stream whose frames are refused")
            scene.now += .milliseconds(10)
            scene.stream.deliver(scene.frame(scene.pixels()))
            #expect(scene.stream.available, "an accepted stream frame makes the stream answer again")
        }
    }

    @Test(arguments: ["same pixels", "changed pixels", "wrong size", "no capture", "says another scale", "older than the view"])
    func aOneShotCaptureProvesAStillWindowOnlyWithNewlyCapturedPixels(_ state: String) async throws {
        let scene = Scene()
        await scene.run()
        let view = try #require(scene.show(40))
        let old = try #require(await scene.stream.identity(view))
        scene.now += .milliseconds(200)
        let asked = scene.now
        scene.source.still = { id in
            switch state {
            case "no capture": return nil
            case "wrong size": return scene.frame(scene.pixels(40, width: 120), dirty: nil)
            case "says another scale":
                return scene.frame(scene.pixels(40), info: scene.info { $0.scaleFactor = 1 }, dirty: nil)
            case "older than the view": return scene.frame(scene.pixels(40), shownAgo: .seconds(1), dirty: nil)
            case "changed pixels": return scene.frame(scene.pixels(77), shownAgo: .zero, dirty: nil)
            default:
                var frame = scene.frame(scene.pixels(40), shownAgo: .zero, dirty: nil)
                frame.info = VideoFrameInfo(expected: WindowStreamViewTests.expected, bgra: true, contentScale: nil, scaleFactor: nil,
                                            contentRect: nil, screenRect: nil)
                return frame
            }
        }
        let fresh = await scene.stream.fresh()
        #expect(scene.source.stills == 1)
        switch state {
        case "same pixels", "changed pixels":
            let proven = try #require(fresh)
            #expect(proven.view.sequence == view.sequence + 1)
            #expect(proven.verified >= asked)
            let identity = try #require(await scene.stream.identity(proven.view))
            #expect((identity == old) == (state == "same pixels"))
            #expect(scene.stream.report.snapshotViews == 1)
        default:
            #expect(fresh == nil)
            #expect(scene.stream.latest(maxAge: .seconds(1))?.view == view, "a capture that can't be trusted leaves the view as it was")
            #expect(scene.stream.report.snapshotViews == 0)
        }
    }

    @Test func aFreshReadWaitsForTheNextCallbackOrNewFrame() async throws {
        let scene = Scene()
        await scene.run()
        let view = try #require(scene.show())
        let asked = scene.now
        let still = Task { await scene.stream.current(after: asked, within: .seconds(5)) }
        await scene.settle()
        scene.now += .milliseconds(20)
        scene.stream.deliver(scene.idle())
        let first = try #require(await still.value)
        #expect(first.view == view)
        #expect(first.verified == scene.now)
        let changed = Task { await scene.stream.current(after: scene.now, within: .seconds(5)) }
        await scene.settle()
        scene.now += .milliseconds(20)
        scene.stream.deliver(scene.frame(scene.pixels(77)))
        let second = try #require(await changed.value)
        #expect(second.view.sequence == view.sequence + 1)
    }

    @Test(arguments: ["focus", "geometry", "privacy", "revoked", "blank", "stopped"])
    func aFreshReadEndsAtOnceWhenTheScopeGoes(_ loss: String) async throws {
        let scene = Scene()
        await scene.run()
        let view = try #require(scene.show())
        let started = ContinuousClock.now
        let read = Task { await scene.stream.current(after: scene.now, within: .seconds(5)) }
        await scene.settle()
        scene.now += .milliseconds(10)
        switch loss {
        case "focus": scene.stream.follow(Self.window, focusChanged: true)
        case "geometry": scene.stream.follow(VideoTarget(pid: 50, windowID: 301, frame: CGRect(x: 100, y: 60, width: 70, height: 40)))
        case "privacy": scene.stream.follow(nil)
        case "revoked":
            scene.permitted = false
            scene.stream.deliver(scene.idle())
        case "blank": scene.stream.deliver(VideoFrame(stream: 1, status: .blank, displayed: scene.now, dirty: nil, heard: scene.now))
        default: scene.stream.stop()
        }
        if loss != "stopped" && loss != "privacy" && loss != "revoked" {
            scene.now += .milliseconds(10)
            scene.stream.deliver(scene.idle())
        }
        #expect(await read.value == nil)
        #expect(ContinuousClock.now - started < .seconds(4))
        #expect(!scene.stream.still(view, after: view.presented - .seconds(1)))
        #expect(await scene.stream.identity(view) == nil)
        #expect(await scene.stream.encoded(view) == nil)
    }

    @Test func noReadWithoutTheGrantOrWhileTheWindowIsOffScreen() async throws {
        let scene = Scene()
        await scene.run()
        let view = try #require(scene.show())
        scene.visible = false
        #expect(scene.stream.latest(maxAge: .seconds(1)) == nil)
        #expect(!scene.stream.still(view, after: view.presented - .seconds(1)))
        #expect(await scene.stream.identity(view) == nil)
        #expect(await scene.stream.encoded(view) == nil)
        scene.visible = true
        #expect(scene.stream.latest(maxAge: .seconds(1))?.view == view)
        scene.permitted = false
        #expect(scene.stream.latest(maxAge: .seconds(1)) == nil)
        #expect(await scene.stream.identity(view) == nil)
        #expect(scene.hashes.count == 0)
        #expect(scene.encodes.count == 0)
    }

    @Test func identityIsTheVisiblePixelsAndDimensionsAndRunsOncePerView() async throws {
        let scene = Scene()
        await scene.run()
        let view = try #require(scene.show())
        let first = try #require(await scene.stream.identity(view))
        #expect(await scene.stream.identity(view) == first)
        #expect(scene.hashes.count == 1)
        #expect(first.width == 128 && first.height == 80)
        let padded = Pixels(width: 128, height: 80, padding: 64, fill: { x, y in (40, UInt8(x & 0xFF), UInt8(y & 0xFF), 255) }, pad: 0x11)
        #expect(VideoIdentity.of(padded, using: Digest.self) == first)
        padded.bytes[5 * padded.stride + 7 * 4 + 2] ^= 1
        #expect(VideoIdentity.of(padded, using: Digest.self) != first)
        let same = Pixels(width: 64, height: 160, padding: 0, fill: { x, y in (40, UInt8(((y % 2) * 64 + x) & 0xFF), UInt8((y / 2) & 0xFF), 255) })
        let reshaped = try #require(VideoIdentity.of(same, using: Digest.self))
        #expect(reshaped.digest != first.digest)
        scene.now += .milliseconds(20)
        let next = try #require(scene.show(40))
        #expect(try #require(await scene.stream.identity(next)) == first)
        #expect(await scene.stream.identity(view) == nil)
    }

    @Test(arguments: ["identity newer frame", "identity focus", "encode newer frame", "encode focus"])
    func workOnAViewThatStopsBeingCurrentIsNeverReturned(_ race: String) async throws {
        let scene = Scene()
        let gate = Gate()
        if race.hasPrefix("identity") { scene.hashGate = gate } else { scene.encodeGate = gate }
        await scene.run()
        let view = try #require(scene.show())
        let work = Task { () -> Bool in
            race.hasPrefix("identity") ? await scene.stream.identity(view) != nil : await scene.stream.encoded(view) != nil
        }
        while gate.waiting == 0 { try await Task.sleep(for: .milliseconds(2)) }
        scene.now += .milliseconds(20)
        if race.hasSuffix("focus") { scene.stream.follow(Self.window, focusChanged: true) } else { scene.show(99) }
        gate.open()
        #expect(await work.value == false)
        if race.hasSuffix("newer frame") {
            let next = try #require(scene.stream.latest(maxAge: .seconds(1))?.view)
            #expect(next.sequence == view.sequence + 1)
            gate.open()
            if race.hasPrefix("identity") { #expect(await scene.stream.identity(next) != nil) } else { #expect(await scene.stream.encoded(next) != nil) }
        }
    }

    @Test func encodingIsAreaAveragedBoundedAndCachedPerView() async throws {
        let scene = Scene()
        await scene.run()
        let view = try #require(scene.show())
        let half = try #require(await scene.stream.encoded(view, maxEdge: 64))
        #expect(half.width == 64 && half.height == 40)
        #expect(half.scale == 1)
        #expect(half.view == view)
        let pixel = Array(half.data[(3 * 64 + 5) * 4..<(3 * 64 + 5) * 4 + 4])
        #expect(pixel == [40, 11, 7, 255])
        _ = await scene.stream.encoded(view, maxEdge: 64)
        #expect(scene.encodes.count == 1)
        let full = try #require(await scene.stream.encoded(view, maxEdge: 1280))
        #expect(full.width == 128 && full.height == 80)
        #expect(full.data.count == 128 * 80 * 4)
        #expect(scene.encodes.count == 2)
        let failing = Scene()
        failing.encodeFails = true
        await failing.run()
        let other = try #require(failing.show())
        #expect(await failing.stream.encoded(other) == nil)
        #expect(await failing.stream.encoded(other, maxEdge: 0) == nil)
    }

    @Test func atMostThreeJobsHoldTheViewAtOnce() async throws {
        let scene = Scene()
        let gate = Gate()
        scene.encodeGate = gate
        await scene.run()
        let view = try #require(scene.show())
        let jobs = (0..<3).map { n in Task { await scene.stream.encoded(view, maxEdge: 32 + n) } }
        while gate.waiting < 3 { try await Task.sleep(for: .milliseconds(2)) }
        #expect(await scene.stream.encoded(view, maxEdge: 100) == nil)
        #expect(await scene.stream.identity(view) == nil)
        gate.open(3)
        for job in jobs { #expect(await job.value != nil) }
        await scene.settle()
        #expect(await scene.stream.identity(view) != nil)
    }

    @Test func requestHistoryRetainsNoBuffers() async throws {
        let scene = Scene()
        await scene.run()
        var views: [VideoView] = []
        var encoded: [EncodedView] = []
        for n in 0..<200 {
            scene.now += .milliseconds(16)
            let view = try #require(scene.show(UInt8(n % 200)))
            views.append(view)
            if n % 10 == 0, let image = await scene.stream.encoded(view, maxEdge: 32) { encoded.append(image) }
            if n % 7 == 0 { _ = await scene.stream.identity(view) }
        }
        await scene.settle()
        try await Task.sleep(for: .milliseconds(50))
        #expect(views.count == 200)
        #expect(encoded.count == 20)
        #expect(scene.tracker.alive == 1)
        scene.stream.stop()
        #expect(scene.tracker.alive == 0)
    }

    @Test func theMailboxKeepsOnlyTheNewestPixelsAndTheNewestProofOfLife() {
        let tracker = Tracker()
        let start = ContinuousClock.now
        let box = FrameMailbox()
        func pixels() -> Pixels { Pixels(width: 4, height: 2, fill: { _, _ in (1, 2, 3, 4) }, tracker: tracker) }
        let dirty = CGRect(x: 0, y: 0, width: 4, height: 2)
        #expect(box.put(VideoFrame(stream: 1, status: .complete, displayed: start, dirty: dirty, pixels: pixels(), heard: start)))
        #expect(tracker.alive == 1)
        _ = box.put(VideoFrame(stream: 1, status: .complete, displayed: start + .milliseconds(16), dirty: dirty, pixels: pixels(), heard: start + .milliseconds(17)))
        #expect(tracker.alive == 1)
        _ = box.put(VideoFrame(stream: 1, status: .idle, displayed: start + .milliseconds(33), dirty: nil, heard: start + .milliseconds(34)))
        let merged = box.take()
        #expect(merged?.status == .complete)
        #expect(merged?.displayed == start + .milliseconds(16))
        #expect(merged?.heard == start + .milliseconds(34))
        #expect(merged?.pixels != nil)
        #expect(merged?.merged == 3)
        _ = box.put(VideoFrame(stream: 1, status: .complete, displayed: start, dirty: dirty, pixels: pixels(), heard: start))
        box.close()
        #expect(box.take() == nil)
        #expect(!box.put(VideoFrame(stream: 1, status: .complete, displayed: start, dirty: dirty, pixels: pixels(), heard: start)))
        _ = merged
    }

    @Test func concurrentPixelCallbacksStayBoundedAndTheNewestWins() async throws {
        let scene = Scene()
        await scene.run()
        let box = FrameMailbox()
        let tracker = scene.tracker
        let info = scene.info()
        let producers = 4, each = 300
        let origin = scene.now
        let feeding = Task.detached {
            await withTaskGroup(of: Void.self) { group in
                for p in 0..<producers {
                    group.addTask {
                        for i in 0..<each {
                            let shown = origin + .microseconds(i * 1000 + p)
                            let pixels = Pixels(width: 128, height: 80, padding: 0, fill: { _, _ in (UInt8(p), UInt8(i & 0xFF), 0, 255) }, tracker: tracker)
                            _ = box.put(VideoFrame(stream: 1, status: i % 4 == 3 ? .idle : .complete, displayed: shown,
                                                   dirty: CGRect(x: 0, y: 0, width: 128, height: 80), pixels: i % 4 == 3 ? nil : pixels, info: info, heard: shown))
                        }
                    }
                }
            }
        }
        var peak = 0, taken = 0
        let deadline = ContinuousClock.now + .seconds(20)
        while taken < producers * each, ContinuousClock.now < deadline {
            peak = max(peak, tracker.alive)
            guard let frame = box.take() else {
                try await Task.sleep(for: .microseconds(200))
                continue
            }
            taken += frame.merged
            scene.now = frame.displayed + .milliseconds(1)
            scene.stream.deliver(frame)
            peak = max(peak, tracker.alive)
        }
        await feeding.value
        #expect(taken == producers * each)
        #expect(peak <= 3 + producers)
        #expect(scene.stream.report.frames == producers * each)
        box.close()
        #expect(tracker.alive <= 1)
        let views = scene.stream.report.views
        #expect(views >= 1)
        if let latest = scene.stream.latest(maxAge: .seconds(10))?.view { #expect(latest.sequence == views) }
    }

    @Test func downscalingAveragesWholeAreasAndCopiesWhatFits() throws {
        let pixels = Pixels(width: 4, height: 2, padding: 8, fill: { x, y in (UInt8(x * 10), UInt8(y * 100), UInt8(x + y), 255) })
        let half = try #require(VideoBitmap.downscaled(pixels, maxEdge: 2))
        #expect(half.width == 2 && half.height == 1)
        #expect(half.bytes == [5, 50, 1, 255, 25, 50, 3, 255])
        let same = try #require(VideoBitmap.downscaled(pixels, maxEdge: 8))
        #expect(same.width == 4 && same.height == 2 && same.bytes.count == 32)
        #expect(same.bytes[4..<8] == [10, 0, 1, 255])
        let thin = Pixels(width: 3000, height: 1, padding: 0, fill: { _, _ in (9, 9, 9, 9) })
        let narrow = try #require(VideoBitmap.downscaled(thin, maxEdge: 640))
        #expect(narrow.width == 640 && narrow.height == 1)
        #expect(VideoBitmap.downscaled(thin, maxEdge: 0) == nil)
    }

    @Test func theStreamIsConfiguredAtNativeScaleUnlessTheWindowIsHuge() {
        #expect(Self.expected.width == 128 && Self.expected.height == 80 && Self.expected.contentScale == 1)
        let huge = VideoExpectation(target: VideoTarget(pid: 1, windowID: 2, frame: CGRect(x: 0, y: 0, width: 3000, height: 1500)), scale: 2, maxEdge: 3072)
        #expect(huge.width == 3072 && huge.height == 1536)
        #expect(abs(huge.contentScale - 0.512) < 0.0001)
    }
}
