import CryptoKit
import Foundation
import Security
import Testing
@testable import Remy

/// KAR-249: the embedded cua-driver is trusted by Remy's signature rather than
/// a hash the bundle carries (RL-05), the Cua pin and the code agree (RL-11),
/// Vosk loads only from the app (RL-03), and the daemon is told whom to admit
/// on its socket (N-04). Signing here is ad hoc, on copies in a temporary
/// folder.
@Suite struct SigningAndPinsTests {
    private static let packageRoot = URL(fileURLWithPath: #filePath)
        .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()

    /// Stands in for the certificate that signs Remy; the fixtures can't hold its key.
    private static let remyLeaf = "f8aeb104eed4b249fe9869c0fa2d328b643dbb21"

    // MARK: RL-11

    @Test func pinJSONAndCuaDependencyAgree() throws {
        let data = try Data(contentsOf: Self.packageRoot.appendingPathComponent("ThirdParty/Cua/pin.json"))
        let pin = try #require(try JSONSerialization.jsonObject(with: data) as? [String: String])
        #expect(pin["sha256"] == CuaDependency.executableSHA256)
        #expect(pin["installed"] == CuaDependency.installedExecutable.path)
        #expect(pin["upstream_commit"] == CuaDependency.sourceRevision)
        let patch = try Data(contentsOf: Self.packageRoot.appendingPathComponent("ThirdParty/Cua")
            .appendingPathComponent(try #require(pin["patch"])))
        #expect(pin["patch_sha256"] == SHA256.hash(data: patch).map { String(format: "%02x", $0) }.joined())
    }

    // MARK: RL-05

    @Test func aSwappedEmbeddedDriverIsRefusedEvenWhenTheBundleVouchesForIt() throws {
        let app = try Self.fakeApp()
        defer { try? FileManager.default.removeItem(at: app.bundleURL) }
        let driver = try #require(CuaDependency.bundledExecutable(in: app))
        let vouched = try #require(app.object(forInfoDictionaryKey: "RemyCuaDriverSHA256") as? String)
        #expect(throws: Never.self, "the old rule, a hash the bundle vouched for, let this swap through") {
            try CuaDependency.verify(driver, expectedSHA256: vouched)
        }
        #expect(throws: (any Error).self) {
            try CuaDependency.verifyExecutable(driver, in: app, signerLeaf: Self.remyLeaf)
        }
    }

    @Test func anAdHocRemyRefusesItsEmbeddedDriver() throws {
        let app = try Self.fakeApp()
        defer { try? FileManager.default.removeItem(at: app.bundleURL) }
        let driver = try #require(CuaDependency.bundledExecutable(in: app))
        #expect(throws: (any Error).self) { try CuaDependency.verifyExecutable(driver, in: app, signerLeaf: nil) }
    }

    /// The requirement Remy builds for its embedded driver, exercised on a
    /// platform binary: the leaf read from a signature satisfies it, a
    /// different leaf or identifier doesn't, and neither does a tampered copy.
    @Test func theEmbeddedDriverRequirementBindsIdentifierAndLeaf() throws {
        let ls = try Self.copy("/bin/ls", named: "ls")
        defer { try? FileManager.default.removeItem(at: ls.deletingLastPathComponent()) }
        var code: SecStaticCode?
        #expect(SecStaticCodeCreateWithPath(ls as CFURL, [], &code) == errSecSuccess)
        let staticCode = try #require(code)
        let leaf = try #require(CodeSignature.leafCertificateSHA1(of: staticCode))
        let asLS = { (leaf: String) in
            CuaDependency.bundledRequirement(signerLeaf: leaf).replacingOccurrences(of: "\"cua-driver\"", with: "\"com.apple.ls\"")
        }
        #expect(throws: Never.self) { try CodeSignature.verify(ls, requirement: asLS(leaf)) }
        #expect(throws: Never.self) { try CuaDependency.verify(ls, requirement: asLS(leaf)) }
        #expect(throws: (any Error).self) {
            try CodeSignature.verify(ls, requirement: CuaDependency.bundledRequirement(signerLeaf: leaf))
        }
        #expect(throws: (any Error).self) { try CodeSignature.verify(ls, requirement: asLS(Self.remyLeaf)) }

        let bytes = try Data(contentsOf: ls)
        var slice: UInt64 = 0
        if bytes.prefix(4) == Data([0xCA, 0xFE, 0xBA, 0xBE]) {
            slice = bytes[16..<20].reduce(0) { $0 << 8 | UInt64($1) }
        }
        let handle = try FileHandle(forUpdating: ls)
        try handle.seek(toOffset: slice + 0x2000)
        try handle.write(contentsOf: Data([0xFF, 0xFF, 0xFF, 0xFF]))
        try handle.close()
        #expect(throws: (any Error).self) { try CodeSignature.verify(ls, requirement: asLS(leaf)) }
    }

    // MARK: RL-03

    @Test func voskLoadsOnlyFromTheAppsOwnBundle() throws {
        let app = try Self.fakeApp()
        defer { try? FileManager.default.removeItem(at: app.bundleURL) }
        #expect(Vosk.directory(bundle: app) == nil)
        let vosk = try #require(app.resourceURL).appendingPathComponent("Vosk")
        try FileManager.default.createDirectory(at: vosk.appendingPathComponent("model/am"), withIntermediateDirectories: true)
        try Data().write(to: vosk.appendingPathComponent("libvosk.dylib"))
        try Data().write(to: vosk.appendingPathComponent("model/am/final.mdl"))
        #expect(Vosk.directory(bundle: app)?.standardizedFileURL == vosk.standardizedFileURL)
        #expect(Vosk.directory() == nil, "the test runner has no Vosk of its own, and nothing else may stand in")
    }

    // MARK: N-04

    @Test func onlyTheDaemonIsToldWhoMayConnect() {
        let peers = CuaPeerRequirements(host: #"identifier "com.karanvirkang.remy" and certificate leaf = H"00""#,
                                        proxy: #"identifier "cua-driver" and certificate leaf = H"00""#)
        let daemon = EmbeddedDaemon.daemonEnvironment(host: ["CUA_DRIVER_PEER_REQUIREMENT": "always"], peers: peers)
        #expect(daemon["CUA_DRIVER_PEER_REQUIREMENT"] == peers.host)
        #expect(daemon["CUA_DRIVER_PROXY_REQUIREMENT"] == peers.proxy)
        let proxy = CuaConnection.makeProxyProcess(executable: URL(fileURLWithPath: "/usr/bin/true"), socket: "/tmp/s.sock",
                                                   hostEnvironment: ["CUA_DRIVER_PEER_REQUIREMENT": "always",
                                                                     "CUA_DRIVER_PROXY_REQUIREMENT": "always"])
        #expect(proxy.environment?["CUA_DRIVER_PEER_REQUIREMENT"] == nil, "a host-exported requirement must never pass through")
        #expect(proxy.environment?["CUA_DRIVER_PROXY_REQUIREMENT"] == nil)
    }

    /// The host requirement is this process's own designated requirement and
    /// the proxy requirement the driver's: a binary signed the same way under
    /// another identifier satisfies neither.
    @Test func peerRequirementsAdmitOnlyThisProcessAndTheDriver() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("peers-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let driver = try Self.adHocCopy(identifier: "cua-driver", in: directory)
        let other = try Self.adHocCopy(identifier: "other-tool", in: directory)
        let peers = try #require(CuaPeerRequirements.current(driver: driver))
        #expect(Self.satisfies(driver, peers.proxy))
        #expect(!Self.satisfies(other, peers.proxy))
        #expect(!Self.satisfies(driver, peers.host))
        #expect(!Self.satisfies(other, peers.host))
        var running: SecCode?
        #expect(SecCodeCopySelf([], &running) == errSecSuccess)
        var requirement: SecRequirement?
        #expect(SecRequirementCreateWithString(peers.host as CFString, [], &requirement) == errSecSuccess)
        let me = try #require(running)
        let host = try #require(requirement)
        #expect(SecCodeCheckValidity(me, [], host) == errSecSuccess)
    }

    // MARK: Fixtures

    /// A packaged Remy whose embedded driver was swapped for /usr/bin/true,
    /// with the Info.plist hash the old runtime check trusted rewritten to match.
    private static func fakeApp() throws -> Bundle {
        let app = FileManager.default.temporaryDirectory.appendingPathComponent("Remy-\(UUID()).app")
        let resources = app.appendingPathComponent("Contents/Resources")
        try FileManager.default.createDirectory(at: resources, withIntermediateDirectories: true)
        let driver = resources.appendingPathComponent("cua-driver")
        try FileManager.default.copyItem(at: URL(fileURLWithPath: "/usr/bin/true"), to: driver)
        let hash = SHA256.hash(data: try Data(contentsOf: driver)).map { String(format: "%02x", $0) }.joined()
        try PropertyListSerialization.data(fromPropertyList: ["CFBundleIdentifier": "test.remy.\(UUID())",
                                                              "RemyCuaDriverSHA256": hash],
                                           format: .xml, options: 0)
            .write(to: app.appendingPathComponent("Contents/Info.plist"))
        return try #require(Bundle(url: app))
    }

    private static func copy(_ source: String, named name: String) throws -> URL {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("cua-pin-\(UUID())")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let file = directory.appendingPathComponent(name)
        try FileManager.default.copyItem(at: URL(fileURLWithPath: source), to: file)
        return file
    }

    private static func adHocCopy(identifier: String, in directory: URL) throws -> URL {
        let copy = directory.appendingPathComponent(identifier)
        try FileManager.default.copyItem(at: URL(fileURLWithPath: "/usr/bin/true"), to: copy)
        let codesign = Process()
        codesign.executableURL = URL(fileURLWithPath: "/usr/bin/codesign")
        codesign.arguments = ["--force", "--sign", "-", "--identifier", identifier, copy.path]
        codesign.standardError = FileHandle.nullDevice
        try codesign.run()
        codesign.waitUntilExit()
        #expect(codesign.terminationStatus == 0)
        return copy
    }

    private static func satisfies(_ path: URL, _ text: String) -> Bool {
        var code: SecStaticCode?
        var requirement: SecRequirement?
        guard SecStaticCodeCreateWithPath(path as CFURL, [], &code) == errSecSuccess, let code,
              SecRequirementCreateWithString(text as CFString, [], &requirement) == errSecSuccess, let requirement
        else { return false }
        return SecStaticCodeCheckValidity(code, [], requirement) == errSecSuccess
    }
}
