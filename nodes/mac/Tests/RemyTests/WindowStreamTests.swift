import Foundation
import Testing
@testable import Remy

@MainActor
struct WindowStreamTests {
    private static let editor = VideoTarget(pid: 50, windowID: 301, frame: CGRect(x: 80, y: 64, width: 640, height: 400))
    private static let browser = VideoTarget(pid: 76, windowID: 302, frame: CGRect(x: 0, y: 25, width: 900, height: 600))

    @MainActor
    private final class Source: WindowVideoSource {
        var opened: [(VideoTarget, UInt64)] = []
        var closed: [UInt64] = []
        var resized: [(VideoTarget, UInt64)] = []
        var refuse = false
        var holding: CheckedContinuation<Void, Never>?
        var hold = false

        func open(_ target: VideoTarget, id: UInt64) async throws {
            opened.append((target, id))
            if hold { await withCheckedContinuation { holding = $0 } }
            if refuse { throw CancellationError() }
        }

        func resize(_ target: VideoTarget, id: UInt64) async { resized.append((target, id)) }
        func close(_ id: UInt64) async { closed.append(id) }

        func release() {
            hold = false
            holding?.resume()
            holding = nil
        }
    }

    @MainActor
    private final class Scene {
        var now = ContinuousClock.now
        var permitted = true
        var wakes = 0
        let source = Source()
        let proven: Bool
        init(proven: Bool = true) { self.proven = proven }
        lazy var stream: WindowStream = {
            let stream = WindowStream(permitted: { self.permitted }, now: { self.now })
            stream.source = source
            stream.changed = { self.wakes += 1 }
            if proven { stream.captured() }
            now += .seconds(1)
            return stream
        }()

        func frame(_ status: VideoFrame.Status = .complete, id: UInt64? = nil, shownAgo: Duration = .milliseconds(4),
                   dirty: CGRect? = CGRect(x: 10, y: 10, width: 40, height: 12)) -> VideoFrame {
            VideoFrame(stream: id ?? stream.running ?? 0, status: status, displayed: now - shownAgo, dirty: dirty)
        }

        func settle() async {
            for _ in 0..<20 { await Task.yield() }
        }

        func run() async throws {
            stream.follow(WindowStreamTests.editor)
            await settle()
            #expect(stream.running != nil)
        }
    }

    @Test func noStreamWithoutTheGrantOrAWindowAndOneStreamForOneWindow() async throws {
        let scene = Scene()
        scene.permitted = false
        scene.stream.follow(Self.editor)
        scene.stream.follow(nil)
        await scene.settle()
        #expect(scene.source.opened.isEmpty)
        #expect(scene.stream.running == nil)
        scene.permitted = true
        for _ in 0..<5 { scene.stream.follow(Self.editor) }
        await scene.settle()
        #expect(scene.source.opened.map(\.1) == [1])
        #expect(scene.stream.running == 1)
        scene.stream.deliver(scene.frame())
        #expect(scene.wakes == 1)
        #expect(scene.stream.latest?.sequence == 1)
    }

    @Test func noStreamStartsBeforeTheWatchsOwnCaptureLanded() async throws {
        let scene = Scene(proven: false)
        scene.stream.follow(Self.editor)
        scene.now += WindowStream.retryGap
        scene.stream.follow(Self.editor, focusChanged: true)
        await scene.settle()
        #expect(scene.source.opened.isEmpty)
        scene.stream.captured()
        scene.stream.captured()
        await scene.settle()
        #expect(scene.source.opened.map(\.0) == [Self.editor])
        #expect(scene.stream.running == 1)
        let unproven = Scene(proven: false)
        unproven.stream.follow(Self.editor)
        unproven.stream.follow(nil)
        unproven.stream.captured()
        await unproven.settle()
        #expect(unproven.source.opened.isEmpty)
        unproven.stream.stop()
        unproven.stream.follow(Self.editor)
        await unproven.settle()
        #expect(unproven.source.opened.isEmpty)
        let stopped = Scene(proven: false)
        stopped.stream.follow(Self.editor)
        stopped.stream.stop()
        stopped.stream.captured()
        await stopped.settle()
        #expect(stopped.source.opened.isEmpty)
        #expect(!stopped.stream.proven)
    }

    @Test(arguments: [
        (false, true, true, false, false, false, false, "Only in the installed Remy app."),
        (true, true, true, false, false, false, false, "Only in the installed Remy app."),
        (false, true, true, true, true, false, true, "Off: live sessions look at the front window only when Remy reads it."),
        (true, false, true, true, false, true, true, "Waits for Screen Recording and Accessibility; until then sessions work as before."),
        (true, true, false, true, false, true, true, "Waits for Screen Recording and Accessibility; until then sessions work as before."),
        (true, true, true, true, true, true, true, "Applies from the next live session."),
        (true, true, true, true, false, true, true, "Live sessions watch the front window as video while they run. Nothing is recorded or saved."),
    ])
    func theMenuChoiceSaysWhatAppliesAndNeverOffersOutsideTheApp(
        _ row: (chosen: Bool, screen: Bool, accessibility: Bool, packaged: Bool, session: Bool, on: Bool, available: Bool, subtitle: String)
    ) {
        let option = WindowVideoOption(chosen: row.chosen, screen: row.screen, accessibility: row.accessibility,
                                       packaged: row.packaged, session: row.session)
        #expect(option.on == row.on)
        #expect(option.available == row.available)
        #expect(option.subtitle == row.subtitle)
    }

    @Test func idleAndUnchangedFramesDoNotWakeTheWatch() async throws {
        let scene = Scene()
        try await scene.run()
        scene.stream.deliver(scene.frame(.idle, dirty: nil))
        scene.stream.deliver(scene.frame(.started, dirty: nil))
        scene.stream.deliver(scene.frame(.complete, dirty: nil))
        scene.stream.deliver(scene.frame(.complete, dirty: .zero))
        #expect(scene.wakes == 0)
        #expect(scene.stream.latest == nil)
        #expect(scene.stream.report.idle == 4)
    }

    @Test func callbacksFromAnotherStreamBeforeItRunsOrAfterStopAreDropped() async throws {
        let scene = Scene()
        scene.source.hold = true
        scene.stream.follow(Self.editor)
        await scene.settle()
        scene.stream.deliver(scene.frame(id: 1))
        #expect(scene.wakes == 0)
        scene.source.release()
        await scene.settle()
        #expect(scene.stream.running == 1)
        scene.stream.deliver(scene.frame(id: 7))
        #expect(scene.wakes == 0)
        scene.stream.deliver(scene.frame(id: 1))
        #expect(scene.wakes == 1)
        scene.stream.stop()
        await scene.settle()
        #expect(scene.source.closed == [1])
        scene.stream.deliver(scene.frame(id: 1))
        scene.stream.follow(Self.editor)
        scene.stream.ended(1)
        await scene.settle()
        #expect(scene.wakes == 1)
        #expect(scene.source.opened.count == 1)
        #expect(scene.stream.latest == nil)
        #expect(!scene.stream.active)
        #expect(scene.stream.report.late == 3)
        #expect(scene.stream.report.invalidated == ["stopped": 1])
    }

    @Test func aFrameShownBeforeAFocusChangeIsLate() async throws {
        let scene = Scene()
        try await scene.run()
        let before = scene.frame(shownAgo: .milliseconds(1))
        scene.now += .milliseconds(10)
        scene.stream.follow(Self.editor, focusChanged: true)
        scene.stream.deliver(before)
        #expect(scene.wakes == 0)
        #expect(scene.stream.latest == nil)
        scene.now += .milliseconds(20)
        scene.stream.deliver(scene.frame(shownAgo: .milliseconds(5)))
        #expect(scene.wakes == 1)
        #expect(scene.stream.latest?.scope == scene.stream.scope)
        #expect(scene.stream.report.invalidated == ["focus": 1])
        #expect(scene.source.opened.count == 1)
    }

    @Test func anotherWindowClosesTheOldStreamAndNothingFromItLands() async throws {
        let scene = Scene()
        try await scene.run()
        scene.stream.deliver(scene.frame())
        #expect(scene.stream.latest != nil)
        scene.now += .milliseconds(30)
        scene.stream.follow(Self.browser)
        #expect(scene.stream.latest == nil)
        await scene.settle()
        #expect(scene.source.closed == [1])
        #expect(scene.source.opened.map(\.0) == [Self.editor, Self.browser])
        #expect(scene.stream.running == 2)
        scene.stream.deliver(scene.frame(id: 1, shownAgo: .zero))
        #expect(scene.wakes == 1)
        scene.stream.deliver(scene.frame(id: 2))
        #expect(scene.wakes == 1)
        scene.now += .milliseconds(10)
        scene.stream.deliver(scene.frame(id: 2))
        #expect(scene.wakes == 2)
        #expect(scene.stream.target == Self.browser)
    }

    @Test func aSwitchWhileTheFirstStreamStartsNeverRunsIt() async throws {
        let scene = Scene()
        scene.source.hold = true
        scene.stream.follow(Self.editor)
        await scene.settle()
        let first = scene.source.holding
        scene.source.holding = nil
        scene.source.hold = false
        scene.stream.follow(Self.browser)
        await scene.settle()
        #expect(scene.stream.running == 2)
        first?.resume()
        await scene.settle()
        #expect(scene.stream.running == 2)
        #expect(scene.source.closed.filter { $0 == 1 }.count >= 1)
        scene.stream.deliver(scene.frame(id: 1))
        #expect(scene.wakes == 0)
    }

    @Test func aMovedOrResizedWindowKeepsItsStreamButForgetsItsLastChange() async throws {
        let scene = Scene()
        try await scene.run()
        scene.stream.deliver(scene.frame())
        let resized = VideoTarget(pid: Self.editor.pid, windowID: Self.editor.windowID, frame: CGRect(x: 80, y: 64, width: 800, height: 500))
        scene.stream.follow(resized)
        await scene.settle()
        #expect(scene.stream.latest == nil)
        #expect(scene.stream.running == 1)
        #expect(scene.source.resized.map(\.0) == [resized])
        #expect(scene.source.closed.isEmpty)
        #expect(scene.stream.report.invalidated == ["geometry": 1])
    }

    @Test(arguments: ["privacy", "revoked", "blank", "failed"])
    func everyLossForgetsTheLastChange(_ loss: String) async throws {
        let scene = Scene()
        try await scene.run()
        scene.stream.deliver(scene.frame())
        #expect(scene.stream.latest != nil)
        scene.now += .milliseconds(50)
        switch loss {
        case "privacy": scene.stream.follow(nil)
        case "revoked":
            scene.permitted = false
            scene.stream.deliver(scene.frame())
        case "blank": scene.stream.deliver(scene.frame(.blank, dirty: nil))
        default: scene.stream.ended(1)
        }
        await scene.settle()
        #expect(scene.stream.latest == nil)
        #expect(scene.stream.report.invalidated[loss] == 1)
        let stillRunning = loss == "blank"
        #expect((scene.stream.running != nil) == stillRunning)
        if !stillRunning { #expect(scene.source.closed == [1]) }
        scene.stream.deliver(scene.frame(id: 1, shownAgo: .milliseconds(60)))
        #expect(scene.stream.latest == nil)
    }

    @Test func aRevokedGrantNeverRestartsAndAFailedStreamRetriesOnlyAfterTheGap() async throws {
        let scene = Scene()
        try await scene.run()
        scene.stream.ended(1)
        scene.stream.follow(Self.editor)
        await scene.settle()
        #expect(scene.source.opened.count == 1)
        scene.now += WindowStream.retryGap
        scene.permitted = false
        scene.stream.follow(Self.editor)
        await scene.settle()
        #expect(scene.source.opened.count == 1)
        scene.permitted = true
        scene.stream.follow(Self.editor)
        await scene.settle()
        #expect(scene.source.opened.count == 2)
        #expect(scene.stream.running == 2)
    }

    @Test func aRefusedWindowFallsBackWithoutRetryingEveryLook() async throws {
        let scene = Scene()
        scene.source.refuse = true
        for _ in 0..<10 {
            scene.stream.follow(Self.editor)
            await scene.settle()
            scene.now += .milliseconds(100)
        }
        #expect(scene.source.opened.count == 1)
        #expect(scene.stream.running == nil)
        #expect(scene.stream.report.refused == 1)
        scene.now += WindowStream.retryGap
        scene.stream.follow(Self.editor)
        await scene.settle()
        #expect(scene.source.opened.count == 2)
    }

    @Test func theStreamIsSizedToTheWindowAndNeverLargerThanItsEdge() {
        #expect(Self.editor.outputSize(scale: 2, edge: 640) == (640, 400))
        #expect(Self.editor.outputSize(scale: 1, edge: 1280) == (640, 400))
        #expect(Self.browser.outputSize(scale: 2, edge: 640) == (640, 427))
        #expect(VideoTarget(pid: 1, windowID: 2, frame: CGRect(x: 0, y: 0, width: 3000, height: 1)).outputSize(scale: 2, edge: 640) == (640, 2))
        #expect(VideoTarget(pid: 1, windowID: 2, frame: CGRect(x: 0, y: 0, width: 300, height: 200)).outputSize(scale: 0, edge: 640) == (300, 200))
    }

    @Test func theMailboxKeepsOnlyTheLatestFrameAndEveryChangeInIt() {
        let start = ContinuousClock.now
        let box = FrameMailbox()
        let a = VideoFrame(stream: 1, status: .complete, displayed: start, dirty: CGRect(x: 0, y: 0, width: 4, height: 4))
        let b = VideoFrame(stream: 1, status: .idle, displayed: start + .milliseconds(16), dirty: nil)
        let c = VideoFrame(stream: 1, status: .complete, displayed: start + .milliseconds(33), dirty: CGRect(x: 20, y: 20, width: 2, height: 2))
        #expect(box.put(a))
        #expect(!box.put(b))
        let ab = box.take()
        #expect(ab?.status == .complete)
        #expect(ab?.displayed == start)
        #expect(ab?.merged == 2)
        #expect(box.take() == nil)
        #expect(box.put(a))
        #expect(!box.put(b))
        #expect(!box.put(c))
        let abc = box.take()
        #expect(abc?.displayed == c.displayed)
        #expect(abc?.dirty == CGRect(x: 0, y: 0, width: 22, height: 22))
        #expect(abc?.merged == 3)
        #expect(box.put(a))
        #expect(!box.put(VideoFrame(stream: 1, status: .blank, displayed: start + .milliseconds(50), dirty: nil)))
        #expect(box.take()?.status == .blank)
        _ = box.put(a)
        box.close()
        #expect(box.take() == nil)
        #expect(!box.put(c))
    }

    @Test func concurrentCallbacksScheduleOneHopPerWaitingFrameAndLoseNoCount() async {
        let box = FrameMailbox()
        let start = ContinuousClock.now
        let producers = 8, each = 2_000
        let scheduled = await withTaskGroup(of: Int.self) { group in
            for p in 0..<producers {
                group.addTask {
                    var hops = 0
                    for i in 0..<each {
                        let frame = VideoFrame(stream: 1, status: i % 3 == 0 ? .complete : .idle,
                                               displayed: start + .microseconds(p * each + i), dirty: CGRect(x: i % 50, y: p, width: 1, height: 1))
                        if box.put(frame) { hops += 1 }
                    }
                    return hops
                }
            }
            group.addTask {
                var taken = 0
                for _ in 0..<5_000 {
                    if let frame = box.take() { taken += frame.merged }
                    await Task.yield()
                }
                return -taken
            }
            var hops = 0, taken = 0
            for await value in group { if value >= 0 { hops += value } else { taken -= value } }
            if let rest = box.take() { taken += rest.merged }
            return (hops, taken)
        }
        #expect(scheduled.1 == producers * each)
        #expect(scheduled.0 <= producers * each)
        #expect(scheduled.0 >= 1)
    }

    @Test func sixtyHertzWithAStalledMainActorMeasuresAgeCadenceAndCoalescing() async throws {
        let scene = Scene()
        try await scene.run()
        let box = FrameMailbox()
        let origin = scene.now
        let interval = Duration.nanoseconds(16_666_667)
        var hops = 0
        for n in 0..<120 {
            let shown = origin + interval * n
            let frame = VideoFrame(stream: 1, status: n % 2 == 0 ? .complete : .idle, displayed: shown,
                                   dirty: n % 2 == 0 ? CGRect(x: 100, y: 40, width: 2, height: 18) : nil)
            if box.put(frame) { hops += 1 }
            let stalled = (60..<72).contains(n)
            if !stalled, let next = box.take() {
                scene.now = shown + .milliseconds(5)
                scene.stream.deliver(next)
            }
        }
        let report = scene.stream.report
        #expect(report.frames == 120)
        #expect(report.coalesced == 12)
        #expect(hops == 108)
        #expect(report.changes == 54)
        #expect(scene.wakes == 54)
        #expect(report.latencyP50 == .milliseconds(5))
        #expect(report.latencyP95 == .milliseconds(5))
        #expect(report.latencyMax == .milliseconds(5))
        #expect(report.cadenceP50! >= .milliseconds(33) && report.cadenceP50! <= .milliseconds(34))
        scene.now += .milliseconds(100)
        #expect(scene.stream.age(at: scene.now)! >= .milliseconds(105))
    }
}
