import Foundation
import Testing
@testable import Remy

struct MacTranscriptTests {
    /// Off by default, the Mac hears nothing itself and never gets as far as asking for Speech Recognition.
    @Test func singleCommandsOnTheMacAreOffUntilTheFlagIsSet() async throws {
        let suite = "remy-mac-transcript-\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        #expect(defaults.object(forKey: StreamingMacTranscript.flag) == nil)
        #expect(await StreamingMacTranscript.prepare(defaults) == false)
    }
}
