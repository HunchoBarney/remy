import XCTest
@testable import Remy

@MainActor
final class AppOnlyTests: XCTestCase {
    func testDockAppByDefault() throws {
        let plist = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("Info.plist")
        let data = try PropertyListSerialization.propertyList(from: Data(contentsOf: plist), format: nil) as? [String: Any]
        XCTAssertNotEqual(data?["LSUIElement"] as? Bool, true)
    }

    func testInterruptedSetupAndCompletedUpgradeNeverAskForVoicePermissions() {
        let name = "AppOnlyTests-\(UUID())"
        let defaults = UserDefaults(suiteName: name)!
        defer { defaults.removePersistentDomain(forName: name) }
        var checked = false
        func launch(_ account: Account.Status) -> [Onboarding.Step] {
            Onboarding.steps(account: account, defaults: defaults) {
                checked = true
                return [.microphone, .accessibility]
            }
        }
        let fresh = launch(.signedOut)
        XCTAssertEqual(fresh.prefix(2), [.signIn, .privacy])
        XCTAssertFalse(fresh.contains(.permission(.microphone)))
        XCTAssertFalse(fresh.contains(.hello))
        XCTAssertEqual(fresh, [.signIn, .privacy, .email, .watch, .apps, .devices])
        defaults.set(true, forKey: Onboarding.emailConnectedKey)
        XCTAssertEqual(launch(.signedOut), [.signIn, .privacy, .watch, .apps, .devices])
        defaults.removeObject(forKey: Onboarding.emailConnectedKey)
        defaults.set("permission.microphone", forKey: Onboarding.stepKey)
        XCTAssertFalse(launch(.signedIn).contains(.permission(.microphone)))
        defaults.set(true, forKey: Onboarding.doneKey)
        defaults.removeObject(forKey: Onboarding.stepKey)
        XCTAssertTrue(launch(.signedIn).isEmpty)
        XCTAssertFalse(checked)
    }

    func testHomeOpensBeforeTheSignInCheckOnlyOnceSetUpAndSignedIn() {
        let name = "AppOnlyTests-\(UUID())"
        let defaults = UserDefaults(suiteName: name)!
        defer { defaults.removePersistentDomain(forName: name) }
        XCTAssertFalse(Onboarding.opensHome(signIn: "token", defaults: defaults))
        defaults.set(true, forKey: Onboarding.doneKey)
        XCTAssertTrue(Onboarding.opensHome(signIn: "token", defaults: defaults))
        XCTAssertFalse(Onboarding.opensHome(signIn: nil, defaults: defaults))
    }

    /// The app-only and legacy launches share first run's link lifecycle (JARA-383 383-A): each launch's brain hooks call it.
    func testBothLaunchesRouteFirstRunThroughTheSharedLinkLifecycle() throws {
        let source = try String(contentsOf: URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("Sources/Remy/RemyApp.swift"), encoding: .utf8)
        XCTAssertEqual(source.components(separatedBy: "onboarding.brainConnected(up)").count - 1, 2)
        XCTAssertEqual(source.components(separatedBy: "onboarding.fromBrainLink(object)").count - 1, 2)
        XCTAssertFalse(source.contains("onboarding.apps.fromBrain("))
    }

    func testOldWorkerCannotDispatchEvenUnknownTools() async {
        let brain = BrainLink()
        for tool in ["computer", "type_focused", "screen", "future_tool"] {
            for run in [nil, "agent"] as [String?] {
                let result = await brain.dispatchCall(tool, [:], run: run, slot: 0, label: "Test") { _, _, _ in
                    XCTFail("Executed \(tool)")
                    return NodeResult()
                }
                XCTAssertFalse(result.ok)
            }
        }
    }

    func testNotNowSurvivesRelaunchAndOtherGrantsAreIndependent() {
        let name = "AppOnlyTests-\(UUID())"
        let defaults = UserDefaults(suiteName: name)!
        defer { defaults.removePersistentDomain(forName: name) }
        let setup = Onboarding(check: { _ in false }, defaults: defaults)
        setup.steps = [.permission(.microphone)]
        setup.skipPermission()
        let next = Onboarding.steps(account: .signedIn, defaults: defaults, appOnly: false) { [.microphone, .accessibility] }
        XCTAssertFalse(next.contains(.permission(.microphone)))
        XCTAssertTrue(next.contains(.permission(.accessibility)))
    }

    func testUnavailableFinalDeviceStepCompletesOnce() {
        let name = "AppOnlyTests-\(UUID())"
        let defaults = UserDefaults(suiteName: name)!
        defer { defaults.removePersistentDomain(forName: name) }
        let setup = Onboarding(defaults: defaults)
        var events: [String] = []
        setup.embed([.privacy, .devices], start: { events.append("start") }, completed: { events.append("home") })
        setup.advance()
        setup.advance()
        XCTAssertEqual(events, ["start", "home"])
        XCTAssertTrue(defaults.bool(forKey: Onboarding.doneKey))
        XCTAssertNil(defaults.string(forKey: Onboarding.stepKey))
    }
}
