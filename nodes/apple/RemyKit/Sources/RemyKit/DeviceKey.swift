import CryptoKit
import Foundation
import Security

/// The install's device key (docs/node-protocol.md, "Device keys"): a Secure
/// Enclave P-256 key the phone can't export, which proves on every connect and
/// on sign-in that this is the device the install token was issued to. It
/// needs no Face ID. The brain registers it at this install's first sign-in.
public enum DeviceKey {
    static let account = "device-key"

    /// The two proof headers for `purpose` ("node" or "redeem"), or none where
    /// there's no Secure Enclave (the simulator): the brain then admits on the
    /// token alone until DEVICE_KEYS is required.
    @MainActor
    public static func headers(purpose: String, token: String, session: URLSession = .shared) async throws -> [String: String] {
        guard SecureEnclave.isAvailable else { return [:] }
        let key = try privateKey()
        let nonce = try await challenge(token: token, session: session)
        let signed = ["remy-device-v1", purpose, nonce, SHA256Hex.of(token)].joined(separator: "\n")
        let signature = try key.signature(for: Data(signed.utf8)).rawRepresentation
        return ["X-Remy-Device-Key": ApprovalKey.base64url(key.publicKey.x963Representation),
                "X-Remy-Device-Proof": nonce + "." + ApprovalKey.base64url(signature)]
    }

    /// This iPhone's device-link fingerprint, worked out here rather than taken
    /// from the brain, so the Allow prompt on the Mac can be checked against it.
    /// Nil where there's no Secure Enclave.
    public static func fingerprint() throws -> String? {
        guard SecureEnclave.isAvailable else { return nil }
        return fingerprint(of: ApprovalKey.base64url(try privateKey().publicKey.x963Representation))
    }

    /// The first 80 bits of the SHA-256 of the key string as sent in
    /// X-Remy-Device-Key, in RFC 4648 base32: XXXX-XXXX-XXXX-XXXX.
    static func fingerprint(of key: String) -> String {
        let alphabet = Array("ABCDEFGHIJKLMNOPQRSTUVWXYZ234567")
        var characters: [Character] = []
        var value = 0
        var bits = 0
        for byte in SHA256.hash(data: Data(key.utf8)).prefix(10) {
            value = value << 8 | Int(byte)
            bits += 8
            while bits >= 5 {
                bits -= 5
                characters.append(alphabet[value >> bits & 31])
            }
            value &= (1 << bits) - 1
        }
        return stride(from: 0, to: characters.count, by: 4).map { String(characters[$0..<$0 + 4]) }.joined(separator: "-")
    }

    /// A new install token means a new key: the brain registers a key only on
    /// a token's first sign-in.
    public static func forget() {
        Keychain.delete(account)
    }

    private static func challenge(token: String, session: URLSession) async throws -> String {
        var request = URLRequest(url: Services.brain.appending(path: "v1/device/challenge"))
        request.httpMethod = "POST"
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        let (data, response) = try await session.data(for: request)
        guard (response as? HTTPURLResponse)?.statusCode == 200,
              let nonce = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["nonce"] as? String else {
            throw RemyError("Remy's service didn't answer. Try again in a moment.")
        }
        return nonce
    }

    private static func privateKey() throws -> SecureEnclave.P256.Signing.PrivateKey {
        if let stored = Keychain.read(account), let data = Data(base64Encoded: stored) {
            return try SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: data)
        }
        var error: Unmanaged<CFError>?
        guard let access = SecAccessControlCreateWithFlags(nil, kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly, .privateKeyUsage, &error) else {
            throw RemyError("This iPhone couldn't make its device key.")
        }
        let key = try SecureEnclave.P256.Signing.PrivateKey(accessControl: access)
        guard Keychain.write(account, key.dataRepresentation.base64EncodedString()) else {
            throw RemyError("Remy couldn't save its device key.")
        }
        return key
    }
}
