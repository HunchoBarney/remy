import CryptoKit
import Foundation
import Security
import X509

enum GoogleTVError: LocalizedError, Equatable {
    case identity, notPaired, changedIdentity, code, protocolError, disabled, setupChanged

    var errorDescription: String? {
        switch self {
        case .identity: "Remy couldn't save its Google TV pairing securely."
        case .notPaired: "Set up your Google TV in Remy Home and enter the code shown on the TV."
        case .changedIdentity: "This Google TV's identity changed. Set it up again in Remy Home before using it."
        case .code: "That code didn't match. Try again with the six characters shown on the TV."
        case .protocolError: "The Google TV didn't finish connecting. Try again."
        case .disabled: "TV control is off on this Mac."
        case .setupChanged: "The TV setup changed. Ask again."
        }
    }
}

struct GoogleTVIdentity {
    let identity: SecIdentity
    let certificate: Data
    let privateKey: Data

    static func make() throws -> Self {
        let attributes: [String: Any] = [
            kSecAttrKeyType as String: kSecAttrKeyTypeRSA,
            kSecAttrKeySizeInBits as String: 2048,
        ]
        guard let key = SecKeyCreateRandomKey(attributes as CFDictionary, nil),
              let privateKey = SecKeyCopyExternalRepresentation(key, nil) as Data? else { throw GoogleTVError.identity }
        let signer = try Certificate.PrivateKey(key)
        let now = Date()
        let name = try DistinguishedName { CommonName("Remy \(UUID().uuidString)") }
        let cert = try Certificate(
            version: .v3, serialNumber: .init(), publicKey: signer.publicKey,
            notValidBefore: now.addingTimeInterval(-300), notValidAfter: now.addingTimeInterval(365 * 10 * 86400),
            issuer: name, subject: name, signatureAlgorithm: .sha256WithRSAEncryption,
            extensions: .init(), issuerPrivateKey: signer
        )
        return try Self(certificate: Data(cert.serializeAsPEM().derBytes), privateKey: privateKey)
    }

    init(certificate: Data, privateKey: Data) throws {
        let attributes: [String: Any] = [
            kSecAttrKeyType as String: kSecAttrKeyTypeRSA,
            kSecAttrKeyClass as String: kSecAttrKeyClassPrivate,
        ]
        guard let cert = SecCertificateCreateWithData(nil, certificate as CFData),
              let key = SecKeyCreateWithData(privateKey as CFData, attributes as CFDictionary, nil),
              let identity = SecIdentityCreate(nil, cert, key) else { throw GoogleTVError.identity }
        self.identity = identity
        self.certificate = certificate
        self.privateKey = privateKey
    }

    static func proof(code: String, client: Data, server: Data) throws -> Data {
        let hex = Array(code.utf8)
        guard hex.count == 6,
              hex.allSatisfy({ (48...57).contains($0) || (65...70).contains($0) || (97...102).contains($0) }),
              let check = UInt8(String(decoding: hex[0..<2], as: UTF8.self), radix: 16),
              let first = UInt8(String(decoding: hex[2..<4], as: UTF8.self), radix: 16),
              let second = UInt8(String(decoding: hex[4..<6], as: UTF8.self), radix: 16)
        else { throw GoogleTVError.code }
        var hash = SHA256()
        for certificate in [client, server] {
            guard let cert = SecCertificateCreateWithData(nil, certificate as CFData),
                  let key = SecCertificateCopyKey(cert),
                  let der = SecKeyCopyExternalRepresentation(key, nil) as Data?,
                  let (modulus, exponent) = ADBKey.rsaPublic(der) else { throw GoogleTVError.protocolError }
            hash.update(data: modulus)
            var big = exponent.bigEndian
            hash.update(data: withUnsafeBytes(of: &big) { Data($0.drop(while: { $0 == 0 })) })
        }
        hash.update(data: [first, second])
        let digest = Data(hash.finalize())
        guard digest.first == check else { throw GoogleTVError.code }
        return digest
    }
}
