import Foundation
import Testing
@testable import Remy

/// 11-30: BrainLinkReceiptsTests' reply fixtures landed in Karanvir's ~/Library/Logs/Remy/requests.jsonl through
/// RequestLog.shared. A test process never writes there.
struct RequestLogTests {
    @Test func aTestNeverWritesThePersonsLog() {
        let person = FileManager.default.homeDirectoryForCurrentUser.appending(path: "Library/Logs/Remy").standardizedFileURL.path
        #expect(RequestLog.underTest)
        #expect(!RequestLog.folder.standardizedFileURL.path.hasPrefix(person))
        #expect(!RequestLog.shared.file.standardizedFileURL.path.hasPrefix(person))
        #expect(!RequestLog(directory: URL(fileURLWithPath: person)).file.standardizedFileURL.path.hasPrefix(person))
        let own = FileManager.default.temporaryDirectory.appending(path: "remy-log-\(UUID().uuidString)")
        #expect(RequestLog(directory: own).file == own.appending(path: "requests.jsonl"))
    }
}
