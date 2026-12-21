import Foundation
import Security

struct CodeGrantVault {
    let account: UUID
    let registration: UUID

    var key: [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecUseDataProtectionKeychain as String: true,
            kSecAttrService as String: "com.karanvirkang.remy.code.\(registration.uuidString)",
            kSecAttrAccount as String: account.uuidString,
            kSecAttrSynchronizable as String: false
        ]
    }

    func save(_ grant: Data) throws {
        guard !grant.isEmpty else { throw Failure() }
        let fields: [String: Any] = [
            kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
            kSecValueData as String: grant
        ]
        let status = SecItemAdd(key.merging(fields) { _, value in value } as CFDictionary, nil)
        if status == errSecDuplicateItem {
            guard SecItemUpdate(key as CFDictionary, fields as CFDictionary) == errSecSuccess else { throw Failure() }
        } else if status != errSecSuccess {
            throw Failure()
        }
    }

    func read() throws -> Data? {
        var query = key
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = result as? Data else { throw Failure() }
        return data
    }

    func remove() throws {
        let status = SecItemDelete(key as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw Failure() }
    }

    private struct Failure: Error {}
}
