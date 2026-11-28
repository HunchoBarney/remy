import Foundation
import os
import Testing
@testable import Remy

private actor FakeLG: TVWebSocketLink {
    private var replies: [String]
    private(set) var sent: [[String: JSONValue]] = []

    init(_ replies: [String]) { self.replies = replies }

    func send(_ frame: String) throws {
        sent.append(try JSONDecoder().decode([String: JSONValue].self, from: Data(frame.utf8)))
    }

    func receive(until deadline: ContinuousClock.Instant) throws -> Data {
        guard !replies.isEmpty else { throw LGWebOSError.timedOut }
        return Data(replies.removeFirst().utf8)
    }
}

@MainActor
struct LGWebOSTests {
    private let hello = #"{"type":"hello","payload":{"deviceOS":"webOS","deviceType":"tv"}}"#
    private let systemInfo = #"{"id":"get_sys_info","type":"response","payload":{"returnValue":true}}"#
    private let prompt = #"{"type":"response","id":"register_0","payload":{"pairingType":"PROMPT","returnValue":true}}"#
    private let accepted = #"{"type":"registered","id":"register_0","payload":{"client-key":"synthetic-lg-key"}}"#

    @Test func firstPairingRequiresThePromptAndDoesNotSendAnOldKey() async throws {
        let link = FakeLG([hello, systemInfo, prompt, prompt, accepted])
        let prompts = OSAllocatedUnfairLock(initialState: 0)
        let result = try await LGWebOSProtocol(link: link).register(key: nil) { prompts.withLock { $0 += 1 } }
        #expect(result == "synthetic-lg-key")
        #expect(prompts.withLock { $0 } == 1)
        let sent = await link.sent
        #expect(sent.compactMap { $0["type"]?.string } == ["hello", "request", "register"])
        #expect(sent[1]["uri"]?.string == "ssap://system/getSystemInfo")
        let frame = try #require(sent.last)
        #expect(frame["type"]?.string == "register")
        #expect(frame["payload"]?["client-key"] == nil)
        #expect(frame["payload"]?["forcePairing"]?.bool == true)
        #expect(frame["payload"]?["manifest"]?["signed"] == nil)
        #expect(frame["payload"]?["manifest"]?["signatures"] == nil)
        let skippedPrompt = FakeLG([hello, systemInfo, accepted])
        await #expect(throws: LGWebOSError.invalidReply) {
            try await LGWebOSProtocol(link: skippedPrompt).register(key: nil)
        }
    }

    @Test func reconnectCannotSilentlyRepairOrReplaceTheKey() async throws {
        let link = FakeLG([hello, systemInfo, accepted])
        #expect(try await LGWebOSProtocol(link: link).register(key: "synthetic-lg-key") == "synthetic-lg-key")
        let frame = try #require(await link.sent.last)
        #expect(frame["payload"]?["client-key"]?.string == "synthetic-lg-key")
        #expect(frame["payload"]?["forcePairing"]?.bool == false)
        let stale = FakeLG([hello, systemInfo, prompt])
        await #expect(throws: LGWebOSError.notPaired) { try await LGWebOSProtocol(link: stale).register(key: "stale") }
        let different = FakeLG([hello, systemInfo, accepted])
        await #expect(throws: LGWebOSError.notPaired) { try await LGWebOSProtocol(link: different).register(key: "different") }
    }

    @Test func helloIdentifiesWebOSWithoutStartingPairing() async throws {
        let tv = FakeLG([hello])
        try await LGWebOSProtocol(link: tv).identify()
        #expect(await tv.sent.compactMap { $0["type"]?.string } == ["hello"])

        let other = FakeLG([#"{"type":"hello","payload":{"deviceOS":"other","deviceType":"tv"}}"#])
        await #expect(throws: LGWebOSError.invalidReply) { try await LGWebOSProtocol(link: other).register(key: "synthetic-lg-key") }
        #expect(await other.sent.compactMap { $0["type"]?.string } == ["hello"])
    }

    @Test func aTVThatDoesNotExposeSystemInfoCanStillRegister() async throws {
        let link = FakeLG([hello, #"{"id":"get_sys_info","type":"error"}"#, prompt, accepted])
        #expect(try await LGWebOSProtocol(link: link).register(key: nil) == "synthetic-lg-key")
    }

    @Test func onlyTheCorrespondingResponseCompletesARequest() async throws {
        let link = FakeLG([
            #"{"id":"unrelated","type":"response","payload":{"returnValue":true,"volume":99}}"#,
            #"{"id":"remy_1","type":"response","payload":{"returnValue":true,"volume":12}}"#,
            #"{"id":"remy_2","type":"response","payload":{"returnValue":false}}"#,
        ])
        var session = LGWebOSProtocol(link: link)
        let volume = try await session.request("audio/getVolume")
        #expect(volume["volume"]?.integer == 12)
        do {
            _ = try await session.request("audio/setVolume", payload: ["volume": .number(20)])
            Issue.record("The TV rejected setVolume")
        } catch {
            #expect((error as? LGWebOSError) == .rejected)
        }
        let sent = await link.sent
        #expect(sent[0]["uri"]?.string == "ssap://audio/getVolume")
        #expect(sent[1]["uri"]?.string == "ssap://audio/setVolume")
        #expect(sent[1]["payload"]?["volume"]?.integer == 20)
    }

    @Test func homeUsesThePointerButSelectAndSubmitAskBeforeSending() async throws {
        let url = "wss://192.168.1.63:3001/resources/session"
        let link = FakeLG([#"{"id":"remy_1","type":"response","payload":{"returnValue":true,"socketPath":"\#(url)"}}"#])
        var session = LGWebOSProtocol(link: link)
        let selected = try await LGWebOS.command("tv_key", ["key": .string("select")], tv: &session,
                                                active: {}, confirm: { question, step in
            #expect(step == "key|enter")
            return NodeResult(ok: false, consent: question)
        }, pointer: { _, _ in Issue.record("Sent an unapproved Select") })
        #expect(selected.consent != nil)
        let submit = try await LGWebOS.command("tv_type", ["text": .string("text"), "submit": .bool(true)], tv: &session,
                                              active: {}, confirm: { question, _ in NodeResult(ok: false, consent: question) },
                                              pointer: { _, _ in Issue.record("Unapproved submit") })
        #expect(submit.consent != nil)
        #expect(await link.sent.isEmpty)
        let home = try await LGWebOS.command("tv_key", ["key": .string("home")], tv: &session, active: {},
                                           confirm: { _, _ in nil }, pointer: { path, buttons in
            #expect(path == url)
            #expect(buttons == ["HOME"])
        })
        #expect(home.ok)
    }

    @Test func discoveryAndPointerDoNotUseAddressesSuppliedOutsideTheirScope() {
        let host = "192.168.1.63"
        let service = LGWebOS.service
        let reply = "HTTP/1.1 200 OK\r\nST: \(service)\r\nLOCATION: http://\(host):1900/\r\n\r\n"
        #expect(TVSSDP.host(fromReply: reply, service: service) == host)
        #expect(TVSSDP.host(fromReply: reply.replacingOccurrences(of: host, with: "8.8.8.8"), service: service) == nil)
        #expect(TVSSDP.host(fromReply: "HTTP/1.1 200 OK\r\nLOCATION: http://\(host)/\(service)\r\n", service: service) == nil)
        #expect(LGWebOS.pointerResource("wss://\(host):3001/resources/example", host: host) == "/resources/example")
        #expect(LGWebOS.pointerResource("ws://\(host):3000/resources/example", host: host) == nil)
        #expect(LGWebOS.pointerResource("wss://192.168.1.64:3001/resources/example", host: host) == nil)
    }

    @Test func theLGStoreIsNotLaunchedWithoutConsent() async throws {
        let link = FakeLG([
            #"{"id":"remy_1","type":"response","payload":{"returnValue":true,"apps":[{"id":"com.webos.app.discovery","title":"LG Content Store"}]}}"#,
            #"{"id":"remy_2","type":"response","payload":{"returnValue":true}}"#,
        ])
        var session = LGWebOSProtocol(link: link)
        let result = try await LGWebOS.command("tv_open", ["app": .string("LG Content Store")], tv: &session,
                                              active: {}, confirm: { question, step in
            #expect(step == "open|com.webos.app.discovery")
            return NodeResult(ok: false, consent: question)
        }, pointer: { _, _ in Issue.record("Opening the store went to the pointer") })
        #expect(result.consent != nil)
        #expect(await link.sent.compactMap { $0["uri"]?.string } == ["ssap://com.webos.applicationManager/listApps"])
    }

    @Test func playbackUsesExplicitPlayAndPauseInsteadOfAnUnsupportedToggle() async throws {
        let link = FakeLG([
            #"{"id":"remy_1","type":"response","payload":{"returnValue":true}}"#,
            #"{"id":"remy_2","type":"response","payload":{"returnValue":true}}"#,
        ])
        var session = LGWebOSProtocol(link: link)
        for key in ["play_pause", "play", "pause"] {
            let result = try await LGWebOS.command("tv_key", ["key": .string(key)], tv: &session,
                                                  active: {}, confirm: { _, _ in nil },
                                                  pointer: { _, _ in Issue.record("Playback went to the pointer") })
            #expect(result.ok == (key != "play_pause"))
        }
        #expect(await link.sent.compactMap { $0["uri"]?.string } == ["ssap://media.controls/play", "ssap://media.controls/pause"])
    }

    @Test func statusFallsBackOnlyWhenTheTVRejectsThePowerStateRequest() async throws {
        let rejected = FakeLG([
            #"{"id":"remy_1","type":"error"}"#,
            #"{"id":"remy_2","type":"response","payload":{"appId":"netflix","returnValue":true}}"#,
        ])
        var working = LGWebOSProtocol(link: rejected)
        let status = try await LGWebOS.command("tv_status", [:], tv: &working, active: {}, confirm: { _, _ in nil }, pointer: { _, _ in })
        #expect(status.ok)
        #expect(await rejected.sent.count == 2)

        let timedOut = FakeLG([])
        var offline = LGWebOSProtocol(link: timedOut)
        do {
            _ = try await LGWebOS.command("tv_status", [:], tv: &offline, active: {}, confirm: { _, _ in nil }, pointer: { _, _ in })
            Issue.record("A timed-out connection returned a status")
        } catch {
            #expect((error as? LGWebOSError) == .timedOut)
        }
        #expect(await timedOut.sent.count == 1)
    }
}
