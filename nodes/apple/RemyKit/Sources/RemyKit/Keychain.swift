import Foundation
import Security

/// Remy's own secrets on this device, readable after the first unlock so Siri
/// and notifications can reach them while the phone is locked, and never
/// synced or backed up to another device. `group` is the Keychain group the
/// app shares with its notification extension (the push key only).
public enum Keychain {
    static let service = "com.karanvirkang.remy.ios.secrets"

    /// The shared group from the app's Info.plist (RemyKeychainGroup), when push is built in.
    public static var sharedGroup: String? {
        (Bundle.main.object(forInfoDictionaryKey: "RemyKeychainGroup") as? String).flatMap { $0.isEmpty || $0.hasPrefix("$(") ? nil : $0 }
    }

    private static func query(_ account: String, _ group: String?) -> [String: Any] {
        var query: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service,
                                    kSecAttrAccount as String: account]
        if let group { query[kSecAttrAccessGroup as String] = group }
        return query
    }

    public static func read(_ account: String, group: String? = nil) -> String? {
        var query = query(account, group)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess,
              let data = result as? Data, let value = String(data: data, encoding: .utf8), !value.isEmpty else { return nil }
        return value
    }

    @discardableResult
    public static func write(_ account: String, _ value: String, group: String? = nil) -> Bool {
        guard !value.isEmpty else { return false }
        let data = Data(value.utf8)
        let status = SecItemUpdate(query(account, group) as CFDictionary, [kSecValueData as String: data] as CFDictionary)
        guard status == errSecItemNotFound else { return status == errSecSuccess }
        var item = query(account, group)
        item[kSecValueData as String] = data
        item[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        item[kSecAttrLabel as String] = "Remy"
        return SecItemAdd(item as CFDictionary, nil) == errSecSuccess
    }

    public static func delete(_ account: String, group: String? = nil) {
        SecItemDelete(query(account, group) as CFDictionary)
    }
}
