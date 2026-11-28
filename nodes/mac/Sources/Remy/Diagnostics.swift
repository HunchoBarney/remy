import AppKit
import MetricKit
import OSLog

/// The diagnostic floor a shipped app needs: MetricKit crash, hang and
/// resource reports are kept on disk and, while crash reports are on, sent
/// through CrashReportUploader; "Export Logs…" bundles them with this
/// launch's logs and the request log so a tester can read it, then send it.
final class Diagnostics: NSObject, MXMetricManagerSubscriber {
    static let directory = FileManager.default.homeDirectoryForCurrentUser
        .appending(path: "Library/Application Support/Remy Demo/Diagnostics", directoryHint: .isDirectory)
    private static let log = Logger(subsystem: "com.karanvirkang.remy", category: "diagnostics")
    private let keep = 20
    let uploader = CrashReportUploader.endpoint(info: Bundle.main.infoDictionary).map {
        CrashReportUploader(endpoint: $0, outbox: Diagnostics.directory.appending(path: "outbox"), token: { Keychain.read("install-token") })
    }

    func start() {
        UserDefaults.standard.register(defaults: [CrashReportUploader.consentKey: true])
        MXMetricManager.shared.add(self)
        uploader?.startFlush()
    }

    func didReceive(_ payloads: [MXDiagnosticPayload]) {
        for payload in payloads {
            let json = payload.jsonRepresentation()
            save(json)
            uploader?.enqueue(json, kind: "diagnostic")
        }
        uploader?.startFlush()
    }

    private func save(_ data: Data) {
        try? FileManager.default.createDirectory(at: Self.directory, withIntermediateDirectories: true)
        try? data.write(to: Self.directory.appending(path: "diagnostic-\(Int(Date().timeIntervalSince1970 * 1000)).json"), options: .atomic)
        for url in storedReports().dropFirst(keep) { try? FileManager.default.removeItem(at: url) }
    }

    /// Newest first.
    private func storedReports() -> [URL] {
        let urls = (try? FileManager.default.contentsOfDirectory(at: Self.directory, includingPropertiesForKeys: nil)) ?? []
        return urls.filter { $0.pathExtension == "json" }.sorted { $0.lastPathComponent > $1.lastPathComponent }
    }

    /// Writes "Remy Logs <time>.zip" to the Desktop and shows it in Finder:
    /// a report (version, this launch's logs, MetricKit reports) and the
    /// request log. Nothing is sent; the person reads it and decides.
    @MainActor
    func exportLogs() {
        let manager = FileManager.default
        let stamp = Date().formatted(.iso8601.year().month().day().time(includingFractionalSeconds: false).timeSeparator(.omitted))
        let folder = manager.temporaryDirectory.appending(path: "Remy Logs \(stamp)", directoryHint: .isDirectory)
        let zip = manager.homeDirectoryForCurrentUser.appending(path: "Desktop/Remy Logs \(stamp).zip")
        defer { try? manager.removeItem(at: folder) }
        do {
            try manager.createDirectory(at: folder, withIntermediateDirectories: true)
            try report().write(to: folder.appending(path: "report.txt"), atomically: true, encoding: .utf8)
            let logs = manager.homeDirectoryForCurrentUser.appending(path: "Library/Logs/Remy Demo")
            for name in ["requests.jsonl", "requests.1.jsonl"] where manager.fileExists(atPath: logs.appending(path: name).path) {
                try manager.copyItem(at: logs.appending(path: name), to: folder.appending(path: name))
            }
            let ditto = Process()
            ditto.executableURL = URL(fileURLWithPath: "/usr/bin/ditto")
            ditto.arguments = ["-c", "-k", "--keepParent", folder.path, zip.path]
            try ditto.run()
            ditto.waitUntilExit()
            guard ditto.terminationStatus == 0 else { throw CocoaError(.fileWriteUnknown) }
            NSWorkspace.shared.activateFileViewerSelecting([zip])
        } catch {
            Self.log.error("log export failed: \(error.localizedDescription, privacy: .public)")
            NSApp.activate()
            let alert = NSAlert()
            alert.messageText = "Remy couldn't export its logs."
            alert.informativeText = error.localizedDescription
            alert.runModal()
        }
    }

    private func report() -> String {
        let info = Bundle.main.infoDictionary ?? [:]
        var sections = [
            "Remy \(info["CFBundleShortVersionString"] as? String ?? "?") (\(info["CFBundleVersion"] as? String ?? "?")) on macOS \(ProcessInfo.processInfo.operatingSystemVersionString)",
            "Exported \(Date().formatted(.iso8601))",
            "== Logs (this launch) ==\n" + recentLogs().joined(separator: "\n"),
        ]
        for url in storedReports() {
            sections.append("== \(url.lastPathComponent) ==\n" + ((try? String(contentsOf: url, encoding: .utf8)) ?? "(unreadable)"))
        }
        return sections.joined(separator: "\n\n") + "\n"
    }

    private func recentLogs() -> [String] {
        guard let store = try? OSLogStore(scope: .currentProcessIdentifier),
              let entries = try? store.getEntries(at: store.position(timeIntervalSinceLatestBoot: 0),
                                                  matching: NSPredicate(format: "subsystem BEGINSWITH %@", "com.karanvirkang."))
        else { return ["(logs unavailable)"] }
        return entries.compactMap { $0 as? OSLogEntryLog }.suffix(2_000).map {
            "\($0.date.formatted(.iso8601)) [\($0.subsystem) \($0.category)] \($0.composedMessage)"
        }
    }
}
