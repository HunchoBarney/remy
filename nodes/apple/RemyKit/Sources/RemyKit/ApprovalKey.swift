import CryptoKit
import Foundation
import LocalAuthentication
import Security

/// The install's approval key (docs/node-protocol.md, "Approval key"): a
/// Secure Enclave P-256 key that signs only after Face ID or Touch ID, never
/// the passcode, so neither a stolen install token nor someone who knows the
/// passcode can approve a step. A change to the enrolled faces or fingers
/// voids it, and the next approval makes a new key that has to register again.
/// It's never used to connect. The Keychain holds only the Enclave's wrapped
/// handle, which no other device can use.
public enum ApprovalKey {
    static let account = "approval-key-biometric"
    /// The key from before approvals needed biometrics, which the passcode could also unlock.
    static let legacyAccount = "approval-key"
    static let registeredDefault = "approvalKeyRegistered"

    /// Thrown when the Enclave refuses the stored key after Face ID passed: the
    /// enrolled biometrics changed, so the key is gone and approvals start over.
    public static let reset = RemyError("Face ID changed on this iPhone, so Remy needs to set up approvals again. Try again.")

    /// Whether the brain has registered this install's current key.
    public static var registered: Bool {
        get { UserDefaults.standard.bool(forKey: registeredDefault) }
        set { UserDefaults.standard.set(newValue, forKey: registeredDefault) }
    }

    /// One Face ID check whose context then lets registering and approving
    /// sign without asking again.
    public static func authenticate(reason: String) async throws -> LAContext {
        let context = LAContext()
        try await context.evaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, localizedReason: reason)
        return context
    }

    /// `approval_key.register`'s key and signature, over the brain's nonce.
    public static func registration(nonce: String, install: String, context: LAContext) throws -> (key: String, signature: String) {
        let key = try privateKey(context)
        let spki = base64url(key.publicKey.derRepresentation)
        let signed = ["remy-approval-register-v1", nonce, install, "es256", spki].joined(separator: "\n")
        return (spki, try sign(signed, with: key))
    }

    /// The yes in `confirm.answer`, over the confirm's approval challenge.
    public static func approve(confirm: String, nonce: String, requester: String, target: String, expires: String, action: String,
                               context: LAContext) throws -> String {
        let signed = ["remy-approve-v1", confirm, nonce, requester, target, expires, action].joined(separator: "\n")
        return try sign(signed, with: try privateKey(context))
    }

    public static func forget() {
        Keychain.delete(account)
        Keychain.delete(legacyAccount)
        registered = false
    }

    private static func privateKey(_ context: LAContext) throws -> SecureEnclave.P256.Signing.PrivateKey {
        if let stored = Keychain.read(account), let data = Data(base64Encoded: stored) {
            do {
                return try SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: data, authenticationContext: context)
            } catch {
                forget()
                throw reset
            }
        }
        forget()
        var error: Unmanaged<CFError>?
        guard SecureEnclave.isAvailable,
              let access = SecAccessControlCreateWithFlags(nil, kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly,
                                                           [.privateKeyUsage, .biometryCurrentSet], &error) else {
            throw RemyError("This iPhone can't make an approval key. It needs Face ID or Touch ID.")
        }
        let key = try SecureEnclave.P256.Signing.PrivateKey(accessControl: access, authenticationContext: context)
        guard Keychain.write(account, key.dataRepresentation.base64EncodedString()) else {
            throw RemyError("Remy couldn't save its approval key.")
        }
        return key
    }

    /// ES256 as JOSE and WebCrypto take it: r and s, 32 bytes each, base64url.
    private static func sign(_ text: String, with key: SecureEnclave.P256.Signing.PrivateKey) throws -> String {
        do {
            return base64url(try key.signature(for: Data(text.utf8)).rawRepresentation)
        } catch {
            forget()
            throw reset
        }
    }

    static func base64url(_ data: Data) -> String {
        data.base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }
}
