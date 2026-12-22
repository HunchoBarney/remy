import AppKit
import os
import Testing
@testable import Remy

@MainActor
struct ReconnectTests {
    private final class Dials { var count = 0 }

    /// A link whose attempts fail at once, as with no network, and the seconds it means to wait after each.
    private func failing() -> (link: BrainLink, dials: Dials, waits: () -> [Double]) {
        let link = BrainLink(tools: NodeTools(), scheduleReceiptTimer: { _, _ in }, connections: ConnectionLog(write: { _, _ in }))
        let dials = Dials()
        var waits: [Double] = []
        link.dial = {
            dials.count += 1
            throw URLError(.notConnectedToInternet)
        }
        link.onRetry = { waits.append($0.timeIntervalSinceNow.rounded()) }
        return (link, dials, { waits.filter { $0 > 0 } })
    }

    private func until(_ done: () -> Bool) async {
        while !done() { await Task.yield() }
    }

    @Test(.timeLimit(.minutes(1)), arguments: [ReconnectCause.asked, .wake, .network])
    func aLongWaitEndsAtOnceAndTheWaitsStartOver(_ cause: ReconnectCause) async {
        let (link, dials, waits) = failing()
        link.start()
        for tried in 1...6 {
            await until { dials.count == tried && link.retry.waiting }
            if tried < 6 { link.retry.now() }
        }
        #expect(waits() == [1, 2, 4, 8, 16, 30])
        link.reconnect(cause)
        await until { dials.count == 7 && link.retry.waiting }
        #expect(waits().last == 1)
        link.stop()
    }

    /// An attempt begun before the Mac slept, or without a network, can hang for a minute. Pressing Try again twice must not keep restarting a good one.
    @Test(.timeLimit(.minutes(1))) func wakeAndNetworkReplaceAnAttemptUnderWayButTryAgainLeavesAFreshOne() async {
        let link = BrainLink(tools: NodeTools(), scheduleReceiptTimer: { _, _ in }, connections: ConnectionLog(write: { _, _ in }))
        let dials = Dials()
        link.dial = {
            dials.count += 1
            try await Task.sleep(for: .seconds(3600))
        }
        link.start()
        await until { dials.count == 1 }
        link.reconnect(.asked)
        for _ in 0..<50 { await Task.yield() }
        #expect(dials.count == 1)
        link.reconnect(.network)
        await until { dials.count == 2 }
        link.reconnect(.wake)
        await until { dials.count == 3 }
        link.stop()
    }

    @Test func aStoppedOrPausedLinkStaysDown() {
        let link = BrainLink(tools: NodeTools(), scheduleReceiptTimer: { _, _ in }, connections: ConnectionLog(write: { _, _ in }))
        var dialled = false
        link.dial = { dialled = true }
        link.reconnect(.wake)
        #expect(!dialled)
    }

    @Test(.timeLimit(.minutes(1))) func homesTryAgainReachesTheLink() async {
        let (link, dials, _) = failing()
        let home = HomeLink(brain: link)
        link.start()
        await until { link.retry.waiting }
        home.window.onMessage?(["type": "reconnect", "id": "ui-1"])
        await until { dials.count == 2 }
        #expect(link.retry.cut == 1)
        link.stop()
    }

    @Test(.timeLimit(.minutes(1))) func aSocketMustAnswerAPingInTime() async {
        #expect(await BrainLink.answers(within: .seconds(60)) { $0(true) })
        #expect(await !BrainLink.answers(within: .seconds(60)) { $0(false) })
        #expect(await !BrainLink.answers(within: .milliseconds(1)) { _ in })
    }

    @Test func onlyAWakeOrANetworkThatCameBackReconnects() async {
        let center = NotificationCenter()
        var causes: [ReconnectCause] = []
        let watch = ConnectionWatch(center: center) { causes.append($0) }
        watch.start(watchingNetwork: false)
        watch.network(usable: true)
        watch.network(usable: true)
        #expect(causes.isEmpty)
        watch.network(usable: false)
        #expect(causes.isEmpty)
        watch.network(usable: true)
        #expect(causes == [.network])
        center.post(name: NSWorkspace.didWakeNotification, object: nil)
        #expect(causes == [.network, .wake])
    }

    @Test func aMacAboutToSleepSaysSo() {
        let center = NotificationCenter()
        var slept = 0
        let watch = ConnectionWatch(center: center) { _ in }
        watch.onSleep = { slept += 1 }
        watch.start(watchingNetwork: false)
        center.post(name: NSWorkspace.willSleepNotification, object: nil)
        #expect(slept == 1)
    }
}

@MainActor
struct ConnectionLogTests {
    private final class Lines {
        var all: [(event: String, fields: [String: Any])] = []
        var text: [String] {
            all.map { line in ([line.event] + line.fields.filter { $0.key != "ms" }.sorted { $0.key < $1.key }.map { "\($0.key)=\($0.value)" }).joined(separator: " ") }
        }
    }

    private final class Clock { var now = ContinuousClock.now }

    private func log(_ clock: Clock = Clock()) -> (ConnectionLog, Lines) {
        let lines = Lines()
        return (ConnectionLog(write: { lines.all.append(($0, $1)) }, now: { clock.now }), lines)
    }

    private func http(_ status: Int, _ headers: [String: String] = [:]) -> HTTPURLResponse {
        HTTPURLResponse(url: URL(string: "https://brain.example.test/v1/node")!, statusCode: status, httpVersion: nil, headerFields: headers)!
    }

    @Test func namesTheStepAndTheReason() {
        let refused = URLError(.badServerResponse)
        #expect(LinkFailure(step: .signIn, error: VoiceError("fixture")).why == "unavailable")
        #expect(LinkFailure(step: .open, error: URLError(.notConnectedToInternet)).why == "no_network")
        #expect(LinkFailure(step: .open, error: URLError(.timedOut)).why == "timed_out")
        #expect(LinkFailure(step: .open, error: refused, response: http(403)).why == "sign_in_refused")
        #expect(LinkFailure(step: .open, error: refused, response: http(503)).why == "server_error")
        #expect(LinkFailure(step: .open, error: refused, response: http(503, ["x-remy-refused": "sign_in_timeout"])).why == "sign_in_timeout")
        #expect(LinkFailure(step: .live, error: URLError(.cancelled), response: http(101), close: 1001, unanswered: true).why == "no_answer")
        let closed = LinkFailure(step: .live, error: NSError(domain: NSPOSIXErrorDomain, code: 57), response: http(101), close: 4401)
        #expect(closed.why == "closed_by_server")
        #expect(closed.close == 4401)
        #expect(closed.status == nil)
        #expect(LinkFailure.step(connected: false, status: nil) == .open)
        #expect(LinkFailure.step(connected: false, status: 101) == .ready)
        #expect(LinkFailure.step(connected: true, status: 101) == .live)
    }

    @Test func aLongOutageIsWrittenOnceAndItsEndSaysHowManyTriesFailed() {
        let (log, lines) = log()
        for _ in 0..<40 {
            log.began()
            log.failed(LinkFailure(step: .deviceKey, error: URLError(.notConnectedToInternet)))
            log.failed(LinkFailure(step: .open, error: URLError(.notConnectedToInternet)))
        }
        log.connected()
        log.failed(LinkFailure(step: .open, error: URLError(.notConnectedToInternet)))
        #expect(lines.text == [
            "failed code=NSURLErrorDomain -1009 step=device_key why=no_network",
            "failed code=NSURLErrorDomain -1009 step=open why=no_network",
            "connected failures=40",
            "failed code=NSURLErrorDomain -1009 step=open why=no_network",
        ])
    }

    @Test func followsAnAppSignInToItsEnd() {
        let (log, lines) = log()
        func ask(_ id: String, _ app: String) { log.sending(["type": "apps.connect", "id": id, "slug": app]) }
        func hear(_ message: [String: JSONValue]) { log.heard(.object(message)) }
        ask("1", "github")
        hear(["type": .string("apps.connect"), "id": .string("1"), "url": .string("https://example.test/private"), "connection_key": .string("new")])
        func list(_ keys: [String]) {
            hear(["type": .string("apps"), "apps": .array([.object(["slug": .string("github"), "status": .string("connected"),
                "accounts": .array(keys.map { .object(["key": .string($0), "account": .string("person@example.test"), "status": .string("connected")]) })])])])
        }
        list(["old"])
        hear(["type": .string("apps"), "apps": .array([.object(["slug": .string("github"), "status": .string("connected")])])])
        #expect(!lines.text.contains("app app=github step=connected"))
        list(["old", "new"])
        list(["old", "new"])
        ask("2", "notion")
        hear(["type": .string("error"), "id": .string("2"), "error": .string("private text"), "code": .string("app_service_refused_remy")])
        ask("3", "slack")
        hear(["type": .string("apps.connect"), "id": .string("3"), "error": .string("no_managed_auth")])
        ask("4", "linear")
        log.failed(LinkFailure(step: .live, unanswered: true))
        ask("5", "gmail")
        log.notSent(["id": "5"])
        #expect(lines.text.filter { !$0.contains("step=asked") } == [
            "app app=github step=page_ready", "app app=github step=connected",
            "app app=notion step=page_failed why=app_service_refused_remy",
            "app app=slack step=page_failed why=no_managed_auth",
            "failed step=live why=no_answer", "app app=linear step=page_failed why=connection_lost",
            "app app=gmail step=page_failed why=not_sent",
        ])
        #expect(!lines.text.joined().contains("private") && !lines.text.joined().contains("example.test"))
    }

    @Test func aSignInNobodyWaitsForAnyMoreIsClosed() {
        let clock = Clock()
        let (log, lines) = log(clock)
        log.sending(["type": "apps.connect", "id": "1", "slug": "gmail"])
        log.sending(["type": "apps.connect", "id": "2", "slug": "slack"])
        log.heard(.object(["type": .string("apps.connect"), "id": .string("2"), "url": .string("https://example.test")]))
        clock.now += .seconds(91)
        log.failed(LinkFailure(step: .live, unanswered: true))
        log.heard(.object(["type": .string("apps.connect"), "id": .string("1"), "url": .string("https://example.test")]))
        clock.now += .seconds(15 * 60)
        log.heard(.object(["type": .string("ready")]))
        log.heard(.object(["type": .string("apps"), "apps": .array([.object(["slug": .string("slack"), "status": .string("connected")])])]))
        #expect(lines.text.suffix(3) == ["app app=gmail step=page_failed why=timed_out", "failed step=live why=no_answer", "app app=slack step=not_finished"])
    }

    /// Whatever an error, a server or a message carries, only fixed words and numbers are written.
    @Test func neverHoldsATokenAnAddressOrText() {
        let secret = "jv1_SECRET person@example.test https://brain.example.test/?k=1"
        let (log, lines) = log()
        log.failed(LinkFailure(step: .open, error: NSError(domain: NSURLErrorDomain, code: -1003, userInfo: [NSLocalizedDescriptionKey: secret, NSURLErrorFailingURLStringErrorKey: secret])))
        log.failed(LinkFailure(step: .signIn, error: NSError(domain: secret, code: 7, userInfo: [NSLocalizedDescriptionKey: secret])))
        log.failed(LinkFailure(step: .open, response: http(503, ["x-remy-refused": secret])))
        log.sending(["type": "apps.connect", "id": "1", "slug": secret])
        log.sending(["type": "apps.connect", "id": "2", "slug": "gmail"])
        log.heard(.object(["type": .string("error"), "id": .string("2"), "error": .string(secret), "code": .string(secret)]))
        #expect(lines.all.count == 5)
        #expect(LinkFailure(step: .open, response: http(503, ["x-remy-refused": "fixture_private_token_123"])).why == "other")
        log.sending(["type": "apps.connect", "id": "3", "slug": "notion"])
        log.heard(.object(["type": .string("apps.connect"), "id": .string("3"), "error": .string("fictional_account_23")]))
        #expect(lines.text.last == "app app=notion step=page_failed why=other")
        for word in ["SECRET", "person", "example", "https"] { #expect(!lines.text.joined().contains(word)) }
    }

    @Test func hasItsOwnFile() {
        let own = FileManager.default.temporaryDirectory.appending(path: "remy-log-\(UUID().uuidString)")
        #expect(RequestLog(directory: own, name: "connections").file == own.appending(path: "connections.jsonl"))
        #expect(RequestLog(directory: own).file == own.appending(path: "requests.jsonl"))
    }
}
