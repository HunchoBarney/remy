import Testing
@testable import Remy

struct KeychainMigrationTests {
    @Test func requiresBothReleaseOptInAndTeamID() {
        for (enabled, teamID) in [(false, "FIXTURE"), (true, nil), (true, "")] {
            Keychain.migrateLegacy("fixture", teamID: teamID, enabled: enabled, withoutUI: { _ in
                Issue.record("Must not change the Keychain UI policy")
                return false
            }, add: { _ in
                Issue.record("Must not create a protected item")
                return false
            }, readBack: {
                Issue.record("Must not read a protected item")
                return nil
            }, removeLegacy: {
                Issue.record("Must keep the existing item")
            })
        }
    }

    @Test func deletesLegacyOnlyAfterMatchingReadBack() {
        for (added, confirmed) in [(false, "fixture"), (true, nil), (true, "different"), (true, "fixture")] {
            var steps = [String]()
            Keychain.migrateLegacy("fixture", teamID: "FIXTURE", enabled: true, withoutUI: { operation in
                steps.append("disable UI")
                defer { steps.append("restore UI") }
                return operation()
            }, add: { value in
                #expect(value == "fixture")
                steps.append("add")
                return added
            }, readBack: {
                steps.append("read")
                return confirmed
            }, removeLegacy: {
                steps.append("delete")
            })
            var expected = ["disable UI", "add"]
            if added { expected.append("read") }
            expected.append("restore UI")
            if added && confirmed == "fixture" { expected.append("delete") }
            #expect(steps == expected)
        }
    }

    @Test func leavesLegacyUntouchedWhenUIDisablingFails() {
        Keychain.migrateLegacy("fixture", teamID: "FIXTURE", enabled: true, withoutUI: { _ in false }, add: { _ in
            Issue.record("Must not create a protected item with UI enabled")
            return true
        }, readBack: {
            Issue.record("Must not read a protected item with UI enabled")
            return "fixture"
        }, removeLegacy: {
            Issue.record("Must keep the existing item")
        })
    }
}
