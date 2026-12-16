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
        var identities = 0, encodings = 0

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
            guard answering, let shown else { return nil }
            now = max(now, after) + .milliseconds(8)
            let frame = LiveFrame(scope: shown.frame.scope, sequence: shown.frame.sequence, verified: now, window: shown.frame.window)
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

        func press(_ control: WindowControl, _ ticket: String, kind: String = "click", before: (() -> Void)? = nil) async throws -> NodeResult {
            let action: JSONValue = kind == "type" ? .object(["type": .string("type"), "text": .string("seven")])
                : .object(["type": .string(kind), "x": .number(12), "y": .number(6)])
            return try await control.perform(["action": action, "frame_ticket": .string(ticket)], bind: driver, rebind: { source in
                before?()
                guard source.frame != nil else { return try await self.driver(source.window) }
                guard NodeTools.videoActions.contains(kind) else {
                    self.reader.preferDriver()
                    return nil
                }
                return await self.reader.bind(source.window, after: self.video.now)
            }, act: { _, image in
                #expect(image.frame != nil)
                if self.supersedeAtDispatch { self.video.show(LiveFramesTests.red) }
                guard await self.reader.still(image) else { return NodeResult(ok: false, error: "changed", resultCode: "stale_view") }
                self.input += 1
                return NodeResult(text: "Pressed.")
            })
        }
    }

    @Test(arguments: ["same frame", "type", "newer frame", "no callback", "other scope", "superseded before dispatch", "scroll"])
    func aVideoViewBindsOnlyToItsOwnFrameProvedCurrentAfterTheBinding(_ state: String) async throws {
        let scene = Scene()
        scene.video.show(Self.blue)
        let control = WindowControl(watch: scene.watch)
        let shown = try await scene.look(control)
        let ticket = try #require(shown.frame?["ticket"]?.string)
        #expect(shown.image == Self.blue)
        #expect(scene.driverReads == 0)
        scene.supersedeAtDispatch = state == "superseded before dispatch"
        let result = try await scene.press(control, ticket, kind: state == "type" ? "type" : state == "scroll" ? "scroll" : "click") {
            switch state {
            case "newer frame": scene.video.show(Self.red)
            case "no callback": scene.video.answering = false
            case "other scope": scene.video.show(Self.blue, scope: "s2")
            default: break
            }
        }
        let bound = ["same frame", "type"].contains(state)
        #expect(result.ok == bound, "\(state)")
        #expect(scene.input == (bound ? 1 : 0))
        if !bound { #expect(result.resultCode == "stale_view") }
        if state != "scroll" { #expect(scene.driverReads == 0, "a video view never binds through the driver") }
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
        scene.video.show(Self.blue)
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

    @Test(arguments: ["video", "driver fallback", "after a scroll"])
    func looksUseTheVideoWhileItServesVerifiedFramesAndTheDriverOtherwise(_ state: String) async throws {
        let scene = Scene()
        if state != "driver fallback" { scene.video.show(Self.blue) }
        let control = WindowControl(watch: scene.watch)
        let ticket = try #require(try await scene.look(control).frame?["ticket"]?.string)
        if state == "after a scroll" {
            let scrolled = try await scene.press(control, ticket, kind: "scroll")
            #expect(scrolled.resultCode == "stale_view")
        }
        scene.video.now += .milliseconds(300)
        let encodings = scene.video.encodings, reads = scene.driverReads
        let look = try await scene.look(control)
        #expect(look.ok)
        #expect((scene.driverReads > reads) == (state != "video"))
        if state == "video" { #expect(scene.video.encodings == encodings, "an unchanged frame is not encoded again") }
    }
}
