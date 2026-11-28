import CryptoKit
import Foundation
import Security

/// Code-signature checks for the executables Remy ships and the processes it
/// talks to. `make app` re-signs every embedded binary with Remy's own
/// certificate, so a requirement naming that certificate holds only for files
/// Remy's signing key produced. A process that swaps a file in the bundle can
/// rewrite any hash the bundle carries, but not that signature.
enum CodeSignature {
    struct Invalid: Error, CustomStringConvertible {
        let description: String
    }

    /// Throws unless `file` has a valid signature on every architecture
    /// that satisfies `requirement` (code-signing requirement language).
    static func verify(_ file: URL, requirement: String) throws {
        var code: SecStaticCode?
        var status = SecStaticCodeCreateWithPath(file as CFURL, [], &code)
        guard status == errSecSuccess, let code else {
            throw Invalid(description: "\(file.lastPathComponent) can't be read as code (\(status))")
        }
        var compiled: SecRequirement?
        status = SecRequirementCreateWithString(requirement as CFString, [], &compiled)
        guard status == errSecSuccess, let compiled else {
            throw Invalid(description: "bad requirement \(requirement) (\(status))")
        }
        status = SecStaticCodeCheckValidity(
            code, SecCSFlags(rawValue: kSecCSStrictValidate | kSecCSCheckAllArchitectures), compiled)
        guard status == errSecSuccess else {
            throw Invalid(description: "\(file.lastPathComponent) doesn't carry the expected signature (\(status))")
        }
    }

    /// SHA-1 of the leaf certificate that signed `code`, the form a
    /// `certificate leaf = H"…"` requirement takes. Nil when the code is
    /// unsigned or signed ad hoc.
    static func leafCertificateSHA1(of code: SecStaticCode) -> String? {
        var information: CFDictionary?
        guard SecCodeCopySigningInformation(code, SecCSFlags(rawValue: kSecCSSigningInformation),
                                            &information) == errSecSuccess,
              let certificates = (information as? [String: Any])?[kSecCodeInfoCertificates as String]
                as? [SecCertificate],
              let leaf = certificates.first else { return nil }
        return Insecure.SHA1.hash(data: SecCertificateCopyData(leaf) as Data)
            .map { String(format: "%02x", $0) }.joined()
    }

    /// The text of `code`'s designated requirement: its identifier and
    /// signing certificate, or its exact code hash when signed ad hoc.
    static func designatedRequirement(of code: SecStaticCode) -> String? {
        var requirement: SecRequirement?
        var text: CFString?
        guard SecCodeCopyDesignatedRequirement(code, [], &requirement) == errSecSuccess, let requirement,
              SecRequirementCopyString(requirement, [], &text) == errSecSuccess else { return nil }
        return text as String?
    }

    /// The running Remy, read from the code the kernel loaded, so a bundle
    /// replaced on disk after launch can't lend its certificate.
    static var running: SecStaticCode? {
        var me: SecCode?
        var code: SecStaticCode?
        guard SecCodeCopySelf([], &me) == errSecSuccess, let me,
              SecCodeCopyStaticCode(me, [], &code) == errSecSuccess else { return nil }
        return code
    }

    /// The leaf certificate the running Remy was signed with.
    static let ownLeafCertificateSHA1: String? = running.flatMap(leafCertificateSHA1(of:))
}
