import Foundation

/// What Home's Settings shows beyond the hotkey, apps, wake, eyes and TV (KAR-351): who this Mac is signed in as, the
/// installed version, and the switches Home's `settings.set` turns.
struct SettingsSnapshot {
    struct SignedIn: Equatable {
        var name: String
        var home: String
    }

    /// The switches `settings.set` may turn, by Home's key.
    enum Key: String {
        case login
        case crashReports = "crash_reports"
        case floating
        case menuEvents = "menu_events"
        case alertsNotify = "alerts_notify"
        case alertsSpeak = "alerts_speak"
        case alertsQuietNights = "alerts_quiet_nights"
    }

    var account: SignedIn?
    var mac: String
    /// The bundle's short version and build; nil for a `swift run` binary.
    var version: (version: String, build: String)?
    /// Nil until macOS has said.
    var login: OpenAtLogin.State?
    var crashReports: Bool
    var floating: Bool
    var menuEvents: Bool
    /// Important offers as notifications, one spoken line, and quiet nights (OfferAlerts).
    var alerts = OfferAlertSnapshot()

    var fields: [String: Any] {
        var fields: [String: Any] = [
            "crash_reports": crashReports,
            "floating": floating,
            "menu_events": menuEvents,
            "alerts": alerts.fields,
        ]
        if let login { fields["login"] = login == .on ? "on" : login == .approvalRequired ? "approval" : login == .unavailable ? "unavailable" : "off" }
        if let account { fields["account"] = ["name": account.name, "home": account.home, "mac": mac] }
        if let version { fields["version"] = ["version": version.version, "build": version.build] }
        return fields
    }

    struct OfferAlertSnapshot {
        var notify = true
        var speak = true
        var quietNights = true
        /// "on", "off" (turned off in System Settings) or "ask".
        var permission = "ask"
        var focusReadable = true

        var fields: [String: Any] {
            ["notify": notify, "speak": speak, "quiet_nights": quietNights, "permission": permission, "focus_readable": focusReadable]
        }
    }

    static func version(_ info: [String: Any]) -> (version: String, build: String)? {
        guard let version = info["CFBundleShortVersionString"] as? String, let build = info["CFBundleVersion"] as? String else { return nil }
        return (version, build)
    }

    /// GET /v1/account's account, as Home names it: the person's name, or `fallback` (this Mac's user) when the account
    /// has none, as the owner's doesn't, and the home as theirs by first name.
    static func signedIn(_ account: [String: Any], fallback: String) -> SignedIn? {
        guard account["id"] is String else { return nil }
        let named = (account["name"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let name = named.isEmpty ? fallback : named
        let first = name.split(separator: " ").first.map(String.init) ?? name
        return SignedIn(name: name, home: "\(first)'s home")
    }
}
