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

    /// What the Keychain holds for an item. `unreadable` is the Keychain failing to answer (locked after sleep, an
    /// access prompt that was denied, `security` not running), which says nothing about whether the item exists.
    enum Lookup: Equatable { case found(String), missing, unreadable }

    static func read(_ account: String) -> String? {
        if case .found(let value) = lookup(account) { return value }
        return nil
    }

    static func lookup(_ account: String) -> Lookup {
        guard teamID != nil else { return toolLookup(account) }
        return itemLock.withLock {
            let item = itemLookup(account)
            guard item == .missing else { return item }
            let legacyLookup = toolLookup(account)
            guard case .found(let legacy) = legacyLookup else { return legacyLookup }
            let enabled = Bundle.main.object(forInfoDictionaryKey: "RemyMigrateLegacyKeychain") as? Bool == true
            migrateLegacy(legacy, teamID: teamID, enabled: enabled, withoutUI: withoutKeychainUI, add: {
                itemAdd(account, Data($0.utf8))
            }, readBack: {
                itemRead(account)
            }, removeLegacy: {
                _ = run(["delete-generic-password", "-s", toolService, "-a", account])
            })
            return .found(legacy)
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
        if case .found(let value) = itemLookup(account) { return value }
        return nil
    }

    private static func itemLookup(_ account: String) -> Lookup {
        var query = itemQuery(account)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        return lookup(status: status, data: result as? Data)
    }

    /// A SecItem answer as a `Lookup`: only errSecItemNotFound means the item isn't there.
    static func lookup(status: OSStatus, data: Data?) -> Lookup {
        switch status {
        case errSecSuccess:
            guard let data, let value = String(data: data, encoding: .utf8), !value.isEmpty else { return .missing }
            return .found(value)
        case errSecItemNotFound: return .missing
        default: return .unreadable
        }
    }

    /// `security find-generic-password` exits 44 (errSecItemNotFound's low byte) for a missing item; any other failure,
    /// or the tool not running at all, leaves the item's existence unknown.
    static func toolLookup(exit: Int32?, output: Data) -> Lookup {
        switch exit {
        case 0:
            let value = String(decoding: output, as: UTF8.self).trimmingCharacters(in: .newlines)
            return value.isEmpty ? .missing : .found(value)
        case 44: return .missing
        default: return .unreadable
        }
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
        if case .found(let value) = toolLookup(account) { return value }
        return nil
    }

    private static func toolLookup(_ account: String) -> Lookup {
        let answer = run(["find-generic-password", "-s", toolService, "-a", account, "-w"])
        return toolLookup(exit: answer?.0, output: answer?.1 ?? Data())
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
