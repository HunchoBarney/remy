import Foundation
import Testing
@testable import Remy

@MainActor
struct LiveDesktopTests {
    private static let blue = "iVBORw0KGgoAAAANSUhEUgAAAEAAAAAgCAIAAAAt/+nTAAAATklEQVR4nO3PUQkAIBTAwNfKusYxliH8OITBAtxm7fN1wwUNaEEDWtCAFjSgBQ1oQQNa0IAWNKAFDWhBA1rQgBY0oAUNaEEDWtCAFjx2ATrs+LXOTih3AAAAAElFTkSuQmCC"
    private static let red = "iVBORw0KGgoAAAANSUhEUgAAAEAAAAAgCAIAAAAt/+nTAAAATUlEQVR4nO3PQQkAMAzAwGqqf1kTMBF7HINABFzm7H7dcEEDWtCAFjSgBQ1oQQNa0IAWNKAFDWhBA1rQgBY0oAUNaEEDWtCAFjSgBY9dwffAl0daIcwAAAAASUVORK5CYII="
    private static let target = ObservedWindow(pid: 50, windowID: 301, frame: CGRect(x: 80, y: 64, width: 64, height: 32))

    @MainActor
    private final class Scene {
        var front: ObservedWindow? = target
        var permitted = true
        var picture = blue
        var delay = Duration.zero
        var input = 0
        var reads = 0
        var at: ContinuousClock.Instant?
        func read(_ window: ObservedWindow) async throws -> WindowImage? {
            guard front == window else { return nil }
            reads += 1
            let image = WindowImage(window: window, png: picture, captured: at ?? .now)
            if delay > .zero { try await Task.sleep(for: delay) }
            return image
        }
        func watch(_ lifetime: Duration = .seconds(180)) -> LiveWindow {
            LiveWindow(permitted: { self.permitted }, current: { self.front }, lifetime: lifetime, capture: read)
        }
        func perform(_ control: WindowControl, ticket: String? = nil, known: String? = nil,
                     x: Double = 12, wait: Bool = false, result: NodeResult = NodeResult(text: "Pressed."),
                     change: () -> Void = {}) async throws -> NodeResult {
            var args: [String: JSONValue] = ["action": .object(["type": .string("screenshot")])]
            if let known { args["known_ticket"] = .string(known) }
            if wait { args["wait_for_change"] = .bool(true) }
            if let ticket {
                args["frame_ticket"] = .string(ticket)
                args["action"] = .object(["type": .string("click"), "x": .number(x), "y": .number(6)])
            }
            return try await control.perform(args, bind: read) { _, _ in
                self.input += 1
                change()
                return result
            }
        }
    }

    @Test func pinnedDriverMetadataMustDescribeTheseExactPixels() {
        var fields: [String: JSONValue] = [
            "screenshot_width": .number(64), "screenshot_height": .number(32), "screenshot_frame_valid": .bool(true),
            "window_bounds": .object(["x": .number(80), "y": .number(64), "width": .number(64), "height": .number(32)]),
        ]
        func decode(_ preview: Bool, _ data: String = Self.blue) -> WindowImage? {
            let result = CuaToolResult(structured: .object(fields), content: [.object(["type": .string("image"), "data": .string(data)])])
            return WindowImage.captured(result, window: Self.target, preview: preview, at: .now)
        }
        #expect(decode(true)?.width == 64)
        #expect(decode(false) == nil)
        fields["capture_id"] = .string("binding")
        #expect(decode(false)?.captureID == "binding")
        #expect(decode(true, "iVBORw0KGgo=") == nil)
        fields["screenshot_height"] = .number(24)
        #expect(decode(true) == nil)
        fields["screenshot_height"] = .number(32)
        fields["screenshot_frame_valid"] = .bool(false)
        #expect(decode(true) == nil)
        fields["screenshot_frame_valid"] = .bool(true)
        fields["window_bounds"] = .object(["x": .number(79), "y": .number(64), "width": .number(64), "height": .number(32)])
        #expect(decode(false) == nil)
    }

    @Test func oneCaptureServesConcurrentReadersAndExpiresWithoutInput() async {
        let scene = Scene()
        scene.delay = .milliseconds(30)
        let watch = scene.watch()
        let first = Task { await watch.observe() }
        let second = Task { await watch.observe() }
        #expect(await first.value?.png == Self.blue)
        #expect(await second.value?.png == Self.blue)
        #expect(scene.reads == 1)
        watch.stop()
        let expiring = scene.watch(.milliseconds(120))
        var ends = 0
        expiring.revoked = { ends += 1 }
        expiring.start()
        try? await Task.sleep(for: .milliseconds(180))
        #expect(!expiring.active)
        #expect(expiring.latest == nil)
        expiring.stop()
        #expect(ends == 1)
    }

    @Test func noCaptureWithoutPermissionAndNoLateResultOnRevocation() async {
        let scene = Scene()
        scene.permitted = false
        #expect(await scene.watch().observe() == nil)
        #expect(scene.reads == 0)
        scene.permitted = true
        scene.delay = .milliseconds(70)
        let watch = scene.watch()
        let read = Task { await watch.observe() }
        while scene.reads == 0 { await Task.yield() }
        scene.permitted = false
        #expect(await read.value == nil)
        #expect(!watch.active)
        #expect(watch.latest == nil)
    }

    @Test func preDispatchSampleCannotBeReusedAsPostActionEvidence() async {
        let scene = Scene()
        scene.at = .now
        let watch = scene.watch()
        #expect(await watch.observe(after: .now) == nil)
        #expect(scene.reads == 2)
        scene.at = .now - .seconds(1)
        #expect(await watch.observe() == nil)
        #expect(watch.latest == nil)
    }

    @Test(arguments: ["window", "position", "pid", "content", "covered"])
    func changedViewsRefuseInputAndReturnOnlyACurrentWindow(_ change: String) async throws {
        let scene = Scene()
        let control = WindowControl(watch: scene.watch())
        let first = try await scene.perform(control)
        let ticket = try #require(first.frame?["ticket"]?.string)
        switch change {
        case "window": scene.front = ObservedWindow(pid: 50, windowID: 302, frame: Self.target.frame)
        case "pid": scene.front = ObservedWindow(pid: 51, windowID: 301, frame: Self.target.frame)
        case "position": scene.front = ObservedWindow(pid: 50, windowID: 301, frame: Self.target.frame.offsetBy(dx: 1, dy: 0))
        case "content": scene.picture = Self.red
        default: scene.front = nil
        }
        let answer = try await scene.perform(control, ticket: ticket)
        #expect(!answer.ok)
        #expect(answer.resultCode == "stale_view")
        #expect(answer.image == (scene.front == nil ? nil : scene.picture))
        #expect(scene.input == 0)
        #expect(answer.frame?["after"] == nil)
        #expect(try await !scene.perform(control, ticket: ticket).ok)
    }

    @Test func oneUseTicketsBindPixelsPerRunAndObserveTheActualChange() async throws {
        let scene = Scene()
        let watch = scene.watch()
        let a = WindowControl(watch: watch)
        let b = WindowControl(watch: watch)
        let first = try await scene.perform(a)
        let ticket = try #require(first.frame?["ticket"]?.string)
        let reused = try await scene.perform(a, known: ticket)
        #expect(first.image == Self.blue)
        #expect(reused.image == nil)
        #expect(reused.frame?["unchanged"] == .string(ticket))
        let live = try #require(reused.frame?["ticket"]?.string)
        #expect(live != ticket)
        #expect(try await !scene.perform(a, ticket: ticket).ok)
        #expect(try await !scene.perform(b, ticket: live).ok)
        #expect(try await !scene.perform(a, ticket: live, x: -1).ok)
        #expect(try await !scene.perform(a, ticket: live, x: 64).ok)
        let changed = try await scene.perform(a, ticket: live) { scene.picture = Self.red }
        #expect(changed.ok)
        #expect(changed.image == Self.red)
        #expect(changed.frame?["after"] == .string(live))
        #expect(try await !scene.perform(a, ticket: live).ok)
        #expect(scene.input == 1)
    }

    @Test func aSlowEffectIsTaggedAfterTheBoundInputAndNotAfterAFocusChange() async throws {
        let scene = Scene()
        let control = WindowControl(watch: scene.watch())
        let initial = try await scene.perform(control)
        let ticket = try #require(initial.frame?["ticket"]?.string)
        let same = try await scene.perform(control, ticket: ticket)
        #expect(same.frame?["unchanged"] == .string(ticket))
        let change = Task {
            try? await Task.sleep(for: .milliseconds(55))
            scene.picture = Self.red
        }
        let delayed = try await scene.perform(control, known: same.frame?["ticket"]?.string, wait: true)
        await change.value
        #expect(delayed.frame?["after"] == .string(ticket))
        #expect(delayed.image == Self.red)
        scene.front = ObservedWindow(pid: 80, windowID: 302, frame: Self.target.frame)
        let unrelated = try await scene.perform(control)
        #expect(unrelated.frame?["after"] == nil)
        #expect(unrelated.frame?["pid"] == .number(80))
    }

    @Test(arguments: [NodeResult.unsure("Unknown"), .failed("Refused"), NodeResult(ok: false, consent: "Allow?")])
    func uncertainAndBlockedEffectsNeverBecomeVisualProof(result: NodeResult) async throws {
        let scene = Scene()
        let control = WindowControl(watch: scene.watch())
        let first = try await scene.perform(control)
        let attempted = try await scene.perform(control, ticket: first.frame?["ticket"]?.string, result: result) {
            scene.picture = Self.red
        }
        #expect(!attempted.ok)
        #expect(attempted.frame == nil)
        #expect(attempted.image == nil)
        #expect(try await scene.perform(control).frame?["after"] == nil)
    }

    @Test(arguments: ["queued", "binding", "permission", "speaking"])
    func stoppingWhileAnActionWaitsNeverStartsTheAction(_ timing: String) async throws {
        let scene = Scene()
        let watch = scene.watch()
        let control = WindowControl(watch: watch)
        let first = try await scene.perform(control)
        if timing == "queued" { watch.holdInput() }
        scene.delay = .milliseconds(45)
        let writing = Task { try await scene.perform(control, ticket: first.frame?["ticket"]?.string) }
        if timing != "queued" { while scene.reads < 2 { await Task.yield() } }
        switch timing {
        case "queued": writing.cancel()
        case "permission": scene.permitted = false
        case "speaking": watch.holdInput()
        default: control.invalidate()
        }
        let outcome = try await writing.value
        #expect(!outcome.ok)
        #expect(scene.input == 0)
    }

    @Test func cancelledInputWaiterLeavesImmediately() async {
        let turns = InputTurns()
        #expect(await turns.take(live: { true }))
        let waiting = Task { await turns.take(live: { true }) }
        while turns.waiting == 0 { await Task.yield() }
        waiting.cancel()
        #expect(await !waiting.value)
        #expect(turns.waiting == 0)
        turns.end()
        #expect(await turns.take(live: { true }))
        turns.end()
    }

    @Test func speechIsNotAuthorityForASecondStepOrForAnApproval() {
        var speech = DesktopSpeech()
        let request = VoiceRequest(id: "voice", offsetMs: 900, fragments: [
            LiveTranscriptDelta(text: "Could you open Pages and change", startMs: 0, endMs: 900)
        ], spokenThrough: [], readyAt: .now + .milliseconds(600))
        #expect(speech.prepare(request, quiet: false, questions: false) == nil)
        #expect(speech.prepare(request, quiet: true, questions: true) == nil)
        #expect(speech.prepare(request, quiet: true, questions: false) == "Pages")
        #expect(speech.prepare(request, quiet: true, questions: false) == nil)
        for refused in ["Open Pages", "I said open Pages and file it", "Open Pages and don't change it", "Yes",
                        "Open Notes and actually wait", "If it arrives open Notes and read it", "Open /fixture/Notes and write"] {
            #expect(DesktopSpeech.opening(refused) == nil)
        }
        #expect(DesktopSpeech.correction("Actually — the purple one"))
        #expect(!DesktopSpeech.correction("No problem, Kai."))
        #expect(DesktopSpeech.stop("Stop!"))
        #expect(!DesktopSpeech.stop("Don't stop."))
        #expect(DesktopSpeech.sessionCommand("Please provide steps to start a live screen session") == nil)
    }

    @Test func onlySettledNavigationGetsTheShortScreenPath() {
        let now = ContinuousClock.now
        func request(_ text: String) -> VoiceRequest {
            VoiceRequest(id: "navigate", offsetMs: 500, fragments: [LiveTranscriptDelta(text: text, startMs: 20, endMs: 430)],
                         spokenThrough: [], readyAt: now + .milliseconds(600), screenCommand: true)
        }
        var navigate = request("Switch to Boards and select the blue shape.")
        #expect(!navigate.finished(at: now + .milliseconds(299), quiet: .seconds(1)))
        #expect(!navigate.finished(at: now + .milliseconds(350), quiet: .milliseconds(100)))
        #expect(navigate.finished(at: now + .milliseconds(350), quiet: .milliseconds(400)))
        navigate.heardAt = now + .milliseconds(210)
        #expect(!navigate.finished(at: now + .milliseconds(380), quiet: .milliseconds(400)))
        navigate.tailAt = now + .milliseconds(350)
        #expect(!navigate.finished(at: now + .milliseconds(520), quiet: .seconds(1)))
        for words in ["Yes", "Select the", "Select it and send it", "Open Notes and type a list of everything I did yesterday",
                      "Approve", "Select the other one instead", "Click delete", "Click confirm"] {
            #expect(!request(words).finished(at: now + .milliseconds(350), quiet: .seconds(1)))
        }
    }

    @Test func audioBargeInDucksImmediatelyAndDoesNotChatterBetweenSyllables() {
        var speech = DesktopSpeech()
        var mic = SpeechTimeline()
        mic.heard(from: 1, to: 1.02)
        #expect(speech.playback(mic, now: 1.03) == nil)
        mic.heard(from: 1.02, to: 1.06)
        #expect(speech.playback(mic, now: 1.07) == false)
        #expect(speech.playback(mic, now: 1.24) == nil)
        mic.heard(from: 1.25, to: 1.32)
        #expect(speech.playback(mic, now: 1.36) == nil)
        #expect(speech.playback(mic, now: 1.6) == true)
    }

    @Test func correctionImmediatelyAfterDispatchSurvivesTheLateTranscriptFence() {
        let queue = VoiceRequestQueue()
        let first = LiveTranscriptDelta(text: "Select the first card", startMs: 0, endMs: 460)
        let command = VoiceRequest(id: "one", offsetMs: 500, fragments: [first], spokenThrough: [], readyAt: .now)
        #expect(queue.append(command))
        queue.dispatch("one", at: .now) { _, _, _ in }
        #expect(queue.consume(.init(text: " actually", startMs: 450, endMs: 490), interruptible: true))
        #expect(queue.consume(.init(text: " the first card", startMs: 520, endMs: 570), interruptible: true))
        #expect(!queue.consume(.init(text: "Actually", startMs: 540, endMs: 630), interruptible: true))
        #expect(!queue.consume(.init(text: " the next card.", startMs: 640, endMs: 760), interruptible: true))
        #expect(queue.consume(first, interruptible: true))
    }

    @Test func anImmediateStopCanCancelNavigationButNotSwallowDictatedWords() {
        let stop = LiveTranscriptDelta(text: " Stop.", startMs: 610, endMs: 710)
        for text in ["Choose the red one.", "Type the following sentence into the draft exactly as I speak it."] {
            let queue = VoiceRequestQueue()
            let start = LiveTranscriptDelta(text: text, startMs: 0, endMs: 570)
            let request = VoiceRequest(id: "one", offsetMs: 600, fragments: [start], spokenThrough: [], readyAt: .now)
            #expect(queue.append(request))
            let consumed = queue.consume(stop, interruptible: true)
            #expect(consumed == request.isDictation)
            if !consumed { #expect(queue.cancel("one")) }
            var sent: [String] = []
            queue.dispatch("one", at: .now + .seconds(3)) { _, text, _ in sent.append(text) }
            #expect(sent == (consumed ? [text + stop.text] : []))
        }
    }
}
