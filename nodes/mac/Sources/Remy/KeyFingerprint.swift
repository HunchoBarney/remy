import CryptoKit
import Foundation

enum KeyFingerprint {
    static func of(encodedKey: String) -> String {
        let alphabet = Array("ABCDEFGHIJKLMNOPQRSTUVWXYZ234567")
        let bytes = Array(SHA256.hash(data: Data(encodedKey.utf8)).prefix(10)) + [0]
        let chars = (0..<16).map { n in
            let bit = 5 * n
            let pair = UInt16(bytes[bit / 8]) << 8 | UInt16(bytes[bit / 8 + 1])
            return alphabet[Int(pair >> (11 - bit % 8) & 31)]
        }
        return stride(from: 0, to: 16, by: 4).map { String(chars[$0..<$0 + 4]) }.joined(separator: "-")
    }
}
