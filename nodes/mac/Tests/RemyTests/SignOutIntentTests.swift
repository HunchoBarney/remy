import Foundation
import Testing
@testable import Remy

@MainActor
struct SignOutIntentTests {
    private func store() -> UserDefaults {
        let name = "SignOutIntentTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: name)!
        defaults.removePersistentDomain(forName: name)
        return defaults
    }

    @Test func aRevokeThatCommittedWithoutAReplyEndsSignedOutAndHoldsUntilTheMacRecordsIt() async {
        let defaults = store()
        var replies: [(Int, [String: Any])?] = [nil, (409, ["error": "signing_out"]), (401, ["error": "unknown_install"])]
        let intent = SignOutIntent(defaults: defaults, retryAfter: .milliseconds(1)) { Account.signOutResult(replies.removeFirst(), retrying: $0) }
        #expect(await intent.begin() == .unconfirmed)
        #expect(intent.pending)
        #expect(SignOutIntent(defaults: defaults) { _ in .failed }.pending, "a relaunch still holds the Mac")
        #expect(await intent.finish() == .signedOut)
        #expect(intent.pending, "held until the signed-out hold is on disk")
        intent.end()
        #expect(!intent.pending)
        #expect(replies.isEmpty)
    }

    @Test func aProofThatFailsOnARetryKeepsTheHold() async {
        let defaults = store()
        var replies: [(Int, [String: Any])?] = [(503, ["error": "unavailable"]), (401, ["error": "device_proof_required"]),
                                                 (500, [:]), (401, ["error": "unknown_install"])]
        let intent = SignOutIntent(defaults: defaults, retryAfter: .milliseconds(1)) { Account.signOutResult(replies.removeFirst(), retrying: $0) }
        #expect(await intent.begin() == .unconfirmed)
        #expect(await intent.finish() == .signedOut)
        #expect(replies.isEmpty)
    }

    @Test func jarvisKeysRefusingTheRevokeLetsTheMacGoOn() async {
        let defaults = store()
        var replies: [(Int, [String: Any])?] = [(503, ["error": "unavailable"]), (502, ["error": "keys_unavailable"])]
        let intent = SignOutIntent(defaults: defaults, retryAfter: .milliseconds(1)) { Account.signOutResult(replies.removeFirst(), retrying: $0) }
        #expect(await intent.begin() == .unconfirmed)
        #expect(await intent.finish() == .failed)
        #expect(!intent.pending)
    }

    @Test func theOwnersMacIsRefusedForCertainEvenOnARetry() async {
        let defaults = store()
        var replies: [(Int, [String: Any])?] = [nil, (409, ["error": "owner_home"])]
        defer { #expect(Account.signOutResult((404, ["error": "not_found"]), retrying: true) == .failed, "a brain with sign-out off releases the Mac") }
        let intent = SignOutIntent(defaults: defaults, retryAfter: .milliseconds(1)) { Account.signOutResult(replies.removeFirst(), retrying: $0) }
        #expect(await intent.begin() == .unconfirmed)
        #expect(await intent.finish() == .ownerHome)
        #expect(!intent.pending)
    }

    @Test func onlyAnExplicitTrueSignOutReceiptConfirmsSuccess() throws {
        let malformed = ["", "{", "{}", "null", "[]", #"{"signed_out":null}"#, #"{"signed_out":false}"#,
                         #"{"signed_out":1}"#, #"{"signed_out":"true"}"#, #"{"signed_out":true,"error":"unavailable"}"#]
        for text in malformed {
            let body = (try? JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any]) ?? [:]
            for retrying in [false, true] {
                #expect(Account.signOutResult((200, body), retrying: retrying) == .unconfirmed)
            }
        }
        let value = try JSONSerialization.jsonObject(with: Data(#"{"signed_out":true}"#.utf8))
        let body = try #require(value as? [String: Any])
        #expect(Account.signOutResult((200, body)) == .signedOut)
    }

    @Test func aFirstTryRefusalEndsTheIntent() async {
        let defaults = store()
        for (reply, result) in [((409, ["error": "owner_home"]), Account.SignOut.ownerHome), ((401, ["error": "device_proof_invalid"]), .failed),
                                ((502, ["error": "keys_unavailable"]), .failed)] as [((Int, [String: Any]), Account.SignOut)] {
            let intent = SignOutIntent(defaults: defaults) { Account.signOutResult(reply, retrying: $0) }
            #expect(await intent.begin() == result)
            #expect(!intent.pending)
        }
    }
}
