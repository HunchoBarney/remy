import Foundation

/// The person's own shortcuts, run by name through /usr/bin/shortcuts in
/// the background, from any folder. A shortcut can send, post, pay or
/// delete, and its actions can change after a yes, so every run asks the
/// person first. Shortcuts run by identifier, so the one asked about is
/// the one that runs.
enum ShortcutsTool {
    static let names: Set<String> = ["list_shortcuts", "run_shortcut"]
    private static let binary = "/usr/bin/shortcuts"

    @MainActor
    static func run(_ tool: String, _ args: [String: JSONValue], confirm: (String) -> NodeResult?) async -> NodeResult {
        let listed = await exec(["list", "--show-identifiers"], timeout: .seconds(10))
        guard listed.ok else { return .failed("Shortcuts didn't answer.") }
        let shortcuts = parse(listed.output)
        if tool == "list_shortcuts" {
            guard !shortcuts.isEmpty else { return NodeResult(text: "There are no shortcuts on this Mac.") }
            let more = shortcuts.count > 80 ? " And \(shortcuts.count - 80) more." : ""
            return NodeResult(text: "Shortcuts: \(shortcuts.prefix(80).map(\.name).joined(separator: "; "))." + more)
        }
        let asked = args["name"]?.string?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let matches = shortcuts.filter { $0.name.compare(asked, options: [.caseInsensitive, .diacriticInsensitive]) == .orderedSame }
        guard let shortcut = matches.first else { return .failed("There's no shortcut called “\(asked)”.") }
        guard matches.count == 1 else { return .failed("\(matches.count) shortcuts are called “\(shortcut.name)”; rename one in Shortcuts so I run the right one.") }
        if let stop = confirm(question(shortcut.name, input: args["input"]?.string ?? "")) { return stop }
        let work = FileManager.default.temporaryDirectory.appendingPathComponent("remy-shortcut-\(UUID().uuidString)")
        try? FileManager.default.createDirectory(at: work, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: work) }
        let output = work.appendingPathComponent("output.txt")
        var arguments = ["run", shortcut.id, "--output-path", output.path, "--output-type", "public.plain-text"]
        if let input = args["input"]?.string, !input.isEmpty {
            let file = work.appendingPathComponent("input.txt")
            guard (try? input.write(to: file, atomically: true, encoding: .utf8)) != nil else { return .failed("Couldn't pass the input.") }
            arguments += ["--input-path", file.path]
        }
        let result = await exec(arguments, timeout: .seconds(25))
        guard result.ok else { return .failed("“\(shortcut.name)” failed: \(result.error).") }
        let said = (try? String(contentsOf: output, encoding: .utf8))?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return NodeResult(text: said.isEmpty ? "Ran “\(shortcut.name)”." : "Ran “\(shortcut.name)”. It output: \(said.prefix(2000))")
    }

    static func question(_ name: String, input: String = "") -> String {
        let given = input.isEmpty ? "" : " with \u{201C}\(input.prefix(300))\u{201D}"
        return "Run your shortcut \u{201C}\(name)\u{201D}\(given)? It does whatever its actions do, which can send, post, pay or delete. Say \u{201C}yes\u{201D}, or \u{201C}not yet\u{201D}."
    }

    /// Lines like `Name (UUID)` as name and identifier.
    static func parse(_ output: String) -> [(name: String, id: String)] {
        output.split(separator: "\n").compactMap { line in
            guard line.hasSuffix(")"), let open = line.lastIndex(of: "(") else { return nil }
            let id = String(line[line.index(after: open)..<line.index(before: line.endIndex)])
            guard UUID(uuidString: id) != nil else { return nil }
            return (line[..<open].trimmingCharacters(in: .whitespaces), id)
        }
    }

    /// Runs the shortcuts tool in a child process, ended at the timeout.
    private static func exec(_ arguments: [String], timeout: Duration) async -> (ok: Bool, output: String, error: String) {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: binary)
        process.arguments = arguments
        let out = Pipe(), err = Pipe()
        process.standardOutput = out
        process.standardError = err
        process.standardInput = FileHandle.nullDevice
        let (finished, done) = AsyncStream<Void>.makeStream()
        process.terminationHandler = { _ in done.finish() }
        do { try process.run() } catch { return (false, "", error.localizedDescription) }
        let pid = process.processIdentifier
        let deadline = Task {
            try await Task.sleep(for: timeout)
            kill(pid, SIGTERM)
        }
        let output = Task.detached { out.fileHandleForReading.readDataToEndOfFile() }
        let errors = Task.detached { err.fileHandleForReading.readDataToEndOfFile() }
        for await _ in finished {}
        deadline.cancel()
        let text = String(decoding: await output.value, as: UTF8.self)
        let error = String(decoding: await errors.value, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
        let ok = process.terminationReason == .exit && process.terminationStatus == 0
        return (ok, text, ok ? "" : (error.isEmpty ? "it took too long or stopped" : String(error.prefix(300))))
    }
}
