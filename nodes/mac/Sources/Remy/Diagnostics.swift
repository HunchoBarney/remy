import AppKit
import MetricKit
import OSLog
import SwiftUI
import UniformTypeIdentifiers

/// The diagnostic floor a shipped app needs: MetricKit crash, hang and
/// resource reports are kept on disk and, while crash reports are on, sent
/// through CrashReportUploader. "Export Logs…" saves a local support archive.
final class Diagnostics: NSObject, MXMetricManagerSubscriber {
    struct LogEntry {
        let metadata: String
        let composedMessage: () -> String
    }

    static let directory = FileManager.default.homeDirectoryForCurrentUser
        .appending(path: "Library/Application Support/Remy/Diagnostics", directoryHint: .isDirectory)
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
        for url in Self.storedReports(at: Self.directory).dropFirst(keep) { try? FileManager.default.removeItem(at: url) }
    }

    /// Newest first.
    private static func storedReports(at directory: URL) -> [URL] {
        let urls = (try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)) ?? []
        return urls.filter { $0.lastPathComponent.hasPrefix("diagnostic-") && $0.pathExtension == "json" }
            .sorted { $0.lastPathComponent > $1.lastPathComponent }
    }

    @MainActor
    func exportLogs() {
        let stamp = Date().formatted(.iso8601.year().month().day().time(includingFractionalSeconds: false).timeSeparator(.omitted))
        let panel = NSSavePanel()
        panel.title = "Export Remy Logs"
        panel.prompt = "Save ZIP"
        panel.allowedContentTypes = [.zip]
        panel.nameFieldStringValue = "Remy Logs \(stamp).zip"
        panel.canCreateDirectories = true
        let options = DiagnosticsExportOptions()
        let accessory = NSHostingView(rootView: DiagnosticsExportOptionsView(options: options))
        accessory.frame.size = accessory.fittingSize
        panel.accessoryView = accessory
        NSApp.activate()
        guard panel.runModal() == .OK, let destination = panel.url else { return }
        let includeContents = options.includeContents
        Task {
            do {
                try await Task.detached {
                    try Self.writeArchive(to: destination, includeContents: includeContents,
                                          diagnostics: Self.directory,
                                          requests: RequestLog.folder)
                }.value
                NSWorkspace.shared.activateFileViewerSelecting([destination])
            } catch {
                Self.log.error("log export failed: \(error.localizedDescription, privacy: .private)")
                NSApp.activate()
                let alert = NSAlert()
                alert.messageText = "Remy couldn't export its logs."
                alert.informativeText = "Check that you can write to the selected folder, then try again."
                alert.runModal()
            }
        }
    }

    static func writeArchive(to destination: URL, includeContents: Bool, diagnostics: URL, requests: URL,
                             logs: () -> [LogEntry]? = recentLogs) throws {
        let manager = FileManager.default
        let staging = try manager.url(for: .itemReplacementDirectory, in: .userDomainMask, appropriateFor: destination, create: true)
        defer { try? manager.removeItem(at: staging) }
        try manager.setAttributes([.posixPermissions: 0o700], ofItemAtPath: staging.path)
        let folder = staging.appending(path: "Remy Logs", directoryHint: .isDirectory)
        try manager.createDirectory(at: folder, withIntermediateDirectories: false)
        try report(includeContents: includeContents, reports: storedReports(at: diagnostics), entries: logs())
            .write(to: folder.appending(path: "report.txt"), atomically: true, encoding: .utf8)
        for name in ["connections.jsonl", "connections.1.jsonl"] + (includeContents ? ["requests.jsonl", "requests.1.jsonl"] : []) {
            let source = requests.appending(path: name)
            do {
                try manager.copyItem(at: source, to: folder.appending(path: name))
            } catch let error as CocoaError where error.code == .fileNoSuchFile || error.code == .fileReadNoSuchFile {
                continue
            }
        }
        let zip = staging.appending(path: "Remy Logs.zip")
        let ditto = Process()
        ditto.executableURL = URL(fileURLWithPath: "/usr/bin/ditto")
        ditto.arguments = ["-c", "-k", "--norsrc", "--keepParent", folder.path, zip.path]
        ditto.standardError = FileHandle.nullDevice
        try ditto.run()
        ditto.waitUntilExit()
        guard ditto.terminationStatus == 0 else { throw CocoaError(.fileWriteUnknown) }
        try manager.setAttributes([.posixPermissions: 0o600], ofItemAtPath: zip.path)
        if manager.fileExists(atPath: destination.path) {
            _ = try manager.replaceItemAt(destination, withItemAt: zip, options: .usingNewMetadataOnly)
        } else {
            try manager.moveItem(at: zip, to: destination)
        }
    }

    private static func report(includeContents: Bool, reports: [URL], entries: [LogEntry]?) -> String {
        let info = Bundle.main.infoDictionary ?? [:]
        let logs = entries?.map { entry in
            includeContents ? "\(entry.metadata) \(entry.composedMessage())" : entry.metadata
        }.joined(separator: "\n") ?? "(logs unavailable)"
        var sections = [
            "Remy \(info["CFBundleShortVersionString"] as? String ?? "?") (\(info["CFBundleVersion"] as? String ?? "?")) on macOS \(ProcessInfo.processInfo.operatingSystemVersionString)",
            "Exported \(Date().formatted(.iso8601))",
            "Crash, hang and resource reports on disk: \(reports.count)",
            "== Logs (this launch) ==\n" + logs,
        ]
        if includeContents {
            for url in reports {
                sections.append("== \(url.lastPathComponent) ==\n" + ((try? String(contentsOf: url, encoding: .utf8)) ?? "(unreadable)"))
            }
        }
        return sections.joined(separator: "\n\n") + "\n"
    }

    private static func recentLogs() -> [LogEntry]? {
        guard let store = try? OSLogStore(scope: .currentProcessIdentifier),
              let entries = try? store.getEntries(at: store.position(timeIntervalSinceLatestBoot: 0),
                                                  matching: NSPredicate(format: "subsystem BEGINSWITH %@", "com.karanvirkang."))
        else { return nil }
        return entries.compactMap { $0 as? OSLogEntryLog }.suffix(2_000).map {
            let entry = $0
            return LogEntry(metadata: "\(entry.date.formatted(.iso8601)) [\(entry.category)] \(entry.level)",
                            composedMessage: { entry.composedMessage })
        }
    }
}

@MainActor
@Observable
final class DiagnosticsExportOptions {
    var includeContents = false
}

struct DiagnosticsExportOptionsView: View {
    @Bindable var options: DiagnosticsExportOptions

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("The ZIP includes Remy and macOS versions, log timestamps and categories, when and why Remy lost its connection, which apps you tried to connect, and a count of diagnostic reports. Nothing is sent.")
                .foregroundStyle(.secondary)
            Toggle("Include request history and full diagnostic logs", isOn: $options.includeContents)
                .toggleStyle(.checkbox)
            Text("Full logs can contain what you said or typed, app actions and results, and file paths. Review the ZIP before sharing.")
                .font(.caption)
                .foregroundStyle(.secondary)
        }
        .fixedSize(horizontal: false, vertical: true)
        .padding(12)
        .frame(width: 382, alignment: .leading)
    }
}
