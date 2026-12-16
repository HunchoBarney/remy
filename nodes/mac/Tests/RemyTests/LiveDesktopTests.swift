import CryptoKit
import Foundation
import Testing
@testable import Remy

@MainActor
struct LiveDesktopTests {
    private static let blue = "iVBORw0KGgoAAAANSUhEUgAAAEAAAAAgCAIAAAAt/+nTAAAATklEQVR4nO3PUQkAIBTAwNfKusYxliH8OITBAtxm7fN1wwUNaEEDWtCAFjSgBQ1oQQNa0IAWNKAFDWhBA1rQgBY0oAUNaEEDWtCAFjx2ATrs+LXOTih3AAAAAElFTkSuQmCC"
    private static let caret = "iVBORw0KGgoAAAANSUhEUgAAAEAAAAAgCAIAAAAt/+nTAAAAR0lEQVR4nO3PUQkAIAxAwZVYAxvsw7rGMZYpZAwOXoB3sc8dXbQfAHQfjAHkqlwFAAAAAAAAAAAAAAAAAAAAAAAwDPApgO4eSt+8v1QA/QUAAAAASUVORK5CYII="
    private static let red = "iVBORw0KGgoAAAANSUhEUgAAAEAAAAAgCAIAAAAt/+nTAAAATUlEQVR4nO3PQQkAMAzAwGqqf1kTMBF7HINABFzm7H7dcEEDWtCAFjSgBQ1oQQNa0IAWNKAFDWhBA1rQgBY0oAUNaEEDWtCAFjSgBY9dwffAl0daIcwAAAAASUVORK5CYII="
    private static let target = ObservedWindow(pid: 50, windowID: 301, frame: CGRect(x: 80, y: 64, width: 64, height: 32))

    @MainActor
    private final class Scene {
        var front: ObservedWindow? = target
        var focus = WindowFocus()
        var permitted = true
        var picture = blue
        var suspend = false
        var reading: CheckedContinuation<Void, Never>?
        var now = ContinuousClock.now
        var renderAt: Int?
        var input = 0
        var reads = 0
        var at: ContinuousClock.Instant?
        /// Areas (screen points) the app vouches are only its chrome.
        var chrome: CGRect?
        func read(_ window: ObservedWindow) async throws -> WindowImage? {
            guard front == window else { return nil }
            reads += 1
            now += .milliseconds(32)
            if reads == renderAt { picture = LiveDesktopTests.red }
            let image = WindowImage(window: window, png: picture, captured: at ?? now)
            if suspend { await withCheckedContinuation { reading = $0 } }
            return image
        }
        func release() {
            suspend = false
            reading?.resume()
            reading = nil
        }
        func watch(_ lifetime: Duration = .seconds(180)) -> LiveWindow {
            LiveWindow(permitted: { self.permitted }, current: { self.front.map { ($0, self.focus) } },
                       lifetime: lifetime, now: { self.now }, incidental: { _, area in self.chrome?.contains(area) == true }, capture: read)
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
        scene.suspend = true
        let watch = scene.watch()
        let first = Task { await watch.observe() }
        let second = Task { await watch.observe() }
        while scene.reading == nil { await Task.yield() }
        scene.release()
        #expect(await first.value?.png == Self.blue)
        #expect(await second.value?.png == Self.blue)
        #expect(scene.reads == 1)
        watch.stop()
        let expiring = LiveWindow(permitted: { true }, current: { (Self.target, WindowFocus()) },
                                  lifetime: .milliseconds(120), capture: scene.read)
        var ends = 0
        await withCheckedContinuation { resumed in
            expiring.revoked = { ends += 1; resumed.resume() }
            expiring.start()
        }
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
        scene.suspend = true
        let watch = scene.watch()
        let read = Task { await watch.observe() }
        while scene.reading == nil { await Task.yield() }
        scene.permitted = false
        scene.release()
        #expect(await read.value == nil)
        #expect(!watch.active)
        #expect(watch.latest == nil)
    }

    @Test func conversationalFollowupCannotRevealAnotherWindowOrGrant() async throws {
        let scene = Scene()
        let watch = scene.watch()
        let scope = try #require(watch.context)
        let control = WindowControl(watch: watch)
        let args: [String: JSONValue] = ["action": .object(["type": .string("screenshot")]), "window_context": .string(scope)]
        let original = try await control.perform(args, bind: scene.read) { _, _ in .failed("Unexpected input.") }
        #expect(original.image == Self.blue)
        scene.front = ObservedWindow(pid: 76, windowID: 302, frame: Self.target.frame)
        let unrelated = try await control.perform(args, bind: scene.read) { _, _ in .failed("Unexpected input.") }
        #expect(!unrelated.ok)
        #expect(unrelated.image == nil)
        #expect(scene.reads == 1)
        scene.front = Self.target
        #expect(watch.context != scope)
        watch.stop()
        #expect(watch.context == nil)
        let replacement = WindowControl(watch: scene.watch())
        let next = try await replacement.perform(args, bind: scene.read) { _, _ in .failed("Unexpected input.") }
        #expect(!next.ok)
        #expect(next.image == nil)
        #expect(scene.reads == 1)
    }

    @Test func preDispatchSampleCannotBeReusedAsPostActionEvidence() async {
        let scene = Scene()
        scene.at = scene.now
        let watch = scene.watch()
        #expect(await watch.observe(after: scene.now) == nil)
        #expect(scene.reads == 2)
        scene.at = scene.now - .seconds(1)
        #expect(await watch.observe() == nil)
        #expect(watch.latest == nil)
    }

    @Test(arguments: ["before", "during", "after dispatch guard"])
    func anOpenedAppCannotHandOffToAnUnrelatedWindow(_ timing: String) async throws {
        let scene = Scene()
        let watch = scene.watch()
        let control = WindowControl(watch: watch)
        #expect(watch.context(for: 51) == nil)
        let scope = try #require(watch.context(for: 50))
        let result = try await scene.perform(control)
        let ticket = try #require(result.frame?["ticket"])
        let args: [String: JSONValue] = [
            "action": .object(["type": .string("type"), "text": .string("total")]),
            "frame_ticket": ticket, "window_context": .string(scope),
        ]
        let other = ObservedWindow(pid: 51, windowID: 305, frame: Self.target.frame)
        if timing == "before" { scene.front = other }
        let stale = try await control.perform(args, bind: { window in
            let image = try await scene.read(window)
            if timing == "during" { scene.front = other }
            return image
        }, act: { _, _ in
            #expect(timing == "after dispatch guard")
            scene.front = other
            return NodeResult(ok: false, resultCode: "stale_view")
        })
        #expect(!stale.ok)
        #expect(stale.frame == nil && stale.image == nil)
        #expect(watch.context != scope)
        #expect(scene.reads == (timing == "before" ? 1 : 2))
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

    @Test func aResizeKeepsOnlyTheWindowIdentityNotTheTicketOrProof() async throws {
        let scene = Scene()
        let watch = scene.watch()
        let control = WindowControl(watch: watch)
        let scope = try #require(watch.context)
        let initial = try await scene.perform(control)
        let spent = try #require(initial.frame?["ticket"])
        let originalEpoch = watch.epoch
        scene.front = ObservedWindow(pid: 50, windowID: 301, frame: CGRect(x: 80, y: 64, width: 128, height: 64))
        let stale = try await control.perform([
            "action": .object(["type": .string("click"), "x": .number(8), "y": .number(4)]),
            "frame_ticket": spent, "window_context": .string(scope),
        ], bind: scene.read) { _, _ in
            scene.input += 1
            return NodeResult()
        }
        #expect(stale.resultCode == "stale_view")
        #expect(stale.frame?["ticket"] != spent)
        #expect(stale.frame?["after"] == nil)
        #expect(scene.input == 0)
        #expect(watch.context == scope)
        #expect(watch.epoch != originalEpoch)
        let ticket = try #require(stale.frame?["ticket"]?.string)
        let changed = try await scene.perform(control, ticket: ticket) { scene.picture = Self.red }
        #expect(changed.ok)
        scene.front = Self.target
        let verify = try await control.perform([
            "action": .object(["type": .string("screenshot")]),
            "known_ticket": try #require(changed.frame?["ticket"]), "verify_after": .string(ticket),
        ], bind: scene.read) { _, _ in .failed("Unexpected input.") }
        #expect(!verify.ok)
        #expect(verify.frame == nil)
        #expect(scene.input == 1)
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

    @Test(arguments: ["restored", "moved", "selection", "length", "other field", "no range", "no count", "no focus",
                      "different window", "away and back", "range changed and back", "sensitive", "persistent", "nontext"])
    func aBlinkCanSettleOnlyAtTheSameTextTarget(_ state: String) async throws {
        let scene = Scene()
        let focus = WindowFocus(field: "body" as NSString, selection: NSRange(location: 3, length: 0), characters: 10)
        if state != "no focus" { scene.focus = focus }
        if state == "no range" { scene.focus.selection = nil }
        if state == "no count" { scene.focus.characters = nil }
        let watch = scene.watch()
        let control = WindowControl(watch: watch)
        let initial = try await scene.perform(control)
        let ticket = try #require(initial.frame?["ticket"]?.string)
        let args: [String: JSONValue] = ["action": .object(["type": .string(state == "nontext" ? "keypress" : "type"),
                                                           "text": .string("seven")]), "frame_ticket": .string(ticket)]
        switch state {
        case "moved": scene.focus.selection = NSRange(location: 4, length: 0)
        case "selection": scene.focus.selection = NSRange(location: 3, length: 1)
        case "length": scene.focus.characters = 11
        case "other field": scene.focus.field = "title" as NSString
        case "no focus", "no range": scene.picture = Self.caret
        case "different window": scene.front = ObservedWindow(pid: 50, windowID: 302, frame: Self.target.frame)
        case "sensitive": scene.front = nil
        case "away and back":
            scene.front = ObservedWindow(pid: 51, windowID: 303, frame: Self.target.frame)
            _ = watch.context
            scene.front = Self.target
        case "range changed and back":
            scene.focus.selection = NSRange(location: 3, length: 1)
            _ = watch.context
            scene.focus = focus
        default: scene.picture = Self.caret
        }
        var binds = 0
        let result = try await control.perform(args, bind: { window in
            binds += 1
            var image = try await scene.read(window)
            image?.captureID = "binding-\(binds)"
            if state != "persistent" { scene.picture = Self.blue }
            return image
        }, act: { _, image in
            #expect(image.png == Self.blue)
            #expect(image.captureID == "binding-2")
            #expect(watch.stillShowing(image))
            scene.input += 1
            scene.picture = Self.red
            return NodeResult(text: "Typed.")
        })
        if state == "restored" {
            #expect(result.ok)
            #expect(binds == 2)
            #expect(scene.input == 1)
            #expect(result.frame?["after"] == .string(ticket))
            #expect(result.image == Self.red)
        } else {
            #expect(!result.ok)
            #expect(result.resultCode == "stale_view")
            #expect(result.frame?["after"] == nil)
            #expect(binds <= 1)
            #expect(scene.input == 0)
            if ["nontext", "no range", "no count", "no focus"].contains(state) { #expect(scene.reads == 3) }
        }
        let replay = try await scene.perform(control, ticket: ticket)
        #expect(!replay.ok)
        #expect(scene.input == (state == "restored" ? 1 : 0))
    }

    @Test(arguments: ["type", "click", "double_click", "save"].flatMap { action in
        ["caret", "outside", "no caret", "range", "no count", "moved caret", "other change", "other value", "other format"].map { (action, $0) } })
    func onlyTheAttestedCaretCanExplainADifferentBind(_ action: String, _ state: String) async throws {
        let scene = Scene()
        let caret = CGRect(x: Self.target.frame.minX + (state == "outside" ? 10 : 35), y: Self.target.frame.minY + 4, width: 2, height: 25)
        scene.focus = WindowFocus(field: "body" as NSString, selection: NSRange(location: 3, length: state == "range" ? 2 : 0),
                                  characters: state == "no count" ? nil : 10, caret: state == "no caret" ? nil : caret,
                                  content: SHA256.hash(data: Data("PENDING|plain".utf8)))
        let watch = scene.watch()
        let control = WindowControl(watch: watch)
        let initial = try await scene.perform(control)
        let ticket = try #require(initial.frame?["ticket"]?.string)
        scene.picture = state == "other change" ? Self.red : Self.caret
        if state == "moved caret" { scene.focus.caret = caret.offsetBy(dx: 1, dy: 0) }
        if state == "other value" { scene.focus.content = SHA256.hash(data: Data("PENDANT|plain".utf8)) }
        if state == "other format" { scene.focus.content = SHA256.hash(data: Data("PENDING|bold".utf8)) }
        let kind: JSONValue = switch action {
        case "type": .object(["type": .string("type"), "text": .string("seven")])
        case "save": .object(["type": .string("keypress"), "keys": .array([.string("cmd"), .string("s")])])
        default: .object(["type": .string(action), "x": .number(12), "y": .number(6)])
        }
        var binds = 0
        let result = try await control.perform(["action": kind, "frame_ticket": .string(ticket)], bind: { window in
            binds += 1
            return try await scene.read(window)
        }, act: { _, image in
            #expect(watch.stillShowing(image))
            scene.input += 1
            return NodeResult(text: "Done.")
        })
        if state == "caret" || state == "range" {
            #expect(result.ok)
            #expect(binds == 1)
            #expect(scene.input == 1)
        } else {
            #expect(!result.ok)
            #expect(result.resultCode == "stale_view")
            #expect(scene.input == 0)
        }
    }

    @Test(arguments: ["writer", "line end", "calc offset", "no frame", "wide", "flat", "straddles"])
    func onlyACaretInsideItsOwnFieldIsAttested(_ state: String) {
        let field = CGRect(x: 100, y: 200, width: 600, height: 400)
        let caret: CGRect = switch state {
        case "line end": CGRect(x: 699, y: 230, width: 1, height: 18)
        case "calc offset": CGRect(x: 1667, y: 230, width: 2, height: 18)
        case "wide": CGRect(x: 300, y: 230, width: 40, height: 18)
        case "flat": CGRect(x: 300, y: 230, width: 2, height: 0)
        case "straddles": CGRect(x: 300, y: 590, width: 2, height: 37)
        default: CGRect(x: 300, y: 230, width: 2, height: 37)
        }
        let attested = WindowFocus.attested(caret, in: state == "no frame" ? nil : field)
        #expect((attested == caret) == ["writer", "line end"].contains(state))
        #expect((attested == nil) == !["writer", "line end"].contains(state))
    }

    @Test(arguments: ["blinked", "blinked once", "too fast", "other change", "moved", "selection", "unanchored", "native caret elsewhere"])
    func aFieldWithoutCaretBoundsCanOnlyExplainABlinkTheWatchSaw(_ state: String) async throws {
        let scene = Scene()
        scene.focus = WindowFocus(field: "cell" as NSString, selection: NSRange(location: 3, length: state == "selection" ? 2 : 0),
                                  characters: state == "unanchored" ? nil : 10,
                                  caret: state == "native caret elsewhere" ? CGRect(x: Self.target.frame.minX + 10, y: Self.target.frame.minY + 4, width: 2, height: 25) : nil)
        let watch = scene.watch()
        let control = WindowControl(watch: watch)
        let initial = try await scene.perform(control)
        let ticket = try #require(initial.frame?["ticket"]?.string)
        for picture in (state == "blinked once" ? [Self.caret] : [Self.caret, Self.blue, Self.caret]) {
            scene.now += .milliseconds(state == "too fast" ? 120 : 500)
            scene.picture = picture
            _ = await watch.observe(after: scene.now)
        }
        scene.now += .milliseconds(200)
        if state == "other change" { scene.picture = Self.red }
        if state == "moved" { scene.focus.selection = NSRange(location: 4, length: 0) }
        let result = try await scene.perform(control, ticket: ticket)
        let bound = state == "blinked" || state == "selection"
        #expect(result.ok == bound)
        #expect(scene.input == (bound ? 1 : 0))
        if !bound { #expect(result.resultCode == "stale_view") }
    }

    @Test(arguments: ["changed", "twice", "caret", "own redraw", "late own redraw", "own content redraw", "other window", "invalidated", "unchanged"])
    func theBrainHearsOnceWhenThePresentedViewNoLongerShows(_ state: String) async throws {
        let scene = Scene()
        if state == "caret" {
            scene.focus = WindowFocus(field: "body" as NSString, selection: NSRange(location: 3, length: 0), characters: 10,
                                      caret: CGRect(x: Self.target.frame.minX + 35, y: Self.target.frame.minY + 4, width: 2, height: 25))
        }
        let watch = scene.watch()
        let control = WindowControl(watch: watch)
        var heard: [String] = []
        control.outdated = { heard.append($0) }
        let redraw = state == "own redraw" || state == "late own redraw" || state == "own content redraw"
        if redraw { scene.picture = Self.red }
        if state != "own content redraw" { scene.chrome = Self.target.frame }
        var shown = try #require(try await scene.perform(control).frame?["ticket"]?.string)
        if redraw {
            shown = try #require(try await scene.perform(control, ticket: shown) { scene.picture = Self.blue }.frame?["ticket"]?.string)
            if state == "late own redraw" { scene.now += .seconds(2) }
        }
        if state == "invalidated" { control.invalidate() }
        scene.now += .milliseconds(300)
        switch state {
        case "caret", "own redraw", "late own redraw", "own content redraw": scene.picture = Self.caret
        case "other window": scene.front = ObservedWindow(pid: 51, windowID: 302, frame: Self.target.frame)
        case "unchanged": break
        default: scene.picture = Self.red
        }
        _ = await watch.observe(after: scene.now)
        if state == "twice" {
            scene.now += .milliseconds(300)
            scene.picture = Self.blue
            _ = await watch.observe(after: scene.now)
        }
        let expected = ["changed", "twice", "late own redraw", "own content redraw", "other window"].contains(state)
        #expect(heard == (expected ? [shown] : []))
    }

    @Test func anAccessibilityEventSamplesAtOnceAndABurstCostsOneCapture() async throws {
        let scene = Scene()
        let watch = scene.watch()
        watch.start()
        defer { watch.stop() }
        func until(_ done: () -> Bool) async throws {
            for _ in 0..<300 where !done() { try await Task.sleep(for: .milliseconds(10)) }
        }
        try await until { scene.reads >= 4 }
        let before = scene.reads
        for _ in 0..<5 { watch.wake() }
        try await until { watch.wakes > 0 && scene.reads > before }
        #expect(scene.reads > before)
        #expect(watch.wakes == 1)
        watch.stop()
        watch.wake()
        #expect(watch.wakes == 1)
    }

    @Test(arguments: ["caret", "content"])
    func aCaretBlinkIsNotAChangeForAKnownView(_ state: String) async throws {
        let scene = Scene()
        scene.focus = WindowFocus(field: "body" as NSString, selection: NSRange(location: 3, length: 0), characters: 10,
                                  caret: CGRect(x: Self.target.frame.minX + 35, y: Self.target.frame.minY + 4, width: 2, height: 25))
        let control = WindowControl(watch: scene.watch())
        let initial = try await scene.perform(control)
        let ticket = try #require(initial.frame?["ticket"]?.string)
        scene.picture = state == "caret" ? Self.caret : Self.red
        scene.now += .milliseconds(300)
        let again = try await scene.perform(control, known: ticket)
        #expect((again.frame?["unchanged"] == .string(ticket)) == (state == "caret"))
        #expect((again.image == nil) == (state == "caret"))
    }

    @Test(arguments: ["late redraw", "anchored type", "save", "too late", "on target", "focus moved", "unseen", "unanchored type", "still changing",
                      "content save", "content click", "content type", "other text"])
    func onlyASteadyChromeRedrawAfterTheLastInputCanBeBoundWithoutAnotherLook(_ state: String) async throws {
        let scene = Scene()
        scene.picture = Self.red
        if !state.hasPrefix("content") { scene.chrome = Self.target.frame }
        if ["anchored type", "content type", "other text"].contains(state) {
            scene.focus = WindowFocus(field: "body" as NSString, selection: NSRange(location: 3, length: 2), characters: 10, content: SHA256.hash(data: Data("INDIGO".utf8)))
        }
        if state == "unanchored type" { scene.focus = WindowFocus(field: "body" as NSString, selection: NSRange(location: 3, length: 2)) }
        let watch = scene.watch()
        let control = WindowControl(watch: watch)
        let initial = try await scene.perform(control)
        let ticket = try #require(initial.frame?["ticket"]?.string)
        let pressed = try await scene.perform(control, ticket: ticket) { scene.picture = Self.blue }
        #expect(pressed.image == Self.blue)
        let next = try #require(pressed.frame?["ticket"]?.string)
        if state == "too late" { scene.now += .seconds(2) }
        scene.picture = Self.caret
        if state != "unseen" { _ = await watch.observe(after: scene.now) }
        if state == "focus moved" { scene.focus.selection = NSRange(location: 1, length: 0) }
        if state == "other text" { scene.focus.content = SHA256.hash(data: Data("VIOLET".utf8)) }
        if state != "still changing" { scene.now += .milliseconds(200) }
        let action: JSONValue = switch state {
        case "anchored type", "unanchored type", "content type", "other text": .object(["type": .string("type"), "text": .string("seven")])
        case "save", "content save": .object(["type": .string("keypress"), "keys": .array([.string("cmd"), .string("s")])])
        default: .object(["type": .string("click"), "x": .number(state == "on target" ? 36 : 12), "y": .number(6)])
        }
        let result = try await control.perform(["action": action, "frame_ticket": .string(next)], bind: scene.read) { _, image in
            #expect(image.png == Self.caret)
            scene.input += 1
            return NodeResult(text: "Done.")
        }
        let bound = ["late redraw", "anchored type", "save"].contains(state)
        #expect(result.ok == bound)
        #expect(scene.input == (bound ? 2 : 1))
        if !bound { #expect(result.resultCode == "stale_view") }
    }

    @Test(arguments: ["stale", "different", "denied", "held", "expired", "cancelled", "revoked", "range", "lost", "late", "newer preview"])
    func theSecondBindingIsStillAnOrdinaryFreshOneUseBind(_ state: String) async throws {
        let scene = Scene()
        scene.focus = WindowFocus(field: "body" as NSString, selection: NSRange(location: 0, length: 3), characters: 10)
        let watch = scene.watch()
        let control = WindowControl(watch: watch)
        let initial = try await scene.perform(control)
        let ticket = try #require(initial.frame?["ticket"])
        let args: [String: JSONValue] = ["action": .object(["type": .string("type"), "text": .string("text")]), "frame_ticket": ticket]
        var binds = 0
        let result = try await control.perform(args, bind: { window in
            binds += 1
            if binds == 1 {
                scene.picture = Self.caret
                let first = try await scene.read(window)
                scene.picture = Self.blue
                return first
            }
            if state == "stale" { scene.at = scene.now - .seconds(1) }
            if state == "different" { scene.picture = Self.caret }
            let rebound = try await scene.read(window)
            switch state {
            case "denied": scene.permitted = false
            case "held": watch.holdInput()
            case "expired": scene.now += .seconds(180)
            case "revoked": watch.stop()
            case "cancelled": control.invalidate()
            case "range": scene.focus.selection = NSRange(location: 0, length: 1)
            case "lost": scene.focus = WindowFocus()
            case "late": scene.now += .milliseconds(550)
            case "newer preview":
                scene.picture = Self.red
                _ = await watch.observe(after: scene.now)
            default: break
            }
            return rebound
        }, act: { _, _ in
            scene.input += 1
            return NodeResult(text: "Typed.")
        })
        #expect(binds == 2)
        #expect(!result.ok)
        #expect(result.frame?["after"] == nil)
        #expect(scene.input == 0)
    }

    @Test func aSelectionChangeDuringAnApprovalInvalidatesTheFinalDispatchGuard() async throws {
        let scene = Scene()
        scene.focus = WindowFocus(field: "reference" as NSString, selection: NSRange(location: 3, length: 0))
        let watch = scene.watch()
        let control = WindowControl(watch: watch)
        let initial = try await scene.perform(control)
        let ticket = try #require(initial.frame?["ticket"])
        let args: [String: JSONValue] = ["action": .object(["type": .string("type"), "text": .string("test")]), "frame_ticket": ticket]
        let result = try await control.perform(args, bind: scene.read) { _, bound in
            #expect(watch.stillShowing(bound))
            scene.focus.selection = NSRange(location: 0, length: 3)
            #expect(!watch.stillShowing(bound))
            return NodeResult(ok: false, error: "Selection changed.", resultCode: "stale_view")
        }
        #expect(result.resultCode == "stale_view")
        #expect(result.frame?["after"] == nil)
        #expect(result.frame?["ticket"] != ticket)
    }

    @Test func aSlowEffectIsTaggedAfterTheBoundInputAndNotAfterAFocusChange() async throws {
        let scene = Scene()
        let control = WindowControl(watch: scene.watch())
        let initial = try await scene.perform(control)
        let ticket = try #require(initial.frame?["ticket"]?.string)
        let same = try await scene.perform(control, ticket: ticket)
        #expect(same.frame?["unchanged"] == .string(ticket))
        scene.renderAt = scene.reads + 3
        let delayed = try await scene.perform(control, known: same.frame?["ticket"]?.string, wait: true)
        #expect(scene.reads == scene.renderAt)
        #expect(delayed.frame?["after"] == .string(ticket))
        #expect(delayed.image == Self.red)
        scene.front = ObservedWindow(pid: 80, windowID: 302, frame: Self.target.frame)
        let unrelated = try await scene.perform(control)
        #expect(unrelated.frame?["after"] == nil)
        #expect(unrelated.frame?["pid"] == .number(80))
    }

    @Test func verifierSharesTheOriginalInputDeadlineAndMustNameItsSource() async throws {
        #expect(WindowControl.remainingWait(sinceInput: .zero) == .milliseconds(800))
        #expect(WindowControl.remainingWait(sinceInput: .milliseconds(600)) == .milliseconds(350))
        #expect(WindowControl.remainingWait(sinceInput: .seconds(1)) == .zero)
        let scene = Scene()
        let control = WindowControl(watch: scene.watch())
        let initial = try await scene.perform(control)
        let pressed = try await scene.perform(control, ticket: initial.frame?["ticket"]?.string) { scene.picture = Self.red }
        let known = try #require(pressed.frame?["ticket"])
        let reads = scene.reads
        let invalid = try await control.perform([
            "action": .object(["type": .string("screenshot")]), "known_ticket": known,
            "verify_after": .string("another-control"), "wait_for_change": .bool(true),
        ], bind: scene.read) { _, _ in .failed("Unexpected input.") }
        #expect(!invalid.ok)
        #expect(invalid.image == nil)
        #expect(scene.reads == reads)
        #expect(scene.input == 1)
    }

    @Test(arguments: ["same", "different", "away and back", "expired"])
    func aSlowClaimRefreshesOnlyOnTheOriginalWindowAndActiveGrant(_ state: String) async throws {
        let scene = Scene()
        let watch = scene.watch()
        let control = WindowControl(watch: watch)
        let first = try await scene.perform(control)
        let original = try #require(first.frame?["ticket"]?.string)
        let pressed = try await scene.perform(control, ticket: original) { scene.picture = Self.red }
        let last = try #require(pressed.frame?["ticket"]?.string)
        let reads = scene.reads
        scene.now += .milliseconds(5550)
        if state == "different" || state == "away and back" {
            scene.front = ObservedWindow(pid: 76, windowID: 302, frame: Self.target.frame)
            if state == "away and back" {
                #expect(await watch.observe()?.window.windowID == 302)
                scene.front = Self.target
            }
        }
        if state == "expired" { scene.now += .seconds(180) }
        let result = try await control.perform([
            "action": .object(["type": .string("screenshot")]), "known_ticket": .string(last),
            "verify_after": .string(original),
        ], bind: scene.read) { _, _ in .failed("Unexpected input.") }
        if state == "same" {
            #expect(scene.reads > reads)
            #expect(result.ok)
            #expect(result.frame?["after"] == .string(original))
            #expect(result.frame?["unchanged"] == .string(last))
            #expect(result.frame?["age_ms"] == .number(0))
            #expect(try await !scene.perform(control, ticket: original).ok)
        } else {
            #expect(!result.ok)
            #expect(result.frame == nil)
            #expect(result.image == nil)
        }
        #expect(scene.input == 1)
    }

    @Test(arguments: [NodeResult.unsure("Unknown"), .failed("Refused"), NodeResult(ok: false, consent: "Allow?")])
    func uncertainAndBlockedEffectsNeverBecomeVisualProof(result: NodeResult) async throws {
        let scene = Scene()
        let control = WindowControl(watch: scene.watch())
        let first = try await scene.perform(control)
        let ticket = try #require(first.frame?["ticket"]?.string)
        let attempted = try await scene.perform(control, ticket: ticket, result: result) {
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
        let ticket = try #require(first.frame?["ticket"]?.string)
        if timing == "queued" { watch.holdInput() }
        scene.suspend = timing != "queued"
        let writing = Task { try await scene.perform(control, ticket: ticket) }
        if timing != "queued" { while scene.reading == nil { await Task.yield() } }
        switch timing {
        case "queued": writing.cancel()
        case "permission": scene.permitted = false
        case "speaking": watch.holdInput()
        default: control.invalidate()
        }
        scene.release()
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

    @Test func naturalRepairsDoNotTreatQuotedSpeechOrSeparateGoalsAsInterruptions() {
        for text in ["Sorry, change the selection to Indigo.", "Uh, I meant number four.",
                     "Use Forest instead of Rose.", "Choose Willow rather than Ash.", "Make that blue.",
                     "My mistake, please pick the other photo.", "Oops, could you switch it to print view?",
                     "No, the one on the left."] {
            #expect(DesktopSpeech.interruption(text) == .correction)
        }
        for text in ["What does ‘choose Indigo instead’ mean?", "Type the word Stop.", "“Stop!”",
                     "“Actually, use green”, she said.", "No need to worry.", "No thanks.",
                     "Sorry to interrupt, what is the time?", "Actually, separately, tell a joke.",
                     "Also select the other document.", "Please don't stop.", "Open Notes."] {
            #expect(DesktopSpeech.interruption(text) == .none)
        }
        for text in ["Sorry,", "Um,", "Actually,", "Oh, I meant"] {
            #expect(DesktopSpeech.interruption(text) == .partial)
        }
        #expect(DesktopSpeech.interruption("Uh, please stop that now.") == .stop)
    }

    @Test func elapsedTimeWithoutAnUnderstoodTranscriptDoesNotReleaseInput() async {
        var speech = DesktopSpeech()
        speech.heard(.partial, at: 3)
        #expect(speech.holdInput(now: 5, waiting: false) == nil)
        speech.heard(.none, at: 5)
        #expect(speech.holdInput(now: 5.2, waiting: false) == nil)
        #expect(speech.holdInput(now: 5.5, waiting: true) == nil)
        #expect(speech.holdInput(now: 5.6, waiting: false) == false)
        let scene = Scene()
        let watch = scene.watch()
        watch.holdInput()
        scene.now += .seconds(2)
        #expect(!watch.acceptingInput)
        scene.now += .seconds(7)
        #expect(await !watch.mayAct())
        #expect(!watch.acceptingInput)
        watch.releaseInput()
        #expect(await watch.mayAct())
        #expect(watch.acceptingInput)
    }

    @Test(arguments: ["Actually, what is a haiku?", "No worries, what is the time?", "Actually, separately, tell me a joke.",
                      "Wait, how old is the sun?", "Actually, could you tell me a joke?", "No thank you, John.",
                      "Actually, another question: is this ready?", "No need to worry.", "Wait, while you work, tell me about Pluto.",
                      "Actually, please explain the word blue.", "Actually, unrelated, why are leaves green?", "No trouble at all."])
    func aPrefixOfAnIndependentQuestionNeverCancelsAnActiveRequest(_ words: String) {
        for i in words.indices {
            let part = String(words[...i])
            let intent = DesktopSpeech.interruption(part)
            #expect(intent == .none || intent == .partial, "\(part)")
        }
        #expect(DesktopSpeech.interruption(words) == .none)
    }

    @Test(arguments: ["Actually, wh", "Actually, se", "No wor", "No pro", "Wait, w", "Actually, could y", "Actually, the wo"])
    func anAmbiguousCueHoldsUntilTheSuffixSettles(_ words: String) {
        var speech = DesktopSpeech()
        let intent = DesktopSpeech.interruption(words)
        #expect(intent == .partial)
        speech.heard(intent, at: 2)
        #expect(speech.holdInput(now: 4, waiting: false) == nil)
        speech.heard(.none, at: 4)
        #expect(speech.holdInput(now: 4.4, waiting: false) == false)
        #expect(DesktopSpeech.interruption("Actually, select the blue tile.") == .correction)
        #expect(DesktopSpeech.interruption("Wait, stop.") == .stop)
    }

    @Test func anAsideQuestionKeepsTheTaskWhileARequestPhrasedAsAQuestionStillCorrects() {
        for text in ["Wait, is that the red one?", "Actually, is that the right file?", "No, is that the red one?", "Wait, does it matter?",
                     "Hold on, are those saved?", "Actually, can it wait?", "Wait, do you see it?"] {
            #expect(DesktopSpeech.interruption(text, prior: "Select the red tile.") == .none, "\(text)")
        }
        for text in ["Could you use the blue one instead?", "Wait, could you do the blue one?", "No, the other one.", "Actually, select the blue tile.",
                     "Wait, can you pick the blue one?", "No, is it the blue one instead?"] {
            #expect(DesktopSpeech.interruption(text, prior: "Select the red tile.") == .correction, "\(text)")
        }
    }

    @Test func aQuestionCutAfterItsFirstWordHoldsRatherThanCorrects() {
        for part in ["Wait, is th", "Wait, is", "Actually, does", "No, are th", "Hold on, should"] {
            #expect(DesktopSpeech.interruption(part, prior: "Select the red tile.") == .partial, "\(part)")
        }
        #expect(DesktopSpeech.interruption("Wait, is that the red one?", prior: "Select the red tile.") == .none)
        #expect(DesktopSpeech.interruption("Wait, is that the Pine panel?", prior: "Show the Pine panel.") == .none)
        #expect(DesktopSpeech.interruption("Wait, the blue one.", prior: "Select the red tile.") == .correction)
    }

    @Test func statingADifferentTargetForThePendingGoalCorrectsItWhileRestatingItDoesNot() {
        let goal = "Select the red tile on this window."
        for text in ["The one I want is the blue tile.", "My choice is the blue one.", "The target should be the green tile."] {
            #expect(DesktopSpeech.interruption(text, prior: goal) == .correction, "\(text)")
            #expect(DesktopSpeech.correction(text, prior: goal), "\(text)")
        }
        for text in ["The one I want is the red tile.", "The one I want is the red one."] {
            #expect(DesktopSpeech.interruption(text, prior: goal) == .none, "\(text)")
        }
        #expect(DesktopSpeech.interruption("The one I want is the blue tile.") == .none)
    }

    @Test func wordsThatOnlyQualifyTheRequestJustSentGoOnFromIt() {
        for text in [" in the second window.", "on the Pine row", "named Q3 budget.", "from the shared folder", "with the blue label"] {
            #expect(DesktopSpeech.continues(text), "\(text)")
            #expect(DesktopSpeech.correction(text), "\(text)")
        }
        for text in ["Then open Safari.", "And also check the mail.", "Open the second window.", "In ten minutes, stop.", "\"in quotes\"",
                     "What is in the second window?", "in the second window, then save it and close the other one and leave it there please"] {
            #expect(!DesktopSpeech.continues(text), "\(text)")
        }
    }

    @Test func contrastiveRestatementsCorrectOnlyTheActiveTarget() {
        let goal = "Show the Pine panel in Fable Preview and select Ruby 53."
        for text in ["The one I want is Bloom 27, not Ruby 53.", "It should be Pearl 11, not Ruby 53.",
                     "The target should be Olive 72 rather than Ruby 53.", "That should be Coast 93, not Ruby 53. Keep the same panel."] {
            #expect(DesktopSpeech.interruption(text, prior: goal) == .correction, "\(text)")
        }
        #expect(DesktopSpeech.interruption("It's Birch 58 that needs to be selected, not Coast 23.",
                                           prior: "Show the Crane panel and select Coast 23.") == .correction)
        for (text, prior) in [("The one I want is a novel, not a memoir.", goal), ("It's raining in Paris, not London.", "Select London."),
                              ("It’s time for lunch, not a meeting.", goal), ("It’s not even finished yet.", goal),
                              ("Does it need to be selected, not highlighted?", goal), ("I wanted to ask what a haiku is.", goal),
                              ("It's Tuesday 14 that works for me, not Wednesday.", goal), ("It's the second day of spring.", goal)] {
            #expect(DesktopSpeech.interruption(text, prior: prior) == .none, "\(text)")
            for i in text.indices {
                let intent = DesktopSpeech.interruption(String(text[...i]), prior: prior)
                #expect(intent == .none || intent == .partial, "\(text[...i])")
            }
        }
        for unfinished in ["The one I want is Bloom 27", "It's Tuesday 14 that works for me", "The one I wanted was the blue one,"] {
            #expect(DesktopSpeech.interruption(unfinished, prior: goal) == .partial, "\(unfinished)")
        }
    }

    @Test func aContrastNamingTheTargetFirstCorrectsTheActiveTargetWhileAffirmingOrDiscussingItDoesNot() {
        let goal = "Show the Tulip panel in Aster Preview and select Acorn 66. Leave it open and tell me which one is selected."
        for text in ["Fennel 34 is the one I need, not Acorn 66.", "The one I need is Fennel 34, not Acorn 66.",
                     "Fennel 34 is what I want, not Acorn 66.", "Fennel 34's the right one, not Acorn 66.",
                     "Fennel 34 should be the selection rather than Acorn 66.", "Actually, Fennel 34 is the one I meant, not Acorn 66.",
                     "The Fennel 34 row is the one we need instead of Acorn 66.", "Fennel 34 is the one I need."] {
            #expect(DesktopSpeech.interruption(text, prior: goal) == .correction, "\(text)")
            #expect(DesktopSpeech.correction(text, prior: goal), "\(text)")
        }
        for text in ["Acorn 66 is the one I need, not Fennel 34.", "Acorn 66 is the one I need.", "Acorn 66 is what I want.",
                     "Is Fennel 34 the one I need, not Acorn 66?", "Which one is the one I need, Fennel 34 or Acorn 66?",
                     "A novel is what I want, not a memoir.", "Lunch is the one I need, not a meeting.",
                     "Fennel 34 is the one I need, not Acorn 66?", "Tell me if Fennel 34 is the one I need, not Acorn 66."] {
            #expect(DesktopSpeech.interruption(text, prior: goal) != .correction, "\(text)")
            #expect(!DesktopSpeech.correction(text, prior: goal), "\(text)")
        }
        for text in ["Acorn 66 is the one I need, not Fennel 34.", "Lunch is the one I need, not a meeting."] {
            for i in text.indices {
                let intent = DesktopSpeech.interruption(String(text[...i]), prior: goal)
                #expect(intent == .none || intent == .partial, "\(text[...i])")
            }
        }
        #expect(DesktopSpeech.interruption("Fennel 34 is the one I need", prior: goal) == .partial)
        #expect(DesktopSpeech.interruption("Fennel 34 is the one I need.") == .none)
    }

    @Test func aDanglingNavigationWaitsForItsObjectAndNeverSendsHalfOfIt() {
        let now = ContinuousClock.now
        func request(_ text: String) -> VoiceRequest {
            VoiceRequest(id: "navigate", offsetMs: 900, fragments: [LiveTranscriptDelta(text: text, startMs: 20, endMs: 880)],
                         spokenThrough: [], readyAt: now, screenCommand: true)
        }
        let dangling = request("Switch to Cedar Viewer and select")
        #expect(dangling.incompleteNavigation)
        #expect(!dangling.finished(at: now + .milliseconds(700), quiet: .seconds(1)))
        #expect(dangling.finished(at: now + .milliseconds(1600), quiet: .seconds(1)))
        var clipped = request("Switch to Cedar Viewer and select Kiwi")
        #expect(!clipped.incompleteNavigation)
        clipped.awaitingTarget = true
        clipped.tailAt = now + .milliseconds(100)
        #expect(clipped.incompleteNavigation)
        #expect(!clipped.finished(at: now + .milliseconds(700), quiet: .seconds(1)))
        for complete in ["Switch to Cedar Viewer and select Kiwi 92 in Otter.", "Open Notes and select A.", "Open the file and close it."] {
            #expect(!request(complete).incompleteNavigation, "\(complete)")
        }
        let queue = VoiceRequestQueue()
        #expect(queue.append(request("Switch to Cedar Viewer and select")))
        #expect(queue.consume(.init(text: " Kiwi", startMs: 1000, endMs: 1200), interruptible: true))
        #expect(queue.preview?.split.request == "Switch to Cedar Viewer and select Kiwi")
        #expect(queue.preview?.awaitingTarget == true)
        let other = VoiceRequestQueue()
        #expect(other.append(request("Switch to Cedar Viewer and select")))
        let greeting = LiveTranscriptDelta(text: " Hey Remy,", startMs: 1010, endMs: 1300)
        #expect(other.remainder(greeting, interruptible: true) == greeting)
        #expect(other.preview?.split.request == "Switch to Cedar Viewer and select")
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

    @Test(arguments: ["Stop.", "Actually, the blue one.", "Type the word stop."])
    func aDelegationBeforeItsTranscriptExposesOnlyItsOwnAddressedWords(_ words: String) {
        let queue = VoiceRequestQueue()
        let first = LiveTranscriptDelta(text: "Select the red tile.", startMs: 0, endMs: 810)
        #expect(queue.append(VoiceRequest(id: "A", offsetMs: 850, fragments: [first], spokenThrough: [], readyAt: .now)))
        queue.dispatch("A", at: .now) { _, _, _ in }
        #expect(queue.append(VoiceRequest(id: "B", offsetMs: 2150, fragments: [], spokenThrough: [], readyAt: .now)))
        var received: [String] = []
        #expect(queue.consume(first, interruptible: true, update: { received.append($0.split.request) }))
        let delta = LiveTranscriptDelta(text: words, startMs: 1610, endMs: 2020)
        #expect(queue.consume(delta, interruptible: true, update: { request in
            received.append(request.split.request)
            if DesktopSpeech.stop(request.split.request) { queue.cancel(request.id) }
        }))
        #expect(received == [words])
        var sent: [String] = []
        queue.dispatch("B", at: .now + .seconds(3)) { _, text, _ in sent.append(text) }
        #expect(sent == (words == "Stop." ? [] : [words]))
    }

    @Test(arguments: [false, true])
    func splitRepairWordsSurviveTheLastDelegationsTrailingInterval(delegatedFirst: Bool) throws {
        for (first, second, last) in [("Act", "ually, ", "the blue one."), ("St", "op.", "")] {
            let queue = VoiceRequestQueue()
            let old = LiveTranscriptDelta(text: "Select the red tile.", startMs: 0, endMs: 900)
            #expect(queue.append(VoiceRequest(id: "A", offsetMs: 1000, fragments: [old], spokenThrough: [], readyAt: .now)))
            queue.dispatch("A", at: .now) { _, _, _ in }
            if delegatedFirst {
                #expect(queue.append(VoiceRequest(id: "B", offsetMs: 1700, fragments: [], spokenThrough: [], readyAt: .now)))
            }
            var heard: [LiveTranscriptDelta] = []
            func receive(_ text: String, _ start: Int, _ end: Int) {
                if let piece = queue.remainder(.init(text: text, startMs: start, endMs: end), interruptible: true) { heard.append(piece) }
            }
            receive(first, 1050, 1140)
            #expect(queue.awaitingCue)
            receive(second, 1150, 1285)
            if !last.isEmpty { receive(last, 1320, 1640) }
            #expect(!queue.awaitingCue)
            let fragments = delegatedFirst ? try #require(queue.preview?.fragments) : heard
            #expect(fragments.first?.startMs == 1050)
            let words = Addressed.split(fragments, offsetMs: 1700, liveSpoke: []).request
            #expect(words == first + second + last)
            #expect(DesktopSpeech.interruption(words) == (last.isEmpty ? .stop : .correction))
        }
    }

    @Test func clippedPrefixesNeverAttachToUnrelatedOrRepeatedSpeech() {
        let queue = VoiceRequestQueue()
        let old = LiveTranscriptDelta(text: "Select the red tile.", startMs: 0, endMs: 900)
        #expect(queue.append(VoiceRequest(id: "A", offsetMs: 1000, fragments: [old], spokenThrough: [], readyAt: .now)))
        queue.dispatch("A", at: .now) { _, _, _ in }
        #expect(queue.consume(.init(text: "St", startMs: 1050, endMs: 1140), interruptible: true))
        #expect(queue.consume(.init(text: "ill red.", startMs: 1150, endMs: 1280), interruptible: true))
        #expect(!queue.awaitingCue)
        #expect(queue.consume(.init(text: "Act", startMs: 1285, endMs: 1340), interruptible: true))
        let next = LiveTranscriptDelta(text: "Open Mail.", startMs: 2100, endMs: 2450)
        #expect(queue.remainder(next, interruptible: true) == next)
        #expect(!queue.awaitingCue)
        #expect(queue.consume(old, interruptible: true))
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
