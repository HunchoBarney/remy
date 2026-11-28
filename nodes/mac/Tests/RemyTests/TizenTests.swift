import Foundation
import Testing
@testable import Remy

private actor FakeTizen: TVWebSocketLink {
    private var events: [String]
    private(set) var sent: [[String: JSONValue]] = []

    init(_ events: [String]) { self.events = events }

    func send(_ frame: String) throws {
        sent.append(try JSONDecoder().decode([String: JSONValue].self, from: Data(frame.utf8)))
    }

    func receive(until deadline: ContinuousClock.Instant) throws -> Data {
        guard !events.isEmpty else { throw TVWebSocketError.timedOut }
        return Data(events.removeFirst().utf8)
    }
}

@MainActor
struct TizenTests {
    private static let connected = #"{"event":"ms.channel.connect","data":{"id":"fixture"}}"#
    private static let issued = #"{"event":"ms.channel.connect","data":{"id":"fixture","token":"00000000"}}"#
    private static let unauthorized = #"{"event":"ms.channel.unauthorized"}"#

    @Test func pairNeedsAConnectWithATokenAndNoOtherEventEnablesWrites() async throws {
        let link = FakeTizen([
            Self.unauthorized, #"{"event":"ms.channel.clientConnect","data":{"token":"not-the-token"}}"#,
            Self.issued,
        ])
        var remote = TizenRemote(link: link)
        do {
            try await remote.key("KEY_HOME")
            Issue.record("A key was sent before the remote channel was authorized")
        } catch {
            #expect((error as? TizenError) == .notPaired)
        }
        let key = try await remote.authorize(token: nil)
        #expect(key == "00000000")
        #expect(await link.sent.isEmpty)
        try await remote.key("KEY_HOME")
        let sent = try #require(await link.sent.first)
        #expect(sent["method"]?.string == "ms.remote.control")
        #expect(sent["params"]?["Cmd"]?.string == "Click")
        #expect(sent["params"]?["DataOfCmd"]?.string == "KEY_HOME")
        #expect(sent["params"]?["Option"]?.string == "false")
        #expect(sent["params"]?["TypeOfRemote"]?.string == "SendRemoteKey")
        var missing = TizenRemote(link: FakeTizen([Self.connected]))
        do {
            _ = try await missing.authorize(token: nil)
            Issue.record("New setup accepted an acknowledgment without a token")
        } catch {
            #expect((error as? TizenError) == .invalidReply)
        }
    }

    @Test func reconnectKeepsTheOriginalTokenAndRejectsAnUnauthorizedAttempt() async throws {
        #expect(try TizenRemote.query(token: nil) == "name=UmVteQ==")
        #expect(try TizenRemote.query(token: "00000000") == "name=UmVteQ==&token=00000000")
        #expect(throws: TizenError.invalidReply) { try TizenRemote.query(token: "0&name=injected") }
        var valid = TizenRemote(link: FakeTizen([Self.connected]))
        let accepted = try await valid.authorize(token: "00000000")
        #expect(accepted == "00000000")
        var expired = TizenRemote(link: FakeTizen([Self.unauthorized, Self.issued]))
        do {
            _ = try await expired.authorize(token: "00000000")
            Issue.record("A rejected saved token became a new pairing")
        } catch {
            #expect((error as? TizenError) == .rejected)
        }
    }

    @Test func nestedPairingTokenMustBelongToThisClient() async throws {
        let withID = #"{"event":"ms.channel.connect","data":{"id":"current","clients":[{"id":"other","attributes":{"name":"UmVteQ==","token":"11111111"}},{"id":"current","attributes":{"name":"UmVteQ==","token":"22222222"}}]}}"#
        var matched = TizenRemote(link: FakeTizen([withID]))
        #expect(try await matched.authorize(token: nil) == "22222222")
        let withoutID = #"{"event":"ms.channel.connect","data":{"clients":[{"attributes":{"name":"UmVteQ==","token":"33333333"}}]}}"#
        var unknown = TizenRemote(link: FakeTizen([withoutID]))
        await #expect(throws: TizenError.invalidReply) { try await unknown.authorize(token: nil) }
    }

    @Test func aReportedKeyboardIsRequiredAndSubmitWaitsForApproval() async throws {
        let link = FakeTizen([Self.connected, #"{"event":"ms.remote.imeStart"}"#])
        var remote = TizenRemote(link: link)
        _ = try await remote.authorize(token: "00000000")
        let args: [String: JSONValue] = ["text": .string("café"), "submit": .bool(true)]
        let pending = try await SamsungTV.command("tv_type", args, tv: &remote, active: {}) { question, step in
            #expect(step.hasPrefix("submit|"))
            return NodeResult(ok: false, consent: question)
        }
        #expect(pending.consent != nil)
        #expect(await link.sent.isEmpty)
        let submitted = try await SamsungTV.command("tv_type", args, tv: &remote, active: {}) { _, _ in nil }
        #expect(submitted.text?.contains("can’t confirm") == true)
        let sent = await link.sent
        try #require(sent.count == 3)
        #expect(sent[0]["method"]?.string == "ms.channel.emit")
        #expect(sent[0]["params"]?["event"]?.string == "custom.remote.textReceived")
        #expect(sent[0]["params"]?["to"]?.string == "broadcast")
        #expect(sent[0]["params"]?["data"] == nil)
        #expect(sent[1]["params"]?["Cmd"]?.string == "Y2Fmw6k=")
        #expect(sent[1]["params"]?["DataOfCmd"]?.string == "base64")
        #expect(sent[1]["params"]?["TypeOfRemote"]?.string == "SendInputString")
        #expect(sent[2]["params"]?["TypeOfRemote"]?.string == "SendInputEnd")
        var noField = TizenRemote(link: FakeTizen([#"{"event":"ms.remote.imeStart"}"#, Self.connected]))
        _ = try await noField.authorize(token: "00000000")
        do {
            try await noField.prepareText()
            Issue.record("Text was accepted on the strength of a pre-authorization event")
        } catch {
            #expect((error as? TizenError) == .noKeyboard)
        }
    }

    @Test func typingWithoutSubmitKeepsTheKeyboardOpen() async throws {
        let link = FakeTizen([Self.connected, #"{"event":"ms.remote.imeStart"}"#])
        var remote = TizenRemote(link: link)
        _ = try await remote.authorize(token: "00000000")
        _ = try await SamsungTV.command("tv_type", ["text": .string("hello")], tv: &remote, active: {}) { _, _ in
            Issue.record("Typing without submit asked for approval")
            return .failed("Unexpected approval")
        }
        let sent = await link.sent
        try #require(sent.count == 2)
        #expect(sent[0]["params"]?["event"]?.string == "custom.remote.textReceived")
        #expect(sent[1]["params"]?["TypeOfRemote"]?.string == "SendInputString")
    }

    @Test func selectRequiresApprovalAndAppLaunchDoesNotClaimSuccess() async throws {
        let link = FakeTizen([
            Self.connected,
            #"{"event":"ed.installedApp.get","data":{"data":[{"appId":"0000000000000","name":"Fixture App","app_type":2}]}}"#,
        ])
        var remote = TizenRemote(link: link)
        _ = try await remote.authorize(token: "00000000")
        let selected = try await SamsungTV.command("tv_key", ["keys": .array([.string("select")])], tv: &remote, active: {}) { question, step in
            #expect(step == "key|enter")
            return NodeResult(ok: false, consent: question)
        }
        #expect(selected.consent != nil)
        #expect(await link.sent.isEmpty)
        let opened = try await SamsungTV.command("tv_open", ["app": .string("Fixture App")], tv: &remote, active: {}) { _, _ in nil }
        #expect(opened.text?.contains("can’t confirm") == true)
        let frames = await link.sent
        try #require(frames.count == 2)
        #expect(frames[0]["params"]?["event"]?.string == "ed.installedApp.get")
        #expect(frames[0]["params"]?["data"] == nil)
        #expect(frames[1]["params"]?["event"]?.string == "ed.apps.launch")
        #expect(frames[1]["params"]?["data"]?["appId"]?.string == "0000000000000")
        #expect(frames[1]["params"]?["data"]?["action_type"]?.string == "DEEP_LINK")
    }

    @Test func nativeAppsUseNativeLaunchAndUnknownAppTypesAreNotLaunched() async throws {
        let inventory = #"{"event":"ed.installedApp.get","data":{"data":[{"appId":"org.tizen.browser","name":"Browser","app_type":4},{"appId":"fixture","name":"Unsupported","app_type":9}]}}"#
        let link = FakeTizen([Self.connected, inventory, inventory])
        var remote = TizenRemote(link: link)
        _ = try await remote.authorize(token: "00000000")
        _ = try await SamsungTV.command("tv_open", ["app": .string("Browser")], tv: &remote, active: {}) { _, _ in nil }
        _ = try await SamsungTV.command("tv_open", ["app": .string("Unsupported")], tv: &remote, active: {}) { _, _ in nil }
        let frames = await link.sent
        try #require(frames.count == 3)
        #expect(frames[1]["params"]?["data"]?["action_type"]?.string == "NATIVE_LAUNCH")
        #expect(frames[1]["params"]?["data"]?["appId"]?.string == "org.tizen.browser")
        #expect(frames[2]["params"]?["event"]?.string == "ed.installedApp.get")
    }

    @Test func metadataIsOnlyANameHintForTokenCapableTizen() {
        let tizen = #"{"device":{"OS":"Tizen","TokenAuthSupport":"true","name":"Living Room Samsung"}}"#
        let legacy = #"{"device":{"OS":"Tizen","TokenAuthSupport":"false","name":"Legacy TV"}}"#
        #expect(SamsungTV.modelName(Data(tizen.utf8)) == "Living Room Samsung")
        #expect(SamsungTV.modelName(Data(legacy.utf8)) == nil)
        #expect(SamsungTV.modelName(Data(#"{"name":"TV"}"#.utf8)) == nil)
    }
}
