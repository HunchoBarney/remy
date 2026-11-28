import Foundation
import CryptoKit

/// Exact upstream integration tested for this migration. Stock auto-updates
/// must not silently replace the verified build.
enum CuaDependency {
    static let sourceRevision = "85e2b1318bd77ccf3cfa88ccdf875a4bb7eaed19" // cua-driver-rs-v0.38.0
    static var hostBundleID: String { Bundle.main.bundleIdentifier ?? "com.karanvirkang.remy" }
    static let installedExecutable = URL(fileURLWithPath: "/Applications/CuaDriver.app/Contents/MacOS/cua-driver")
    /// `make app` embeds the pinned build at Contents/Resources/cua-driver so
    /// spawned children inherit this app's TCC identity. Unpackaged runs
    /// (swift run, tests) fall back to the installed driver.
    static func bundledExecutable(in bundle: Bundle) -> URL? { bundle.url(forResource: "cua-driver", withExtension: nil) }
    static var bundledExecutable: URL? { bundledExecutable(in: .main) }
    static var executable: URL { bundledExecutable ?? installedExecutable }
    static let executableSHA256 = "b4d974a9c1c92a700cd7be7ede987aea4a1e6835e37039ce3d628b71bd5f0ca8"

    /// `make app` checks the embedded copy against `executableSHA256` and
    /// then re-signs it, so at run time it can't match the upstream hash. It
    /// must carry Remy's own signature instead: the identifier
    /// scripts/sign-app.sh gives it and the certificate that signed the
    /// running app. Unlike a hash kept in the bundle, nobody without Remy's
    /// signing key can produce that for a swapped file.
    static func bundledRequirement(signerLeaf: String) -> String {
        "identifier \"cua-driver\" and certificate leaf = H\"\(signerLeaf)\""
    }

    /// Checks `executable` before it is spawned: the copy embedded in
    /// `bundle` by its signature, any other (the installed CuaDriver.app) by
    /// the upstream hash. A Remy without a signing certificate (ad hoc) has
    /// nothing to anchor the embedded copy to, so it refuses it.
    static func verifyExecutable(_ executable: URL, in bundle: Bundle = .main,
                                 signerLeaf: String? = CodeSignature.ownLeafCertificateSHA1) throws {
        guard executable == bundledExecutable(in: bundle) else {
            return try verify(executable, expectedSHA256: executableSHA256)
        }
        guard let signerLeaf else {
            throw DriverConnectionError.refused("This copy of Remy has no signing certificate, so its embedded Cua Driver can't be verified. No Driver was started.")
        }
        try verify(executable, requirement: bundledRequirement(signerLeaf: signerLeaf))
    }

    static func verify(_ file: URL, expectedSHA256: String) throws {
        try verify(file, pin: "sha256 \(expectedSHA256)") {
            let data = try Data(contentsOf: file, options: .mappedIfSafe)
            return SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined() == expectedSHA256
        }
    }

    static func verify(_ file: URL, requirement: String) throws {
        try verify(file, pin: requirement) {
            (try? CodeSignature.verify(file, requirement: requirement)) != nil
        }
    }

    /// A passing check is remembered per path for the process lifetime —
    /// every connect() and pool proxy verifies, so the stat shortcut skips
    /// repeat ~72MB reads. Nothing persists: a UserDefaults record is
    /// forgeable by any same-UID process that can stat() the file, so each
    /// cold start pays one honest check. The record is bound to the pin (a
    /// hash or a signature requirement), so a new pin always rechecks.
    private static var memoryVerified: [String: (pin: String, fingerprint: String)] = [:]
    private static let memoryVerifiedLock = NSLock()

    private static func verify(_ file: URL, pin: String, check: () throws -> Bool) throws {
        let path = file.standardizedFileURL.path
        guard FileManager.default.isExecutableFile(atPath: path) else {
            throw DriverConnectionError.refused("The required Cua Driver Local build is missing from Applications. Restore the pinned migration dependency before connecting.")
        }
        let fingerprint = statFingerprint(path)
        memoryVerifiedLock.lock()
        let hit = memoryVerified[path]
        memoryVerifiedLock.unlock()
        if let fingerprint, let hit, hit.pin == pin, hit.fingerprint == fingerprint { return }
        let passed = try check()
        memoryVerifiedLock.lock()
        if passed, let fingerprint {
            memoryVerified[path] = (pin: pin, fingerprint: fingerprint)
        } else {
            memoryVerified.removeValue(forKey: path)
        }
        memoryVerifiedLock.unlock()
        guard passed else {
            throw DriverConnectionError.refused("Cua Driver Local differs from the tested migration build. Restore the pinned dependency; no fallback Driver was started.")
        }
    }

    /// `stat` identity of the file a check covered: dev, ino, size and both
    /// timestamps. The record is taken BEFORE the read, so a mid-read swap
    /// can only cost an extra recheck, never pass unverified content — and
    /// ctime cannot be rewound by a writer preserving size and mtime.
    private static func statFingerprint(_ path: String) -> String? {
        var info = stat()
        guard stat(path, &info) == 0 else { return nil }
        return "\(info.st_dev):\(info.st_ino):\(info.st_size):"
            + "\(info.st_mtimespec.tv_sec).\(info.st_mtimespec.tv_nsec):"
            + "\(info.st_ctimespec.tv_sec).\(info.st_ctimespec.tv_nsec)"
    }
}
