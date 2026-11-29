import Testing
@testable import Remy

struct KeychainMigrationTests {
    @Test func requiresBothReleaseOptInAndTeamID() {
        for (enabled, teamID) in [(false, "FIXTURE"), (true, nil), (true, "")] {
            Keychain.migrateLegacy("fixture", teamID: teamID, enabled: enabled, add: { _ in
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
            Keychain.migrateLegacy("fixture", teamID: "FIXTURE", enabled: true, add: { value in
                #expect(value == "fixture")
                steps.append("add")
                return added
            }, readBack: {
                steps.append("read")
                return confirmed
            }, removeLegacy: {
                steps.append("delete")
            })
            #expect(steps == (!added ? ["add"] : confirmed == "fixture" ? ["add", "read", "delete"] : ["add", "read"]))
        }
    }
}
