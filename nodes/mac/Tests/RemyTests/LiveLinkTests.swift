import Foundation
import Testing
@testable import Remy

@MainActor
struct LiveLinkTests {
    @MainActor
    private final class Connection {
        let link: BrainLink
        var packets: [[String: Any]] = []
        let watch = LiveWindow(permitted: { true }, current: { nil }, capture: { _ in nil })

        init(_ executor: @escaping BrainLink.Execute = { _, _, _ in .failed("No native execution in this test.") }) {
            link = BrainLink(tools: NodeTools(consent: LocalConsent()), requiresReceipts: false, execute: executor)
            link.frames = { [weak self] in self?.packets.append($0) }
        }

        func hello(_ capabilities: [String]) {
            link.handle(.object(["type": .string("ready"), "reads_unsure": .bool(true)]))
            link.handle(.object(["type": .string("features"), "types": .array(capabilities.map { .string($0) })]))
        }

        func voice(_ id: String, text: String) {
            link.recordRequest(id)
            link.submitVoice(id, text: text, quiet: true, confirmation: nil)
        }

        func call(_ id: String, run: String, remote: Bool = false) {
            var frame: [String: JSONValue] = [
                "type": .string("call"), "run": .string(run), "id": .string(id), "tool": .string("computer"),
                "args": .object(["live_desktop": .bool(true), "action": .object(["type": .string("screenshot")])]),
            ]
            if remote { frame["from"] = .string("PC") }
            link.handle(.object(frame))
        }

        func last(_ type: String) -> [String: Any]? { packets.last { $0["type"] as? String == type } }
    }

    @Test func noDesktopGrantFromTheServerOrAnOldHello() {
        let c = Connection()
        #expect(!c.link.beginDesktop(c.watch))
        c.hello([])
        #expect(!c.link.beginDesktop(c.watch))
        c.hello([LiveWindow.capability])
        c.voice("ordinary", text: "Read the page")
        #expect(c.last("request")?["live_desktop"] == nil)
        c.call("outside", run: "ordinary")
        #expect(c.last("result")?["ok"] as? Bool == false)
        #expect(c.link.beginDesktop(c.watch))
        c.call("before-grant", run: "ordinary")
        #expect(c.last("result")?["id"] as? String == "before-grant")
        c.voice("active", text: "Find the yellow icon")
        #expect(c.last("request")?["live_desktop"] as? Bool == true)
        c.call("elsewhere", run: "active", remote: true)
        #expect(c.last("result")?["id"] as? String == "elsewhere")
        #expect(c.last("result")?["ok"] as? Bool == false)
        c.link.disconnect(message: "Gone.")
        #expect(!c.watch.active)
        #expect(c.link.desktop == nil)
        #expect(!c.link.offersDesktop)
    }

    @Test func theAppBroughtForwardDuringSpeechIsReportedOnlyWhileTheRequestStillOpensWithIt() {
        let c = Connection()
        c.hello([LiveWindow.capability])
        #expect(c.link.beginDesktop(c.watch))
        for (text, sent) in [("Switch to Boards and select the blue shape in the second row.", true),
                             ("switch to boards and select the blue one", true),
                             ("Switch to Boards and select actually no, switch to Notebook and select the blue one.", false),
                             ("Switch to Notebook and select the blue one.", false), ("Select the blue one.", false)] {
            let id = UUID().uuidString
            c.link.focusedDuringSpeech(id, app: "Boards")
            c.voice(id, text: text)
            #expect(c.last("request")?["live_desktop"] as? Bool == true, "\(text)")
            #expect((c.last("request")?["early_app"] as? String) == (sent ? "Boards" : nil), "\(text)")
        }
        c.link.disconnect(message: "Gone.")
    }

    @Test(arguments: [false, true])
    func correctionsUseThePriorRequestNotTheRunAndNeverNeedAScreenGrant(receipts: Bool) throws {
        let c = Connection()
        c.hello(receipts ? [BrainLink.receiptsCapability, BrainLink.pipelineCapability] : [])
        c.voice("voice", text: "Make this dark green")
        let original = try #require(c.last("request")?["id"] as? String)
        if receipts {
            #expect(UUID(uuidString: original) != nil)
            c.link.handle(.object(["type": .string("request.receipt"), "request": .string(original),
                                   "state": .string("accepted"), "run": .string("rr_" + UUID().uuidString.lowercased())]))
        }
        #expect(c.link.interruptVoice("voice"))
        #expect(!c.link.interruptVoice("voice"))
        if receipts { #expect(c.last("request.stop")?["request"] as? String == original) }
        else { #expect(c.last("stop")?["run"] as? String == original) }
        c.voice("second", text: "Actually make that teal.")
        let correction = try #require(c.last("request"))
        #expect(correction["revises"] as? String == original)
        #expect(correction["approval"] == nil)
        #expect(correction["voice_confirmation"] == nil)
        #expect(correction["live_desktop"] == nil)
        #expect(correction["early_app"] == nil)
        c.voice("third", text: "No, the one on the left.")
        #expect(c.last("request")?["revises"] == nil)
        c.link.disconnect(message: "Gone.")
    }

    @Test func duplicateCallsAreIgnoredAndAStopCutsOffTheProviderWithoutLosingTheRefusal() async throws {
        let entered = AsyncStream<Void>.makeStream()
        let exited = AsyncStream<Void>.makeStream()
        var started = 0
        let c = Connection { _, _, _ in
            started += 1
            entered.continuation.yield()
            defer { exited.continuation.yield() }
            try? await Task.sleep(for: .seconds(5))
            return NodeResult(text: "Obsolete answer", image: "must not leave")
        }
        c.hello([LiveWindow.capability])
        let granted = c.link.beginDesktop(c.watch)
        try #require(granted)
        c.voice("voice", text: "Select the button")
        var enter = entered.stream.makeAsyncIterator()
        c.call("first", run: "voice")
        _ = await enter.next()
        c.call("first", run: "voice")
        #expect(c.link.interruptVoice("voice"))
        var exit = exited.stream.makeAsyncIterator()
        _ = await exit.next()
        await c.link.ending?.value
        c.call("first", run: "voice")
        c.call("late", run: "voice")
        #expect(started == 1)
        let first = c.packets.filter { $0["id"] as? String == "first" }
        #expect(first.count == 1)
        #expect(first.first?["unsure"] as? Bool == true)
        #expect(first.first?["image"] == nil)
        #expect(c.last("result")?["id"] as? String == "late")
        #expect(c.last("result")?["ok"] as? Bool == false)
        #expect(c.packets.compactMap { $0["type"] as? String }.prefix(2) == ["request", "stop"])
        c.watch.stop()
    }

    @Test func stoppingAReceiptWhileReservedCannotReleaseItOnAnotherConnection() throws {
        let c = Connection()
        let capabilities = [LiveWindow.capability, BrainLink.receiptsCapability]
        c.hello(capabilities)
        #expect(c.link.beginDesktop(c.watch))
        c.voice("read", text: "Read the selected line")
        let id = try #require(c.last("request.reserve")?["request"] as? String)
        c.watch.stop()
        #expect(c.last("request.stop")?["request"] as? String == id)
        c.link.disconnect(message: "Offline", reconnecting: true)
        c.hello(capabilities)
        c.link.handle(.object(["type": .string("request.receipt"), "state": .string("reserved"), "request": .string(id)]))
        #expect(c.last("request") == nil)
        #expect(c.link.desktop == nil)
    }

    @Test func anOfflineRequestCanBeStoppedButCannotSupplyARevision() {
        let c = Connection()
        c.voice("held", text: "Change the chart")
        #expect(c.link.interruptVoice("held"))
        c.hello([])
        #expect(c.last("request") == nil)
        c.voice("next", text: "Actually the other chart.")
        #expect(c.last("request")?["revises"] == nil)
    }

    @Test func voiceStopsOnlyOneUnambiguousLocalScreenTask() {
        let c = Connection()
        c.hello([LiveWindow.capability])
        #expect(c.link.beginDesktop(c.watch))
        for id in ["one", "two"] {
            c.link.recordRequest(id)
            c.link.submit(id, ["type": "request", "via": "typed", "id": id, "text": "Look at the chart"])
        }
        c.link.stopSingleDesktopRun()
        #expect(c.last("stop") == nil)
        c.link.stopRun("one")
        c.link.stopSingleDesktopRun()
        #expect(c.last("stop")?["run"] as? String == "two")
        c.watch.stop()
    }

    @Test func aTypedLiveTaskHoldsTheConversationOnlyWhileWorkAndGrantAreActive() {
        let c = Connection()
        c.hello([LiveWindow.capability])
        #expect(c.link.beginDesktop(c.watch))
        #expect(!c.link.hasDesktopWork)
        for id in ["finished", "cancelled", "revoked"] {
            c.link.recordRequest(id)
            c.link.submit(id, ["type": "request", "via": "typed", "id": id, "text": "Read the chart in this window."])
            #expect(c.link.hasDesktopWork)
            switch id {
            case "finished": c.link.handle(.object(["type": .string("reply"), "id": .string(id), "state": .string("done")]))
            case "cancelled": c.link.stopRun(id)
            default: c.watch.stop()
            }
            #expect(!c.link.hasDesktopWork)
        }
    }

    @Test(arguments: [false, true])
    func aSuccessDuringHeldSpeechWaitsAndAnInterruptionTurnsItIntoAnError(interrupted: Bool) {
        let c = Connection()
        var replies: [(String, String)] = []
        c.link.onReply = { id, text, state, _, _, _ in replies.append((state, text)) }
        c.hello([LiveWindow.capability])
        #expect(c.link.beginDesktop(c.watch))
        c.voice("voice", text: "Select the blue tile")
        c.link.holdDesktopInput(true)
        c.link.handle(.object(["type": .string("reply"), "id": .string("voice"), "text": .string("Selected."), "state": .string("done")]))
        #expect(replies.isEmpty)
        if interrupted { #expect(c.link.interruptVoice("voice")) }
        c.link.holdDesktopInput(false)
        if interrupted {
            #expect(replies.isEmpty)
            c.link.handle(.object(["type": .string("reply"), "id": .string("voice"), "text": .string("Selected."), "state": .string("done")]))
            #expect(replies.map(\.0) == ["error"])
        } else {
            #expect(replies.map(\.0) == ["done"])
        }
        c.watch.stop()
    }

    @Test func aLateReplyCannotSpeakForACancelledRun() {
        let c = Connection()
        var speech = 0
        c.link.onLocalSpeech = { _, _, _ in speech += 1 }
        c.hello([])
        c.voice("voice", text: "Read the items")
        #expect(c.link.interruptVoice("voice"))
        func reply(_ id: String) {
            c.link.handle(.object([
                "type": .string("reply"), "id": .string(id), "text": .string("Here are the items."),
                "state": .string("done"), "speak": .object(["mode": .string("items"), "text": .string("Two things."),
                    "expires_at": .number(Date().timeIntervalSince1970 * 1000 + 60_000)]),
            ]))
        }
        reply("voice")
        #expect(speech == 0)
        c.voice("current", text: "Read today's updates")
        reply("current")
        #expect(speech == 1)
    }

    @Test func fragmentedDriverFramesKeepOrderAndCannotEvadeTheBound() throws {
        let first = Data("{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":\"\(String(repeating: "A", count: 50_000))\"}\n".utf8)
        let second = Data("{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":true}\n".utf8)
        var frames = MCPFrames()
        for start in stride(from: 0, to: first.count - 1, by: 61) {
            let part = first[start..<min(first.count - 1, start + 61)]
            #expect(try frames.append(part).isEmpty)
        }
        let values = try frames.append(Data([10]) + second)
        #expect(values.compactMap { $0["id"]?.integer } == [1, 2])
        var small = MCPFrames(limit: 12)
        #expect(try small.append(Data(repeating: 65, count: 12)).isEmpty)
        #expect(throws: DriverConnectionError.malformed) { try small.append(Data([65])) }
    }
}
