import Foundation
import Security

/// Remy's own secrets in the login Keychain.
///
/// Signed with a Developer ID, Remy keeps them as SecItem items with the
/// default access list: each item trusts Remy's designated requirement and
/// its partition is Remy's Team ID, so every update signed by the same team
/// reads them without a prompt and no other app can. Moving existing items
/// is a separate release opt-in until the signed upgrade is verified.
///
/// Without a Team ID (the self-signed local build), Apple's `security` tool
/// creates and reads them, so their partition is `apple-tool:` and their
/// access list is any app: a rebuilt Remy (new cdhash) never raises a
/// Keychain prompt, at the cost of any app being able to read them.
enum Keychain {
    static let service = Services.screensStaging ? "com.karanvirkang.remy.screens-staging.secrets" : "com.karanvirkang.remy.secrets"
    static let toolService = Services.screensStaging ? "com.karanvirkang.remy.screens-staging.node" : "com.karanvirkang.remy.node"
    private static let tool = URL(fileURLWithPath: "/usr/bin/security")
    private static let itemLock = NSLock()

    /// The Team ID Remy is signed with, if any. A self-signed or ad-hoc build has none.
    static let teamID: String? = {
        var code: SecCode?
        var staticCode: SecStaticCode?
        var info: CFDictionary?
        guard SecCodeCopySelf([], &code) == errSecSuccess, let code,
              SecCodeCopyStaticCode(code, [], &staticCode) == errSecSuccess, let staticCode,
              SecCodeCopySigningInformation(staticCode, SecCSFlags(rawValue: kSecCSSigningInformation), &info) == errSecSuccess
        else { return nil }
        return (info as? [String: Any])?[kSecCodeInfoTeamIdentifier as String] as? String
    }()

    static func read(_ account: String) -> String? {
        guard teamID != nil else { return toolRead(account) }
        return itemLock.withLock {
            if let value = itemRead(account) { return value }
            guard let legacy = toolRead(account) else { return nil }
            let enabled = Bundle.main.object(forInfoDictionaryKey: "RemyMigrateLegacyKeychain") as? Bool == true
            migrateLegacy(legacy, teamID: teamID, enabled: enabled, withoutUI: withoutKeychainUI, add: {
                itemAdd(account, Data($0.utf8))
            }, readBack: {
                itemRead(account)
            }, removeLegacy: {
                _ = run(["delete-generic-password", "-s", toolService, "-a", account])
            })
            return legacy
        }
    }

    static func migrateLegacy(
        _ value: String, teamID: String?, enabled: Bool,
        withoutUI: (() -> Bool) -> Bool,
        add: @escaping (String) -> Bool, readBack: @escaping () -> String?, removeLegacy: () -> Void
    ) {
        guard enabled, let teamID, !teamID.isEmpty,
              withoutUI({ add(value) && readBack() == value }) else { return }
        removeLegacy()
    }

    @discardableResult
    static func write(_ account: String, _ value: String, replacing: Bool = true) -> Bool {
        guard teamID != nil else { return toolWrite(account, value, replacing: replacing) }
        return itemLock.withLock { itemWrite(account, value, replacing: replacing) }
    }

    static func delete(_ account: String) {
        itemLock.withLock {
            if teamID != nil { SecItemDelete(itemQuery(account) as CFDictionary) }
            _ = run(["delete-generic-password", "-s", toolService, "-a", account])
        }
    }

    /// Every item Remy keeps, in both stores. For "Remove Remy…".
    static func deleteAll() -> [String] {
        itemLock.withLock { deleteAllItems() }
    }

    private static func deleteAllItems() -> [String] {
        var failures: [String] = []
        let query: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service]
        for _ in 0..<32 {
            let status = SecItemDelete(query as CFDictionary)
            if status == errSecItemNotFound { break }
            if status != errSecSuccess {
                failures.append("Keychain: \(SecCopyErrorMessageString(status, nil) as String? ?? String(status))")
                break
            }
        }
        var tries = 0
        while tries < 32, run(["delete-generic-password", "-s", toolService])?.0 == 0 { tries += 1 }
        return failures
    }

    private static func itemQuery(_ account: String) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: account]
    }

    private static func itemRead(_ account: String) -> String? {
        var query = itemQuery(account)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess,
              let data = result as? Data, let value = String(data: data, encoding: .utf8), !value.isEmpty else { return nil }
        return value
    }

    private static func itemWrite(_ account: String, _ value: String, replacing: Bool) -> Bool {
        guard !value.isEmpty else { return false }
        let data = Data(value.utf8)
        if replacing {
            let status = SecItemUpdate(itemQuery(account) as CFDictionary, [kSecValueData as String: data] as CFDictionary)
            guard status == errSecItemNotFound else { return status == errSecSuccess }
        }
        return itemAdd(account, data)
    }

    private static func itemAdd(_ account: String, _ data: Data) -> Bool {
        var item = itemQuery(account)
        item[kSecValueData as String] = data
        item[kSecAttrLabel as String] = "Remy"
        return SecItemAdd(item as CFDictionary, nil) == errSecSuccess
    }

    private static func withoutKeychainUI(_ operation: () -> Bool) -> Bool {
        var allowed: DarwinBoolean = false
        guard SecKeychainGetUserInteractionAllowed(&allowed) == errSecSuccess,
              SecKeychainSetUserInteractionAllowed(false) == errSecSuccess else { return false }
        defer { SecKeychainSetUserInteractionAllowed(allowed.boolValue) }
        return operation()
    }

    private static func toolRead(_ account: String) -> String? {
        guard let (status, out) = run(["find-generic-password", "-s", toolService, "-a", account, "-w"]), status == 0 else { return nil }
        let value = String(decoding: out, as: UTF8.self).trimmingCharacters(in: .newlines)
        return value.isEmpty ? nil : value
    }

    /// The value goes in on stdin through `security -i`, never on a command line.
    private static func toolWrite(_ account: String, _ value: String, replacing: Bool) -> Bool {
        guard !value.isEmpty, value.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || "-_.~+/=".contains($0)) }) else { return false }
        let update = replacing ? "-U " : ""
        _ = run(["-i"], stdin: "add-generic-password \(update)-A -s \(toolService) -a \(account) -w \"\(value)\"\n")
        return toolRead(account) == value
    }

    private static func run(_ arguments: [String], stdin: String? = nil) -> (Int32, Data)? {
        let process = Process()
        process.executableURL = tool
        process.arguments = arguments
        let output = Pipe(), input = Pipe()
        process.standardOutput = output
        process.standardError = FileHandle.nullDevice
        process.standardInput = stdin == nil ? FileHandle.nullDevice : input
        do { try process.run() } catch { return nil }
        if let stdin {
            input.fileHandleForWriting.write(Data(stdin.utf8))
            try? input.fileHandleForWriting.close()
        }
        let data = output.fileHandleForReading.readDataToEndOfFile()
        process.waitUntilExit()
        return (process.terminationStatus, data)
    }
}
