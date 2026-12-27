import os
import Testing
@testable import Remy

@MainActor
struct BrainLinkSettlementTests {
    @Test func pauseSendsStopBeforeClosingTheSocket() throws {
        let closed = OSAllocatedUnfairLock(initialState: 0)
        var sent: String?
        var complete: (@Sendable (Error?) -> Void)?
        BrainLink.closeAfterStop(send: { frame, done in
            sent = frame
            complete = done
        }, close: { closed.withLock { $0 += 1 } })

        #expect(sent == #"{"type":"stop"}"#)
        #expect(closed.withLock { $0 } == 0)
        let finish = try #require(complete)
        finish(nil)
        #expect(closed.withLock { $0 } == 1)
    }

    @Test func pauseClosesEvenIfTheStopSendNeverCompletes() async {
        let (closes, closed) = AsyncStream<Bool>.makeStream()
        BrainLink.closeAfterStop(send: { _, _ in }, close: {
            closed.yield(true)
            closed.finish()
        }, grace: .zero)

        var events = closes.makeAsyncIterator()
        #expect(await events.next() == true)
    }

    @Test func pauseSettlesUnansweredRequestsOnceWithoutServerHistory() {
        let link = BrainLink(tools: NodeTools())
        var events: [String] = []
        link.onReplyWithoutHistory = { events.append("local:\($0)") }
        link.onReply = { id, message, state, _, _, _ in
            events.append("\(id):\(state):\(message)")
        }

        link.recordRequest("pending")
        link.stop(pausing: true)
        link.stop(pausing: true)

        #expect(events == ["local:pending", "pending:error:Remy paused before this request finished."])
        #expect(!link.connected)
    }

    @Test func aServerEndedRequestIsNotSettledAgainOnDisconnect() {
        let link = BrainLink(tools: NodeTools())
        var ended: [String] = []
        var replies: [String] = []
        link.onRunEnded = { ended.append($0) }
        link.onReply = { id, _, _, _, _, _ in replies.append(id) }

        link.recordRequest("replaced")
        link.handle(.object(["type": .string("ended"), "id": .string("replaced")]))
        link.stop()

        #expect(ended == ["replaced"])
        #expect(replies.isEmpty)
    }

    @Test func pauseSettlesAStopThatTheServerHasNotAnswered() {
        let link = BrainLink(tools: NodeTools())
        var replies: [String] = []
        link.onReply = { id, _, _, _, _, _ in replies.append(id) }

        link.recordRequest("still-stopping")
        link.stopRun("still-stopping")
        #expect(replies.isEmpty)
        link.stop(pausing: true)

        #expect(replies == ["still-stopping"])
    }

    private static let warning = "Remy lost its connection before it could confirm the result. Check what happened before trying again."

    private static let pending = "typed:error:Stop is pending. Remy may still be working on this. Check what happened before trying again."
    private static let unconfirmed = "typed:error:Remy couldn’t confirm whether this stopped. Check what happened before trying again."

    /// An app-only Mac whose one typed request, sent without a receipt, was cut off by a dropped connection.
    private func dropped() -> (link: BrainLink, timer: BrainLinkReceiptsTests.Timer, sent: () -> [[String: Any]], replies: () -> [String]) {
        let timer = BrainLinkReceiptsTests.Timer()
        let link = BrainLink(scheduleReceiptTimer: { timer.schedule($0, $1) })
        var sent: [[String: Any]] = []
        var replies: [String] = []
        link.frames = { sent.append($0) }
        link.onReply = { id, text, state, _, _, _ in replies.append("\(id):\(state):\(text)") }
        connect(link)
        link.request(id: "typed", text: "Plan tomorrow")
        link.disconnect(message: "lost", reconnecting: true)
        sent = []
        return (link, timer, { sent }, { replies })
    }

    private func connect(_ link: BrainLink, resumes: Bool = true) {
        link.handle(.object(["type": .string("ready")]))
        let types = ["app-only.v1"] + (resumes ? [BrainLink.resumeCapability] : [])
        link.handle(.object(["type": .string("features"), "types": .array(types.map { JSONValue.string($0) })]))
    }

    private func resumed(_ state: String) -> JSONValue {
        .object(["type": .string("request.resumed"), "id": .string("typed"), "state": .string(state)])
    }

    @Test func aDroppedRequestAsksTheNextConnectionForItsAnswer() {
        let mac = dropped()
        #expect(mac.replies().isEmpty)
        connect(mac.link)
        #expect(mac.sent().map { $0["type"] as? String } == ["request.resume"])
        #expect(mac.sent().last?["id"] as? String == "typed")
        mac.link.handle(resumed("running"))
        #expect(mac.timer.fire(after: mac.link.reconcileFor) == 1)
        #expect(mac.replies().isEmpty)
        mac.link.handle(.object(["type": .string("reply"), "id": .string("typed"), "text": .string("Lunch at noon"), "state": .string("done")]))
        #expect(mac.replies() == ["typed:done:Lunch at noon"])
    }

    @Test func aDroppedRequestIsGivenUpOnceWhenTheBrainHasNothingOrNeverSays() {
        let unknown = dropped()
        connect(unknown.link)
        unknown.link.handle(resumed("unknown"))
        unknown.link.handle(resumed("unknown"))
        #expect(unknown.replies() == ["typed:error:" + Self.warning])

        let older = dropped()
        connect(older.link, resumes: false)
        #expect(older.sent().isEmpty)
        #expect(older.replies() == ["typed:error:" + Self.warning])

        let silent = dropped()
        #expect(silent.timer.fire(after: silent.link.reconcileFor) == 1)
        connect(silent.link)
        #expect(silent.sent().isEmpty)
        #expect(silent.replies() == ["typed:error:" + Self.warning])
    }

    /// The type of each frame the next connection sends, with the run of one that names a run.
    private func returned(_ mac: (link: BrainLink, timer: BrainLinkReceiptsTests.Timer, sent: () -> [[String: Any]], replies: () -> [String])) -> [String] {
        let before = mac.sent().count
        connect(mac.link)
        return mac.sent().dropFirst(before).map { frame in
            [frame["type"] as? String, frame["run"] as? String].compactMap { $0 }.joined(separator: " ")
        }
    }

    @Test func stoppingEverythingWhileOfflineIsTheFirstThingTheNextConnectionHears() {
        let mac = dropped()
        mac.link.stopRun()
        #expect(returned(mac) == ["stop", "request.resume"])
        mac.link.disconnect(message: "lost", reconnecting: true)
        #expect(!returned(mac).contains("stop"))
    }

    @Test func pausingWhileOfflineStopsWhatTheBrainKeptGoingOnceRemyResumes() {
        let mac = dropped()
        mac.link.start()
        mac.link.stop(pausing: true)
        mac.link.stop(pausing: true)
        #expect(returned(mac) == ["stop"])
    }

    @Test func aStopOwedBeforeSigningOutIsNotSentAfterSigningIn() {
        let mac = dropped()
        mac.link.stopRun()
        mac.link.stop()
        #expect(returned(mac).isEmpty)
    }

    @Test func aStopPressedWhileOfflineReachesTheNextConnection() {
        let mac = dropped()
        mac.link.stopRun("typed")
        connect(mac.link)
        let sent = mac.sent().filter { $0["run"] as? String == "typed" || $0["id"] as? String == "typed" }.compactMap { $0["type"] as? String }
        #expect(sent == ["stop", "request.resume"])
        mac.link.handle(resumed("running"))
        #expect(mac.replies().isEmpty)
        mac.link.handle(.object(["type": .string("reply"), "id": .string("typed"), "text": .string("Okay, I stopped."), "state": .string("done")]))
        #expect(mac.replies() == ["typed:done:Okay, I stopped."])
    }

    @Test func aStopHeOwesOutlastsTheWaitForTheAnswer() {
        let mac = dropped()
        mac.link.stopRun("typed")
        #expect(mac.timer.fire(after: mac.link.reconcileFor) == 1)
        #expect(mac.replies() == [Self.pending])
        #expect(returned(mac) == ["stop typed"])
    }

    @Test func aStopReachesABrainThatCannotResume() {
        let mac = dropped()
        mac.link.stopRun("typed")
        connect(mac.link, resumes: false)
        #expect(mac.sent().map { $0["type"] as? String } == ["stop"])
        #expect(mac.replies() == [Self.unconfirmed])
    }

    @Test(arguments: [true, false]) func anUnknownAnswerNeverConfirmsStop(_ writeFirst: Bool) throws {
        let mac = dropped()
        mac.link.stopRun()
        var outcome: ((Bool) -> Void)?
        mac.link.carry = { if $0["type"] as? String == "stop" { outcome = $1 } }
        connect(mac.link)
        let write = try #require(outcome)
        if writeFirst { write(true) } else { mac.link.handle(resumed("unknown")) }
        #expect(mac.replies().isEmpty)
        if writeFirst { mac.link.handle(resumed("unknown")) } else { write(true) }
        #expect(mac.replies() == [Self.unconfirmed])
        _ = mac.timer.fire(after: mac.link.reconcileFor)
        mac.link.disconnect(message: "lost", reconnecting: true)
        mac.link.carry = nil
        #expect(returned(mac).isEmpty)
        #expect(mac.replies() == [Self.unconfirmed])
    }

    @Test(arguments: [true, false]) func aStopWithoutAnAnswerTimesOutEvenOnALiveConnection(_ reconnecting: Bool) {
        let mac = dropped()
        if reconnecting {
            mac.link.stopRun()
            #expect(returned(mac) == ["stop", "request.resume"])
        } else {
            connect(mac.link)
            mac.link.handle(resumed("running"))
            mac.link.stopRun()
            #expect(mac.sent().last?["type"] as? String == "stop")
        }
        #expect(mac.replies().isEmpty)
        _ = mac.timer.fire(after: mac.link.reconcileFor)
        #expect(mac.replies() == [Self.unconfirmed])
        mac.link.disconnect(message: "lost", reconnecting: true)
        #expect(returned(mac).isEmpty)
    }

    @Test func aStopStillBeingWrittenAtTheDeadlineStaysPending() throws {
        let mac = dropped()
        mac.link.stopRun()
        var outcome: ((Bool) -> Void)?
        mac.link.carry = { if $0["type"] as? String == "stop" { outcome = $1 } }
        connect(mac.link, resumes: false)
        #expect(mac.replies().isEmpty)
        _ = mac.timer.fire(after: mac.link.reconcileFor)
        #expect(mac.replies() == [Self.pending])
        let write = try #require(outcome)
        write(true)
        mac.link.disconnect(message: "lost", reconnecting: true)
        mac.link.carry = nil
        #expect(returned(mac).isEmpty)
        #expect(mac.replies() == [Self.pending])
    }

    @Test func aFinalReplyBeatsAnOutstandingStopWrite() throws {
        let mac = dropped()
        mac.link.stopRun()
        var outcome: ((Bool) -> Void)?
        mac.link.carry = { if $0["type"] as? String == "stop" { outcome = $1 } }
        connect(mac.link)
        mac.link.handle(resumed("running"))
        mac.link.handle(.object(["type": .string("reply"), "id": .string("typed"), "text": .string("Lunch at noon"), "state": .string("done")]))
        let write = try #require(outcome)
        write(true)
        _ = mac.timer.fire(after: mac.link.reconcileFor)
        #expect(mac.replies() == ["typed:done:Lunch at noon"])
    }

    @Test func everyStopGoesBeforeAnythingElse() {
        let mac = dropped()
        connect(mac.link)
        mac.link.request(id: "second", text: "Read my notes")
        mac.link.disconnect(message: "lost", reconnecting: true)
        mac.link.stopRun("second")
        var sentWhenOnline: [String] = []
        let before = mac.sent().count
        mac.link.onConnected = { _ in sentWhenOnline = mac.sent().dropFirst(before).compactMap { $0["type"] as? String } }
        #expect(returned(mac) == ["stop second", "request.resume", "request.resume"])
        #expect(sentWhenOnline == ["stop"])
    }

    /// The word that a frame failed can come after the next connection is up.
    @Test(arguments: [nil, "typed"], [false, true]) func aStopIsOwedUntilItWentOut(_ run: String?, _ late: Bool) {
        let mac = dropped()
        mac.link.stopRun(run)
        var outcomes: [(Bool) -> Void] = []
        mac.link.carry = { outcomes.append($1) }
        connect(mac.link)
        let failed = outcomes
        #expect(!failed.isEmpty)
        if !late { for outcome in failed { outcome(false) } }
        mac.link.disconnect(message: "lost", reconnecting: true)
        mac.link.carry = nil
        let stop = run == nil ? "stop" : "stop typed"
        #expect(returned(mac) == [stop, "request.resume"])
        if late { for outcome in failed { outcome(false) } }
        #expect(mac.replies().isEmpty)
        mac.link.handle(resumed("unknown"))
        #expect(mac.replies() == [Self.unconfirmed])
        mac.link.disconnect(message: "lost", reconnecting: true)
        #expect(!returned(mac).contains(stop))
    }

    @Test func wordThatAnEarlierStopWentOutNeverSettlesALaterOne() {
        let mac = dropped()
        var first: ((Bool) -> Void)?
        mac.link.carry = { if $0["type"] as? String == "stop" { first = $1 } }
        connect(mac.link)
        mac.link.stopRun()
        mac.link.carry = nil
        mac.link.request(id: "another", text: "Read my notes")
        mac.link.disconnect(message: "lost", reconnecting: true)
        mac.link.stopRun()
        first?(true)
        #expect(first != nil)
        #expect(returned(mac).first == "stop")
    }

    /// Against a brain that can't resume, what he's told waits for the Stop to go out, or for the connection to end first.
    @Test(arguments: [true, false]) func heIsToldItStoppedOnlyOnceTheStopWentOut(_ went: Bool) {
        let mac = dropped()
        mac.link.stopRun("typed")
        var outcome: ((Bool) -> Void)?
        mac.link.carry = { if $0["type"] as? String == "stop" { outcome = $1 } }
        connect(mac.link, resumes: false)
        #expect(mac.replies().isEmpty)
        if went { outcome?(true) } else { mac.link.disconnect(message: "lost", reconnecting: true) }
        #expect(mac.replies() == [went ? Self.unconfirmed : Self.pending])
    }

    @Test func stoppingARunThatWaitsForHisYesReachesTheNextConnection() {
        let mac = dropped()
        connect(mac.link)
        mac.link.handle(.object(["type": .string("reply"), "id": .string("typed"), "text": .string("Send it?"), "state": .string("confirm")]))
        mac.link.disconnect(message: "lost", reconnecting: true)
        mac.link.stopRun("typed")
        #expect(returned(mac) == ["stop typed"])
    }

    @Test func aRequestCutOffAsItWentOutIsStillAskedAbout() {
        let link = BrainLink(scheduleReceiptTimer: { _, _ in })
        var replies = 0
        link.onReply = { _, _, _, _, _, _ in replies += 1 }
        connect(link)
        var outcome: ((Bool) -> Void)?
        link.carry = { outcome = $1 }
        link.request(id: "typed", text: "Plan tomorrow")
        link.disconnect(message: "lost", reconnecting: true)
        link.carry = nil
        var sent: [String] = []
        link.frames = { sent.append($0["type"] as? String ?? "") }
        connect(link)
        link.handle(resumed("running"))
        #expect(outcome != nil)
        outcome?(false)
        #expect(replies == 0)
        #expect(sent == ["request.resume"])
    }
}
