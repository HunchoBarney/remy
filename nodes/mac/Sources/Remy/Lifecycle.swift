import AppKit
import OSLog
import ServiceManagement

/// Remy is an always-on agent, so it opens at login. The first launch of an
/// installed copy turns that on once; after that the menu item is the
/// person's choice and Remy never turns it back on by itself. A copy run
/// from a build folder never registers, so crew builds don't add login items.
enum OpenAtLogin {
    enum State {
        case off, on, approvalRequired, unavailable
    }

    private static let defaultedKey = "openAtLogin.defaulted"
    private static let log = Logger(subsystem: "com.karanvirkang.remy", category: "login-item")

    /// macOS's last answer, for Settings; nil until the first. It can take a fifth of a second to give one, so `check` asks
    /// off the main thread: at launch, and whenever he comes back to Remy.
    @MainActor private(set) static var known: State?

    @MainActor private static var turn = 0

    /// Whether the answer changed. One asked for before a later question, or before he changed it himself, is dropped.
    @MainActor static func check(asking: @escaping @Sendable () -> State = { OpenAtLogin.state }) async -> Bool {
        turn += 1
        let mine = turn
        let answer = await Task.detached(priority: .userInitiated) { asking() }.value
        guard mine == turn else { return false }
        defer { known = answer }
        return known != answer
    }

    @MainActor static func learn(_ answer: State) {
        turn += 1
        known = answer
    }

    static var state: State {
        switch SMAppService.mainApp.status {
        case .notRegistered: .off
        case .enabled: .on
        case .requiresApproval: .approvalRequired
        case .notFound: .unavailable
        @unknown default: .unavailable
        }
    }

    static func turnOnOnce(bundleURL: URL = Bundle.main.bundleURL, defaults: UserDefaults = .standard) {
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        let installed = ["/Applications/", home + "/Applications/", home + "/remy-local/"].contains { bundleURL.path.hasPrefix($0) }
        guard installed, !defaults.bool(forKey: defaultedKey) else { return }
        do {
            if state == .off { try SMAppService.mainApp.register() }
            if state == .on || state == .approvalRequired { defaults.set(true, forKey: defaultedKey) }
        } catch {
            log.error("default open at login failed: \(error.localizedDescription, privacy: .public)")
        }
    }

    @MainActor static func set(_ on: Bool, defaults: UserDefaults = .standard) throws {
        defer { learn(state) }
        if on { try SMAppService.mainApp.register() }
        else { try SMAppService.mainApp.unregister() }
        defaults.set(true, forKey: defaultedKey)
    }

    static func openApprovalSettings() { SMAppService.openSystemSettingsLoginItems() }
}

/// When the bundle id moves off the old app's (the Developer ID release),
/// the first launch copies the old preferences domain into the new one, so
/// the buddy's place, Shortcuts already run and the Open at Login choice
/// carry over. It never runs while the bundle id is unchanged.
enum LegacyDefaults {
    static let bundleID = "com.karanvirkang.jarvis"

    static func migrateOnce(defaults: UserDefaults = .standard) {
        guard let current = Bundle.main.bundleIdentifier, current != bundleID,
              !defaults.bool(forKey: "legacyDefaults.migrated") else { return }
        for (key, value) in defaults.persistentDomain(forName: bundleID) ?? [:] where defaults.object(forKey: key) == nil {
            defaults.set(value, forKey: key)
        }
        defaults.set(true, forKey: "legacyDefaults.migrated")
    }
}

/// "Remove Remy…": the app undoes what only it can without a prompt (Open
/// at Login, its Keychain items, its own bundle to the Trash), then a copy
/// of the bundled scripts/remove-remy.sh deletes preferences, logs and
/// caches once Remy has quit.
enum Uninstaller {
    private static let log = Logger(subsystem: "com.karanvirkang.remy", category: "uninstall")

    static func removeSecretsAndLoginItem() -> [String] {
        var failures: [String] = []
        if SMAppService.mainApp.status != .notRegistered {
            do { try SMAppService.mainApp.unregister() } catch { failures.append("Open at Login: \(error.localizedDescription)") }
        }
        return failures + Keychain.deleteAll()
    }

    /// Only a real bundle goes to the Trash; a `swift run` binary stays put.
    static func trashApp(at bundleURL: URL = Bundle.main.bundleURL) -> [String] {
        guard bundleURL.pathExtension == "app" else { return [] }
        do { try FileManager.default.trashItem(at: bundleURL, resultingItemURL: nil) } catch {
            return ["Trash: \(error.localizedDescription)"]
        }
        return []
    }

    /// `Remy --remove-remy`: what scripts/remove-remy.sh asks the app to do
    /// when Remy isn't running. It never boots the app.
    @MainActor
    static func runFromCommandLine() -> Never {
        if let id = Bundle.main.bundleIdentifier, NSRunningApplication.runningApplications(withBundleIdentifier: id)
            .contains(where: { !$0.isTerminated && $0.processIdentifier != ProcessInfo.processInfo.processIdentifier }) {
            FileHandle.standardError.write(Data("remove-remy: Quit Remy before removing it.\n".utf8))
            exit(1)
        }
        let failures = removeSecretsAndLoginItem() + trashApp()
        for failure in failures { FileHandle.standardError.write(Data("remove-remy: \(failure)\n".utf8)) }
        exit(failures.isEmpty ? 0 : 1)
    }

    @MainActor
    static func confirmRemoval() -> Bool {
        NSApp.activate()
        let confirm = NSAlert()
        confirm.alertStyle = .critical
        confirm.messageText = "Remove Remy from this Mac?"
        confirm.informativeText = "Remy quits and moves to the Trash. Its settings, saved sign-in tokens and logs are deleted, and it stops opening at login. This can't be undone.\n\nYour notes, including trashed notes and saved versions, stay on this Mac."
        let remove = confirm.addButton(withTitle: "Remove Remy")
        remove.hasDestructiveAction = true
        remove.keyEquivalent = ""
        confirm.addButton(withTitle: "Cancel")
        return confirm.runModal() == .alertFirstButtonReturn
    }

    /// Removes Remy without asking: Home's Settings asked already.
    @MainActor
    static func remove() {
        guard let script = Bundle.main.url(forResource: "remove-remy", withExtension: "sh") else {
            let missing = NSAlert()
            missing.messageText = "This copy of Remy can't remove itself."
            missing.informativeText = "Download Remy again, then choose Remove Remy… from its menu. Nothing was removed."
            missing.runModal()
            return
        }
        var failures = removeSecretsAndLoginItem()
        do {
            // The bundle goes to the Trash before the script runs, so run a copy.
            let staged = FileManager.default.temporaryDirectory.appending(path: "remove-remy-\(UUID().uuidString).sh")
            try FileManager.default.copyItem(at: script, to: staged)
            let cleanup = Process()
            cleanup.executableURL = URL(fileURLWithPath: "/bin/bash")
            cleanup.arguments = [staged.path, "--yes", "--bundle-id", Bundle.main.bundleIdentifier ?? LegacyDefaults.bundleID,
                                 "--after-quit", String(ProcessInfo.processInfo.processIdentifier)]
            cleanup.standardOutput = FileHandle.nullDevice
            cleanup.standardError = FileHandle.nullDevice
            try cleanup.run()
        } catch {
            failures.append("Files: \(error.localizedDescription)")
        }
        failures += trashApp()
        if !failures.isEmpty {
            log.error("remove remy: \(failures.joined(separator: "; "), privacy: .public)")
            let partial = NSAlert()
            partial.messageText = "Remy couldn't remove everything."
            partial.informativeText = failures.joined(separator: "\n")
                + "\n\nIf Remy still opens at login, remove it in System Settings → General → Login Items."
            partial.runModal()
        }
        NSApp.terminate(nil)
    }
}
