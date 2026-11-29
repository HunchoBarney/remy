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

    @Test func aRevokeThatCommittedWithoutAReplyEndsSignedOut() async {
        let defaults = store()
        var replies: [(Int, [String: Any])?] = [nil, (409, ["error": "signing_out"]), (401, ["error": "unknown_install"])]
        let intent = SignOutIntent(defaults: defaults, retryAfter: .milliseconds(1)) { Account.signOutResult(replies.removeFirst()) }
        #expect(await intent.begin() == .unconfirmed)
        #expect(intent.pending)
        #expect(SignOutIntent(defaults: defaults) { .failed }.pending, "a relaunch still holds the Mac")
        #expect(await intent.finish() == .signedOut)
        #expect(!intent.pending)
        #expect(replies.isEmpty)
    }

    @Test func aRefusalAfterAnUnconfirmedTryLetsTheMacGoOn() async {
        let defaults = store()
        var replies: [(Int, [String: Any])?] = [(503, ["error": "unavailable"]), (502, ["error": "keys_unavailable"])]
        let intent = SignOutIntent(defaults: defaults, retryAfter: .milliseconds(1)) { Account.signOutResult(replies.removeFirst()) }
        #expect(await intent.begin() == .unconfirmed)
        #expect(await intent.finish() == .failed)
        #expect(!intent.pending)
    }

    @Test func onlyACertainAnswerEndsTheIntent() async {
        let defaults = store()
        for (reply, result) in [((200, [:]), Account.SignOut.signedOut), ((403, ["error": "no_account"]), .signedOut),
                                ((409, ["error": "owner_home"]), .ownerHome), ((401, ["error": "device_proof_invalid"]), .failed)] as [((Int, [String: Any]), Account.SignOut)] {
            let intent = SignOutIntent(defaults: defaults) { Account.signOutResult(reply) }
            #expect(await intent.begin() == result)
            #expect(!intent.pending)
        }
    }
}
