import Foundation
import Testing
@testable import Remy

struct TVPairingSlotTests {
    @Test func confirmationCannotFollowAReplacementAtTheSameAddress() throws {
        let suite = "tv-revision-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        defaults.set("10.0.0.2", forKey: "tv.host")
        defaults.set(true, forKey: "tv.enabled")
        let original = try #require(TVPairingSlot.withRevision(defaults) { $0 })
        #expect(TVPairingSlot.withRevision(defaults) { $0 } == original)
        TVPairingSlot.replace(defaults) { defaults.set("10.0.0.2", forKey: "tv.host") }
        let replacement = try #require(TVPairingSlot.withRevision(defaults) { $0 })
        #expect(original != replacement)
        var cleanups = 0
        for invalid in ["", original] {
            #expect(!TVPairingSlot.forget(defaults, revision: invalid) { cleanups += 1 })
        }
        #expect(cleanups == 0)
        #expect(defaults.string(forKey: "tv.host") == "10.0.0.2")
        #expect(TVPairingSlot.forget(defaults, revision: replacement) { cleanups += 1 })
        #expect(!TVPairingSlot.forget(defaults, revision: replacement) { cleanups += 1 })
        #expect(cleanups == 1)
        #expect(TVPairingSlot.withRevision(defaults) { $0 } == nil)
        #expect(defaults.string(forKey: "tv.host") == nil)
        #expect(defaults.bool(forKey: "tv.enabled"))
    }
}
