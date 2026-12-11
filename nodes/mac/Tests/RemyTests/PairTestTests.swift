#if DEBUG
import CryptoKit
import Foundation
import Testing
@testable import Remy

struct PairTestTests {
    static let pin = String(repeating: "ab", count: 32)

    func parse(_ arguments: [String], eval: Bool = true) throws -> PairTest? {
        try PairTest.parse(["Remy", "--eval", "/tmp/x"] + arguments, evalBundle: eval)
    }

    @Test func noPairArgumentsKeepTheStableServices() throws {
        #expect(try parse([]) == nil)
        #expect(try parse([], eval: false) == nil)
    }

    @Test func aPrivateHTTPSOriginAndPinArePinned() throws {
        let test = try #require(try parse(["--pair-brain", "https://192.168.1.139:8787", "--pair-cert-sha256", Self.pin]))
        #expect(test.origin.absoluteString == "https://192.168.1.139:8787")
        #expect(test.leaf == Data(repeating: 0xab, count: 32))
        #expect(try parse(["--pair-brain", "https://10.0.0.2:443/", "--pair-cert-sha256", Self.pin.uppercased()]) != nil)
        #expect(try parse(["--pair-brain", "https://172.31.255.1:9000", "--pair-cert-sha256", Self.pin]) != nil)
    }

    @Test func onlyTheEvalBundleMayPair() {
        #expect(throws: PairTest.Refusal.notEvalBundle) { try parse(["--pair-brain", "https://192.168.1.139:8787", "--pair-cert-sha256", Self.pin], eval: false) }
    }

    @Test func halfAPairIsRefusedRatherThanFallingBack() {
        #expect(throws: PairTest.Refusal.incomplete) { try parse(["--pair-brain", "https://192.168.1.139:8787"]) }
        #expect(throws: PairTest.Refusal.incomplete) { try parse(["--pair-cert-sha256", Self.pin]) }
        #expect(throws: PairTest.Refusal.incomplete) { try parse(["--pair-brain", "--pair-cert-sha256", Self.pin]) }
        #expect(throws: PairTest.Refusal.incomplete) {
            try parse(["--pair-brain", "https://192.168.1.139:8787", "--pair-brain", "https://192.168.1.140:8787", "--pair-cert-sha256", Self.pin])
        }
    }

    @Test(arguments: [
        "http://192.168.1.139:8787", "https://192.168.1.139", "https://remy-brain.gokayakusa.workers.dev:443", "https://8.8.8.8:443",
        "https://172.32.0.1:443", "https://192.168.01.139:8787", "https://192.168.1.139:8787/v1", "https://u@192.168.1.139:8787",
        "https://192.168.1.139:8787?x=1", "wss://192.168.1.139:8787",
    ])
    func anythingButOnePrivateHTTPSOriginIsRefused(origin: String) {
        #expect(throws: PairTest.Refusal.origin) { try parse(["--pair-brain", origin, "--pair-cert-sha256", Self.pin]) }
    }

    @Test(arguments: ["", "ab", String(repeating: "zz", count: 32), String(repeating: "ab", count: 31), String(repeating: "ab", count: 33)])
    func aMalformedPinIsRefused(pin: String) {
        #expect(throws: PairTest.Refusal.pin) { try parse(["--pair-brain", "https://192.168.1.139:8787", "--pair-cert-sha256", pin]) }
    }

    @Test func trustNeedsThePinnedLeafAtThePinnedOrigin() throws {
        let certificate = Data("test leaf".utf8)
        let digest = Data(SHA256.hash(data: certificate)).map { String(format: "%02x", $0) }.joined()
        let test = try #require(try parse(["--pair-brain", "https://192.168.1.139:8787", "--pair-cert-sha256", digest]))
        #expect(test.accepts(host: "192.168.1.139", port: 8787, certificate: certificate))
        #expect(!test.accepts(host: "192.168.1.139", port: 8787, certificate: Data("other leaf".utf8)))
        #expect(!test.accepts(host: "192.168.1.140", port: 8787, certificate: certificate))
        #expect(!test.accepts(host: "192.168.1.139", port: 443, certificate: certificate))
    }

    @Test func eachOriginAndPinGetsItsOwnCredentialAccounts() throws {
        let first = try #require(try parse(["--pair-brain", "https://192.168.1.139:8787", "--pair-cert-sha256", Self.pin]))
        let again = try #require(try parse(["--pair-brain", "https://192.168.1.139:8787", "--pair-cert-sha256", Self.pin.uppercased()]))
        let otherPin = try #require(try parse(["--pair-brain", "https://192.168.1.139:8787", "--pair-cert-sha256", String(repeating: "cd", count: 32)]))
        let otherOrigin = try #require(try parse(["--pair-brain", "https://192.168.1.140:8787", "--pair-cert-sha256", Self.pin]))
        #expect(first.credentialScope.count == 12)
        #expect(first.credentialScope == again.credentialScope)
        #expect(first.credentialScope != otherPin.credentialScope)
        #expect(first.credentialScope != otherOrigin.credentialScope)
        #expect(Services.pairAccountSuffix.isEmpty)
    }

    @Test func thePairSessionFollowsNoRedirect() throws {
        let test = try #require(try parse(["--pair-brain", "https://192.168.1.139:8787", "--pair-cert-sha256", Self.pin]))
        let origin = URL(string: "https://192.168.1.139:8787/v1/account")!
        let elsewhere = URL(string: "http://192.168.1.140:8787/v1/account")!
        let response = try #require(HTTPURLResponse(url: origin, statusCode: 302, httpVersion: nil, headerFields: ["Location": elsewhere.absoluteString]))
        let session = URLSession(configuration: .ephemeral)
        defer { session.invalidateAndCancel() }
        var followed: URLRequest? = URLRequest(url: elsewhere)
        PairTrust(test).urlSession(session, task: session.dataTask(with: origin), willPerformHTTPRedirection: response,
                                   newRequest: URLRequest(url: elsewhere)) { followed = $0 }
        #expect(followed == nil)
    }
}
#endif
