#if DEBUG
import AppKit
import EventKit
import Foundation

/// Debug builds only: the node for the real-Mac task eval (evals/mac). It runs
/// this Mac's node tools against Remy's real brain as a separate install, so it
/// never touches the installed Remy: its own jarvis-keys install token (Keychain
/// account "eval-install-token", registered on first use), its own request log
/// in <dir>, and no microphone, wake word, Live voice or Home window.
///
///     open -n -W "Remy Eval.app" --args --eval <dir>
///
/// The eval appends commands to <dir>/commands.jsonl, one JSON object a line:
///
/// - {"type":"request","id","text"}: a request, as the words would arrive from Live.
/// - {"type":"stop","run"?}: stop one run, or every run.
/// - {"type":"brain","message":{…}}: any Home message for the brain, such as tasks.get or calendar.get.
/// - {"type":"osa","id","source"}: AppleScript for the eval's own setup and state checks, run by
///   /usr/bin/osascript as this app's child, so only this app needs Automation access.
/// - {"type":"account","id"}: this install's account.
/// - {"type":"usage","id"}: this install's jarvis-keys usage.
/// - {"type":"redeem","id","code"}: pair test only (`PairTest`): sign this install in to the test Brain's disposable
///   invite with its device key, as onboarding does. A real invite never goes through this file.
/// - {"type":"permissions","id"}: ask for Accessibility, Screen Recording, Calendar and Reminders, with the owner at the Mac.
/// - {"type":"quit"}.
///
/// It writes <dir>/events.jsonl: connected, status, reply, ended, home (every other brain message),
/// osa, account and usage. Each tool call and its result is in <dir>/requests.jsonl, the request log.
@MainActor
enum EvalHarness {
    static func run(_ arguments: [String]) -> Never {
        guard Services.isEvalBundle else {
            print("--eval requires the separate Remy Eval.app bundle")
            exit(2)
        }
        guard let index = arguments.firstIndex(of: "--eval"), arguments.indices.contains(index + 1) else {
            print("usage: --eval <dir>")
            exit(2)
        }
        let dir = URL(fileURLWithPath: arguments[index + 1], isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        RequestLog.directory = dir
        MessagesTool.asksForAutomation = false
        let eventsURL = dir.appending(path: "events.jsonl")
        let commandsURL = dir.appending(path: "commands.jsonl")
        FileManager.default.createFile(atPath: eventsURL.path, contents: nil, attributes: [.posixPermissions: 0o600])
        if !FileManager.default.fileExists(atPath: commandsURL.path) {
            FileManager.default.createFile(atPath: commandsURL.path, contents: nil, attributes: [.posixPermissions: 0o600])
        }
        guard let events = FileHandle(forWritingAtPath: eventsURL.path) else {
            print("Can't write \(eventsURL.path).")
            exit(2)
        }
        func emit(_ fields: [String: Any]) {
            var line = fields
            line["at"] = Int(Date().timeIntervalSince1970 * 1000)
            guard let data = try? JSONSerialization.data(withJSONObject: line) else { return }
            events.write(data + Data("\n".utf8))
        }

        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        if let pair = Services.pairTest { emit(["type": "pair", "origin": pair.origin.absoluteString, "receipts": "required"]) }
        let brain = BrainLink(tools: NodeTools())
        brain.onConnected = { emit(["type": "connected", "connected": $0]) }
        brain.onRunStatus = { emit(["type": "status", "message": $0.foundation]) }
        brain.onReply = { id, text, state, ms, quiet, _ in
            emit(["type": "reply", "id": id, "text": text, "state": state, "ms": ms, "quiet": quiet])
        }
        brain.onRunEnded = { emit(["type": "ended", "id": $0]) }
        brain.onHome = { emit(["type": "home", "message": $0.foundation]) }
        brain.start()

        func handle(_ command: [String: Any]) async {
            let id = command["id"] as? String ?? ""
            switch command["type"] as? String {
            case "request": brain.request(id: id, text: command["text"] as? String ?? "")
            case "stop": brain.stopRun(command["run"] as? String)
            case "brain":
                guard let message = command["message"] as? [String: Any] else { return }
                brain.forward(message) { emit(["type": "home", "message": ["type": "error", "id": message["id"] ?? "", "error": "not_connected"]]) }
            case "osa": emit(["type": "osa", "id": id].merging(osascript(command["source"] as? String ?? "")) { $1 })
            case "account":
                emit(["type": "account", "id": id].merging(await call("GET", Services.brain.appending(path: "v1/account"), nil)) { $1 })
            case "permissions":
                let accessibility = AXIsProcessTrustedWithOptions([kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary)
                let screen = CGPreflightScreenCaptureAccess() || CGRequestScreenCaptureAccess()
                let store = EKEventStore()
                let calendar = (try? await store.requestFullAccessToEvents()) ?? false
                let reminders = (try? await store.requestFullAccessToReminders()) ?? false
                emit(["type": "permissions", "id": id, "accessibility": accessibility, "screen": screen, "calendar": calendar, "reminders": reminders])
            case "usage": emit(["type": "usage", "id": id].merging(await call("GET", Services.keys.appending(path: "v1/usage"), nil)) { $1 })
            case "redeem":
                guard Services.pairTest != nil else { return emit(["type": "redeem", "id": id, "ok": false, "error": "pair_test_only"]) }
                do {
                    let redeemed = try await Account.redeem(command["code"] as? String ?? "")
                    emit(["type": "redeem", "id": id, "ok": true, "result": "\(redeemed)"])
                } catch {
                    emit(["type": "redeem", "id": id, "ok": false, "error": "\(error)"])
                }
            case "quit":
                brain.stop()
                exit(0)
            default: break
            }
        }

        Task {
            var offset: UInt64 = 0
            var pending = Data()
            while true {
                if let reader = try? FileHandle(forReadingFrom: commandsURL) {
                    try? reader.seek(toOffset: offset)
                    let data = reader.readDataToEndOfFile()
                    try? reader.close()
                    offset += UInt64(data.count)
                    pending += data
                    while let newline = pending.firstIndex(of: 0x0A) {
                        let line = pending[pending.startIndex..<newline]
                        pending = Data(pending[pending.index(after: newline)...])
                        if let command = try? JSONSerialization.jsonObject(with: line) as? [String: Any] { await handle(command) }
                    }
                }
                try? await Task.sleep(for: .milliseconds(200))
            }
        }
        app.run()
        exit(0)
    }

    /// The eval's own AppleScript, with its output and error, never shown to the brain.
    private static func osascript(_ source: String) -> [String: Any] {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/osascript")
        process.arguments = ["-e", source]
        let out = Pipe(), err = Pipe()
        process.standardOutput = out
        process.standardError = err
        do { try process.run() } catch { return ["ok": false, "error": error.localizedDescription] }
        let output = String(decoding: out.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
        let error = String(decoding: err.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
        process.waitUntilExit()
        return ["ok": process.terminationStatus == 0, "output": output.trimmingCharacters(in: .whitespacesAndNewlines),
                "error": error.trimmingCharacters(in: .whitespacesAndNewlines)]
    }

    /// One call with this install's token. The token never reaches the eval's files.
    private static func call(_ method: String, _ url: URL, _ body: [String: Any]?) async -> [String: Any] {
        do {
            var request = URLRequest(url: url)
            request.httpMethod = method
            request.setValue("Bearer \(try await Services.installToken())", forHTTPHeaderField: "Authorization")
            if let body {
                request.setValue("application/json", forHTTPHeaderField: "Content-Type")
                request.httpBody = try JSONSerialization.data(withJSONObject: body)
            }
            let (data, response) = try await Services.session.data(for: request)
            return ["status": (response as? HTTPURLResponse)?.statusCode ?? 0, "body": (try? JSONSerialization.jsonObject(with: data)) ?? String(decoding: data, as: UTF8.self)]
        } catch {
            return ["status": 0, "error": error.localizedDescription]
        }
    }
}
#endif
