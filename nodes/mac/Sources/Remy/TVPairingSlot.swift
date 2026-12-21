import Foundation

enum TVPairingSlot {
    private static let lock = NSLock()
    private static let key = "tv.revision"

    static func withRevision<Value>(_ defaults: UserDefaults, _ snapshot: (String?) -> Value) -> Value {
        lock.withLock {
            guard let host = defaults.string(forKey: "tv.host"), !host.isEmpty else { return snapshot(nil) }
            if let revision = defaults.string(forKey: key) { return snapshot(revision) }
            let revision = UUID().uuidString
            defaults.set(revision, forKey: key)
            return snapshot(revision)
        }
    }

    static func replace(_ defaults: UserDefaults, _ save: () throws -> Void) rethrows {
        try lock.withLock {
            try save()
            defaults.set(UUID().uuidString, forKey: key)
        }
    }

    static func forget(_ defaults: UserDefaults, revision: String, removeCredentials: () -> Void) -> Bool {
        lock.withLock {
            guard !revision.isEmpty, revision == defaults.string(forKey: key),
                  let host = defaults.string(forKey: "tv.host"), !host.isEmpty else { return false }
            for field in ["tv.host", "tv.service", "tv.mac", "tv.name", "tv.brand", key] {
                defaults.removeObject(forKey: field)
            }
            removeCredentials()
            return true
        }
    }
}
