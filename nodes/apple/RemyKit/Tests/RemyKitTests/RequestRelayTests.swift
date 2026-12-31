import Foundation
import Testing
@testable import RemyKit

@MainActor
struct RequestRelayTests {
    final class Wire {
        var frames: [[String: Any]] = []
        var settled: [(id: String, text: String, done: Bool)] = []
        var online = true
        var types: [String] { frames.compactMap { $0["type"] as? String } }
        func last(_ type: String) -> [String: Any]? { frames.last { $0["type"] as? String == type } }
    }

    static let warning = "Remy lost its connection before it could confirm the result"

    func relay(receipts: Bool, connect: Bool = true, now: @escaping () -> ContinuousClock.Instant = { .now }) -> (RequestRelay, Wire) {
        let wire = Wire()
        let relay = RequestRelay(now: now, send: { frame in
            guard wire.online else { return false }
            wire.frames.append(frame)
            return true
        })
        relay.onSettle = { wire.settled.append(($0, $1, $2)) }
        if connect { open(relay, receipts: receipts) }
        return (relay, wire)
    }

    func open(_ relay: RequestRelay, receipts: Bool, resume: Bool = false) {
        _ = relay.handle(.object(["type": .string("ready")]))
        features(relay, receipts: receipts, resume: resume)
    }

    func features(_ relay: RequestRelay, receipts: Bool, resume: Bool) {
        let types: [JSONValue] = (receipts ? [.string(RequestRelay.capability)] : []) + (resume ? [.string("request.resume.v1")] : [])
        _ = relay.handle(.object(["type": .string("features"), "types": .array(types)]))
    }

    func reply(_ id: String, resumed: Bool = false) -> JSONValue {
        .object(["type": .string("reply"), "id": .string(id), "text": .string("The fixture finished."), "resumed": .bool(resumed)])
    }

    func receipt(_ request: String, _ state: String, _ extra: [String: JSONValue] = [:]) -> JSONValue {
        .object(["type": .string("request.receipt"), "request": .string(request), "state": .string(state)].merging(extra) { $1 })
    }

    func ask(_ relay: RequestRelay, _ id: String = "a", _ text: String = "send the report") {
        relay.submit(id, ["type": "request", "id": id, "text": text])
    }

    @Test func withoutTheEchoARequestGoesOutAsToday() {
        let (relay, wire) = relay(receipts: false)
        ask(relay)
        #expect(wire.types == ["request"])
        #expect(wire.last("request")?["id"] as? String == "a")
    }

    @Test func reconnectAsksOnlyForTheUnansweredPlainRequest() {
        let (relay, wire) = relay(receipts: false)
        ask(relay, "older")
        #expect(relay.handle(reply("older")) != nil)
        ask(relay, "missed")
        relay.disconnected()
        relay.disconnected()
        #expect(wire.settled.map(\.id) == ["missed"])
        #expect(wire.settled.map(\.text) == [RequestRelay.disconnected])
        ask(relay, "offline")
        open(relay, receipts: false, resume: true)
        features(relay, receipts: false, resume: true)

        #expect(wire.types == ["request", "request", "request", "request.resume"])
        #expect(wire.last("request.resume")?["id"] as? String == "missed")
        #expect(wire.last("request")?["id"] as? String == "offline")
        #expect(relay.handle(reply("older", resumed: true)) == nil)
        #expect(relay.handle(reply("missed", resumed: true))?["text"]?.string == "The fixture finished.")
        #expect(relay.handle(reply("missed", resumed: true)) == nil)
        #expect(relay.handle(reply("offline")) != nil)

        wire.frames.removeAll()
        relay.disconnected()
        open(relay, receipts: false, resume: true)
        #expect(wire.frames.isEmpty)
    }

    @Test func anUnansweredFreshProbeRetriesWithoutBlastingTheBacklog() {
        let (relay, wire) = relay(receipts: false)
        for index in 0..<48 { ask(relay, "old-\(index)") }
        relay.disconnected()
        wire.frames.removeAll()
        open(relay, receipts: false, resume: true)
        #expect(wire.types == ["request.resume"])

        ask(relay, "fresh")
        relay.disconnected()
        wire.frames.removeAll()
        open(relay, receipts: false, resume: true)
        #expect(wire.types == ["request.resume"])
        #expect(wire.last("request.resume")?["id"] as? String == "fresh")

        relay.probeMissed()
        #expect(wire.types == ["request.resume", "request.resume"])
        #expect(wire.frames.compactMap { $0["id"] as? String } == ["fresh", "fresh"])
        #expect(relay.handle(reply("fresh", resumed: true))?["text"]?.string == "The fixture finished.")
        #expect(relay.handle(reply("fresh", resumed: true)) == nil)
        relay.reset()
    }

    @Test func aMissCanStillBeProbedAfterTenMinutesButNotAfterBothWindows() {
        var time = ContinuousClock.now
        let (relay, wire) = relay(receipts: false, now: { time })
        ask(relay)
        relay.disconnected()

        time = time.advanced(by: .seconds(601))
        open(relay, receipts: false, resume: true)
        #expect(wire.types == ["request", "request.resume"])

        relay.disconnected()
        time = time.advanced(by: .seconds(599))
        wire.frames.removeAll()
        open(relay, receipts: false, resume: true)
        #expect(wire.frames.isEmpty)
        #expect(relay.handle(reply("a", resumed: true)) == nil)
    }

    @Test func runningWaitsForLiveDeliveryAndUnknownIsNotQueriedAgain() throws {
        let (relay, wire) = relay(receipts: false)
        ask(relay, "first")
        ask(relay, "second")
        relay.disconnected()
        open(relay, receipts: false, resume: true)
        let unknown = try #require(wire.last("request.resume")?["id"] as? String)
        let running = unknown == "first" ? "second" : "first"
        _ = relay.handle(.object(["type": .string("request.resumed"), "id": .string(unknown), "state": .string("unknown")]))
        relay.probeMissed()
        #expect(wire.last("request.resume")?["id"] as? String == running)
        _ = relay.handle(.object(["type": .string("request.resumed"), "id": .string(running), "state": .string("running")]))
        wire.frames.removeAll()
        relay.probeMissed()
        #expect(wire.frames.isEmpty)

        relay.disconnected()
        open(relay, receipts: false, resume: true)
        #expect(wire.types == ["request.resume"])
        #expect(wire.last("request.resume")?["id"] as? String == running)
        #expect(relay.handle(reply(running))?["text"]?.string == "The fixture finished.")
        #expect(relay.handle(reply(running, resumed: true)) == nil)
    }

    @Test func theReceiptStatusGoesOutBeforeALegacyProbeOnAMixedReconnect() throws {
        let (relay, wire) = relay(receipts: false)
        ask(relay, "legacy")
        relay.disconnected()
        open(relay, receipts: true)
        ask(relay, "receipt")
        let request = try #require(wire.last("request.reserve")?["request"] as? String)
        _ = relay.handle(receipt(request, "reserved"))
        _ = relay.handle(receipt(request, "accepted", ["run": .string("rr_1")]))
        relay.disconnected()
        wire.frames.removeAll()

        open(relay, receipts: true, resume: true)
        #expect(wire.types == ["request.status", "request.resume"])
        #expect(wire.last("request.status")?["request"] as? String == request)
        #expect(wire.last("request.resume")?["id"] as? String == "legacy")
        relay.reset()
    }

    @Test func aLiveReplyThatBeatsTheResumeTakesPrecedence() {
        let (relay, wire) = relay(receipts: false)
        ask(relay)
        relay.disconnected()
        open(relay, receipts: false, resume: true)
        #expect(wire.types == ["request", "request.resume"])
        #expect(relay.handle(reply("a")) != nil)
        #expect(relay.handle(reply("a", resumed: true)) == nil)
    }

    @Test func unsupportedReconnectKeepsTheWarningAndSignOutClearsTheMissedId() {
        let (relay, wire) = relay(receipts: false)
        ask(relay)
        relay.disconnected()
        open(relay, receipts: false)
        #expect(wire.types == ["request"])
        #expect(wire.settled.map(\.text) == [RequestRelay.disconnected])

        relay.reset()
        open(relay, receipts: false, resume: true)
        #expect(wire.types == ["request"])
        #expect(relay.handle(reply("a", resumed: true)) == nil)
    }

    @Test func aRequestMadeOfflineWaitsForTheConnection() {
        let (relay, wire) = relay(receipts: false, connect: false)
        ask(relay)
        #expect(wire.frames.isEmpty)
        open(relay, receipts: false)
        #expect(wire.types == ["request"])
        #expect(wire.settled.isEmpty)
    }

    @Test func aRequestThatNeverReachedTheLinkSettlesAsNotSent() async throws {
        let (relay, wire) = relay(receipts: false, connect: false)
        relay.holdFor = .milliseconds(20)
        ask(relay)
        try await Task.sleep(for: .milliseconds(300))
        #expect(wire.frames.isEmpty)
        #expect(wire.settled.map(\.text) == [RequestRelay.notSent])
    }

    @Test func aReceiptRequestIsReservedBeforeItsTextGoesOut() throws {
        let (relay, wire) = relay(receipts: true)
        ask(relay)
        let request = try #require(wire.last("request.reserve")?["request"] as? String)
        #expect(wire.types == ["request.reserve"])
        #expect(relay.handle(receipt(request, "reserved")) == nil)
        #expect(wire.last("request")?["id"] as? String == request)
        _ = relay.handle(receipt(request, "reserved"))
        #expect(wire.types.filter { $0 == "request" }.count == 1)
        _ = relay.handle(receipt(request, "accepted", ["run": .string("rr_1")]))
        let status = relay.handle(.object(["type": .string("status"), "id": .string("rr_1")]))
        #expect(status?["id"]?.string == "a")
        let reply = relay.handle(.object(["type": .string("reply"), "id": .string("rr_1"), "text": .string("Sent."), "state": .string("done")]))
        #expect(reply?["id"]?.string == "a")
        #expect(wire.last("request.result_ack")?["run"] as? String == "rr_1")
    }

    @Test func activityForThisPhonesRunNamesItsRequest() throws {
        let (relay, wire) = relay(receipts: true)
        ask(relay)
        let request = try #require(wire.last("request.reserve")?["request"] as? String)
        _ = relay.handle(receipt(request, "reserved"))
        _ = relay.handle(receipt(request, "accepted", ["run": .string("rr_1")]))
        let activity = relay.handle(.object(["type": .string("activity"), "item": .object(["id": .string("remote:rr_1"), "stop": .string("rr_1")])]))
        #expect(activity?["item"]?["stop"]?.string == "a")
    }

    @Test func aHeldApprovalCanStillBeStoppedAfterAReconnect() throws {
        let (relay, wire) = relay(receipts: true)
        ask(relay)
        let request = try #require(wire.last("request.reserve")?["request"] as? String)
        _ = relay.handle(receipt(request, "reserved"))
        _ = relay.handle(receipt(request, "accepted", ["run": .string("rr_1")]))
        _ = relay.handle(.object(["type": .string("reply"), "id": .string("rr_1"), "text": .string("Send it?"), "state": .string("confirm")]))
        relay.disconnected()
        wire.frames.removeAll()
        open(relay, receipts: true)
        #expect(!wire.types.contains("request.status"))
        #expect(relay.stoppable == ["a"])
        #expect(relay.stop("a"))
        #expect(wire.last("request.stop")?["request"] as? String == request)
    }

    @Test func aReplyByTheClientUUIDReachesTheRequest() throws {
        let (relay, wire) = relay(receipts: true)
        ask(relay)
        let request = try #require(wire.last("request.reserve")?["request"] as? String)
        let reply = relay.handle(.object(["type": .string("reply"), "id": .string(request), "text": .string("Slow down."), "state": .string("error")]))
        #expect(reply?["id"]?.string == "a")
    }

    @Test func aReplyForARunNobodyHereKnowsIsDropped() {
        let (relay, _) = relay(receipts: true)
        #expect(relay.handle(.object(["type": .string("reply"), "id": .string("rr_x"), "state": .string("done")])) == nil)
    }

    func dropped(accepted: Bool) throws -> (RequestRelay, Wire, String) {
        let (relay, wire) = relay(receipts: true)
        ask(relay)
        let request = try #require(wire.last("request.reserve")?["request"] as? String)
        _ = relay.handle(receipt(request, "reserved"))
        if accepted { _ = relay.handle(receipt(request, "accepted", ["run": .string("rr_1")])) }
        relay.disconnected()
        #expect(wire.settled.isEmpty)
        wire.frames.removeAll()
        return (relay, wire, request)
    }

    @Test func afterAReconnectOnlyUnsentGoesOutAgain() throws {
        let (relay, wire, request) = try dropped(accepted: false)
        open(relay, receipts: true, resume: true)
        #expect(wire.types == ["request.status"])
        _ = relay.handle(receipt(request, "unsent"))
        _ = relay.handle(receipt(request, "reserved"))
        #expect(wire.last("request")?["id"] as? String == request)
        #expect(wire.last("request")?["text"] as? String == "send the report")
    }

    @Test func unknownKeepsTheWarningAndNeverResends() throws {
        let (relay, wire, request) = try dropped(accepted: true)
        open(relay, receipts: true)
        _ = relay.handle(receipt(request, "unknown", ["run": .string("rr_1")]))
        #expect(!wire.types.contains("request") && !wire.types.contains("request.result_ack"))
        #expect(wire.settled.first?.text.hasPrefix(Self.warning) == true)
    }

    @Test func completedSaysHowItEnded() throws {
        let (relay, wire, request) = try dropped(accepted: true)
        open(relay, receipts: true)
        _ = relay.handle(receipt(request, "completed", ["run": .string("rr_1"), "outcome": .string("done")]))
        #expect(wire.settled.first?.done == true)
        #expect(wire.settled.first?.text.contains("reply was lost") == true)
        #expect(wire.last("request.result_ack")?["run"] as? String == "rr_1")
    }

    @Test func aConnectionWithoutTheEchoKeepsTheWarning() throws {
        let (relay, wire, _) = try dropped(accepted: true)
        open(relay, receipts: false)
        #expect(!wire.types.contains("request.status"))
        #expect(wire.settled.first?.text.hasPrefix(Self.warning) == true)
    }

    @Test func aStopWhileOfflineGoesOutOnTheNextConnection() throws {
        let (relay, wire, request) = try dropped(accepted: true)
        #expect(relay.stop("a"))
        #expect(wire.frames.isEmpty)
        open(relay, receipts: true)
        #expect(wire.types == ["request.stop"])
        _ = relay.handle(receipt(request, "unknown", ["run": .string("rr_1"), "stop_requested": .bool(true)]))
        #expect(wire.settled.first?.text.contains("a step may already have gone out") == true)
    }

    @Test func aStopBeforeTheTextNeverLetsItFollow() throws {
        let (relay, wire) = relay(receipts: true)
        ask(relay)
        let request = try #require(wire.last("request.reserve")?["request"] as? String)
        #expect(relay.stop("a"))
        _ = relay.handle(receipt(request, "reserved"))
        #expect(!wire.types.contains("request"))
        _ = relay.handle(receipt(request, "completed", ["outcome": .string("stopped")]))
        #expect(wire.settled.map(\.text) == ["Okay, I stopped."])
    }

    @Test func aLiveConnectionThatNeverAnswersAsksForTheStatus() async throws {
        let (relay, wire) = relay(receipts: true)
        relay.receiptFor = .milliseconds(20)
        ask(relay)
        let request = try #require(wire.last("request.reserve")?["request"] as? String)
        try await Task.sleep(for: .milliseconds(300))
        #expect(wire.last("request.status")?["request"] as? String == request)
        _ = relay.handle(receipt(request, "unknown"))
        #expect(wire.settled.first?.text.contains("wasn’t sent") == true)
    }

    @Test func aRequestStillRunningAfterAReconnectKeepsItsReply() async throws {
        let (relay, wire) = relay(receipts: true)
        relay.reconcileFor = .milliseconds(20)
        ask(relay)
        let request = try #require(wire.last("request.reserve")?["request"] as? String)
        _ = relay.handle(receipt(request, "reserved"))
        _ = relay.handle(receipt(request, "accepted", ["run": .string("rr_1")]))
        relay.disconnected()
        open(relay, receipts: true)
        _ = relay.handle(receipt(request, "accepted", ["run": .string("rr_1")]))
        try await Task.sleep(for: .milliseconds(300))
        #expect(wire.settled.isEmpty)
        #expect(relay.handle(.object(["type": .string("reply"), "id": .string("rr_1"), "state": .string("done")]))?["id"]?.string == "a")
    }

    @Test func signingOutDropsEverythingQuietly() {
        let (relay, wire) = relay(receipts: true)
        ask(relay)
        relay.reset()
        relay.disconnected()
        #expect(wire.settled.isEmpty)
    }
}
