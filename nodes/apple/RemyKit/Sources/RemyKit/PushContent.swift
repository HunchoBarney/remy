import CryptoKit
import Foundation

/// What a push really says, sealed by the brain with this install's push key
/// (docs/node-protocol.md, "Push (iOS)"): Apple and the lock screen only see
/// "Remy needs your OK". The app saves the key; the notification extension
/// opens the push with it.
public enum PushContent {
    static let keyAccount = "push-key"
    static let installAccount = "push-install"

    /// Saves the key from `push.registered`, beside the install it's bound to.
    public static func save(key: String, install: String) {
        guard let group = Keychain.sharedGroup else { return }
        Keychain.write(keyAccount, key, group: group)
        Keychain.write(installAccount, install, group: group)
    }

    public static func forget() {
        guard let group = Keychain.sharedGroup else { return }
        Keychain.delete(keyAccount, group: group)
        Keychain.delete(installAccount, group: group)
    }

    /// The title and body inside a push's `remy` field, or nil when it can't be opened.
    public static func open(_ sealed: [AnyHashable: Any]) -> (title: String, body: String)? {
        guard let group = Keychain.sharedGroup, sealed["v"] as? Int == 1,
              let key = Keychain.read(keyAccount, group: group).flatMap(data(base64url:)),
              let install = Keychain.read(installAccount, group: group),
              let iv = (sealed["iv"] as? String).flatMap(data(base64url:)),
              let box = (sealed["data"] as? String).flatMap(data(base64url:)),
              let opened = try? AES.GCM.open(AES.GCM.SealedBox(combined: iv + box), using: SymmetricKey(data: key),
                                             authenticating: Data(install.utf8)),
              let json = try? JSONSerialization.jsonObject(with: opened) as? [String: Any],
              let title = json["title"] as? String, let body = json["body"] as? String else { return nil }
        return (title, body)
    }

    static func data(base64url text: String) -> Data? {
        var base64 = text.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        base64 += String(repeating: "=", count: (4 - base64.count % 4) % 4)
        return Data(base64Encoded: base64)
    }
}
