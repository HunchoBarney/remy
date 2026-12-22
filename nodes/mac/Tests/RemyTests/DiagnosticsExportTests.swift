import Foundation
import XCTest
@testable import Remy

final class DiagnosticsExportTests: XCTestCase {
    @MainActor
    func testDefaultExportIncludesMetadataButNotDiagnosticContentOrRequestHistory() async throws {
        let fm = FileManager.default
        let root = fm.temporaryDirectory.appending(path: UUID().uuidString, directoryHint: .isDirectory)
        defer { try? fm.removeItem(at: root) }
        let requests = root.appending(path: "requests", directoryHint: .isDirectory)
        let diagnostics = root.appending(path: "diagnostics", directoryHint: .isDirectory)
        try fm.createDirectory(at: requests, withIntermediateDirectories: true)
        try fm.createDirectory(at: diagnostics, withIntermediateDirectories: true)
        try "request-fixture".write(to: requests.appending(path: "requests.jsonl"), atomically: true, encoding: .utf8)
        try "connection-fixture".write(to: requests.appending(path: "connections.jsonl"), atomically: true, encoding: .utf8)
        try "diagnostic-fixture".write(to: diagnostics.appending(path: "diagnostic-1.json"), atomically: true, encoding: .utf8)
        let zip = root.appending(path: "Chosen destination.zip")
        var composed = 0
        let logs = [Diagnostics.LogEntry(metadata: "metadata-fixture") {
            composed += 1
            return "message-fixture"
        }]

        try Diagnostics.writeArchive(to: zip, includeContents: DiagnosticsExportOptions().includeContents,
                                     diagnostics: diagnostics, requests: requests, logs: { logs })

        let report = try unzip(zip, entry: "Remy Logs/report.txt")
        XCTAssertTrue(report.contains("metadata-fixture"))
        XCTAssertTrue(report.contains("reports on disk: 1"))
        XCTAssertFalse(report.contains("diagnostic-fixture"))
        XCTAssertFalse(report.contains("message-fixture"))
        XCTAssertFalse(try unzip(zip).contains("requests.jsonl"))
        XCTAssertEqual(try unzip(zip, entry: "Remy Logs/connections.jsonl"), "connection-fixture")
        XCTAssertEqual(composed, 0)

        try Diagnostics.writeArchive(to: zip, includeContents: true, diagnostics: diagnostics, requests: requests, logs: { logs })

        let full = try unzip(zip, entry: "Remy Logs/report.txt")
        XCTAssertTrue(full.contains("diagnostic-fixture"))
        XCTAssertTrue(full.contains("message-fixture"))
        XCTAssertEqual(try unzip(zip, entry: "Remy Logs/requests.jsonl"), "request-fixture")
        XCTAssertEqual(composed, 1)
    }

    private func unzip(_ zip: URL, entry: String? = nil) throws -> String {
        let process = Process()
        process.executableURL = URL(filePath: "/usr/bin/unzip")
        process.arguments = entry.map { ["-p", zip.path, $0] } ?? ["-Z1", zip.path]
        let output = Pipe()
        process.standardOutput = output
        process.standardError = FileHandle.nullDevice
        try process.run()
        let data = output.fileHandleForReading.readDataToEndOfFile()
        process.waitUntilExit()
        XCTAssertEqual(process.terminationStatus, 0)
        return String(decoding: data, as: UTF8.self)
    }
}
