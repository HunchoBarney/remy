import Foundation

/// A JSON value from the helper, kept Sendable.
enum JSON: Sendable, Equatable, Decodable {
    case string(String), number(Double), bool(Bool), null, array([JSON]), object([String: JSON])

    init(from decoder: Decoder) throws {
        let value = try decoder.singleValueContainer()
        if value.decodeNil() { self = .null }
        else if let bool = try? value.decode(Bool.self) { self = .bool(bool) }
        else if let number = try? value.decode(Double.self) { self = .number(number) }
        else if let string = try? value.decode(String.self) { self = .string(string) }
        else if let array = try? value.decode([JSON].self) { self = .array(array) }
        else { self = .object(try value.decode([String: JSON].self)) }
    }

    subscript(key: String) -> JSON? {
        if case .object(let fields) = self { fields[key] } else { nil }
    }

    var string: String? { if case .string(let text) = self { text } else { nil } }
    var bool: Bool? { if case .bool(let value) = self { value } else { nil } }
    var int: Int? {
        if case .number(let value) = self, value == value.rounded(), abs(value) < 1e15 { Int(value) } else { nil }
    }
}

public struct HelperAuth: Sendable, Equatable {
    public enum State: String, Sendable { case connected, signedOut, unavailable }
    public let state: State
    /// A display label, never a token or an id usable elsewhere.
    public let account: String?

    init?(_ value: JSON?) {
        guard let value, let state = value["state"]?.string.flatMap(State.init(rawValue:)) else { return nil }
        self.state = state
        account = value["account"]?.string
    }

    public init(state: State, account: String? = nil) {
        self.state = state
        self.account = account
    }

    public var engine: EngineState {
        switch state {
        case .connected: .ready
        case .signedOut: .signedOut
        case .unavailable: .unavailable
        }
    }
}

public struct HelperHello: Sendable, Equatable {
    public let version: String
    public let upstream: String
    public let auth: HelperAuth
}

/// A helper refusal, by the contract's error code.
public struct HelperError: Error, Sendable, Equatable {
    public let code: String
}

/// Remy's side of the Code server helper (nodes/mac/CodeServer/CONTRACT.md,
/// protocol 1): one helper per signed-in account, spoken to over stdio JSONL.
/// Swift composes every request; no path, provider or credential comes from
/// the page, and no token crosses this link.
public actor CodeHelper {
    public static let protocolVersion = 1
    static let inFlightLimit = 64
    static let earlyLimit = 512

    private let channel: any HelperChannel
    private var nextId = 0
    private var replies: [Int: CheckedContinuation<JSON, Error>] = [:]
    private var sinks: [String: AsyncStream<CodexEvent>.Continuation] = [:]
    private var early: [String: [CodexEvent]] = [:]
    private var reader: Task<Void, Never>?
    private var failed = false
    private let authSink: AsyncStream<HelperAuth>.Continuation
    /// Every sign-in change the helper reports.
    public nonisolated let authUpdates: AsyncStream<HelperAuth>
    var callLimit: Duration = .seconds(60)
    var shutdownLimit: Duration = .seconds(30)

    /// Spawns `remy-code-server --base-dir <dir> --allowed-root <path>...`.
    public init(executable: URL, baseDirectory: URL, allowedRoots: [URL]) throws {
        let base = try CanonicalPath.resolve(baseDirectory)
        let roots = try allowedRoots.map { try CanonicalPath.resolve($0) }
        guard !roots.isEmpty, FileManager.default.isExecutableFile(atPath: executable.path) else { throw HelperFailure.transport }
        let process = try HelperProcess(
            executable: executable,
            arguments: ["--base-dir", base.path] + roots.flatMap { ["--allowed-root", $0.path] },
            environment: ["HOME": base.path, "PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "LANG": "en_US.UTF-8"],
            directory: base
        )
        guard process.isolated else {
            Task { _ = await process.terminate() }
            throw HelperFailure.transport
        }
        self.init(channel: process)
    }

    init(channel: any HelperChannel) {
        self.channel = channel
        (authUpdates, authSink) = AsyncStream.makeStream(bufferingPolicy: .bufferingNewest(1))
    }

    /// Says hello, refusing any other protocol. Call once, first.
    public func start() async throws -> HelperHello {
        listen()
        let reply = try await call("hello", ["protocol": Self.protocolVersion])
        guard reply["protocol"]?.int == Self.protocolVersion, let version = reply["version"]?.string,
              let upstream = reply["upstream"]?.string, let auth = HelperAuth(reply["auth"])
        else {
            await fail()
            throw HelperFailure.protocolError
        }
        return HelperHello(version: version, upstream: upstream, auth: auth)
    }

    /// A runner for one turn, for `CodeSessions`.
    public nonisolated func runner() -> any CodexRunning { HelperTurn(helper: self) }

    public func forget(threadId: String) async throws -> Bool {
        try await call("thread.forget", ["threadId": threadId])["forgotten"]?.bool == true
    }

    public func authStatus() async throws -> HelperAuth {
        guard let auth = HelperAuth(try await call("auth.status", [:])) else { throw HelperFailure.protocolError }
        return auth
    }

    /// The ChatGPT sign-in page to open in the person's browser: only an
    /// https page on auth.openai.com is accepted.
    public func connect() async throws -> URL {
        guard let text = try await call("auth.connect", [:])["url"]?.string, let url = URL(string: text),
              url.scheme == "https", url.host == "auth.openai.com", url.user == nil, url.port == nil
        else { throw HelperFailure.protocolError }
        return url
    }

    public func disconnect() async throws -> HelperAuth {
        guard let auth = HelperAuth(try await call("auth.disconnect", [:])) else { throw HelperFailure.protocolError }
        return auth
    }

    /// Confirmed only when the helper answers `stopped:true` and its process
    /// is then seen to exit. Anything else leaves it running, unconfirmed.
    public func shutdown() async -> Bool {
        if failed { return await channel.terminate() }
        guard (try? await call("shutdown", [:], limit: shutdownLimit))?["stopped"]?.bool == true else { return false }
        return await channel.exited(within: .seconds(10))
    }

    // MARK: turns

    func startTurn(_ request: CodexRequest, sink: AsyncStream<CodexEvent>.Continuation) async throws -> String {
        var params: [String: Any] = [
            "cwd": request.cwd.path, "prompt": request.prompt,
            "mode": request.mode == .workspaceWrite ? "workspaceWrite" : "readOnly",
        ]
        params["threadId"] = request.threadID
        guard let turn = try await call("turn.start", params)["turnId"]?.string, !turn.isEmpty, sinks[turn] == nil
        else { throw HelperFailure.protocolError }
        let pending = early.removeValue(forKey: turn) ?? []
        if failed && pending.last.map(Self.isFinish) != true {
            sink.yield(.finished(.crashed))
            sink.finish()
            return turn
        }
        sinks[turn] = sink
        for event in pending { deliver(event, turn) }
        return turn
    }

    func answer(turn: String, approval: String, allow: Bool) async -> Bool {
        (try? await call("turn.answer", ["turnId": turn, "approvalId": approval, "allow": allow]))?["accepted"]?.bool == true
    }

    func stop(turn: String) async -> Bool {
        if failed { return await channel.terminate() }
        return (try? await call("turn.stop", ["turnId": turn]))?["stopped"]?.bool == true
    }

    private static func isFinish(_ event: CodexEvent) -> Bool {
        if case .finished = event { true } else { false }
    }

    // MARK: the link

    private func listen() {
        guard reader == nil else { return }
        let lines = channel.lines
        reader = Task { [weak self] in
            do {
                for try await line in lines {
                    guard let self else { return }
                    guard await self.receive(line) else { break }
                }
            } catch {}
            await self?.fail()
        }
    }

    private func call(_ method: String, _ params: [String: Any], limit: Duration? = nil) async throws -> JSON {
        guard !failed else { throw HelperError(code: "unavailable") }
        guard replies.count < Self.inFlightLimit else { throw HelperError(code: "busy") }
        nextId += 1
        let id = nextId
        let line = try JSONSerialization.data(withJSONObject: ["id": id, "method": method, "params": params])
        guard line.count <= HelperProcess.lineLimit else { throw HelperError(code: "invalid") }
        let wait = limit ?? callLimit
        return try await withCheckedThrowingContinuation { continuation in
            replies[id] = continuation
            do { try channel.send(line) } catch {
                replies.removeValue(forKey: id)?.resume(throwing: HelperFailure.transport)
                return
            }
            Task { [weak self] in
                try? await Task.sleep(for: wait)
                await self?.expire(id)
            }
        }
    }

    private func expire(_ id: Int) {
        replies.removeValue(forKey: id)?.resume(throwing: HelperFailure.timeout)
    }

    /// One line from the helper; false ends the link.
    private func receive(_ line: Data) -> Bool {
        guard let message = try? JSONDecoder().decode(JSON.self, from: line), case .object = message else { return false }
        if let id = message["id"]?.int {
            guard let continuation = replies.removeValue(forKey: id) else { return true }
            if let error = message["error"] {
                continuation.resume(throwing: HelperError(code: error["code"]?.string ?? "unavailable"))
            } else {
                continuation.resume(returning: message["result"] ?? .null)
            }
            return true
        }
        guard let name = message["event"]?.string else { return false }
        let params = message["params"] ?? .null
        if name == "auth" {
            if let auth = HelperAuth(params) { authSink.yield(auth) }
            return true
        }
        guard name.hasPrefix("turn."), let turn = params["turnId"]?.string else { return true }
        guard let event = Self.event(name, params) else { return name != "turn.approval" }
        if sinks[turn] != nil {
            deliver(event, turn)
        } else {
            var held = early[turn] ?? []
            guard held.count < Self.earlyLimit, early.count < Self.inFlightLimit else { return false }
            held.append(event)
            early[turn] = held
        }
        return true
    }

    private func deliver(_ event: CodexEvent, _ turn: String) {
        guard let sink = sinks[turn] else { return }
        sink.yield(event)
        if Self.isFinish(event) {
            sink.finish()
            sinks.removeValue(forKey: turn)
        }
    }

    private static func event(_ name: String, _ params: JSON) -> CodexEvent? {
        switch name {
        case "turn.thread": return params["threadId"]?.string.map(CodexEvent.thread)
        case "turn.delta": return params["text"]?.string.map(CodexEvent.delta)
        case "turn.step": return params["text"]?.string.map(CodexEvent.step)
        case "turn.output": return params["text"]?.string.map(CodexEvent.output)
        case "turn.resolved": return params["approvalId"]?.string.map(CodexEvent.resolved)
        case "turn.diff":
            guard let diff = params["diff"]?.string else { return nil }
            return .diff(params["truncated"]?.bool == true ? diff + "\n… diff cut at 512 KiB" : diff)
        case "turn.approval":
            guard let id = params["approvalId"]?.string, !id.isEmpty, let cwd = params["cwd"]?.string else { return nil }
            let kind = params["kind"]?.string.flatMap(CodexApproval.Kind.init(rawValue:)) ?? .other
            return .approval(CodexApproval(id: id, kind: kind, command: params["command"]?.string,
                                           changes: params["changes"]?.string, cwd: cwd, reason: params["reason"]?.string))
        case "turn.finished":
            let outcome = params["outcome"]?.string.flatMap(CodexOutcome.init(rawValue:))
            return .finished(outcome == .stopUnconfirmed ? .crashed : outcome ?? .crashed)
        default: return nil
        }
    }

    /// The link broke: every reply fails, and every open turn ends crashed
    /// once the helper's process group is confirmed gone, else unconfirmed.
    private func fail() async {
        guard !failed else { return }
        failed = true
        for continuation in replies.values { continuation.resume(throwing: HelperFailure.transport) }
        replies.removeAll()
        let gone = await channel.terminate()
        for sink in sinks.values {
            sink.yield(.finished(gone ? .crashed : .stopUnconfirmed))
            sink.finish()
        }
        sinks.removeAll()
        early.removeAll()
        authSink.yield(HelperAuth(state: .unavailable))
    }
}

/// One turn's runner over the shared helper.
actor HelperTurn: CodexRunning {
    private let helper: CodeHelper
    private var turn: String?
    private var started = false

    init(helper: CodeHelper) { self.helper = helper }

    func start(_ request: CodexRequest) async -> AsyncStream<CodexEvent> {
        let (events, sink) = AsyncStream<CodexEvent>.makeStream()
        guard !started else {
            sink.yield(.finished(.failed))
            sink.finish()
            return events
        }
        started = true
        do {
            turn = try await helper.startTurn(request, sink: sink)
        } catch let error as HelperError {
            sink.yield(.finished(Self.outcome(error.code)))
            sink.finish()
        } catch {
            sink.yield(.finished(.crashed))
            sink.finish()
        }
        return events
    }

    private static func outcome(_ code: String) -> CodexOutcome {
        switch code {
        case "authRequired": .authenticationRequired
        case "limitReached": .limitReached
        case "unsupported": .unsupported
        default: .failed
        }
    }

    func answer(id: String, allow: Bool) async -> Bool {
        guard let turn else { return false }
        return await helper.answer(turn: turn, approval: id, allow: allow)
    }

    func stop() async -> Bool {
        guard let turn else { return true }
        return await helper.stop(turn: turn)
    }
}
