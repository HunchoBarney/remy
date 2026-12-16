import Foundation
import Testing
@testable import Remy

/// The wiring `NodeTools.makeWindowWatch` uses, with a fake stream source and capture: the stream starts only after the
/// watch's own capture landed, a streamed redraw wakes the watch at once, and the session's end closes the stream and
/// silences anything it still sends.
@MainActor
struct WindowVideoWakeTests {
    private static let blue = "iVBORw0KGgoAAAANSUhEUgAAAEAAAAAgCAIAAAAt/+nTAAAATklEQVR4nO3PUQkAIBTAwNfKusYxliH8OITBAtxm7fN1wwUNaEEDWtCAFjSgBQ1oQQNa0IAWNKAFDWhBA1rQgBY0oAUNaEEDWtCAFjx2ATrs+LXOTih3AAAAAElFTkSuQmCC"
    private static let window = ObservedWindow(pid: 50, windowID: 301, frame: CGRect(x: 80, y: 64, width: 64, height: 32))

    @MainActor
    private final class Source: WindowVideoSource {
        var opened = 0
        var closed: [UInt64] = []
        func open(_ target: VideoTarget, id: UInt64) async throws { opened += 1 }
        func resize(_ target: VideoTarget, id: UInt64) async {}
        func close(_ id: UInt64) async { closed.append(id) }
    }

    @Test func aStreamedRedrawWakesTheWatchAndTheSessionsEndClosesTheStream() async throws {
        let source = Source()
        let video = WindowStream(permitted: { true })
        video.source = source
        var reads = 0
        let watch = LiveWindow(permitted: { true }, current: {
            video.follow(VideoTarget(pid: Self.window.pid, windowID: Self.window.windowID, frame: Self.window.frame))
            return (Self.window, WindowFocus())
        }, capture: { window in
            reads += 1
            return WindowImage(window: window, png: Self.blue, captured: .now)
        })
        video.changed = { [weak watch] in watch?.wake() }
        _ = watch.listen { _ in video.captured() }
        watch.release = { video.stop() }
        watch.start()
        defer { watch.stop() }
        func until(_ done: () -> Bool) async throws {
            for _ in 0..<300 where !done() { try await Task.sleep(for: .milliseconds(10)) }
        }
        #expect(!video.proven)
        try await until { reads >= 4 && video.running != nil }
        #expect(video.proven)
        let id = try #require(video.running)
        #expect(source.opened == 1)
        let before = reads
        video.deliver(VideoFrame(stream: id, status: .complete, displayed: .now, dirty: CGRect(x: 2, y: 2, width: 4, height: 4)))
        try await until { watch.wakes > 0 && reads > before }
        #expect(watch.wakes == 1)
        #expect(reads > before)
        watch.stop()
        #expect(!video.active)
        try await until { source.closed == [id] }
        #expect(source.closed == [id])
        video.deliver(VideoFrame(stream: id, status: .complete, displayed: .now, dirty: CGRect(x: 2, y: 2, width: 4, height: 4)))
        #expect(watch.wakes == 1)
        #expect(source.opened == 1)
    }
}
