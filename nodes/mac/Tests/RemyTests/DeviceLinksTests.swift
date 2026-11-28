import XCTest
@testable import Remy

@MainActor
final class DeviceLinksTests: XCTestCase {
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

    func testOnlyTheNewestRequestCountsAndOnlyHttpsPagesBecomeCodes() {
        let (links, sent) = links { _ in nil }
        links.mint()
        links.mint()
        let first = sent()[0]["id"] as! String, second = sent()[1]["id"] as! String
        XCTAssertTrue(links.fromBrain(["type": "devices.link", "id": first, "code": "AAAAAA", "url": "https://x/link/AAAAAA"]))
        XCTAssertNil(links.link)
        links.fromBrain(["type": "devices.link", "id": second, "code": "BBBBBB", "url": "javascript:alert(1)"])
        XCTAssertNil(links.link)
        XCTAssertNotNil(links.note)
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

    func testLinkCodesAreToldApartFromInvites() {
        XCTAssertTrue(Account.isLinkCode("K7Q-2XP"))
        XCTAssertTrue(Account.isLinkCode(" k7q 2xp "))
        XCTAssertFalse(Account.isLinkCode("REMY-7K2D-QX9P"))
        XCTAssertFalse(Account.isLinkCode("K7Q2X0"), "0 isn't in the alphabet")
        XCTAssertNotEqual(Account.RedeemError.usedUp.message(link: true), Account.RedeemError.usedUp.message())
    }

    func testTheDevicesStepShowsOnlyWhenTheBrainCanLinkDevices() {
        let onboarding = Onboarding(check: { _ in true }, prompts: { _ in false }, defaults: UserDefaults(suiteName: "remy.devices.gate.\(UUID().uuidString)")!)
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
        XCTAssertEqual(steps, [.signIn, .permission(.microphone), .permission(.accessibility), .apps, .devices, .hello])
        XCTAssertEqual(Array(NSOrderedSet(array: steps.map(\.name))) as? [String], ["Welcome", "Permissions", "Connect your apps", "Your devices", "Try it"])
    }
}
