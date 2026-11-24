import AppKit
import Sparkle

/// Where Sparkle looks for updates and the key it checks them against, read
/// from Info.plist. Both must be present: Sparkle 2 refuses an update that
/// isn't EdDSA-signed, so a build without `SUPublicEDKey` (`swift run`, or
/// any build before the owner mints the key with
/// scripts/release/sparkle-keys.sh) never starts the updater. Without the
/// key the menu has no Check for Updates… item.
struct UpdateFeed: Equatable {
    let url: URL
    let publicKey: String

    init?(info: [String: Any], bundleURL: URL) {
        guard bundleURL.pathExtension == "app",
              let raw = info["SUFeedURL"] as? String,
              let url = URL(string: raw), url.scheme == "https", url.host != nil,
              let key = (info["SUPublicEDKey"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
              Data(base64Encoded: key)?.count == 32
        else { return nil }
        self.url = url
        self.publicKey = key
    }
}

/// Sparkle 2 behind "Check for Updates…". Scheduled checks are on
/// (`SUEnableAutomaticChecks`); Remy is a menu-bar app, so Sparkle's gentle
/// reminders keep a background update alert from going unnoticed.
@MainActor
final class Updates {
    private let controller: SPUStandardUpdaterController?
    /// Sparkle holds its delegates weakly.
    private let reminders: GentleUpdateReminders

    init(feed: UpdateFeed? = UpdateFeed(info: Bundle.main.infoDictionary ?? [:], bundleURL: Bundle.main.bundleURL)) {
        let reminders = GentleUpdateReminders()
        self.reminders = reminders
        controller = feed == nil ? nil
            : SPUStandardUpdaterController(startingUpdater: true, updaterDelegate: nil, userDriverDelegate: reminders)
    }

    var available: Bool { controller != nil }
    var canCheckForUpdates: Bool { controller?.updater.canCheckForUpdates ?? false }

    func checkForUpdates() {
        NSApp.activate()
        controller?.checkForUpdates(nil)
    }
}

private final class GentleUpdateReminders: NSObject, SPUStandardUserDriverDelegate {
    var supportsGentleScheduledUpdateReminders: Bool { true }
}
