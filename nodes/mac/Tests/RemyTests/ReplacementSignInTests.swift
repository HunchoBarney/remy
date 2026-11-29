import Foundation
import XCTest
@testable import Remy

final class ReplacementSignInTests: XCTestCase {
    private static func pendingTokens(_ items: [String: String]) -> Set<String> {
        guard let text = items["install-token-recovery"], let data = Data(base64Encoded: text),
              let candidates = try? JSONDecoder().decode([String: String].self, from: data) else { return [] }
        return Set(candidates.values)
    }

    @MainActor
    func testInterruptedRedeemReusesThePersistedCandidateWithoutReplacingTheOldToken() async throws {
        var items = ["install-token": "retired", "device-key": "wrapped-key", "other-item": "keep"]
        var minted = 0
        var attempts = [String]()
        let recovery = ReplacementSignIn(
            read: { items[$0] },
            write: { items[$0] = $1; return true },
            needsReplacement: { $0 == "retired" },
            mint: { minted += 1; return "jv1_candidate" },
            redeem: { (code, token) async throws(Account.RedeemError) in
                XCTAssertEqual(code, "23056119")
                XCTAssertEqual(items["install-token"], "retired")
                XCTAssertTrue(Self.pendingTokens(items).contains(token))
                attempts.append(token)
                if attempts.count == 1 { throw .unreachable }
            }
        )

        do {
            try await recovery.signIn("REMY-23O5-6IL9")
            XCTFail("The missing response must not adopt the token")
        } catch {
            guard case .unreachable = error else { return XCTFail("Unexpected recovery error") }
        }
        XCTAssertEqual(items["install-token"], "retired")
        try await recovery.signIn("  remy 2305 6119\n")
        XCTAssertEqual(minted, 1)
        XCTAssertEqual(attempts, ["jv1_candidate", "jv1_candidate"])
        XCTAssertEqual(items["install-token"], "jv1_candidate")
        XCTAssertEqual(items["device-key"], "wrapped-key")
        XCTAssertEqual(items["other-item"], "keep")
    }

    @MainActor
    func testReissuedInviteCannotBeSpentOnThePreviouslySignedInCandidate() async throws {
        var items = ["install-token": "retired"]
        var minted = 0
        var signedIn = Set<String>()
        let recovery = ReplacementSignIn(
            read: { items[$0] },
            write: { items[$0] = $1; return true },
            needsReplacement: { _ in true },
            mint: { minted += 1; return "jv1_candidate\(minted)" },
            redeem: { (code, token) async throws(Account.RedeemError) in
                XCTAssertEqual(items["install-token"], "retired")
                XCTAssertTrue(Self.pendingTokens(items).contains(token))
                XCTAssertTrue(signedIn.insert(token).inserted, "A reissued invite needs a new token")
                if code == "23456789" { throw .unreachable }
                XCTAssertEqual(code, "ABCD1234")
            }
        )
        do {
            try await recovery.signIn("REMY-2345-6789")
            XCTFail("The committed redeem lost its reply")
        } catch {
            guard case .unreachable = error else { return XCTFail("Unexpected recovery error") }
        }
        XCTAssertEqual(items["install-token"], "retired")
        try await recovery.signIn("REMY-ABCD-1234")
        XCTAssertEqual(minted, 2)
        XCTAssertEqual(items["install-token"], "jv1_candidate2")
    }

    @MainActor
    func testRejectedTypoDoesNotForgetAnUnconfirmedSuccessfulCandidate() async throws {
        var items = ["install-token": "retired"]
        var minted = 0
        var attempts = [(String, String)]()
        let recovery = ReplacementSignIn(
            read: { items[$0] },
            write: { items[$0] = $1; return true },
            needsReplacement: { _ in true },
            mint: { minted += 1; return "jv1_candidate\(minted)" },
            redeem: { (code, token) async throws(Account.RedeemError) in
                attempts.append((code, token))
                if attempts.count == 1 { throw .unreachable }
                if code == "23456788" { throw .invalid }
                guard token == "jv1_candidate1" else { throw .usedUp }
            }
        )
        for code in ["REMY-2345-6789", "REMY-2345-6788"] {
            do {
                try await recovery.signIn(code)
                XCTFail("The first reply is lost and the second invite is invalid")
            } catch { }
            XCTAssertEqual(items["install-token"], "retired")
        }
        XCTAssertEqual(Self.pendingTokens(items), ["jv1_candidate1"])
        try await recovery.signIn("REMY-2345-6789")
        XCTAssertEqual(attempts.map(\.0), ["23456789", "23456788", "23456789"])
        XCTAssertEqual(attempts.map(\.1), ["jv1_candidate1", "jv1_candidate2", "jv1_candidate1"])
        XCTAssertEqual(items["install-token"], "jv1_candidate1")
        XCTAssertTrue(Self.pendingTokens(items).isEmpty)
    }

    @MainActor
    func testDoesNotSpendAnInviteBeforeSavingTheCandidateOrAcceptALinkCode() async {
        var minted = 0
        let recovery = ReplacementSignIn(
            read: { $0 == "install-token" ? "retired" : nil },
            write: { _, _ in false },
            needsReplacement: { _ in true },
            mint: { minted += 1; return "jv1_candidate" },
            redeem: { _, _ in XCTFail("An unrecorded attempt can't send a redeem") }
        )
        for code in ["K7Q2XP", "K7Q!2XP", "REMY-2345-6789"] {
            do {
                try await recovery.signIn(code)
                XCTFail("The recovery should fail before redeeming")
            } catch {}
        }
        XCTAssertEqual(minted, 1)
    }

    @MainActor
    func testAServiceOutageDoesNotRetireAnActiveToken() async {
        let recovery = ReplacementSignIn(
            read: { $0 == "install-token" ? "fixture-current" : nil },
            write: { _, _ in XCTFail("Outage cannot change a saved token"); return false },
            needsReplacement: { _ in Account.accountStatus(503, reply: ["error": "unavailable"]).needsReplacement },
            mint: { XCTFail("Outage cannot start replacement"); return "jv1_fixture" },
            redeem: { _, _ in XCTFail("Outage cannot spend the invite") }
        )
        do {
            try await recovery.signIn("REMY-2345-6789")
            XCTFail("Outage was accepted as a refusal")
        } catch {
            guard case .unreachable = error else { return XCTFail("Unexpected recovery error") }
        }
    }
}
