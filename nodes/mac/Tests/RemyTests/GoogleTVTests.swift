import Foundation
import Security
import Testing
@testable import Remy

private actor FakeGoogleTVLink: GoogleTVFramedLink {
    var pending: [Data]
    private(set) var sent: [Data] = []

    init(_ pending: [Data]) { self.pending = pending }

    func send(_ data: Data) { sent.append(data) }

    func receive(until deadline: ContinuousClock.Instant) throws -> GoogleTVMessage {
        guard !pending.isEmpty else { throw ADBError.timedOut }
        return try GoogleTVMessage(pending.removeFirst())
    }
}

@MainActor
struct GoogleTVTests {
    private typealias Message = GoogleTVMessage

    @Test nonisolated func identityRoundTripsEntirelyInMemory() throws {
        let identity = try GoogleTVIdentity.make()
        let restored = try GoogleTVIdentity(certificate: identity.certificate, privateKey: identity.privateKey)
        var certificate: SecCertificate?
        #expect(SecIdentityCopyCertificate(restored.identity, &certificate) == errSecSuccess)
        let cert = try #require(certificate)
        #expect(SecCertificateCopyData(cert) as Data == identity.certificate)
        #expect(GoogleTVWire.fingerprint(cert)?.count == 32)
    }

    @Test func malformedMessagesFailBeforeReadingOutsideTheFrame() {
        #expect(throws: GoogleTVError.protocolError) { try Message(Data([0x0a, 0x02, 0x01])) }
        #expect(throws: GoogleTVError.protocolError) { try Message(Data([0x08] + Array(repeating: 0xff, count: 10))) }
        #expect(throws: GoogleTVError.protocolError) { try Message(Data([0x00])) }
    }

    @Test func pairingRequestsAHexCodeOnlyAfterConfigurationAndSendsNoProofOnCancel() async throws {
        let link = FakeGoogleTVLink(Self.pairingReplies)
        await #expect(throws: GoogleTVError.code) {
            try await GoogleTVPairingProtocol.run(link, code: { nil }) { _ in
                Issue.record("Pairing asked for proof after the code prompt was canceled")
                return Data()
            }
        }
        let sent = try await link.sent.map(Message.init)
        #expect(sent.count == 3)
        #expect(try sent[0].message(10)?.string(1) == "atvremote")
        #expect(try sent[1].message(20)?.message(1)?.integer(2) == 6)
        #expect(try sent[2].message(30)?.message(1)?.integer(1) == 3)
    }

    @Test(arguments: [true, false])
    func pairingRequiresTheTVToAcknowledgeTheExactProof(matches: Bool) async throws {
        let proof = Data(repeating: 1, count: 32)
        let acknowledged = matches ? proof : Data(repeating: 2, count: 32)
        let reply = Message.integer(1, 2) + Message.integer(2, 200) + Message.bytes(41, Message.bytes(1, acknowledged))
        let link = FakeGoogleTVLink(Self.pairingReplies + [reply])
        if matches {
            try await GoogleTVPairingProtocol.run(link, code: { "A1B2C3" }) { code in
                #expect(code == "A1B2C3")
                return proof
            }
        } else {
            await #expect(throws: GoogleTVError.protocolError) {
                try await GoogleTVPairingProtocol.run(link, code: { "A1B2C3" }) { _ in proof }
            }
        }
        let last = try #require(await link.sent.last)
        #expect(try Message(last).message(40)?.bytes(1) == proof)
    }

    @Test func startupNegotiatesFeaturesAndRepliesToPing() async throws {
        let link = FakeGoogleTVLink([
            Message.bytes(1, Message.integer(1, 0xffff)),
            Message.bytes(2, Data()),
            Message.bytes(8, Message.integer(1, 125)),
            Message.bytes(50, Message.integer(6, 30) + Message.integer(7, 12) + Message.integer(8, 1)),
            Message.bytes(40, Message.integer(1, 1)),
        ])
        var remote = GoogleTVRemote(link: link)
        try await remote.start()
        #expect(remote.on == true)
        #expect(remote.volume == .init(level: 12, max: 30, muted: true))
        let sent = try await link.sent.map(Message.init)
        #expect(try sent[0].message(1)?.integer(1) == 615)
        #expect(try sent[1].message(2)?.integer(1) == 615)
        #expect(try sent[2].message(9)?.integer(1) == 125)
    }

    @Test func unreadableSelectAndSubmitRequireConsentBeforeAWrite() async throws {
        let link = FakeGoogleTVLink(Self.startedWithIME)
        var remote = GoogleTVRemote(link: link)
        try await remote.start()
        let confirm: (String, GoogleTV.ConfirmedAction) -> NodeResult? = { question, _ in
            NodeResult(ok: false, consent: question)
        }
        let select = try await GoogleTV.command("tv_key", ["key": "select"], remote: &remote, confirm: confirm)
        let submit = try await GoogleTV.command("tv_type", ["text": "title", "submit": true], remote: &remote, confirm: confirm)
        #expect(select.consent?.contains("Select") == true)
        #expect(submit.consent?.contains("Enter") == true)
        #expect(await link.sent.count == 1)
        #expect(try await GoogleTV.command("tv_key", ["key": "home"], remote: &remote, confirm: confirm).ok)
        let last = try #require(await link.sent.last)
        #expect(try Message(last).message(10)?.integer(1) == 3)
    }

    @Test func approvalOnlyReleasesTheSameTVAndRemoteAction() async throws {
        let link = FakeGoogleTVLink(Self.startedWithIME)
        var remote = GoogleTVRemote(link: link)
        try await remote.start()
        let consent = LocalConsent()
        let host = "192.168.1.60"
        let pin = Data(repeating: 1, count: 32)
        func step(_ action: GoogleTV.ConfirmedAction, host: String = "192.168.1.60", pin: Data) -> String {
            GoogleTV.confirmationStep(host: host, pin: pin, action: action)
        }

        var question: String?
        var token: String?
        _ = try await GoogleTV.command("tv_type", ["text": "title", "submit": true], remote: &remote) { asked, action in
            question = asked
            token = consent.ask(asked, step: step(action, host: host, pin: pin))
            return NodeResult(ok: false, consent: asked)
        }
        let asked = try #require(question)
        consent.tapped(run: "yes")
        #expect(!consent.approves(token, question: asked, step: step(.submit("another title"), pin: pin), run: "yes"))
        #expect(!consent.approves(token, question: asked, step: step(.submit("title"), host: "192.168.1.61", pin: pin), run: "yes"))
        #expect(!consent.approves(token, question: asked, step: step(.submit("title"), pin: Data(repeating: 2, count: 32)), run: "yes"))
        #expect(!consent.approves(token, question: asked, step: step(.key(66), pin: pin), run: "yes"))
        #expect(consent.approves(token, question: asked, step: step(.submit("title"), pin: pin), run: "yes"))
        #expect(await link.sent.count == 1)
    }

    @Test func typingReadsStateAfterStartAndAcceptsOmittedZeroCounters() async throws {
        let link = FakeGoogleTVLink(Self.startedWithIME)
        var remote = GoogleTVRemote(link: link)
        try await remote.start()
        #expect(!remote.canType)

        let result = try await GoogleTV.command("tv_type", ["text": "A📺"], remote: &remote) { _, _ in nil }
        #expect(result.ok)
        let last = try #require(await link.sent.last)
        let batch = try #require(try Message(last).message(21))
        #expect(batch.integer(1) == 0)
        #expect(batch.integer(2) == 0)
        let field = try batch.message(3)?.message(2)
        #expect(field?.integer(1) == 3)
        #expect(field?.string(3) == "A📺")
    }

    @Test func statusAndMuteReadStateThatArrivesAfterStart() async throws {
        let volume = Message.bytes(50, Message.integer(6, 30) + Message.integer(8, 1))
        let link = FakeGoogleTVLink(Self.startedWithIME + [volume])
        var remote = GoogleTVRemote(link: link)
        try await remote.start()

        let status = try await GoogleTV.command("tv_status", [:], remote: &remote) { _, _ in nil }
        #expect(status.text?.contains("YouTube") == true)
        let mute = try await GoogleTV.command("tv_volume", ["action": "mute"], remote: &remote) { _, _ in nil }
        #expect(mute.text?.contains("already muted") == true)
        #expect(await link.sent.count == 1)
    }

    @Test func anEndedRunDoesNotSendMoreKeysInABatch() async throws {
        let link = FakeGoogleTVLink([Message.bytes(1, Message.integer(1, 0xffff)), Message.bytes(40, Message.integer(1, 1))])
        let gate = WriteGate()
        var remote = GoogleTVRemote(link: link) { try gate.check() }
        try await remote.start()

        await #expect(throws: CancellationError.self) {
            try await GoogleTV.command("tv_key", ["key": "right", "times": 3], remote: &remote) { _, _ in nil }
        }
        let sent = try await link.sent.map(Message.init)
        #expect(sent.count == 2)
        #expect(try sent.last?.message(10)?.integer(1) == 22)
    }

    @MainActor private final class WriteGate {
        private var writes = 0

        func check() throws {
            guard writes == 0 else { throw CancellationError() }
            writes += 1
        }
    }

    private static let startedWithIME = [
        Message.bytes(1, Message.integer(1, 0xffff)),
        Message.bytes(40, Message.integer(1, 1)),
        Message.bytes(20, Message.bytes(1, Message.string(12, "com.google.android.youtube.tv")) + Message.bytes(2, Data())),
    ]

    private static let pairingReplies = [UInt64(11), 20, 31].map {
        Message.integer(1, 2) + Message.integer(2, 200) + Message.bytes($0, Data())
    }
}
