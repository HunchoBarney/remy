import AppKit
import CryptoKit
import EventKit
import WebKit

extension HomeLink {
    private static let savedHomeKeyName = "RemySavedHomeKey"
    private static let savedHomeAccountName = "RemySavedHomeAccount"
    private static let savedHomeSignInName = "RemySavedHomeSignIn"

    static func accountKey(_ id: String) -> String {
        SHA256.hash(data: Data(("remy-home-" + id).utf8)).prefix(12).map { String(format: "%02x", $0) }.joined()
    }

    /// The key the page saves its Home under and must match to show it, bound to
    /// the sign-in this Mac holds locally: none without one or while held by a
    /// sign-in problem, and another sign-in never gets the old key back.
    func savedHomeKey() -> String? {
        guard held?() != true, let token = localSignIn() else { return nil }
        let signIn = SHA256.hash(data: Data(token.utf8)).map { String(format: "%02x", $0) }.joined()
        if defaults.string(forKey: Self.savedHomeSignInName) != signIn {
            clearActivity()
            defaults.removeObject(forKey: Self.savedHomeKeyName)
            defaults.removeObject(forKey: Self.savedHomeAccountName)
            defaults.set(signIn, forKey: Self.savedHomeSignInName)
        }
        if let key = defaults.string(forKey: Self.savedHomeKeyName) { return key }
        let key = UUID().uuidString
        defaults.set(key, forKey: Self.savedHomeKeyName)
        return key
    }

    var issuedHomeKey: String? { defaults.string(forKey: Self.savedHomeKeyName) }

    func activityFrame(_ item: [String: Any]? = nil) -> [String: Any] {
        guard held?() != true, let key = issuedHomeKey else {
            return ["type": "activity", "items": []]
        }
        if let item { return ["type": "activity", "home": key, "item": item] }
        return ["type": "activity", "home": key, "items": activity]
    }

    func acceptsWork(_ key: String) -> Bool {
        guard held?() != true, key == issuedHomeKey else { return false }
        guard let token = localSignIn() else { return false }
        return defaults.string(forKey: Self.savedHomeSignInName) == SHA256.hash(data: Data(token.utf8)).map({ String(format: "%02x", $0) }).joined()
    }

    func clearSavedIdentity() {
        defaults.removeObject(forKey: Self.savedHomeKeyName)
        defaults.removeObject(forKey: Self.savedHomeAccountName)
        defaults.removeObject(forKey: Self.savedHomeSignInName)
    }

    /// The brain says which account this Mac is signed in to: a saved Home from
    /// another account is forgotten before it could show.
    func savedHome(account: String) {
        let previous = defaults.string(forKey: Self.savedHomeKeyName)
        let replacing = defaults.string(forKey: Self.savedHomeAccountName).map { $0 != account } ?? false
        if replacing { forgetSavedHome() }
        if let key = savedHomeKey() {
            window.sendHomeKey(key)
            if key != previous { window.send(activityFrame()) }
            if replacing, brain.connected, features != nil { sendHandshake() }
        }
        defaults.set(account, forKey: Self.savedHomeAccountName)
        window.codeAccountChanged()
        brain.runner?.accountChanged()
    }

    /// Code's history follows the Remy account, not one sign-in: signing back
    /// in to the same account finds it again, and another account never does.
    func codeAccount() -> UUID? {
        guard held?() != true else { return nil }
        return taskFileOwner()
    }

    func taskFileOwner(for token: String? = nil) -> UUID? {
        guard let account = boundAccount(token) else { return nil }
        let digest = Array(SHA256.hash(data: Data(("remy-code-" + account).utf8)))
        return UUID(uuid: (digest[0], digest[1], digest[2], digest[3], digest[4], digest[5], digest[6], digest[7],
                           digest[8], digest[9], digest[10], digest[11], digest[12], digest[13], digest[14], digest[15]))
    }

    func notesIdentity() -> NotesBridge.Identity? {
        guard held?() != true, let key = boundAccount() else { return nil }
        return .init(account: key, session: homeEpoch + ":" + key)
    }

    private func boundAccount(_ attempt: String? = nil) -> String? {
        guard let account = defaults.string(forKey: Self.savedHomeAccountName), !account.isEmpty,
              let token = attempt ?? localSignIn(), !token.isEmpty,
              defaults.string(forKey: Self.savedHomeSignInName) == SHA256.hash(data: Data(token.utf8)).map({ String(format: "%02x", $0) }).joined()
        else { return nil }
        return Self.accountKey(account)
    }

    func settings() -> [String: Any] {
        var apps = brain.appOnly ? [] : Permission.allCases.map { ["app": $0.title, "granted": $0.granted] as [String: Any] }
        if let access = eventKit.access {
            apps.append(["app": "Calendar", "granted": access.calendar])
            apps.append(["app": "Reminders", "granted": access.reminders])
        }
        let app = talk?.wake() ?? (on: false, listening: false)
        let listens = brain.appOnly ? ["on": app.on, "listening": app.listening] : ["on": wake?() ?? true]
        let contacts = HomeContacts.access()
        var settings: [String: Any] = [
            "appOnly": brain.appOnly,
            "hotkey": brain.appOnly ? "" : "⌃⌥Space",
            "apps": apps,
            "wake": listens,
            "epoch": homeEpoch,
            "account_key": accountKey ?? "",
            "contacts": contacts == .ready,
            "contacts_access": contacts.rawValue,
        ]
        if defaults.bool(forKey: Onboarding.connectEmailKey) { settings["connect_email"] = true }
        if let eyes = eyes?() ?? nil { settings["eyes"] = eyes }
        if window.webView != nil { settings["notes_session"] = notesIdentity()?.session }
        if let tv = tv?() ?? nil { settings["tv"] = tv }
        if var native = native?() {
            native.account = signedIn
            settings.merge(native.fields) { $1 }
        }
        if brain.appOnly {
            if (settings.removeValue(forKey: "alerts") as? [String: Any])?["permission"] as? String == "off" { settings["notifications_off"] = true }
        }
        if talk?.available() == true { settings["talk"] = true }
        return settings
    }

    func settingsChanged() {
        window.send(["type": "settings", "settings": settings()])
    }

    func requestPermission(_ app: String, id: String) {
        if app == "Camera" {
            guard let pane = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Camera"), NSWorkspace.shared.open(pane) else {
                settingsChanged()
                return window.send(["type": "error", "id": id, "error": "Couldn't open System Settings. Allow the camera in Privacy & Security."])
            }
            ok(id)
            return
        }
        Task {
            if let permission = Permission.allCases.first(where: { $0.title == app }) { await permission.ask() }
            else if app == "Notifications" { await OfferAlerts.ask() }
            else if app == "Calendar" || app == "Reminders" { _ = await AppIntegrations.store(for: app == "Calendar" ? .event : .reminder) }
            if app == "Calendar" || app == "Reminders" { await checkEventKit() }
            refreshPermissions()
            ok(id)
        }
    }

    func changeSetting(_ message: [String: Any], id: String) {
        guard let key = (message["key"] as? String).flatMap(SettingsSnapshot.Key.init(rawValue:)), let on = Self.wakeSetting(message["on"]) else {
            return window.send(["type": "error", "id": id, "error": "Remy can't change that on this Mac."])
        }
        do {
            try setNative?(key, on)
        } catch {
            settingsChanged()
            return window.send(["type": "error", "id": id, "error": "Couldn't change that: " + error.localizedDescription])
        }
        settingsChanged()
        ok(id)
    }
}
