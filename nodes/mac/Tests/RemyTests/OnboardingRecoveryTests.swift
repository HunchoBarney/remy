import Foundation
import XCTest
@testable import Remy

@MainActor
final class OnboardingRecoveryTests: XCTestCase {
    private func model(check: @escaping (Permission) -> Bool = { _ in false },
                       fresh: ((Permission) async -> Bool)? = nil) -> Onboarding {
        let defaults = UserDefaults(suiteName: "onboarding.recovery.tests.\(UUID())")!
        return Onboarding(check: check, prompts: { _ in false }, defaults: defaults, fresh: fresh)
    }

    func testOnlyDefinitiveAccountResponsesRequireAnInviteOrSignIn() {
        let invalidated = Account.accountStatus(401, reply: ["error": "unknown_install"])
        XCTAssertEqual(invalidated, .invalidated)
        XCTAssertTrue(invalidated.needsReplacement)
        XCTAssertNotNil(invalidated.signInMessage)
        XCTAssertEqual(Account.accountStatus(404, reply: ["error": "no_account"]), .signedOut)
        XCTAssertFalse(Account.Status.signedOut.needsReplacement)
        XCTAssertNotNil(Account.Status.signedOut.signInMessage)
        XCTAssertEqual(Account.accountStatus(410, reply: ["error": "moved", "at": 1_000.0]), .moved(Date(timeIntervalSince1970: 1)))
        for code in [401, 403, 410, 503] {
            let unknown = Account.accountStatus(code, reply: ["error": "unavailable"])
            XCTAssertEqual(unknown, .unknown)
            XCTAssertFalse(unknown.needsReplacement)
            XCTAssertNil(unknown.signInMessage)
        }
        XCTAssertTrue(Account.RedeemError.usedUp.message().contains("expired"))
        XCTAssertTrue(Account.RedeemError.usedUp.message(link: true).contains("other device"))
    }

    func testRedeemOnlyReopensRecoveryWhenTheActiveInstallIsExplicitlyRejected() async {
        let onboarding = model()
        onboarding.steps = [.signIn, .hello]
        var rejected: [Account.Status] = []
        onboarding.onInstallRejected = { rejected.append($0) }
        let submit: (Int, String) async -> Void = { status, error in
            onboarding.code = "ABCD1234"
            await onboarding.redeem { _ async throws(Account.RedeemError) in
                try await Account.redeemResponse(status, reply: ["error": error])
            }
        }

        await submit(503, "unavailable")
        await submit(401, "device_proof_invalid")
        await submit(410, "used_up")
        XCTAssertTrue(rejected.isEmpty)
        XCTAssertEqual(onboarding.codeError, Account.RedeemError.usedUp.message())
        XCTAssertEqual(onboarding.code, "ABCD1234")

        await submit(401, "unknown_install")
        await submit(410, "moved")
        XCTAssertEqual(rejected, [.invalidated, .moved(nil)])
        XCTAssertNil(onboarding.codeError)
        XCTAssertTrue(onboarding.code.isEmpty)
        XCTAssertEqual(onboarding.step, .signIn)
    }

    func testFreshScreenRecordingGrantOffersRestartWithoutAdvancing() async throws {
        var accessibleInThisProcess = false
        let onboarding = model(check: { _ in accessibleInThisProcess }, fresh: { _ in true })
        onboarding.steps = [.permission(.screenRecording), .hello]
        onboarding.asked = [.screenRecording]

        var restarted = false
        onboarding.restartRemy { restarted = true }
        XCTAssertFalse(restarted)
        onboarding.refresh()
        for _ in 0..<100 where !onboarding.screenNeedsRestart { await Task.yield() }
        XCTAssertTrue(onboarding.screenNeedsRestart)
        XCTAssertFalse(onboarding.granted.contains(.screenRecording))
        XCTAssertEqual(onboarding.index, 0)
        onboarding.restartRemy { throw CocoaError(.fileNoSuchFile) }
        XCTAssertNotNil(onboarding.screenRestartError)
        XCTAssertEqual(onboarding.index, 0)
        onboarding.restartRemy { restarted = true }
        XCTAssertTrue(restarted)
        XCTAssertEqual(onboarding.index, 0)

        accessibleInThisProcess = true
        onboarding.refresh()
        XCTAssertFalse(onboarding.screenNeedsRestart)
        XCTAssertTrue(onboarding.granted.contains(.screenRecording))
    }

    func testOnlyAnExplicitWakeConfirmationCompletesTryIt() {
        let onboarding = model()
        onboarding.steps = [.privacy, .hello]
        onboarding.confirmedWake()
        XCTAssertFalse(onboarding.heard)
        onboarding.index = 1
        onboarding.voiceChanged(.listening)
        XCTAssertFalse(onboarding.heard)
        onboarding.wakeEnabled = false
        onboarding.confirmedWake()
        XCTAssertFalse(onboarding.heard)
        onboarding.wakeEnabled = true
        onboarding.confirmedWake()
        XCTAssertTrue(onboarding.heard)
        let fault = Voice.stateAfterLiveClosed(.connectionLost, listening: true)
        guard case .error = fault else { return XCTFail("An active connection loss is not Standby") }
        onboarding.voiceChanged(fault)
        XCTAssertEqual(onboarding.voice, fault)
        XCTAssertEqual(Voice.stateAfterLiveClosed(.connectionLost, listening: false), .idle)
        XCTAssertEqual(Voice.stateAfterLiveClosed(.connectionLost, listening: true, working: true), .thinking)
        XCTAssertEqual(Voice.stateAfterLiveClosed(.closeRequested, listening: true), .idle)
    }

    func testPrivacyAppearsBeforePermissionsForNewSetupWithoutInterruptingLaterResume() {
        XCTAssertEqual(Onboarding.plan(account: .signedOut, missing: [.microphone], resuming: false, privacyPending: true),
                       [.signIn, .privacy, .permission(.microphone), .email, .watch, .apps, .devices, .hello])
        XCTAssertEqual(Onboarding.plan(account: .signedIn, missing: [], resuming: true, at: .privacy, privacyPending: true),
                       [.privacy, .email, .watch, .apps, .devices, .hello])
        XCTAssertEqual(Onboarding.plan(account: .signedIn, missing: [], resuming: true, at: .devices),
                       [.devices, .hello])
        XCTAssertEqual(Onboarding.Step(key: "privacy"), .privacy)
    }
}
