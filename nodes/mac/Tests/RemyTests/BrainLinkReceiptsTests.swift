import Foundation
import Testing
@testable import Remy

/// Requests go in through recordRequest and submit, never request(), so no test writes to his request log or local consent.
@MainActor
struct BrainLinkReceiptsTests {
    final class Wire {
        var frames: [[String: Any]] = []
        var replies: [(id: String, text: String, state: String)] = []
        var types: [String] { frames.compactMap { $0["type"] as? String } }
        func last(_ type: String) -> [String: Any]? { frames.last { $0["type"] as? String == type } }
    }

    @MainActor
    final class Timer {
        private var pending: [(Duration, BrainLink.ReceiptTimeout)] = []

        func schedule(_ delay: Duration, _ fire: @escaping BrainLink.ReceiptTimeout) {
            pending.append((delay, fire))
        }

        func fire(after delay: Duration) -> Int {
            let due = pending.filter { $0.0 == delay }
            pending.removeAll { $0.0 == delay }
            for (_, fire) in due { fire() }
            return due.count
        }
    }

    func link(receipts: Bool, connect: Bool = true, timer: Timer? = nil) -> (BrainLink, Wire) {
        let scheduler: BrainLink.ReceiptTimer?
        if let timer {
            let forward: BrainLink.ReceiptTimer = { delay, fire in
                timer.schedule(delay, fire)
            }
            scheduler = forward
        } else {
            scheduler = nil
        }
        let link = BrainLink(tools: NodeTools(), scheduleReceiptTimer: scheduler)
        let wire = Wire()
        link.frames = { wire.frames.append($0) }
        link.onReply = { id, text, state, _, _, _ in wire.replies.append((id, text, state)) }
        if connect { open(link, receipts: receipts) }
        return (link, wire)
    }

    func open(_ link: BrainLink, receipts: Bool) {
        link.handle(.object(["type": .string("ready")]))
        let types: [JSONValue] = [.string("run.review")] + (receipts ? [.string(BrainLink.receiptsCapability)] : [])
        link.handle(.object(["type": .string("features"), "types": .array(types)]))
    }

    func ask(_ link: BrainLink, _ id: String, _ text: String, typed: Bool = false, voice: Bool = false) {
        link.recordRequest(id)
        var message: [String: Any] = ["type": "request", "id": id, "text": text]
        if typed { message["receipt"] = true }
        if voice { message["via"] = "voice" }
        link.submit(id, message)
    }

    func receipt(_ request: String, _ state: String, _ extra: [String: JSONValue] = [:]) -> JSONValue {
        .object(["type": .string("request.receipt"), "request": .string(request), "state": .string(state)].merging(extra) { $1 })
    }

    static let warning = "Remy lost its connection before it could confirm the result"

    func requiredLink(connect echo: [String]?) -> (BrainLink, Wire) {
        let link = BrainLink(tools: NodeTools(), requiresReceipts: true)
        let wire = Wire()
        link.frames = { wire.frames.append($0) }
        link.onReply = { id, text, state, _, _, _ in wire.replies.append((id, text, state)) }
        if let echo { features(link, echo) }
        return (link, wire)
    }

    func features(_ link: BrainLink, _ echo: [String]) {
        link.handle(.object(["type": .string("ready")]))
        link.handle(.object(["type": .string("features"), "types": .array((["run.review"] + echo).map { JSONValue.string($0) })]))
    }

    @Test func theOrdinaryHelloIsUnchangedAndOnlyTheRequiredProfileOffersItsCapability() {
        let ordinary = [BrainLink.receiptsCapability, BrainLink.windowLayoutCapability, BrainLink.mailActionsCapability,
                        BrainLink.consentTiersCapability, BrainLink.remyViewsCapability, BrainLink.typingVerifyCapability, BrainLink.scanProgressCapability,
                        BrainLink.pipelineCapability]
        #expect(BrainLink.capabilities(requiresReceipts: false) == ordinary)
        #expect(BrainLink.capabilities(requiresReceipts: true) == ordinary + [BrainLink.requiredReceiptsCapability])
        #expect(!Services.requiresReceipts)
    }

    @Test(arguments: [[], ["request.receipts.v1"], ["request.receipts.required.v1"]])
    func aRequiredProfileSendsNothingWithoutBothEchoes(echo: [String]) {
        let (link, wire) = requiredLink(connect: echo)
        ask(link, "a", "open Notes", typed: true)
        #expect(wire.frames.isEmpty)
        #expect(wire.replies.map(\.state) == ["error"])
        #expect(wire.replies.first?.text.contains("wasn’t sent") == true)
    }

    @Test func aRequiredProfileRequestHeldForAConnectionWithoutTheEchoIsNeverSent() {
        let (link, wire) = requiredLink(connect: nil)
        ask(link, "a", "open Notes")
        #expect(wire.frames.isEmpty)
        features(link, [BrainLink.receiptsCapability])
        #expect(wire.frames.isEmpty)
        #expect(wire.replies.map(\.state) == ["error"])
    }

    @Test func aRequiredProfileWithBothEchoesReservesBeforeItsTextGoesOut() throws {
        let (link, wire) = requiredLink(connect: [BrainLink.receiptsCapability, BrainLink.requiredReceiptsCapability])
        ask(link, "a", "open Notes", typed: true)
        #expect(wire.types == ["request.reserve"])
        let request = try #require(wire.last("request.reserve")?["request"] as? String)
        link.handle(receipt(request, "reserved"))
        #expect(wire.types == ["request.reserve", "request"])
        #expect(wire.last("request")?["id"] as? String == request)
        #expect(wire.replies.isEmpty)
    }

    @Test(arguments: [[], ["request.receipts.v1"], ["request.receipts.required.v1"]])
    func aRequiredProfileRunsNoBrainCallWithoutBothEchoes(echo: [String]) throws {
        let (link, wire) = requiredLink(connect: echo)
        link.handle(.object(["type": .string("call"), "id": .string("c1"), "tool": .string("open_app"), "args": .object(["name": .string("Notes")])]))
        #expect(wire.types == ["result"])
        let result = try #require(wire.last("result"))
        #expect(result["id"] as? String == "c1")
        #expect(String(describing: result).contains(BrainLink.unconfirmedCallMessage))
    }

    @Test func anOrdinaryLinkIsUnchangedByARequiredEcho() {
        let (link, wire) = link(receipts: false, connect: false)
        features(link, [BrainLink.requiredReceiptsCapability])
        ask(link, "a", "open Notes")
        #expect(wire.types == ["request"])
    }

    @Test func withoutTheEchoARequestGoesOutAsToday() {
        let (link, wire) = link(receipts: false)
        ask(link, "a", "open Notes")
        #expect(wire.types == ["request"])
        #expect(wire.last("request")?["id"] as? String == "a")
    }

    @Test func aRequestWaitsForTheConnectionToSayWhatItSupports() {
        let (link, wire) = link(receipts: false, connect: false)
        ask(link, "a", "open Notes")
        #expect(wire.frames.isEmpty)
        link.handle(.object(["type": .string("ready")]))
        #expect(wire.frames.isEmpty)
        link.handle(.object(["type": .string("features"), "types": .array([])]))
        #expect(wire.types == ["request"])
        #expect(wire.replies.isEmpty)
    }

    func say(_ link: BrainLink, _ text: String) {
        link.recordRequest("answer")
        link.submit("answer", ["type": "request", "id": "answer", "text": text, "via": "voice", "quiet": true, "final": true])
    }

    @Test(arguments: [false, true])
    func anUnboundSpokenYesNeverWaitsForAnotherConnectionOrItsFeatures(ready: Bool) {
        let timer = Timer()
        let (link, wire) = link(receipts: true, timer: timer)
        var local: [String] = []
        link.onReplyWithoutHistory = { local.append($0) }
        link.disconnect(message: "lost", reconnecting: true)
        if ready { link.handle(.object(["type": .string("ready")])) }
        say(link, "Yes, send it.")
        #expect(wire.replies.map(\.id) == ["answer"])
        #expect(wire.replies.map(\.state) == ["error"])
        #expect(wire.replies.first?.text.contains("wasn’t sent") == true)
        #expect(wire.frames.isEmpty)

        if !ready { link.handle(.object(["type": .string("ready")])) }
        link.handle(.object(["type": .string("features"), "types": .array(Self.pipelining.map(JSONValue.string))]))
        #expect(timer.fire(after: link.holdFor) == 0)
        link.disconnect(message: "lost", reconnecting: true)
        open(link, receipts: true)
        #expect(wire.frames.isEmpty)
        #expect(local == ["answer"])
        #expect(wire.replies.count == 1)
    }

    @Test(arguments: ["yes", "yeah", "yep", "yup", "sure", "ok", "okay", "go ahead", "do it", "confirm", "approve", "I approve",
                      "send it", "pay", "delete it", "please do", "absolutely", "sounds good", "run it", "call", "allow",
                      "yes that's right", "yes 2", "Go ahead, do it, please, thank you.", "archive them", "and archive them",
                      "archive\u{FEFF}them", "go ahead and archive those", "Yes, archive all these 12,974 emails and mark them as read."])
    func noSpokenApprovalIsHeld(text: String) {
        let (link, wire) = link(receipts: false, connect: false)
        say(link, text)
        open(link, receipts: false)
        #expect(wire.frames.isEmpty)
        #expect(wire.replies.map(\.state) == ["error"])
    }

    @Test(arguments: ["Open Notes", "Type yes in the draft", "Yes, send it to Sam", "Yes?", "Yes, but wait", "Archive those receipts from Sam"])
    func ordinarySpeechStillWaitsForNegotiation(text: String) {
        let (link, wire) = link(receipts: false, connect: false)
        say(link, text)
        #expect(wire.frames.isEmpty)
        open(link, receipts: false)
        #expect(wire.replies.isEmpty)
        #expect(wire.types == ["request"])
        #expect(wire.last("request")?["text"] as? String == text)
    }

    @Test func aConnectedYesAndAnAddressedClarificationStillGoThrough() throws {
        let (link, wire) = link(receipts: false)
        say(link, "yes")
        #expect(wire.types == ["request"])
        #expect(wire.last("request")?["text"] as? String == "yes")
        #expect(wire.replies.isEmpty)

        let (bound, answer) = self.link(receipts: true, connect: false)
        bound.offerClarification = true
        features(bound, Self.pipelining + [ClarificationPrompt.capability])
        let selection = ClarificationPrompt.Selection(id: UUID().uuidString, revision: 1)
        bound.answerClarification(id: "reply", selection: selection, text: "yes", quiet: true)
        let request = try #require(answer.last("request.reserve")?["request"] as? String)
        bound.handle(receipt(request, "reserved"))
        #expect(answer.types == ["request.reserve", "request"])
        let frame = try #require(answer.last("request"))
        #expect((frame["clarification"] as? [String: Any])?["id"] as? String == selection.id)
        #expect(frame["text"] as? String == "yes")
    }

    @Test(arguments: [false, true])
    func aLateReservationCannotReleaseAnUnsentSpokenYes(disconnect: Bool) throws {
        let timer = Timer()
        let (link, wire) = link(receipts: true, timer: timer)
        say(link, "yes")
        let request = try #require(wire.last("request.reserve")?["request"] as? String)
        if disconnect {
            link.disconnect(message: "lost", reconnecting: true)
            open(link, receipts: true)
            link.handle(receipt(request, "unsent"))
        } else {
            #expect(timer.fire(after: link.receiptFor) == 1)
        }
        link.handle(receipt(request, "reserved"))
        _ = timer.fire(after: link.reconcileFor)
        #expect(!wire.types.contains("request"))
        #expect(wire.replies.map(\.state) == ["error"])
        #expect(wire.replies.first?.text.contains("wasn’t sent") == true)
    }

    @Test(arguments: [false, true])
    func aSpokenYesAlreadySentOnlyAsksForStatusOnReconnect(pipelined: Bool) throws {
        let (link, wire) = pipelined ? pipelinedLink() : link(receipts: true)
        say(link, "yes")
        if !pipelined {
            let request = try #require(wire.last("request.reserve")?["request"] as? String)
            link.handle(receipt(request, "reserved"))
        }
        let request = try #require(wire.last("request")?["id"] as? String)
        link.disconnect(message: "lost", reconnecting: true)
        wire.frames.removeAll()
        features(link, Self.pipelining)
        #expect(wire.last("request.status")?["request"] as? String == request)
        link.handle(receipt(request, pipelined ? "unknown" : "unsent"))
        link.handle(receipt(request, "reserved"))
        #expect(wire.types == ["request.status"])
        #expect(wire.replies.map(\.state) == ["error"])
        if pipelined { #expect(wire.replies.first?.text.hasPrefix(Self.warning) == true) }
    }

    @Test func aDroppedAddressedYesStillUsesClarificationReconciliation() throws {
        let (link, wire) = link(receipts: true, connect: false)
        link.offerClarification = true
        let echo = Self.pipelining + [ClarificationPrompt.capability]
        features(link, echo)
        let selection = ClarificationPrompt.Selection(id: UUID().uuidString, revision: 1)
        link.answerClarification(id: "reply", selection: selection, text: "yes", quiet: true)
        let request = try #require(wire.last("request.reserve")?["request"] as? String)
        link.handle(receipt(request, "reserved"))
        link.disconnect(message: "lost", reconnecting: true)
        features(link, echo)
        link.handle(receipt(request, "unsent"))
        #expect(wire.types == ["request.reserve", "request", "request.status"])
        #expect(wire.replies.map(\.text) == ["That clarification is no longer connected."])
    }

    @Test func aRequestThatNeverReachedASocketSettlesAsNotSent() {
        let timer = Timer()
        let (link, wire) = link(receipts: false, connect: false, timer: timer)
        link.holdFor = .milliseconds(20)
        ask(link, "a", "open Notes")
        let fired = timer.fire(after: .milliseconds(20))
        #expect(fired == 1)
        #expect(wire.frames.isEmpty)
        #expect(wire.replies.map(\.state) == ["error"])
        #expect(wire.replies.first?.text.contains("wasn’t sent") == true)
    }

    @Test func aReceiptRequestIsReservedBeforeItsTextGoesOut() throws {
        let (link, wire) = link(receipts: true)
        var oks: [String] = []
        link.onHome = { if $0["type"]?.string == "ok", let id = $0["id"]?.string { oks.append(id) } }
        ask(link, "a", "open Notes", typed: true)
        #expect(wire.types == ["request.reserve"])
        let request = try #require(wire.last("request.reserve")?["request"] as? String)
        #expect(UUID(uuidString: request) != nil)

        link.handle(receipt(request, "reserved"))
        #expect(wire.types == ["request.reserve", "request"])
        #expect(wire.last("request")?["id"] as? String == request)
        #expect(wire.last("request")?["text"] as? String == "open Notes")
        link.handle(receipt(request, "reserved"))
        #expect(wire.types.filter { $0 == "request" }.count == 1)

        var statuses: [String] = []
        link.onRunStatus = { statuses.append($0["id"]?.string ?? "") }
        link.handle(receipt(request, "accepted", ["run": .string("rr_1")]))
        #expect(oks == ["a"])
        link.handle(.object(["type": .string("status"), "id": .string("rr_1"), "state": .string("thinking")]))
        link.handle(.object(["type": .string("reply"), "id": .string("rr_1"), "text": .string("Opened Notes."), "state": .string("done")]))
        #expect(statuses == ["a"])
        #expect(wire.replies.map(\.id) == ["a"])
        #expect(wire.last("request.result_ack")?["run"] as? String == "rr_1")
        #expect(wire.last("request.result_ack")?["request"] as? String == request)
    }

    @Test func aReplyForARunThisMacDoesNotKnowIsDropped() {
        let (link, wire) = link(receipts: true)
        link.handle(.object(["type": .string("reply"), "id": .string("rr_other"), "text": .string("x"), "state": .string("done")]))
        #expect(wire.replies.isEmpty)
    }

    func dropped(accepted: Bool) throws -> (BrainLink, Wire, String) {
        let (link, wire) = link(receipts: true)
        ask(link, "a", "send the report")
        let request = try #require(wire.last("request.reserve")?["request"] as? String)
        link.handle(receipt(request, "reserved"))
        if accepted { link.handle(receipt(request, "accepted", ["run": .string("rr_1")])) }
        link.disconnect(message: "lost", reconnecting: true)
        #expect(wire.replies.isEmpty)
        wire.frames.removeAll()
        return (link, wire, request)
    }

    @Test func afterAReconnectOnlyUnsentGoesOutAgainUnderTheSameUUID() throws {
        let (link, wire, request) = try dropped(accepted: false)
        open(link, receipts: true)
        #expect(wire.types == ["request.status"])
        #expect(wire.last("request.status")?["request"] as? String == request)
        link.handle(receipt(request, "unsent"))
        #expect(wire.types == ["request.status", "request.reserve"])
        link.handle(receipt(request, "reserved"))
        #expect(wire.last("request")?["id"] as? String == request)
        #expect(wire.last("request")?["text"] as? String == "send the report")
        #expect(wire.replies.isEmpty)
    }

    @Test func anUnsentReceiptCannotOverrideAnAcceptedRun() throws {
        let (link, wire, request) = try dropped(accepted: true)
        open(link, receipts: true)
        link.handle(receipt(request, "unsent"))
        #expect(wire.types == ["request.status"])
        #expect(wire.replies.isEmpty)
        link.handle(receipt(request, "completed", ["run": .string("rr_1"), "outcome": .string("done")]))
        #expect(wire.replies.map(\.state) == ["done"])
        #expect(wire.last("request.result_ack")?["request"] as? String == request)
    }

    @Test func anUnknownOutcomeKeepsTheWarningAndNeverResends() throws {
        let (link, wire, request) = try dropped(accepted: true)
        open(link, receipts: true)
        link.handle(receipt(request, "unknown", ["run": .string("rr_1"), "stop_requested": .bool(true)]))
        #expect(!wire.types.contains("request") && !wire.types.contains("request.reserve"))
        #expect(wire.replies.map(\.state) == ["error"])
        #expect(wire.replies.first?.text.hasPrefix(Self.warning) == true)
        #expect(!wire.types.contains("request.result_ack"))
    }

    @Test func anUnknownOutcomeAfterTheResendIsNeverCalledUnsent() throws {
        let (link, wire, request) = try dropped(accepted: false)
        open(link, receipts: true)
        link.handle(receipt(request, "unsent"))
        link.handle(receipt(request, "reserved"))
        link.handle(receipt(request, "unknown"))
        #expect(wire.replies.count == 1)
        #expect(wire.replies.first?.text.contains("wasn’t sent") == false)
        #expect(wire.replies.first?.text.contains("Check what happened") == true)
    }

    @Test func aStopWhileTheLinkIsDownGoesOutOnTheNextConnection() throws {
        let (link, wire, request) = try dropped(accepted: true)
        link.stopRun("a")
        #expect(wire.frames.isEmpty)
        try #require(wire.replies.isEmpty)
        open(link, receipts: true)
        #expect(wire.types == ["request.stop"])
        #expect(wire.last("request.stop")?["request"] as? String == request)
        link.handle(receipt(request, "unknown", ["run": .string("rr_1"), "stop_requested": .bool(true)]))
        #expect(wire.replies.map(\.state) == ["error"])
        #expect(wire.replies.map(\.text) == ["Remy received your stop request, but a step may already have gone out. Check what happened before trying again."])
        #expect(!wire.types.contains("request"))
        #expect(!wire.types.contains("request.result_ack"))
    }

    @Test func anUnknownReceiptWithoutAStopFlagDoesNotConfirmStop() throws {
        let (link, wire, request) = try dropped(accepted: true)
        link.stopRun("a")
        open(link, receipts: true)
        link.handle(receipt(request, "unknown", ["run": .string("rr_1")]))
        #expect(wire.replies.map(\.state) == ["error"])
        #expect(wire.replies.map(\.text) == ["Remy couldn’t confirm whether this stopped. Check what happened before trying again."])
        #expect(wire.types == ["request.stop"])
    }

    @Test(arguments: [true, false]) func anAcceptedReceiptIsNotAStopOutcome(_ completed: Bool) throws {
        let timer = Timer()
        let link = BrainLink(scheduleReceiptTimer: { timer.schedule($0, $1) })
        let wire = Wire()
        link.frames = { wire.frames.append($0) }
        link.onReply = { id, text, state, _, _, _ in wire.replies.append((id, text, state)) }
        features(link, ["app-only.v1", BrainLink.receiptsCapability])
        ask(link, "a", "Plan tomorrow")
        let request = try #require(wire.last("request.reserve")?["request"] as? String)
        link.handle(receipt(request, "reserved"))
        link.stopRun("a")
        link.handle(receipt(request, "accepted", ["run": .string("rr_1")]))
        #expect(wire.types == ["request.reserve", "request", "request.stop"])
        #expect(wire.replies.isEmpty)
        if completed {
            link.handle(receipt(request, "completed", ["run": .string("rr_1"), "outcome": .string("stopped")]))
        }
        _ = timer.fire(after: link.reconcileFor)
        #expect(wire.replies.map(\.state) == [completed ? "done" : "error"])
        #expect(wire.replies.map(\.text) == [completed ? "Okay, I stopped." : "Remy couldn’t confirm whether this stopped. Check what happened before trying again."])
        #expect(wire.types.contains("request.result_ack") == completed)
    }

    @Test func aStopUnderAReceiptOutlastsTheWaitForItsOutcome() throws {
        let timer = Timer()
        let (link, wire) = link(receipts: true, timer: timer)
        ask(link, "a", "send the report")
        let request = try #require(wire.last("request.reserve")?["request"] as? String)
        link.handle(receipt(request, "reserved"))
        link.handle(receipt(request, "accepted", ["run": .string("rr_1")]))
        link.disconnect(message: "lost", reconnecting: true)
        link.stopRun("a")
        _ = timer.fire(after: link.reconcileFor)
        #expect(wire.replies.map(\.text) == ["Stop is pending. Remy may still be working on this. Check what happened before trying again."])
        wire.frames.removeAll()
        open(link, receipts: true)
        #expect(wire.types == ["request.stop"])
        #expect(wire.last("request.stop")?["request"] as? String == request)
        link.disconnect(message: "lost", reconnecting: true)
        wire.frames.removeAll()
        open(link, receipts: true)
        #expect(wire.types.isEmpty)
    }

    /// The wait can end while the Stop is on its way out, and a connection can come back without receipts.
    @Test func aStopUnderAReceiptIsOwedUntilItWentOut() throws {
        let timer = Timer()
        let (link, wire) = link(receipts: true, timer: timer)
        ask(link, "a", "send the report")
        let request = try #require(wire.last("request.reserve")?["request"] as? String)
        link.handle(receipt(request, "reserved"))
        link.handle(receipt(request, "accepted", ["run": .string("rr_1")]))
        link.disconnect(message: "lost", reconnecting: true)
        link.stopRun("a")
        var tried: [String] = []
        link.carry = { frame, _ in tried.append(frame["type"] as? String ?? "") }
        open(link, receipts: true)
        #expect(tried == ["request.stop"])
        _ = timer.fire(after: link.reconcileFor)
        #expect(wire.replies.map(\.text) == ["Stop is pending. Remy may still be working on this. Check what happened before trying again."])
        link.disconnect(message: "lost", reconnecting: true)
        link.carry = nil
        wire.frames.removeAll()
        open(link, receipts: false)
        #expect(wire.types.isEmpty)
        link.disconnect(message: "lost", reconnecting: true)
        open(link, receipts: true)
        #expect(wire.types == ["request.stop"])
        #expect(wire.last("request.stop")?["request"] as? String == request)
    }

    @Test func aHeldApprovalKeepsItsReceiptForAStopAfterAReconnect() throws {
        let (link, wire) = link(receipts: true)
        ask(link, "a", "send the report")
        let request = try #require(wire.last("request.reserve")?["request"] as? String)
        link.handle(receipt(request, "reserved"))
        link.handle(receipt(request, "accepted", ["run": .string("rr_1")]))
        link.handle(.object(["type": .string("reply"), "id": .string("rr_1"), "text": .string("Send it?"), "state": .string("confirm")]))
        link.disconnect(message: "lost", reconnecting: true)
        wire.frames.removeAll()
        open(link, receipts: true)
        #expect(!wire.types.contains("request.status"))
        link.stopRun()
        #expect(wire.last("request.stop")?["request"] as? String == request)
    }

    @Test func aCompletedOutcomeSaysHowItEndedAndIsAcknowledged() throws {
        let (link, wire, request) = try dropped(accepted: true)
        open(link, receipts: true)
        link.handle(receipt(request, "completed", ["run": .string("rr_1"), "outcome": .string("done"), "reply_available": .bool(false)]))
        #expect(wire.replies.map(\.state) == ["done"])
        #expect(wire.replies.first?.text.contains("reply was lost") == true)
        #expect(wire.last("request.result_ack")?["run"] as? String == "rr_1")
        #expect(!wire.types.contains("request"))
    }

    @Test func aStoppedOutcomeSaysNothingChanged() throws {
        let (link, wire, request) = try dropped(accepted: true)
        open(link, receipts: true)
        link.handle(receipt(request, "completed", ["run": .string("rr_1"), "outcome": .string("stopped")]))
        #expect(wire.replies.first?.text.contains("nothing changed") == true)
        #expect(!wire.types.contains("request"))
    }

    @Test func aConnectionWithoutTheEchoKeepsTodaysWarning() throws {
        let (link, wire, _) = try dropped(accepted: true)
        open(link, receipts: false)
        #expect(!wire.types.contains("request.status") && !wire.types.contains("request"))
        #expect(wire.replies.first?.text.hasPrefix(Self.warning) == true)
    }

    @Test func noAnswerAfterAReconnectKeepsTodaysWarning() throws {
        let timer = Timer()
        let (link, wire) = link(receipts: true, timer: timer)
        link.reconcileFor = .milliseconds(20)
        ask(link, "a", "send the report")
        let request = try #require(wire.last("request.reserve")?["request"] as? String)
        link.handle(receipt(request, "reserved"))
        ask(link, "b", "open Notes")
        link.disconnect(message: "lost", reconnecting: true)
        let fired = timer.fire(after: .milliseconds(20))
        #expect(fired == 2)
        #expect(wire.replies.first { $0.id == "a" }?.text.hasPrefix(Self.warning) == true)
        #expect(wire.replies.first { $0.id == "b" }?.text.contains("wasn’t sent") == true)
        #expect(wire.types == ["request.reserve", "request", "request.reserve"])
    }

    @Test func stopGoesByTheClientUUIDAndTheTextNeverFollows() throws {
        let (link, wire) = link(receipts: true)
        ask(link, "a", "send the report")
        let request = try #require(wire.last("request.reserve")?["request"] as? String)
        link.stopRun("a")
        #expect(wire.last("request.stop")?["request"] as? String == request)
        #expect(!wire.types.contains("stop"))
        link.handle(receipt(request, "reserved"))
        #expect(!wire.types.contains("request"))
        link.handle(receipt(request, "completed", ["outcome": .string("stopped"), "stop_requested": .bool(true)]))
        #expect(wire.replies.map(\.text) == ["Okay, I stopped."])
    }

    @Test func aPauseSettlesARequestThatNeverReachedASocket() {
        let (link, wire) = link(receipts: false, connect: false)
        ask(link, "a", "open Notes")
        link.stop(pausing: true)
        #expect(wire.replies.map(\.text) == ["Remy paused before this request finished."])
        #expect(!wire.types.contains("request"))
    }

    @Test func aReplyByTheClientUUIDReachesTheRequest() throws {
        let (link, wire) = link(receipts: true)
        ask(link, "a", "open Notes")
        let request = try #require(wire.last("request.reserve")?["request"] as? String)
        link.handle(receipt(request, "reserved"))
        link.handle(.object(["type": .string("reply"), "id": .string(request), "text": .string("Slow down."), "state": .string("error")]))
        #expect(wire.replies.map(\.id) == ["a"])
    }

    @Test func aLiveConnectionThatNeverAnswersAsksForTheStatus() throws {
        let timer = Timer()
        let (link, wire) = link(receipts: true, timer: timer)
        link.receiptFor = .milliseconds(20)
        ask(link, "a", "open Notes")
        let request = try #require(wire.last("request.reserve")?["request"] as? String)
        let first = timer.fire(after: .milliseconds(20))
        #expect(first == 1)
        #expect(wire.last("request.status")?["request"] as? String == request)
        link.handle(receipt(request, "reserved"))
        #expect(wire.last("request")?["id"] as? String == request)
        let second = timer.fire(after: .milliseconds(20))
        #expect(second == 1)
        #expect(wire.types == ["request.reserve", "request.status", "request", "request.status"])
        link.handle(receipt(request, "unknown"))
        #expect(wire.replies.first?.text.contains("couldn’t confirm whether that request ran") == true)
    }

    @Test func undoAfterTheReplyNamesTheBrainsRun() throws {
        let (link, wire) = link(receipts: true)
        ask(link, "a", "archive that email")
        let request = try #require(wire.last("request.reserve")?["request"] as? String)
        link.handle(receipt(request, "reserved"))
        link.handle(receipt(request, "accepted", ["run": .string("rr_1")]))
        link.handle(.object(["type": .string("reply"), "id": .string("rr_1"), "text": .string("Archived."), "state": .string("done")]))
        link.forward(["type": "run.review", "id": "home-1", "run": "a", "keep": false]) {}
        #expect(wire.last("run.review")?["run"] as? String == "rr_1")
        var reviewed: String?
        link.onHome = { reviewed = $0["run"]?.string }
        link.handle(.object(["type": .string("run.reviewed"), "id": .string("home-1"), "run": .string("rr_1")]))
        #expect(reviewed == "a")
    }

    @Test func aRequestStillRunningAfterAReconnectKeepsItsReply() throws {
        let timer = Timer()
        let (link, wire) = link(receipts: true, timer: timer)
        link.reconcileFor = .milliseconds(20)
        ask(link, "a", "send the report")
        let request = try #require(wire.last("request.reserve")?["request"] as? String)
        link.handle(receipt(request, "reserved"))
        link.handle(receipt(request, "accepted", ["run": .string("rr_1")]))
        link.disconnect(message: "lost", reconnecting: true)
        open(link, receipts: true)
        link.handle(receipt(request, "accepted", ["run": .string("rr_1")]))
        let fired = timer.fire(after: .milliseconds(20))
        #expect(fired == 1)
        #expect(wire.replies.isEmpty)
        link.handle(.object(["type": .string("reply"), "id": .string("rr_1"), "text": .string("Sent."), "state": .string("done")]))
        #expect(wire.replies.map(\.id) == ["a"])
    }

    static let pipelining = [BrainLink.receiptsCapability, BrainLink.pipelineCapability]

    func pipelinedLink(timer: Timer? = nil) -> (BrainLink, Wire) {
        let (link, wire) = link(receipts: true, connect: false, timer: timer)
        features(link, Self.pipelining)
        return (link, wire)
    }

    @Test func aSpokenRequestReservesAndGoesOutInOneFrameOnlyWhereTheBrainEchoedPipelining() throws {
        let (link, wire) = pipelinedLink()
        ask(link, "a", "open Notes", voice: true)
        #expect(wire.types == ["request"])
        let frame = try #require(wire.last("request"))
        let request = try #require(frame["id"] as? String)
        #expect(UUID(uuidString: request) != nil)
        #expect(frame["reserve"] as? Bool == true)
        #expect(frame["text"] as? String == "open Notes")
        link.handle(receipt(request, "reserved"))
        #expect(wire.types == ["request"])
        link.handle(receipt(request, "accepted", ["run": .string("rr_1")]))
        link.handle(.object(["type": .string("reply"), "id": .string("rr_1"), "text": .string("Opened Notes."), "state": .string("done")]))
        #expect(wire.replies.map(\.id) == ["a"])
        #expect(wire.last("request.result_ack")?["request"] as? String == request)

        ask(link, "b", "open Notes", typed: true)
        #expect(wire.types.last == "request.reserve")
        let (plain, plainWire) = self.link(receipts: true)
        ask(plain, "c", "open Notes", voice: true)
        #expect(plainWire.types == ["request.reserve"])
        let (unreceipted, unreceiptedWire) = self.link(receipts: false, connect: false)
        features(unreceipted, [BrainLink.pipelineCapability])
        ask(unreceipted, "d", "open Notes", voice: true)
        #expect(unreceiptedWire.types == ["request"])
        #expect(unreceiptedWire.last("request")?["reserve"] == nil)
        #expect(unreceiptedWire.last("request")?["id"] as? String == "d")
    }

    @Test func aSpokenClarificationAnswerStillReservesFirst() {
        let (link, wire) = pipelinedLink()
        link.recordRequest("a")
        link.submit("a", ["type": "request", "text": "the first one", "via": "voice", "final": true, "clarification": ["id": "c1", "revision": 1]])
        #expect(wire.types == ["request.reserve"])
    }

    @Test func aPipelinedRequestTheBrainHasNoRecordOfChangedNothingAndIsNotResent() throws {
        let (link, wire) = pipelinedLink()
        ask(link, "a", "open Notes", voice: true)
        let request = try #require(wire.last("request")?["id"] as? String)
        link.handle(receipt(request, "unknown"))
        #expect(wire.replies.map(\.state) == ["error"])
        #expect(wire.replies.first?.text.contains("nothing changed") == true)
        #expect(wire.types == ["request"])
    }

    @Test func aPipelinedRequestTheBrainRanButLostSaysCheckFirst() throws {
        let (link, wire) = pipelinedLink()
        ask(link, "a", "open Notes", voice: true)
        let request = try #require(wire.last("request")?["id"] as? String)
        link.handle(receipt(request, "unknown", ["run": .string("rr_1")]))
        #expect(wire.replies.first?.text.contains("Check what happened") == true)
    }

    @Test func afterAReconnectAPipelinedRequestGoesOutAgainUnderTheSameUUIDAndUnknownKeepsTheWarning() throws {
        let (link, wire) = pipelinedLink()
        ask(link, "a", "send the report", voice: true)
        let request = try #require(wire.last("request")?["id"] as? String)
        link.disconnect(message: "lost", reconnecting: true)
        #expect(wire.replies.isEmpty)
        wire.frames.removeAll()
        features(link, Self.pipelining)
        #expect(wire.types == ["request"])
        #expect(wire.last("request")?["id"] as? String == request)
        #expect(wire.last("request")?["reserve"] as? Bool == true)
        #expect(wire.last("request")?["text"] as? String == "send the report")
        link.handle(receipt(request, "unknown"))
        #expect(wire.replies.count == 1)
        #expect(wire.replies.first?.text.hasPrefix(Self.warning) == true)
        #expect(wire.types == ["request"])
    }

    @Test func aPipelinedRequestPastTheResendWindowOnlyAsksAfterAReconnect() throws {
        let (link, wire) = pipelinedLink()
        link.pipelineResendWindow = .zero
        ask(link, "a", "send the report", voice: true)
        let request = try #require(wire.last("request")?["id"] as? String)
        link.disconnect(message: "lost", reconnecting: true)
        wire.frames.removeAll()
        features(link, Self.pipelining)
        #expect(wire.types == ["request.status"])
        #expect(wire.last("request.status")?["request"] as? String == request)
    }

    @Test func afterAReconnectAnAcceptedPipelinedRequestOrOneWithoutTheEchoOnlyAsks() throws {
        let (link, wire) = pipelinedLink()
        ask(link, "a", "send the report", voice: true)
        let first = try #require(wire.last("request")?["id"] as? String)
        link.handle(receipt(first, "accepted", ["run": .string("rr_1")]))
        ask(link, "b", "open Notes", voice: true)
        let second = try #require(wire.last("request")?["id"] as? String)
        link.disconnect(message: "lost", reconnecting: true)
        wire.frames.removeAll()
        open(link, receipts: true)
        #expect(wire.types == ["request.status", "request.status"])
        #expect(Set(wire.frames.compactMap { $0["request"] as? String }) == [first, second])
        link.handle(receipt(second, "unknown"))
        #expect(wire.replies.first?.text.hasPrefix(Self.warning) == true)
    }

    @Test func aStopRightBehindAPipelinedRequestGoesByItsUUIDAndTheTextNeverFollows() throws {
        let (link, wire) = pipelinedLink()
        ask(link, "a", "open Notes", voice: true)
        let request = try #require(wire.last("request")?["id"] as? String)
        link.stopRun("a")
        #expect(wire.types == ["request", "request.stop"])
        #expect(wire.last("request.stop")?["request"] as? String == request)
        link.handle(receipt(request, "accepted", ["run": .string("rr_1")]))
        link.handle(receipt(request, "completed", ["run": .string("rr_1"), "outcome": .string("stopped"), "stop_requested": .bool(true)]))
        #expect(wire.replies.map(\.text) == ["Okay, I stopped."])
        #expect(wire.types.filter { $0 == "request" }.count == 1)

        ask(link, "b", "open Notes", voice: true)
        let refused = try #require(wire.last("request")?["id"] as? String)
        link.stopRun("b")
        link.handle(receipt(refused, "unknown"))
        #expect(wire.replies.last?.text == "Okay, I stopped.")
        #expect(wire.replies.last?.state == "done")
    }
}
