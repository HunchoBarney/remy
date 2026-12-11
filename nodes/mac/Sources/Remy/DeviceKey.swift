import CryptoKit
import Foundation
import Security

/// This install's device key (KAR-286, docs/node-protocol.md § Device keys): a P-256 key the Secure Enclave holds and
/// won't export. The Mac proves it on /v1/node and on redeem by signing a one-time brain challenge, so once the brain
/// has registered the key a copied install token can't connect or sign in anywhere else. The Keychain keeps only the
/// Secure Enclave's wrapped handle, which works on this Mac alone.
@MainActor
enum DeviceKey {
    static let keyHeader = "X-Remy-Device-Key"
    static let proofHeader = "X-Remy-Device-Proof"
    private static let account = Services.isEvalBundle ? "eval-device-key" : "device-key"

    static func screenLink(code: String) -> URL? {
        guard Services.screensStaging, code.wholeMatch(of: #/[A-Z0-9]{6}/#) != nil, let hash = screenLinkHash() else { return nil }
        var url = URLComponents()
        url.scheme = "remy"
        url.host = "link"
        url.queryItems = [URLQueryItem(name: "code", value: code), URLQueryItem(name: "key", value: hash)]
        return url.url
    }
    private static var cached: SecureEnclave.P256.Signing.PrivateKey?

    struct Unavailable: Error {}

    /// Headers for POST /v1/account/redeem: the key and a proof over a fresh redeem challenge. Call it once per try.
    /// Throws when the Secure Enclave can't be used or the brain gives no challenge; redeem without them then.
    static func redeemHeaders() async throws -> [String: String] {
        try await headers("redeem", token: Services.installToken())
    }

    /// Redeem headers for `token` when it isn't this Mac's install token yet (a re-link's new token).
    static func redeemHeaders(token: String) async throws -> [String: String] {
        try await headers("redeem", token: token)
    }

    /// Headers for POST /v1/account/sign-out with `token`, this Mac's install token.
    static func signOutHeaders(token: String) async throws -> [String: String] {
        try await headers("sign_out", token: token)
    }

    /// Headers for the /v1/node upgrade with `token`, the install token the socket carries.
    static func connectHeaders(token: String) async throws -> [String: String] {
        try await headers("node", token: token)
    }

    /// This install's key fingerprint, XXXX-XXXX-XXXX-XXXX: the first 80 bits of the SHA-256 of its X-Remy-Device-Key
    /// value, in RFC 4648 base32, as the brain shows it (docs/node-protocol.md). Nil without a Secure Enclave.
    static func fingerprint() -> String? {
        (try? key()).map { fingerprint(of: header(for: $0)) }
    }

    static func screenLinkHash() -> String? {
        guard let key = try? key() else { return nil }
        return base64url(Data(SHA256.hash(data: Data(header(for: key).utf8))))
    }

    static func screenProof(_ transcript: Data) throws -> String {
        try base64url(key().signature(for: transcript).rawRepresentation)
    }

    nonisolated static func fingerprint(of keyHeader: String) -> String {
        KeyFingerprint.of(encodedKey: keyHeader)
    }

    /// The text a proof signs: `remy-device-v1\n<node|redeem|sign_out>\n<nonce>\n<install sha256>`.
    static func message(_ purpose: String, nonce: String, token: String) -> Data {
        let install = SHA256.hash(data: Data(token.utf8)).map { String(format: "%02x", $0) }.joined()
        return Data("remy-device-v1\n\(purpose)\n\(nonce)\n\(install)".utf8)
    }

    static func base64url(_ data: Data) -> String {
        data.base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }

    private static func header(for key: SecureEnclave.P256.Signing.PrivateKey) -> String {
        base64url(key.publicKey.x963Representation)
    }

    /// The Secure Enclave key, made on first use and kept by its wrapped handle in the Keychain.
    private static func key() throws -> SecureEnclave.P256.Signing.PrivateKey {
        if let cached { return cached }
        guard SecureEnclave.isAvailable else { throw Unavailable() }
        if let stored = Keychain.read(account) {
            guard let handle = Data(base64Encoded: stored) else { throw Unavailable() }
            let key = try SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: handle)
            cached = key
            return key
        }
        guard let access = SecAccessControlCreateWithFlags(nil, kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly, .privateKeyUsage, nil) else { throw Unavailable() }
        let key = try SecureEnclave.P256.Signing.PrivateKey(accessControl: access)
        guard Keychain.write(account, key.dataRepresentation.base64EncodedString(), replacing: false) else { throw Unavailable() }
        cached = key
        return key
    }

    private static func headers(_ purpose: String, token: String) async throws -> [String: String] {
        let key = try key()
        var request = URLRequest(url: Services.brain.appending(path: "v1/device/challenge"), timeoutInterval: 6)
        request.httpMethod = "POST"
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        let (data, response) = try await URLSession.shared.data(for: request)
        guard (response as? HTTPURLResponse)?.statusCode == 200,
              let nonce = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["nonce"] as? String,
              !nonce.isEmpty, nonce.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-" || $0 == "_") }) else { throw Unavailable() }
        let signature = try key.signature(for: message(purpose, nonce: nonce, token: token))
        return [keyHeader: header(for: key), proofHeader: "\(nonce).\(base64url(signature.rawRepresentation))"]
    }
}
