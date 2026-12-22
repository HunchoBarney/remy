import CryptoKit
import Foundation
import Security
import Testing
@testable import Remy

struct CuaDependencySealTests {
    @Test func verifiesTheRunningCodeIdentity() {
        #expect(CuaDependency.runningRequirement() != nil)
    }

    @Test func matchingThePlistHashDoesNotAuthorizeAnUnsealedDriver() throws {
        let fileManager = FileManager.default
        let directory = fileManager.temporaryDirectory.appending(path: UUID().uuidString)
        let bundle = directory.appending(path: "CuaSealFixture.APP")
        let contents = bundle.appending(path: "Contents")
        let bin = contents.appending(path: "MacOS")
        let resources = contents.appending(path: "Resources")
        try fileManager.createDirectory(at: bin, withIntermediateDirectories: true)
        defer { try? fileManager.removeItem(at: directory) }
        try fileManager.createDirectory(at: resources, withIntermediateDirectories: true)
        let executable = bin.appending(path: "CuaSealFixture")
        try fileManager.copyItem(at: URL(fileURLWithPath: "/usr/bin/true"), to: executable)
        #expect(AppBundleLayout.root(containing: executable)?.path == bundle.resolvingSymlinksInPath().path)
        #expect(AppBundleLayout.root(containing: directory.appending(path: "standalone")) == nil)

        let driver = resources.appending(path: "cua-driver")
        let plist = contents.appending(path: "Info.plist")
        func stage(_ bytes: Data) throws -> String {
            try bytes.write(to: driver)
            let hash = SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
            let info: [String: Any] = [
                "CFBundleIdentifier": "com.karanvirkang.remy.cua-seal-fixture",
                "CFBundleExecutable": "CuaSealFixture",
                "CFBundlePackageType": "APPL",
                "RemyCuaDriverSHA256": hash,
                "RemyCuaPeerCheck": false,
            ]
            try PropertyListSerialization.data(fromPropertyList: info, format: .xml, options: 0).write(to: plist)
            return hash
        }
        func sign() throws {
            let signer = Process()
            signer.executableURL = URL(fileURLWithPath: "/usr/bin/codesign")
            signer.arguments = ["--force", "--sign", "-", "--options", "runtime", bundle.path]
            try signer.run()
            signer.waitUntilExit()
            try #require(signer.terminationStatus == 0)
        }

        let originalDigest = try stage(Data("original fixture".utf8))
        try sign()
        var signedBundle: SecStaticCode?
        try #require(SecStaticCodeCreateWithPath(bundle as CFURL, [], &signedBundle) == errSecSuccess)
        let code = try #require(signedBundle)
        var information: CFDictionary?
        try #require(SecCodeCopySigningInformation(code, [], &information) == errSecSuccess)
        let hash = try #require((information as? [String: Any])?[kSecCodeInfoUnique as String] as? Data)
        let cdHash = hash.map { String(format: "%02x", $0) }.joined()
        let requirement = try #require(CuaDependency.codeRequirement("cdhash H\"\(cdHash)\""))

        let seal = try CuaDependency.verifiedBundle(bundle, for: requirement)
        #expect(seal.sha256 == originalDigest)
        #expect(!seal.peerCheck)
        let replacementDigest = try stage(Data("changed fixture".utf8))
        #expect(replacementDigest != originalDigest)
        var diagnosticRan = false
        #expect(throws: DriverConnectionError.self) {
            try ReleaseCheck.withVerifiedDriver(driver, verify: { _ in
                _ = try CuaDependency.verifiedBundle(bundle, for: requirement)
            }, check: {
                diagnosticRan = true
            })
        }
        #expect(!diagnosticRan)
        try sign()
        #expect(throws: DriverConnectionError.self) { try CuaDependency.verifiedBundle(bundle, for: requirement) }
    }

    @Test func testsNeverStartTheInstalledDriver() {
        #expect(throws: CuaDependency.installedDriverInTests) {
            try CuaDependency.verifyExecutable(CuaDependency.installedExecutable)
        }
    }

    @Test func onlyTheVerifiedBundleSuppliesPeerRequirements() {
        let peer = "CUA_DRIVER_PEER_REQUIREMENT"
        let proxy = "CUA_DRIVER_PROXY_REQUIREMENT"
        let ambient = [peer: "ambient", proxy: "ambient"]
        #expect(EmbeddedDaemon.daemonEnvironment(host: ambient)[peer] == nil)
        #expect(EmbeddedDaemon.daemonEnvironment(host: ambient)[proxy] == nil)
        let configured = EmbeddedDaemon.daemonEnvironment(host: ambient, peers: .init(host: "fixture-host", proxy: "fixture-proxy"))
        #expect(configured[peer] == "fixture-host")
        #expect(configured[proxy] == "fixture-proxy")
    }

    @Test func aDriverThatDoesNotMatchThePinIsNeverSpawned() async throws {
        let fileManager = FileManager.default
        let directory = fileManager.temporaryDirectory.appending(path: UUID().uuidString)
        try fileManager.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? fileManager.removeItem(at: directory) }
        let executable = directory.appending(path: "cua-driver")
        try "#!/bin/sh\n: > \"$0.started\"\n".write(to: executable, atomically: true, encoding: .utf8)
        try fileManager.setAttributes([.posixPermissions: 0o700], ofItemAtPath: executable.path)
        let daemon = EmbeddedDaemon(executable: executable, directory: directory.path)
        defer { daemon.stop() }
        await #expect(throws: DriverConnectionError.self) { try await daemon.start() }
        #expect(!fileManager.fileExists(atPath: executable.path + ".started"))
        #expect(daemon.socketPath == nil)
        #expect(throws: DriverConnectionError.self) { try CuaDependency.verify(executable, expectedSHA256: CuaDependency.executableSHA256) }
        let actual = SHA256.hash(data: try Data(contentsOf: executable)).map { String(format: "%02x", $0) }.joined()
        #expect(throws: Never.self) { try CuaDependency.verify(executable, expectedSHA256: actual) }
    }
}
