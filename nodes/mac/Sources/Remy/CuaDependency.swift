import Foundation
import CryptoKit
import Security

/// Exact upstream integration tested for this migration. Stock auto-updates
/// must not silently replace the verified build.
enum CuaDependency {
    static let sourceRevision = "c0d4b49c851fc27859d9ecf39e6e3782900fb264" // cua-driver-rs-v0.86.0
    static var hostBundleID: String { Bundle.main.bundleIdentifier ?? "com.karanvirkang.remy" }
    static let installedExecutable = URL(fileURLWithPath: "/Applications/CuaDriver.app/Contents/MacOS/cua-driver")
    /// `make app` embeds the pinned build at Contents/Resources/cua-driver so
    /// spawned children inherit this app's TCC identity. An unpackaged
    /// `swift run` falls back to the installed driver; tests never start it.
    static var bundledExecutable: URL? {
        AppBundleLayout.current?.appending(path: "Contents/Resources/cua-driver")
    }
    static var executable: URL { bundledExecutable ?? installedExecutable }
    static let executableSHA256 = "2c9772bf04ddb9ea59f4f198067a7611d6c00027e4f58d030eefe291a7086c18"

    struct SealedDriver: Equatable {
        let sha256: String
        let peerCheck: Bool
    }

    private static let sealedDriver = Result<SealedDriver, Error> {
        guard let app = AppBundleLayout.current, let requirement = runningRequirement() else { throw untrustedBundle }
        return try verifiedBundle(app, for: requirement)
    }

    static func runningRequirement() -> SecRequirement? {
        var running: SecCode?
        var source: SecStaticCode?
        guard SecCodeCopySelf([], &running) == errSecSuccess, let running,
              SecCodeCopyStaticCode(running, [], &source) == errSecSuccess, let source,
              let hash = signingInfo(source)?[kSecCodeInfoUnique as String] as? Data,
              let requirement = codeRequirement("cdhash H\"\(hash.map { String(format: "%02x", $0) }.joined())\""),
              SecCodeCheckValidity(running, [], requirement) == errSecSuccess else {
            return nil
        }
        return requirement
    }

    private static var untrustedBundle: DriverConnectionError {
        .refused("Remy's app seal could not be verified. Restore the original app before connecting to the embedded driver.")
    }

    static let installedDriverInTests = DriverConnectionError.refused("Tests never start the Cua Driver installed on this Mac.")

    static func codeRequirement(_ text: String) -> SecRequirement? {
        var requirement: SecRequirement?
        guard SecRequirementCreateWithString(text as CFString, [], &requirement) == errSecSuccess else { return nil }
        return requirement
    }

    private static func signingInfo(_ code: SecStaticCode) -> [String: Any]? {
        var info: CFDictionary?
        guard SecCodeCopySigningInformation(code, SecCSFlags(rawValue: kSecCSSigningInformation), &info) == errSecSuccess else { return nil }
        return info as? [String: Any]
    }

    static func verifiedBundle(_ bundle: URL, for requirement: SecRequirement) throws -> SealedDriver {
        var code: SecStaticCode?
        let flags = SecCSFlags(rawValue: kSecCSStrictValidate | kSecCSCheckNestedCode)
        guard SecStaticCodeCreateWithPath(bundle as CFURL, [], &code) == errSecSuccess, let code,
              SecStaticCodeCheckValidity(code, flags, requirement) == errSecSuccess,
              let info = signingInfo(code),
              let plist = info[kSecCodeInfoPList as String] as? [String: Any],
              let digest = plist["RemyCuaDriverSHA256"] as? String, digest.count == 64 else {
            throw untrustedBundle
        }
        return SealedDriver(sha256: digest, peerCheck: plist["RemyCuaPeerCheck"] as? Bool == true)
    }

    @discardableResult
    static func verifyExecutable(_ file: URL) throws -> Bool {
        guard Bundle.main.executableURL != nil else { throw untrustedBundle }
        if let bundledExecutable {
            guard file == bundledExecutable else { throw untrustedBundle }
            let sealed = try sealedDriver.get()
            try verify(file, expectedSHA256: sealed.sha256)
            return sealed.peerCheck
        }
        guard !RequestLog.underTest else { throw installedDriverInTests }
        try verify(file, expectedSHA256: executableSHA256)
        return false
    }

    /// A passing full hash is remembered per path for the process lifetime —
    /// every connect() and pool proxy verifies, so the stat shortcut skips
    /// repeat ~72MB reads. Nothing persists: a UserDefaults record is
    /// forgeable by any same-UID process that can stat() the file, so each
    /// cold start pays one honest hash. The record is bound to the pin, so
    /// a new expectedSHA256 always rehashes.
    private static var memoryVerified: [String: (sha: String, fingerprint: String)] = [:]
    private static let memoryVerifiedLock = NSLock()

    /// `stat` identity of the file a hash covered: dev, ino, size and both
    /// timestamps. The record is taken BEFORE the read, so a mid-read swap
    /// can only cost an extra rehash, never pass unverified content — and
    /// ctime cannot be rewound by a writer preserving size and mtime.
    private static func statFingerprint(_ path: String) -> String? {
        var info = stat()
        guard stat(path, &info) == 0 else { return nil }
        return "\(info.st_dev):\(info.st_ino):\(info.st_size):"
            + "\(info.st_mtimespec.tv_sec).\(info.st_mtimespec.tv_nsec):"
            + "\(info.st_ctimespec.tv_sec).\(info.st_ctimespec.tv_nsec)"
    }

    private static func recordedFingerprint(path: String, sha: String) -> String? {
        memoryVerifiedLock.lock()
        let hit = memoryVerified[path]
        memoryVerifiedLock.unlock()
        guard let hit, hit.sha == sha else { return nil }
        return hit.fingerprint
    }

    private static func recordVerified(path: String, sha: String, fingerprint: String) {
        memoryVerifiedLock.lock()
        memoryVerified[path] = (sha: sha, fingerprint: fingerprint)
        memoryVerifiedLock.unlock()
    }

    private static func forgetVerified(path: String) {
        memoryVerifiedLock.lock()
        memoryVerified.removeValue(forKey: path)
        memoryVerifiedLock.unlock()
    }

    static func verify(_ file: URL, expectedSHA256: String) throws {
        let path = file.standardizedFileURL.path
        guard FileManager.default.isExecutableFile(atPath: path) else {
            throw DriverConnectionError.refused("The required Cua Driver Local build is missing from Applications. Restore the pinned migration dependency before connecting.")
        }
        let fingerprint = statFingerprint(path)
        if let fingerprint, recordedFingerprint(path: path, sha: expectedSHA256) == fingerprint { return }
        let data = try Data(contentsOf: file, options: .mappedIfSafe)
        let actual = SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
        guard actual == expectedSHA256 else {
            forgetVerified(path: path)
            throw DriverConnectionError.refused("Cua Driver Local differs from the tested migration build. Restore the pinned dependency; no fallback Driver was started.")
        }
        if let fingerprint { recordVerified(path: path, sha: expectedSHA256, fingerprint: fingerprint) }
    }
}
