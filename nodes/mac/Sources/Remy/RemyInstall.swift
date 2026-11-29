import AppKit
import DiskArbitration
import IOKit.storage
import Security
import os

@MainActor
final class RemyInstall: NSObject, NSApplicationDelegate {
    private static let log = Logger(subsystem: "com.karanvirkang.remy", category: "install")
    private static let handoffFlag = "--remy-install-handoff"
    private static let finderRecovery = "If the installer opens again, use Finder to move just Remy.app to your Desktop and back to Applications, then open it."
    private static let fileManager = FileManager.default
    private static let systemApps = URL(filePath: "/Applications", directoryHint: .isDirectory)
    private static let home = fileManager.homeDirectoryForCurrentUser
    private static let userApps = home.appending(component: "Applications", directoryHint: .isDirectory)

    private let bundle: Bundle

    private init(_ bundle: Bundle) { self.bundle = bundle }

    static func intercept(_ bundle: Bundle) -> RemyInstall? {
        guard bundle.bundleURL.pathExtension == "app" else { return nil }
        let args = CommandLine.arguments
        if args.count == 4, args[1] == handoffFlag,
           canonicalPath(bundle.bundleURL) != args[3] { exit(1) }
        guard needsInstall(bundle.bundleURL) || anotherCopyIsRunning(bundle) else { return nil }
        return RemyInstall(bundle)
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        Task {
            await install()
            NSApp.terminate(nil)
        }
    }

    private func install() async {
        guard !Self.anotherCopyIsRunning(bundle) else {
            Self.show("Another Remy is running", "Quit Remy from the menu bar, then open this copy again.")
            return
        }
        guard Self.needsInstall(bundle.bundleURL) else { return }
        let name = bundle.bundleURL.lastPathComponent
        for folder in [Self.systemApps, Self.userApps] {
            if Self.fileManager.fileExists(atPath: folder.appending(component: name).path) {
                Self.show("Remy is already in Applications",
                          "Open the installed copy, or use Finder to replace it with this one.\n\n\(Self.finderRecovery)")
                return
            }
        }
        let folder = Self.fileManager.isWritableFile(atPath: Self.systemApps.path) ? Self.systemApps : Self.userApps
        let folderName = folder == Self.userApps ? "Applications in your home folder" : "Applications"
        let alert = Self.moveAlert(folderName: folderName)
        NSApp.activate()
        guard alert.runModal() == .alertFirstButtonReturn else { return }
        guard !Self.anotherCopyIsRunning(bundle) else {
            Self.show("Another Remy is running", "Quit Remy from the menu bar, then open this copy again.")
            return
        }

        let source = bundle.bundleURL
        let destination: URL
        do {
            destination = try await Task.detached { try Self.copyBundle(from: source, to: folder) }.value
        } catch {
            Self.log.error("Copy failed: \(error.localizedDescription, privacy: .private)")
            Self.show("Couldn’t move Remy", "In Finder, copy Remy to \(folderName), then open it from there.")
            return
        }

        do {
            try await Self.openInstalledCopy(destination)
        } catch {
            Self.log.error("Relaunch failed: \(error.localizedDescription, privacy: .private)")
            Self.show("Remy was copied, but couldn’t open",
                      "Open Remy from \(folderName) in Finder. If macOS blocks it, choose Open Anyway for Remy in System Settings → Privacy & Security.\n\n\(Self.finderRecovery)")
        }
    }

    static func moveAlert(folderName: String = "Applications") -> NSAlert {
        let alert = NSAlert()
        alert.icon = NSWorkspace.shared.icon(forFile: systemApps.path)
        alert.messageText = "Move Remy to Applications?"
        alert.informativeText = "Remy will copy itself to \(folderName) and open from there."
        alert.addButton(withTitle: "Move & Open")
        alert.addButton(withTitle: "Quit").keyEquivalent = "\u{1b}"
        return alert
    }

    private static func show(_ title: String, _ message: String) {
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = message
        alert.addButton(withTitle: "OK")
        NSApp.activate()
        alert.runModal()
    }

    private static func anotherCopyIsRunning(_ bundle: Bundle) -> Bool {
        guard let id = bundle.bundleIdentifier else { return false }
        let args = CommandLine.arguments
        let installerPID = args.count == 4 && args[1] == handoffFlag ? pid_t(args[2]) : nil
        let ownPID = ProcessInfo.processInfo.processIdentifier
        return NSRunningApplication.runningApplications(withBundleIdentifier: id).contains { app in
            guard !app.isTerminated, app.processIdentifier != ownPID else { return false }
            if app.processIdentifier == installerPID, let url = app.bundleURL, needsInstall(url) { return false }
            return true
        }
    }

    static func needsInstall(_ url: URL) -> Bool {
        let path = canonicalPath(url)
        let parents = URL(filePath: path).pathComponents.dropLast()
        if path.hasPrefix(canonicalPath(home.appending(component: "remy-local")) + "/")
            || parents.contains("build") || parents.contains(".build") || parents.contains("DerivedData") {
            return false
        }
        if parents.contains("AppTranslocation") { return true }
        if path.hasPrefix(canonicalPath(home.appending(component: "Downloads")) + "/") { return true }

        guard let values = try? url.resourceValues(forKeys: [.volumeURLKey]),
              let volume = values.volume,
              let session = DASessionCreate(kCFAllocatorDefault),
              let disk = DADiskCreateFromVolumePath(kCFAllocatorDefault, session, volume as CFURL),
              let description = DADiskCopyDescription(disk) as NSDictionary?
        else { return false }
        return description[kDADiskDescriptionDeviceProtocolKey] as? String == kIOPropertyPhysicalInterconnectTypeVirtual
            && description[kDADiskDescriptionDeviceModelKey] as? String == "Disk Image"
    }

    nonisolated private static func canonicalPath(_ url: URL) -> String {
        url.standardizedFileURL.resolvingSymlinksInPath().path
    }

    nonisolated static func copyBundle(from source: URL, to folder: URL) throws -> URL {
        let fm = FileManager.default
        try fm.createDirectory(at: folder, withIntermediateDirectories: true)
        let staging = folder.appending(component: ".remy-install-\(UUID().uuidString)", directoryHint: .isDirectory)
        try fm.createDirectory(at: staging, withIntermediateDirectories: false,
                               attributes: [.posixPermissions: 0o700])
        defer { try? fm.removeItem(at: staging) }

        let stagedCopy = staging.appending(component: source.lastPathComponent)
        try fm.copyItem(at: source, to: stagedCopy)
        var code: SecStaticCode?
        let create = SecStaticCodeCreateWithPath(stagedCopy as CFURL, [], &code)
        guard create == errSecSuccess, let code else { throw NSError(domain: NSOSStatusErrorDomain, code: Int(create)) }
        let flags = SecCSFlags(rawValue: kSecCSStrictValidate | kSecCSCheckNestedCode)
        let check = SecStaticCodeCheckValidity(code, flags, nil)
        guard check == errSecSuccess else { throw NSError(domain: NSOSStatusErrorDomain, code: Int(check)) }

        let destination = folder.appending(component: source.lastPathComponent)
        guard renamex_np(stagedCopy.path, destination.path, UInt32(RENAME_EXCL)) == 0 else {
            throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno))
        }
        return destination
    }

    static func openInstalledCopy(_ destination: URL) async throws {
        let config = NSWorkspace.OpenConfiguration()
        config.createsNewApplicationInstance = true
        config.activates = false
        config.promptsUserIfNeeded = false
        let path = canonicalPath(destination)
        config.arguments = [handoffFlag, String(ProcessInfo.processInfo.processIdentifier), path]
        let launched = try await NSWorkspace.shared.openApplication(at: destination, configuration: config)
        guard let actual = launched.bundleURL, canonicalPath(actual) == path else {
            throw CocoaError(.fileReadUnknown)
        }
    }
}
