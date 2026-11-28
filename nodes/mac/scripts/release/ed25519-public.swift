// Prints the base64 Ed25519 public key for the base64 private key (the
// 32-byte seed Sparkle's generate_keys exports) read on stdin, so
// publish-update.sh can check a key file against SUPublicEDKey without
// putting the key on a command line.
import CryptoKit
import Foundation

let text = String(decoding: FileHandle.standardInput.readDataToEndOfFile(), as: UTF8.self)
    .trimmingCharacters(in: .whitespacesAndNewlines)
guard let seed = Data(base64Encoded: text), seed.count == 32,
      let key = try? Curve25519.Signing.PrivateKey(rawRepresentation: seed) else {
    FileHandle.standardError.write(Data("ed25519-public: stdin isn't a base64 32-byte Ed25519 private key\n".utf8))
    exit(1)
}
print(key.publicKey.rawRepresentation.base64EncodedString())
