import AppKit
import XCTest
@testable import Remy

@MainActor
final class DeviceLinksTests: XCTestCase {
    private func isolatedDefaults() throws -> UserDefaults {
        let suite = "remy.device-links.tests.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        addTeardownBlock { UserDefaults(suiteName: suite)?.removePersistentDomain(forName: suite) }
        return defaults
    }

    private func links(answer: (([String: Any]) -> [String: Any]?)? = nil) -> (DeviceLinks, () -> [[String: Any]]) {
        let links = DeviceLinks()
        var sent: [[String: Any]] = []
        links.send = { [weak links] message, failed in
            sent.append(message)
            guard let answer else { return failed() }
            if let reply = answer(message) { links?.fromBrain(reply) }
        }
        return (links, { sent })
    }

    func testMintsACodeAndShowsItInTwoGroups() {
        let (links, sent) = links { message in
            guard message["type"] as? String == "devices.link" else { return nil }
            return ["type": "devices.link", "id": message["id"]!, "code": "K7Q2XP", "url": "https://brain.example/link/K7Q2XP", "expires_at": 4_102_444_800_000.0]
        }
        links.start()
        links.stop()
        XCTAssertEqual(sent().map { $0["type"] as? String }, ["devices.list", "devices.link"])
        XCTAssertEqual(links.link?.shown, "K7Q-2XP")
        XCTAssertEqual(links.link?.url.absoluteString, "https://brain.example/link/K7Q2XP")
        XCTAssertNil(links.note)
    }

    func testAnErrorShowsAQuietLineInsteadOfACode() {
        for (error, words) in [("rate_limited", "Too many codes"), ("no_account", "Sign in first"), ("unavailable", "later in Home")] {
            let (links, _) = links { ["type": "devices.link", "id": $0["id"]!, "error": error] }
            links.mint()
            XCTAssertNil(links.link)
            XCTAssertTrue(links.note?.contains(words) == true, error)
        }
    }

    func testAnUnsentRequestSaysTheHomeIsOutOfReach() {
        let (links, _) = links()
        links.mint()
        XCTAssertNil(links.link)
        XCTAssertTrue(links.note?.contains("can't reach") == true)
    }

    func testABrainThatErrorsOrNeverAnswersStillEndsTheSpinner() async throws {
        let (links, sent) = links { _ in nil }
        links.mint()
        links.fromBrain(["type": "error", "id": sent()[0]["id"]!, "error": "Unknown message."])
        XCTAssertTrue(links.note?.contains("later in Home") == true)

        let (quiet, _) = self.links { _ in nil }
        quiet.patience = .milliseconds(20)
        quiet.mint()
        for _ in 0..<250 where quiet.note == nil { try await Task.sleep(for: .milliseconds(20)) }
        XCTAssertNil(quiet.link)
        XCTAssertTrue(quiet.note?.contains("later in Home") == true)
    }

    func testAFailedRenewalTakesTheOldCodeDown() {
        let links = DeviceLinks()
        var up = true
        links.send = { [weak links] message, failed in
            guard up else { return failed() }
            links?.fromBrain(["type": "devices.link", "id": message["id"]!, "code": "K7Q2XP", "url": "https://brain.example/link/K7Q2XP"])
        }
        links.mint()
        XCTAssertNotNil(links.link)
        up = false
        links.mint()
        links.stop()
        XCTAssertNil(links.link, "an expiring code never stays up when its renewal can't be sent")
        XCTAssertTrue(links.note?.contains("can't reach") == true)
    }

    func testAReplyAfterTheStepEndsIsDropped() {
        let (links, sent) = links { _ in nil }
        links.mint()
        links.stop()
        XCTAssertTrue(links.fromBrain(["type": "devices.link", "id": sent()[0]["id"]!, "code": "K7Q2XP", "url": "https://brain.example/link/K7Q2XP"]))
        XCTAssertNil(links.link, "a late code would schedule renewals after the step ends")
    }

    func testOnlyTheNewestRequestCountsAndOnlyHttpsPagesBecomeCodes() throws {
        let (links, sent) = links { _ in nil }
        links.mint()
        links.mint()
        XCTAssertEqual(sent().count, 1)
        let first = try XCTUnwrap(sent().first?["id"] as? String)
        links.fromBrain(["type": "devices.link", "id": first, "error": "rate_limited"])
        XCTAssertTrue(links.note?.contains("Too many codes") == true)

        links.mint()
        links.mint()
        XCTAssertEqual(sent().count, 2)
        XCTAssertNil(links.note, "the pending retry replaces the previous failure")
        let second = try XCTUnwrap(sent().last?["id"] as? String)
        XCTAssertNotEqual(first, second)
        XCTAssertTrue(links.fromBrain(["type": "devices.link", "id": first, "code": "AAAAAA", "url": "https://x/link/AAAAAA"]))
        XCTAssertNil(links.link)
        links.fromBrain(["type": "devices.link", "id": second, "code": "BBBBBB", "url": "javascript:alert(1)"])
        XCTAssertNil(links.link)
        XCTAssertNotNil(links.note)

        links.mint()
        XCTAssertEqual(sent().count, 3)
        let third = try XCTUnwrap(sent().last?["id"] as? String)
        links.fromBrain(["type": "devices.link", "id": third, "code": "K7Q2XP", "url": "https://x/link/K7Q2XP"])
        XCTAssertEqual(links.link?.shown, "K7Q-2XP")
        XCTAssertNil(links.note)
        links.stop()
    }

    func testTheDevicePushTicksRowsOff() {
        let (links, _) = links()
        XCTAssertTrue(links.added(.mac))
        XCTAssertFalse(links.added(.iphone))
        let handled = links.fromBrain(["type": "devices", "devices": [
            ["id": "a", "kind": "mac", "name": "This MacBook", "this": true],
            ["id": "b", "kind": "ios", "name": "Karanvir's iPhone"],
            ["id": "c", "name": "New device"],
        ]])
        XCTAssertFalse(handled, "Home hears the push too")
        XCTAssertTrue(links.added(.iphone))
        XCTAssertFalse(links.added(.computer), "the Mac itself and a device without a hello don't count")
        XCTAssertEqual(links.name(.iphone), "Karanvir's iPhone")
        XCTAssertEqual(links.name(.mac), "This MacBook")
        links.fromBrain(["type": "devices", "devices": [["id": "d", "kind": "windows", "name": "Karanvir's PC"]]])
        XCTAssertEqual(links.name(.computer), "Karanvir's PC")
        XCTAssertTrue(links.anyAdded(tv: TVPairing()))
    }

    func testAJoinIsAnsweredOnceAndAllowOnlyByAPersonsTap() {
        var tapped = false
        let joins = DeviceJoins(isHardwareTap: { _ in tapped })
        joins.presents = false
        var sent: [[String: Any]] = []
        joins.send = { message, _ in sent.append(message) }
        let expires = Date(timeIntervalSince1970: 4_102_444_800)
        let join: [String: Any] = ["type": "devices.join", "join": "j1", "device": ["id": "pc", "kind": "windows", "name": "Karanvir's PC", "fingerprint": "EDRC-YZAU-6KT4-OQPD"], "expires_at": expires.timeIntervalSince1970 * 1000]
        XCTAssertTrue(joins.fromBrain(join))
        XCTAssertTrue(joins.fromBrain(join))
        XCTAssertEqual(joins.joins, [DeviceJoins.Join(id: "j1", name: "Karanvir's PC", kind: .windows, fingerprint: "EDRC-YZAU-6KT4-OQPD", expires: expires)])
        joins.answer(join: "j1", allow: true)
        XCTAssertNotNil(joins.current, "an Allow that isn't a person's own click or key does nothing")
        tapped = true
        joins.answer(join: "j1", allow: true)
        joins.answer(join: "j1", allow: false)
        joins.fromBrain(join)
        XCTAssertNil(joins.current, "an answered join isn't asked again when the brain repeats it")
        let answers = sent.filter { $0["type"] as? String == "devices.join.answer" }
        XCTAssertEqual(answers.count, 1)
        XCTAssertEqual(answers.first?["allow"] as? Bool, true)
        XCTAssertEqual(answers.first?["fingerprint"] as? String, "EDRC-YZAU-6KT4-OQPD", "the answer echoes the fingerprint the person compared")
        XCTAssertTrue(joins.fromBrain(["type": "devices.join.cleared", "id": answers[0]["id"]!, "join": "j1", "outcome": "allowed"]))
        XCTAssertFalse(joins.fromBrain(["type": "devices", "devices": []]), "everything else is left for the others")
    }

    func testAnExpiredOrUnsentJoinIsNotLost() {
        let joins = DeviceJoins()
        joins.presents = false
        var reachable = false
        var sent = 0
        joins.send = { _, failed in sent += 1; if !reachable { failed() } }
        let late: [String: Any] = ["type": "devices.join", "join": "old", "device": ["name": "Old PC", "fingerprint": "R4TN-7CWE-MQ3K-PZ2A"], "expires_at": 1000.0]
        joins.fromBrain(late)
        XCTAssertNil(joins.current, "a join that already ran out is never asked")
        XCTAssertTrue(joins.fromBrain(["type": "devices.join", "join": "bare", "device": ["name": "PC"], "expires_at": 4_102_444_800_000.0]))
        XCTAssertNil(joins.current, "a join without a fingerprint can't be decided, so it isn't asked")
        joins.fromBrain(["type": "devices.join", "join": "j2", "device": ["name": "Karanvir's PC", "fingerprint": "EDRC-YZAU-6KT4-OQPD"], "expires_at": 4_102_444_800_000.0])
        joins.answer(join: "j2", allow: false)
        XCTAssertEqual(joins.current?.id, "j2", "an answer that didn't send asks again")
        XCTAssertNotNil(joins.note)
        reachable = true
        joins.answer(join: "j2", allow: false)
        XCTAssertNil(joins.current)
        XCTAssertEqual(sent, 2)
    }

    func testLinkCodesAreToldApartFromInvites() {
        XCTAssertTrue(Account.isLinkCode("K7Q-2XP"))
        XCTAssertTrue(Account.isLinkCode(" k7q 2xp "))
        XCTAssertFalse(Account.isLinkCode("REMY-7K2D-QX9P"))
        XCTAssertFalse(Account.isLinkCode("K7Q2X0"), "0 isn't in the alphabet")
        XCTAssertNotEqual(Account.RedeemError.usedUp.message(link: true), Account.RedeemError.usedUp.message())
    }

    func testProgrammaticButtonActivationAndMissingInputCannotAllow() {
        let joins = DeviceJoins()
        joins.presents = false
        var sent = 0
        joins.send = { _, _ in sent += 1 }
        joins.fromBrain(["type": "devices.join", "join": "j1", "device": ["fingerprint": "EDRC-YZAU-6KT4-OQPD"], "expires_at": 4_102_444_800_000.0])
        joins.answer(join: "j1", allow: true)
        XCTAssertEqual(sent, 0)
        XCTAssertEqual(joins.current?.id, "j1")

        _ = NSApplication.shared
        let button = DeviceJoinAllowButton(frame: .zero)
        var activated = false
        button.onAllow = { _ in activated = true }
        button.performClick(nil)
        XCTAssertFalse(activated)
    }

    func testARejectedAnswerRetriesOnlyThatAttemptAndAClearWinsOverLateFailure() throws {
        let joins = DeviceJoins()
        joins.presents = false
        var sent: [(String, () -> Void)] = []
        joins.send = { message, failed in
            if let id = message["id"] as? String { sent.append((id, failed)) }
        }
        let join: [String: Any] = ["type": "devices.join", "join": "j1", "device": ["fingerprint": "EDRC-YZAU-6KT4-OQPD"], "expires_at": 4_102_444_800_000.0]
        joins.fromBrain(join)
        joins.answer(join: "j1", allow: false)
        let first = try XCTUnwrap(sent.first)
        XCTAssertFalse(joins.fromBrain(["type": "error", "id": "different-request"]))
        XCTAssertTrue(joins.fromBrain(["type": "error", "id": first.0]))
        XCTAssertEqual(joins.current?.id, "j1")
        XCTAssertNotNil(joins.note)
        joins.answer(join: "j1", allow: false)
        let second = try XCTUnwrap(sent.dropFirst().first)
        first.1()
        XCTAssertNil(joins.current, "the first attempt can't reopen the second")
        joins.fromBrain(["type": "devices.join.cleared", "join": "j1", "outcome": "denied"])
        second.1()
        joins.fromBrain(join)
        XCTAssertNil(joins.current, "the clear wins over a delayed failure and a replay")
        XCTAssertNil(joins.note)
        XCTAssertEqual(sent.count, 2)
    }

    func testPendingAndFailedAnswersExpireWithoutReopening() throws {
        let joins = DeviceJoins()
        joins.presents = false
        let start = Date(timeIntervalSince1970: 2_000)
        var now = start
        joins.now = { now }
        var failed: (() -> Void)?
        joins.send = { _, failure in failed = failure }
        for id in ["sending", "waiting", "queued"] {
            joins.fromBrain(["type": "devices.join", "join": id, "device": ["fingerprint": "EDRC-YZAU-6KT4-OQPD"], "expires_at": 2_001_000.0])
        }
        joins.answer(join: "sending", allow: false)
        let firstFailure = try XCTUnwrap(failed)
        now = start.addingTimeInterval(1)
        joins.answer(join: "waiting", allow: false)
        XCTAssertNil(joins.current, "answering an expired join also prunes the expired queue")
        firstFailure()
        XCTAssertNil(joins.current)
        XCTAssertNil(joins.note)
    }

    func testAClearBeforeTheReconnectReplayStillSuppressesTheJoin() {
        let joins = DeviceJoins()
        joins.presents = false
        joins.now = { Date(timeIntervalSince1970: 2_000) }
        joins.fromBrain(["type": "devices.join.cleared", "join": "j1", "outcome": "denied"])
        joins.fromBrain(["type": "devices.join", "join": "j1", "device": ["fingerprint": "EDRC-YZAU-6KT4-OQPD"], "expires_at": 2_001_000.0])
        XCTAssertNil(joins.current)
    }

    func testReconnectCanReplayUnacknowledgedButNotClearedJoins() throws {
        let joins = DeviceJoins()
        joins.presents = false
        var failures: [() -> Void] = []
        joins.send = { _, failed in failures.append(failed) }
        let device = ["fingerprint": "EDRC-YZAU-6KT4-OQPD"]
        let cleared: [String: Any] = ["type": "devices.join", "join": "cleared", "device": device, "expires_at": 4_102_444_800_000.0]
        let unacknowledged: [String: Any] = ["type": "devices.join", "join": "unacknowledged", "device": device, "expires_at": 4_102_444_800_000.0]
        joins.fromBrain(cleared)
        joins.answer(join: "cleared", allow: false)
        joins.fromBrain(["type": "devices.join.cleared", "join": "cleared", "outcome": "denied"])
        joins.fromBrain(unacknowledged)
        joins.answer(join: "unacknowledged", allow: false)
        joins.disconnected()
        let lateFailure = try XCTUnwrap(failures.dropFirst().first)
        lateFailure()
        XCTAssertNil(joins.current, "a stale send callback does not answer for the brain")
        joins.fromBrain(cleared)
        joins.fromBrain(unacknowledged)
        XCTAssertEqual(joins.joins.map(\.id), ["unacknowledged"])
        XCTAssertEqual(failures.count, 2, "replay asks again without automatically resending either decision")
    }

    func testStoppingTheBrainReleasesAnUnacknowledgedJoinBeforeRestart() {
        let joins = DeviceJoins()
        joins.presents = false
        var sends = 0
        joins.send = { _, _ in sends += 1 }
        let brain = BrainLink(tools: NodeTools(consent: LocalConsent()))
        brain.onConnected = { up in
            if !up { joins.disconnected() }
        }
        brain.handle(.object(["type": .string("ready")]))
        let join: [String: Any] = ["type": "devices.join", "join": "j1", "device": ["fingerprint": "EDRC-YZAU-6KT4-OQPD"], "expires_at": 4_102_444_800_000.0]
        joins.fromBrain(join)
        joins.answer(join: "j1", allow: false)
        XCTAssertNil(joins.current)

        brain.stop()
        XCTAssertFalse(brain.connected)
        joins.fromBrain(join)
        XCTAssertEqual(joins.current?.id, "j1")
        XCTAssertEqual(sends, 1)
    }

    func testClosingThePromptDeniesOnlyTheDisplayedJoin() throws {
        let joins = DeviceJoins()
        joins.presents = false
        var sent: [[String: Any]] = []
        joins.send = { message, _ in sent.append(message) }
        for id in ["first", "next"] {
            joins.fromBrain(["type": "devices.join", "join": id, "device": ["fingerprint": "EDRC-YZAU-6KT4-OQPD"], "expires_at": 4_102_444_800_000.0])
        }
        joins.closePrompt()
        XCTAssertEqual(joins.current?.id, "next")
        XCTAssertEqual(sent.count, 1)
        let denial = try XCTUnwrap(sent.first)
        XCTAssertEqual(denial["join"] as? String, "first")
        XCTAssertEqual(denial["allow"] as? Bool, false)
        joins.fromBrain(["type": "devices.join.cleared", "join": "next"])
        joins.closePrompt()
        XCTAssertEqual(sent.count, 1, "closing an empty prompt does not deny again")
    }

    func testSuccessfulRedeemThatNeedsRelinkContinuesOnboarding() async throws {
        let defaults = try isolatedDefaults()
        defaults.set(true, forKey: "tv.enabled")
        let onboarding = Onboarding(defaults: defaults)
        XCTAssertTrue(onboarding.tvEnabled)
        onboarding.steps = [.signIn, .hello]
        onboarding.code = "REMY-7K2D-QX9P"
        await onboarding.redeem(using: { _ in .relink })
        XCTAssertEqual(onboarding.step, .hello)
        XCTAssertEqual(defaults.string(forKey: Onboarding.stepKey), Onboarding.Step.hello.key)
        XCTAssertNil(onboarding.codeError)
    }

    func testCancelDiscardsAnInFlightSuccessfulRedeem() async throws {
        let defaults = try isolatedDefaults()
        defaults.set(false, forKey: "tv.enabled")
        let onboarding = Onboarding(defaults: defaults)
        XCTAssertFalse(onboarding.tvEnabled)
        onboarding.steps = [.signIn, .hello]
        onboarding.code = "K7Q-2XP"
        var codes: [String] = []
        var reply: CheckedContinuation<Account.Redeemed, Never>?
        let redeem = Task {
            await onboarding.redeem(using: { code in
                codes.append(code)
                if codes.count == 1 { return .waiting(until: .distantFuture, fingerprint: "EDRC-YZAU-6KT4-OQPD") }
                return await withCheckedContinuation { reply = $0 }
            }, pollEvery: .zero)
        }
        for _ in 0..<100 where reply == nil { try? await Task.sleep(for: .milliseconds(5)) }
        XCTAssertEqual(codes, ["K7Q-2XP", "K7Q-2XP"])
        XCTAssertTrue(onboarding.waitingForAllow)
        onboarding.cancelWaiting()
        reply?.resume(returning: .signedIn)
        await redeem.value
        XCTAssertEqual(onboarding.step, .signIn)
        XCTAssertNil(defaults.object(forKey: Onboarding.stepKey))
        XCTAssertFalse(onboarding.waitingForAllow)
        XCTAssertFalse(onboarding.redeeming)
        XCTAssertNil(onboarding.codeError)
    }

    func testAnExpiredRedeemDoesNotPollAgainOrAdvance() async throws {
        let defaults = try isolatedDefaults()
        let onboarding = Onboarding(defaults: defaults)
        onboarding.steps = [.signIn, .hello]
        onboarding.code = "K7Q-2XP"
        var tries = 0
        await onboarding.redeem(using: { _ in
            tries += 1
            return tries == 1 ? .waiting(until: .distantPast, fingerprint: nil) : .signedIn
        }, pollEvery: .zero)
        XCTAssertEqual(tries, 1)
        XCTAssertEqual(onboarding.step, .signIn)
        XCTAssertNil(defaults.object(forKey: Onboarding.stepKey))
        XCTAssertEqual(onboarding.codeError, Account.RedeemError.usedUp.message(link: true))
    }

    func testFinalRedeemPicksUpAnAllowJustBeforeExpiry() async throws {
        let onboarding = Onboarding(defaults: try isolatedDefaults())
        onboarding.steps = [.signIn, .hello]
        onboarding.code = "K7Q-2XP"
        var tries = 0
        await onboarding.redeem(using: { _ in
            tries += 1
            return tries == 1 ? .waiting(until: Date().addingTimeInterval(1), fingerprint: nil) : .signedIn
        })
        XCTAssertEqual(tries, 2)
        XCTAssertEqual(onboarding.step, .hello)
        XCTAssertNil(onboarding.codeError)
    }

    func testTheDevicesStepShowsOnlyWhenTheBrainCanLinkDevices() throws {
        let onboarding = Onboarding(check: { _ in true }, prompts: { _ in false }, defaults: try isolatedDefaults())
        onboarding.steps = [.apps, .devices, .hello]
        XCTAssertEqual(onboarding.shown, [.apps, .hello])
        onboarding.advance()
        XCTAssertEqual(onboarding.step, .hello, "skipped without devices.link")
        onboarding.index = 0
        onboarding.devicesEnabled = true
        XCTAssertEqual(onboarding.shown, [.apps, .devices, .hello])
        onboarding.advance()
        XCTAssertEqual(onboarding.step, .devices)
        onboarding.advance()
    }

    func testFirstRunOffersDevicesAfterAppsAndNamesEachStep() {
        let steps = Onboarding.plan(account: .signedOut, missing: [.microphone, .accessibility], resuming: false)
        XCTAssertEqual(steps, [.signIn, .permission(.microphone), .permission(.accessibility), .email, .watch, .apps, .devices, .hello])
        XCTAssertEqual(Array(NSOrderedSet(array: steps.map(\.name))) as? [String], ["Welcome", "Permissions", "Email", "What to watch", "Connect your apps", "Your devices", "Try it"])
    }
}
