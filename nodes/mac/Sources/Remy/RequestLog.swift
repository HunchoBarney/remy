import Foundation
import Synchronization

/// What was said and done, one JSON line per event, in
/// ~/Library/Logs/Remy/requests.jsonl on this Mac only, so a session can be
/// reviewed afterwards. It never leaves the Mac and rolls over at 5 MB.
final class RequestLog: @unchecked Sendable {
    static let shared: RequestLog = {
        #if DEBUG
        if let directory { return RequestLog(directory: directory) }
        #endif
        return RequestLog()
    }()

    /// How connecting went (ConnectionLog): its own file, so a long outage never rolls his requests over. Nothing personal goes in it.
    static let connections: RequestLog = {
        #if DEBUG
        if let directory { return RequestLog(directory: directory, name: "connections") }
        #endif
        return RequestLog(name: "connections")
    }()

    #if DEBUG
    /// A debug harness sets this before the first write, so its log stays out of the person's.
    nonisolated(unsafe) static var directory: URL?
    #endif

    private let queue = DispatchQueue(label: "com.karanvirkang.remy.request-log", qos: .utility)
    let file: URL
    private static let limit = 5 << 20
    /// The ids of the latest requests, newest last, for Send Feedback.
    private let recent = Mutex<[String]>([])

    /// The person's log folder, ~/Library/Logs/Remy. A test process gets its own temporary folder instead.
    static let folder = underTest ? FileManager.default.temporaryDirectory.appending(path: "RemyTestLogs-\(ProcessInfo.processInfo.processIdentifier)")
        : person

    private static let person = FileManager.default.homeDirectoryForCurrentUser.appending(path: "Library/Logs/Remy")

    /// Whether this process runs tests (XCTest, or Swift Testing through SwiftPM's helper). The app never links XCTest.
    static let underTest: Bool = {
        let info = ProcessInfo.processInfo
        return NSClassFromString("XCTestCase") != nil || info.environment["XCTestConfigurationFilePath"] != nil
            || info.environment["XCTestBundlePath"] != nil || info.processName == "xctest" || info.processName.hasPrefix("swiftpm-testing-helper")
    }()

    /// A test that names the person's folder gets its own instead, so fixtures never land in his log.
    init(directory: URL = RequestLog.folder, name: String = "requests") {
        let refused = Self.underTest && directory.standardizedFileURL.path == Self.person.standardizedFileURL.path
        file = (refused ? Self.folder : directory).appending(path: name + ".jsonl")
    }

    func write(_ event: String, _ fields: [String: Any]) {
        if event == "request" || event == "lane", let id = fields["id"] as? String {
            recent.withLock { ids in
                ids.removeAll { $0 == id }
                ids.append(id)
                if ids.count > 10 { ids.removeFirst(ids.count - 10) }
            }
        }
        var line = fields
        line["event"] = event
        line["at"] = ISO8601DateFormatter.string(from: Date(), timeZone: .current, formatOptions: [.withInternetDateTime, .withFractionalSeconds])
        guard JSONSerialization.isValidJSONObject(line), var data = try? JSONSerialization.data(withJSONObject: line, options: [.sortedKeys]) else { return }
        data.append(0x0A)
        let file = file
        queue.async {
            let manager = FileManager.default
            try? manager.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
            if let size = (try? manager.attributesOfItem(atPath: file.path))?[.size] as? Int, size > Self.limit {
                let old = file.deletingPathExtension().appendingPathExtension("1.jsonl")
                try? manager.removeItem(at: old)
                try? manager.moveItem(at: file, to: old)
            }
            if let handle = try? FileHandle(forWritingTo: file) {
                defer { try? handle.close() }
                _ = try? handle.seekToEnd()
                try? handle.write(contentsOf: data)
            } else {
                manager.createFile(atPath: file.path, contents: data, attributes: [.posixPermissions: 0o600])
            }
        }
    }

    /// Up to the last 10 request ids, ids only.
    func recentRequests() -> [String] { recent.withLock { $0 } }
}
