import Foundation
import XCTest
@testable import Remy

@MainActor
final class RemyInstallTests: XCTestCase {
    func testExistingCopyMustStillVerifyAtHandoff() async throws {
        let fm = FileManager.default
        let root = fm.temporaryDirectory.resolvingSymlinksInPath().appending(path: UUID().uuidString, directoryHint: .isDirectory)
        defer { try? fm.removeItem(at: root) }
        let source = root.appending(path: "Source.app", directoryHint: .isDirectory)
        let target = root.appending(path: "Installed.app", directoryHint: .isDirectory)
        let identifier = "com.example.remy-install-test"
        let contents = source.appending(path: "Contents", directoryHint: .isDirectory)
        let executable = contents.appending(path: "MacOS/InstallFixture")
        try fm.createDirectory(at: executable.deletingLastPathComponent(), withIntermediateDirectories: true)
        try fm.copyItem(at: URL(filePath: "/usr/bin/true"), to: executable)
        let info = ["CFBundleIdentifier": identifier, "CFBundleExecutable": "InstallFixture", "CFBundlePackageType": "APPL"]
        try PropertyListSerialization.data(fromPropertyList: info, format: .xml, options: 0)
            .write(to: contents.appending(path: "Info.plist"))
        let sign = Process()
        sign.executableURL = URL(filePath: "/usr/bin/codesign")
        sign.arguments = ["--force", "--sign", "-", "--timestamp=none", source.path]
        sign.standardError = FileHandle.nullDevice
        try sign.run()
        sign.waitUntilExit()
        XCTAssertEqual(sign.terminationStatus, 0)
        try fm.copyItem(at: source, to: target)

        XCTAssertTrue(RemyInstall.matchesInstalledCopy(target, of: source, identifier: identifier))
        var opened = [URL]()
        try await RemyInstall.openVerifiedInstalledCopy(target, of: source, identifier: identifier) { opened.append($0) }
        XCTAssertEqual(opened, [target])

        try fm.removeItem(at: target.appending(path: "Contents/MacOS/InstallFixture"))
        do {
            try await RemyInstall.openVerifiedInstalledCopy(target, of: source, identifier: identifier) { opened.append($0) }
            XCTFail("A copy that no longer verifies must not open")
        } catch let error as CocoaError {
            XCTAssertEqual(error.code, .fileReadCorruptFile)
        }
        XCTAssertEqual(opened, [target])
    }
}
