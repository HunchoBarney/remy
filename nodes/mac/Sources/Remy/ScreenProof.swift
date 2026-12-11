import CryptoKit
import Foundation

enum ScreenProof {
    static func sessionID(_ value: String) -> Bool {
        value.wholeMatch(of: #/[A-Za-z0-9_-]{1,64}/#) != nil
    }

    static func deviceID(_ value: String) -> Bool {
        value.wholeMatch(of: #/[a-f0-9]{16}/#) != nil
    }

    static func transcript(session: String, sdp: String, sending: Bool) -> Data? {
        guard sessionID(session), sdp.utf8.count <= 16_000, !sdp.utf8.contains(0) else { return nil }
        var fingerprint: String?
        var video = false
        var direction = false
        for raw in sdp.replacingOccurrences(of: "\r\n", with: "\n").split(separator: "\n") {
            guard !raw.contains("\r") else { return nil }
            let line = raw.trimmingCharacters(in: .whitespaces).lowercased()
            if line.hasPrefix("m=") {
                guard !video, raw.wholeMatch(of: #/m=video [1-9][0-9]{0,4} UDP\/TLS\/RTP\/SAVPF [0-9 ]+/#) != nil else { return nil }
                video = true
            } else if line.hasPrefix("a=fingerprint") {
                guard let match = raw.wholeMatch(of: #/a=fingerprint:sha-256 ((?:[a-fA-F0-9]{2}:){31}[a-fA-F0-9]{2})/#) else { return nil }
                let value = match.1.uppercased()
                guard fingerprint == nil || fingerprint == value else { return nil }
                fingerprint = value
            } else if ["a=sendonly", "a=recvonly", "a=sendrecv", "a=inactive"].contains(line) {
                guard video, !direction, raw == (sending ? "a=sendonly" : "a=recvonly") else { return nil }
                direction = true
            } else if line.hasPrefix("a=crypto:") {
                return nil
            }
        }
        guard video, direction, let fingerprint else { return nil }
        return Data("remy-screen-v1\n\(session)\n\(fingerprint)".utf8)
    }

    static func publicKey(_ value: String) -> P256.Signing.PublicKey? {
        guard let point = decode(value, bytes: 65), point.first == 4 else { return nil }
        return try? P256.Signing.PublicKey(x963Representation: point)
    }

    static func verifies(_ proof: String, transcript: Data, key: String) -> Bool {
        guard let data = decode(proof, bytes: 64),
              let signature = try? P256.Signing.ECDSASignature(rawRepresentation: data),
              let key = publicKey(key) else { return false }
        return key.isValidSignature(signature, for: transcript)
    }

    private static func decode(_ value: String, bytes: Int) -> Data? {
        guard value.count == (bytes * 8 + 5) / 6, value.wholeMatch(of: #/[A-Za-z0-9_-]+/#) != nil else { return nil }
        let base = value.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        guard let data = Data(base64Encoded: base + String(repeating: "=", count: (4 - base.count % 4) % 4)),
              data.count == bytes, data.base64EncodedString().replacingOccurrences(of: "=", with: "") == base else { return nil }
        return data
    }
}
