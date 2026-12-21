import Foundation

public actor CodexClient: CodexRunning {
    private let executable: URL
    private let home: URL
    private var token: String
    private var process: CodexProcess?
    private var session: CodexSession?
    private var worker: Task<Bool, Never>?
    private var closing: CodexOutcome?

    public init(executable: URL, home: URL, accessToken: String) {
        self.executable = (try? CanonicalPath.resolve(executable)) ?? executable
        self.home = CanonicalPath.resolveAllowingMissing(home) ?? home
        self.token = accessToken
    }

    public func start(_ request: CodexRequest) -> AsyncStream<CodexEvent> {
        let (events, sink) = AsyncStream<CodexEvent>.makeStream()
        guard worker == nil, closing == nil else {
            sink.yield(.finished(.failed))
            sink.finish()
            return events
        }
        sink.onTermination = { [weak self] reason in
            if case .cancelled = reason { Task { _ = await self?.stop() } }
        }
        worker = Task { await run(request, sink: sink) }
        return events
    }

    public func answer(id: String, allow: Bool) -> Bool {
        guard closing == nil, let session else { return false }
        do {
            return try session.answer(id: id, allow: allow)
        } catch {
            closing = .crashed
            return false
        }
    }

    public func stop() async -> Bool {
        if closing == nil { closing = .stopped }
        return await worker?.value ?? true
    }

    private func run(_ request: CodexRequest, sink: AsyncStream<CodexEvent>.Continuation) async -> Bool {
        do {
            if closing == nil { closing = try await exchange(request, sink: sink) }
        } catch CodexFailure.incompatible {
            closing = closing ?? .unsupported
        } catch {
            closing = closing ?? .crashed
        }
        session?.invalidate()
        if closing != .completed { try? session?.interrupt() }
        session = nil
        token = ""
        let exited = await shutdown()
        if !exited { closing = .stopUnconfirmed }
        sink.yield(.finished(closing ?? .crashed))
        sink.finish()
        return exited
    }

    private func exchange(_ request: CodexRequest, sink: AsyncStream<CodexEvent>.Continuation) async throws -> CodexOutcome {
        guard !token.isEmpty, !token.contains("\0") else { return .authenticationRequired }
        guard let cwd = try? CanonicalPath.resolve(request.cwd) else { return .unsupported }
        var isDirectory: ObjCBool = false
        guard cwd.isFileURL, home.isFileURL, executable.isFileURL,
              FileManager.default.fileExists(atPath: cwd.path, isDirectory: &isDirectory), isDirectory.boolValue,
              !home.path.hasPrefix(cwd.path + "/"), !cwd.path.hasPrefix(home.path + "/"),
              cwd.path != home.path, cwd.path != "/", home.path != "/",
              !executable.path.hasPrefix(cwd.path + "/"),
              FileManager.default.isExecutableFile(atPath: executable.path),
              !request.prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              request.threadID?.isEmpty != true
        else { return .unsupported }
        var directory = cwd
        while directory.path != "/" {
            for file in [".codex/config.toml", ".codex/hooks.json", ".mcp.json"] {
                if FileManager.default.fileExists(atPath: directory.appendingPathComponent(file).path) { return .unsupported }
            }
            directory.deleteLastPathComponent()
        }
        try FileManager.default.createDirectory(at: home, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let attributes = try FileManager.default.attributesOfItem(atPath: home.path)
        guard attributes[.posixPermissions] as? Int == 0o700,
              attributes[.ownerAccountID] as? UInt32 == getuid(),
              !["config.toml", "auth.json", "hooks.json"].contains(where: {
                  FileManager.default.fileExists(atPath: home.appendingPathComponent($0).path)
              })
        else { return .unsupported }
        try await checkVersion()
        if let closing { return closing }
        let server = try CodexProcess(executable: executable, home: home, token: token)
        process = server
        guard server.isolated else { return .unsupported }
        let session = CodexSession(request: request, cwd: cwd, home: home, server: server, sink: sink)
        self.session = session
        try session.initialize()
        let deadline = ContinuousClock.now + .seconds(30)
        var buffer = Data()
        var budget = 32 * 1024 * 1024
        while closing == nil {
            if !session.active, ContinuousClock.now > deadline { return .crashed }
            guard let chunk = try server.nextChunk() else {
                guard server.running else { return .crashed }
                try await Task.sleep(for: .milliseconds(20))
                continue
            }
            budget -= chunk.count
            guard !chunk.isEmpty, budget >= 0 else { return .crashed }
            var start = chunk.startIndex
            for newline in chunk.indices where chunk[newline] == 10 {
                buffer.append(chunk[start..<newline])
                guard buffer.count <= 4 * 1024 * 1024,
                      let message = try JSONSerialization.jsonObject(with: buffer) as? [String: Any],
                      !containsToken(message)
                else { return .crashed }
                if let outcome = try session.receive(message) { return outcome }
                buffer.removeAll(keepingCapacity: true)
                start = newline + 1
            }
            buffer.append(chunk[start...])
            guard buffer.count <= 4 * 1024 * 1024 else { return .crashed }
            await Task.yield()
        }
        return closing ?? .crashed
    }

    private func containsToken(_ value: Any) -> Bool {
        if let text = value as? String { return text.contains(token) }
        if let list = value as? [Any] { return list.contains(where: containsToken) }
        if let dict = value as? [String: Any] { return dict.contains { $0.key.contains(token) || containsToken($0.value) } }
        return false
    }

    private func checkVersion() async throws {
        let probe = try CodexProcess(executable: executable, home: home)
        process = probe
        let deadline = ContinuousClock.now + .seconds(5)
        while probe.running, closing == nil, ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(15))
        }
        guard probe.exited, probe.exitedCleanly, let bytes = try probe.nextChunk(),
              String(decoding: bytes, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines) == "codex-cli 0.179.0"
        else { throw CodexFailure.incompatible }
        process = nil
    }

    private func shutdown() async -> Bool {
        guard let process else { return true }
        process.close()
        for signal in [0, SIGTERM, SIGKILL] {
            if !process.exited, signal != 0 { process.signal(signal) }
            for _ in 0..<25 {
                if process.exited {
                    self.process = nil
                    return true
                }
                try? await Task.sleep(for: .milliseconds(20))
            }
        }
        return process.exited
    }
}
