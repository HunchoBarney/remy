import CryptoKit
import Foundation
import Testing
@testable import Remy

/// The watch's views from the session's own video: what the model saw and what an input binds to come from one source,
/// a binding needs a frame the video proved current after it began, and no driver capture stands in for a video view.
@MainActor
struct LiveFramesTests {
    private static let blue = "iVBORw0KGgoAAAANSUhEUgAAAEAAAAAgCAIAAAAt/+nTAAAATklEQVR4nO3PUQkAIBTAwNfKusYxliH8OITBAtxm7fN1wwUNaEEDWtCAFjSgBQ1oQQNa0IAWNKAFDWhBA1rQgBY0oAUNaEEDWtCAFjx2ATrs+LXOTih3AAAAAElFTkSuQmCC"
    private static let red = "iVBORw0KGgoAAAANSUhEUgAAAEAAAAAgCAIAAAAt/+nTAAAATUlEQVR4nO3PQQkAMAzAwGqqf1kTMBF7HINABFzm7H7dcEEDWtCAFjSgBQ1oQQNa0IAWNKAFDWhBA1rQgBY0oAUNaEEDWtCAFjSgBY9dwffAl0daIcwAAAAASUVORK5CYII="
    private static let target = ObservedWindow(pid: 50, windowID: 301, frame: CGRect(x: 80, y: 64, width: 64, height: 32))

    @MainActor
    final class Video: LiveFrames {
        var now = ContinuousClock.now
        var shown: (frame: LiveFrame, png: String)?
        var answering = true
        /// Whether a one-shot capture of the window can be taken, and how many were.
        var capturing = true
        var available = true
        var identities = 0, encodings = 0, waits = 0, captures = 0

        func show(_ png: String, scope: String = "s1") {
            let sequence = (shown?.frame.sequence ?? 0) + 1
            shown = (LiveFrame(scope: scope, sequence: sequence, verified: now, window: LiveFramesTests.target), png)
        }
        func latestFrame(maxAge: Duration) -> LiveFrame? {
            now += .milliseconds(8)
            guard let shown, now - shown.frame.verified <= maxAge else { return nil }
            return shown.frame
        }
        func currentFrame(after: ContinuousClock.Instant, within: Duration) async -> LiveFrame? {
            waits += 1
            guard answering, let shown else { return nil }
            now = max(now, after) + .milliseconds(8)
            let frame = LiveFrame(scope: shown.frame.scope, sequence: shown.frame.sequence, verified: now, window: shown.frame.window)
            self.shown = (frame, shown.png)
            return frame
        }
        func freshFrame() async -> LiveFrame? {
            captures += 1
            guard capturing, let shown else { return nil }
            now += .milliseconds(12)
            let frame = LiveFrame(scope: shown.frame.scope, sequence: shown.frame.sequence + 1, verified: now, window: shown.frame.window)
            self.shown = (frame, shown.png)
            return frame
        }
        private func current(_ frame: LiveFrame) -> String? {
            guard let shown, shown.frame.scope == frame.scope, shown.frame.sequence == frame.sequence else { return nil }
            return shown.png
        }
        func identity(_ frame: LiveFrame) async -> Data? {
            identities += 1
            return current(frame).map { Data(SHA256.hash(data: Data($0.utf8))) }
        }
        func png(_ frame: LiveFrame, maxEdge: Int) async -> Data? {
            encodings += 1
            return current(frame).flatMap { Data(base64Encoded: $0) }
        }
    }

    @MainActor
    final class Scene {
        let video = Video()
        var driverReads = 0
        var driverPicture = LiveFramesTests.blue
        var input = 0
        var supersedeAtDispatch = false
        lazy var reader = FrameReader(video, now: { self.video.now })
        lazy var watch: LiveWindow = {
            let watch = LiveWindow(permitted: { true }, current: { (LiveFramesTests.target, WindowFocus()) }, now: { self.video.now },
                                   capture: { [unowned self] target in
                                       if let image = await self.reader.look(target) { return image }
                                       return try await self.driver(target)
                                   })
            watch.frames = reader
            return watch
        }()

        func driver(_ window: ObservedWindow) async throws -> WindowImage? {
            driverReads += 1
            video.now += .milliseconds(30)
            return WindowImage(window: window, png: driverPicture, captured: video.now)
        }

        func look(_ control: WindowControl) async throws -> NodeResult {
            try await control.perform(["action": .object(["type": .string("screenshot")])], bind: driver) { _, _ in .failed("no input") }
        }

        func press(_ control: WindowControl, _ ticket: String, kind: String = "click", covered: Bool = false,
                   before: (() -> Void)? = nil) async throws -> NodeResult {
            let action: JSONValue = kind == "type" ? .object(["type": .string("type"), "text": .string("seven")])
                : kind == "drag" ? .object(["type": .string("drag"), "path": .array([.array([.number(4), .number(6)]), .array([.number(40), .number(6)])])])
                : .object(["type": .string(kind), "x": .number(12), "y": .number(6)])
            let input = VideoInput(reader: reader, watch: watch, granted: { true }, uncovered: { _, _ in !covered }, post: { _ in
                self.input += 1
                return true
            })
            return try await control.perform(["action": action, "frame_ticket": .string(ticket)], bind: driver, rebind: { source in
                before?()
                guard source.frame != nil else { return try await self.driver(source.window) }
                return await input.rebind(source, action: kind)
            }, act: { _, image in
                #expect(image.frame != nil)
                if self.supersedeAtDispatch { self.video.show(LiveFramesTests.red) }
                if kind != "type" { return await input.pointer(.click(.zero, count: 1, button: "left"), image: image, live: { true }) }
                guard await input.cleared(image, live: { true }) else { return .stale }
                self.input += 1
                return NodeResult(text: "Pressed.")
            })
        }
    }

    @Test(arguments: ["same frame", "type", "newer frame", "no callback", "no callback or capture", "unavailable", "other scope",
                      "superseded before dispatch", "scroll", "drag"])
    func aVideoViewBindsOnlyToItsOwnFrameProvedCurrentAfterTheBinding(_ state: String) async throws {
        let scene = Scene()
        scene.video.show(Self.blue)
        let control = WindowControl(watch: scene.watch)
        let shown = try await scene.look(control)
        let ticket = try #require(shown.frame?["ticket"]?.string)
        #expect(shown.image == Self.blue)
        #expect(scene.driverReads == 0)
        scene.supersedeAtDispatch = state == "superseded before dispatch"
        let kind = ["type", "scroll", "drag"].contains(state) ? state : "click"
        let result = try await scene.press(control, ticket, kind: kind) {
            switch state {
            case "newer frame": scene.video.show(Self.red)
            case "no callback": scene.video.answering = false
            case "no callback or capture":
                scene.video.answering = false
                scene.video.capturing = false
            case "unavailable": scene.video.available = false
            case "other scope": scene.video.show(Self.blue, scope: "s2")
            default: break
            }
        }
        let bound = ["same frame", "type", "no callback", "scroll", "drag"].contains(state)
        #expect(result.ok == bound, "\(state)")
        #expect(scene.input == (bound ? 1 : 0))
        if !bound { #expect(result.resultCode == "stale_view") }
        #expect(scene.driverReads == 0, "a video view never binds through the driver")
        if state == "no callback" { #expect(scene.video.captures >= 1, "a still window is proved by a one-shot capture of the same stream") }
        if state == "unavailable" { #expect(scene.video.waits == 0 && scene.video.captures == 0) }
    }

    @Test func aPointAnotherWindowCoversSendsNothingAndTheNextViewComesFromTheDriver() async throws {
        let scene = Scene()
        scene.video.show(Self.blue)
        let control = WindowControl(watch: scene.watch)
        let ticket = try #require(try await scene.look(control).frame?["ticket"]?.string)
        let result = try await scene.press(control, ticket, covered: true)
        #expect(result.resultCode == "stale_view")
        #expect(scene.input == 0)
        let reads = scene.driverReads
        scene.video.now += .milliseconds(300)
        let next = try await scene.look(control)
        #expect(next.ok)
        #expect(scene.driverReads > reads, "the view after a covered point is the driver's, before it is presented")
    }

    @Test func aFrameReplacedAfterItsBindingIsNotDispatched() async throws {
        let scene = Scene()
        scene.video.show(Self.blue)
        let control = WindowControl(watch: scene.watch)
        let ticket = try #require(try await scene.look(control).frame?["ticket"]?.string)
        let image = try #require(await scene.reader.bind(Self.target, after: scene.video.now))
        #expect(await scene.reader.still(image))
        scene.video.show(Self.red)
        #expect(!(await scene.reader.still(image)))
        scene.video.answering = false
        scene.video.capturing = false
        scene.video.show(Self.blue)
        #expect(!(await scene.reader.still(image)), "no callback and no capture proves nothing")
        scene.video.capturing = true
        #expect(await scene.reader.still(image), "a newer capture with exactly the bound pixels proves them")
        scene.video.show(Self.red)
        #expect(!(await scene.reader.still(image)))
        #expect(!ticket.isEmpty)
    }

    @Test func aDriverViewNeverMatchesAVideoViewOfTheSamePixels() throws {
        let frame = LiveFrame(scope: "s1", sequence: 1, verified: .now, window: Self.target)
        let video = try #require(WindowImage(window: Self.target, png: Self.blue, frame: frame, identity: Data([1, 2, 3])))
        let driver = try #require(WindowImage(window: Self.target, png: Self.blue, captured: .now))
        #expect(!video.matches(driver))
        #expect(!driver.matches(video))
        #expect(video.changedBox(from: driver) == nil)
        #expect(WindowImage(window: ObservedWindow(pid: 51, windowID: 301, frame: Self.target.frame), png: Self.blue, frame: frame, identity: Data([1])) == nil)
    }

    @Test(arguments: ["video", "driver fallback", "unavailable"])
    func looksUseTheVideoWhileItServesVerifiedFramesAndTheDriverOtherwise(_ state: String) async throws {
        let scene = Scene()
        if state != "driver fallback" { scene.video.show(Self.blue) }
        let control = WindowControl(watch: scene.watch)
        _ = try #require(try await scene.look(control).frame?["ticket"]?.string)
        if state == "unavailable" { scene.video.available = false }
        scene.video.now += .milliseconds(300)
        let encodings = scene.video.encodings, reads = scene.driverReads, waits = scene.video.waits
        let look = try await scene.look(control)
        #expect(look.ok)
        #expect((scene.driverReads > reads) == (state != "video"))
        #expect(scene.video.waits == waits, "a look never waits for a callback")
        if state == "video" {
            #expect(scene.video.encodings == encodings, "a capture with the same pixels is not encoded again")
            #expect(scene.reader.counts.reused >= 1)
        }
    }
}
