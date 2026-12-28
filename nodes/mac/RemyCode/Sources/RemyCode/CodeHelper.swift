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
    let disconnectRequired: Bool
    let planUnavailable: Bool

    init?(_ value: JSON?) {
        guard let value, let state = value["state"]?.string.flatMap(State.init(rawValue:)) else { return nil }
        self.state = state
        account = value["account"]?.string
        disconnectRequired = value["disconnectRequired"]?.bool == true
        planUnavailable = value["planUnavailable"]?.bool == true
    }

    public init(state: State, account: String? = nil) {
        self.state = state
        self.account = account
        disconnectRequired = false
        planUnavailable = false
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
    public var features: Set<String> = []
}

/// A helper refusal, by the contract's error code.
public struct HelperError: Error, Sendable, Equatable {
    public let code: String
    /// The harness adds a stable word and one plain sentence (HARNESS.md).
    public var reason: String?
    public var detail: String?
    var repositories: [String]?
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
    /// The helper said `idle.exit`: it takes no new work and is about to exit cleanly.
    private var idling = false
    /// The first ending of a broken link: true once the helper's process group is gone.
    private var ending: Task<Bool, Never>?
    private let authSink: AsyncStream<HelperAuth>.Continuation
    /// Every sign-in change the helper reports.
    public nonisolated let authUpdates: AsyncStream<HelperAuth>
    /// The sign-in state the helper last reported.
    public private(set) var auth: HelperAuth?
    private let callLimit: Duration
    private let log: CodeLog
    private let began = ContinuousClock.now
    private var greeted = false
    private var shuttingDown = false
    var shutdownLimit: Duration = .seconds(30)
    /// The helper offers the coding harness (HARNESS.md).
    private(set) var harness = false
    /// With the harness on, every turn event goes here instead of to a turn's sink.
    private var harnessSink: AsyncStream<HarnessEvent>.Continuation?

    /// Spawns `remy-code-server --base-dir <dir> --allowed-root <path>...`,
    /// adding `--worktrees` and `--user-home` only for the coding harness.
    public init(executable: URL, baseDirectory: URL, allowedRoots: [URL], harness: HarnessPlace? = nil,
                log: @escaping CodeLog = systemCodeLog) throws {
        let base = try CanonicalPath.resolve(baseDirectory)
        let roots = try allowedRoots.map { try CanonicalPath.resolve($0) }
        guard !roots.isEmpty, FileManager.default.isExecutableFile(atPath: executable.path) else { throw HelperFailure.transport }
        let process = try HelperProcess(
            executable: executable,
            arguments: try Self.arguments(base: base, roots: roots, harness: harness),
            environment: ["HOME": base.path, "PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "LANG": "en_US.UTF-8"],
            directory: base
        )
        guard process.isolated else {
            Task { _ = await process.terminate() }
            throw HelperFailure.transport
        }
        self.init(channel: process, log: log)
    }

    static func arguments(base: URL, roots: [URL], harness: HarnessPlace?) throws -> [String] {
        try ["--base-dir", base.path] + roots.flatMap { ["--allowed-root", $0.path] } + (harness?.arguments() ?? [])
    }

    init(channel: any HelperChannel, callLimit: Duration = .seconds(60), log: @escaping CodeLog = systemCodeLog) {
        self.channel = channel
        self.log = log
        self.callLimit = callLimit
        (authUpdates, authSink) = AsyncStream.makeStream(bufferingPolicy: .bufferingNewest(1))
    }

    /// Says hello, refusing any other protocol. Call once, first.
    public func start() async throws -> HelperHello {
        listen()
        let reply: JSON
        do { reply = try await call("hello", ["protocol": Self.protocolVersion]) } catch {
            log(.helperFailed(reason: CodeEvent.reason(error)))
            _ = await fail()
            throw error
        }
        guard reply["protocol"]?.int == Self.protocolVersion, let version = reply["version"]?.string,
              let upstream = reply["upstream"]?.string, let auth = HelperAuth(reply["auth"])
        else {
            log(.helperFailed(reason: CodeEvent.reason(HelperFailure.protocolError)))
            _ = await fail()
            throw HelperFailure.protocolError
        }
        if self.auth == nil { self.auth = auth }
        greeted = true
        log(.helperStarted(version: version, signIn: auth.state, after: .now - began))
        var features: Set<String> = []
        if case .array(let names) = reply["features"] { features = Set(names.compactMap(\.string)) }
        harness = features.contains("harness")
        return HelperHello(version: version, upstream: upstream, auth: auth, features: features)
    }

    /// A runner for one turn, for `CodeSessions`.
    public nonisolated func runner() -> any CodexRunning { HelperTurn { self } }

    /// It went by itself, for want of work.
    var idled: Bool { idling }

    /// The link is up and the helper still takes work.
    public var isOpen: Bool { !failed && !idling }

    public func forget(threadId: String) async throws -> Bool {
        try await call("thread.forget", ["threadId": threadId])["forgotten"]?.bool == true
    }

    public func authStatus() async throws -> HelperAuth {
        guard let auth = HelperAuth(try await call("auth.status", [:])) else { throw HelperFailure.protocolError }
        return auth
    }

    /// The ChatGPT sign-in page to open in the person's browser: only an
    /// https page on auth.openai.com that carries no identity or token hint.
    public func connect() async throws -> URL {
        guard let text = try await call("auth.connect", [:])["url"]?.string, let url = URL(string: text),
              url.scheme == "https", url.host == "auth.openai.com", url.user == nil, url.port == nil,
              let parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
              !(parts.queryItems ?? []).contains(where: { Self.hints.contains($0.name.lowercased()) })
        else { throw HelperFailure.protocolError }
        return url
    }

    private static let hints: Set<String> = ["id_token_hint", "login_hint"]

    public func disconnect() async throws -> HelperAuth {
        guard let auth = HelperAuth(try await call("auth.disconnect", [:])) else { throw HelperFailure.protocolError }
        return auth
    }

    /// Confirmed only when the helper answers `stopped:true` and its process
    /// is then seen to exit. Anything else leaves it running, unconfirmed.
    public func shutdown() async -> Bool {
        if failed || idling { return await ended() }
        shuttingDown = true
        guard (try? await call("shutdown", [:], limit: shutdownLimit))?["stopped"]?.bool == true else { return false }
        return await channel.exited(within: .seconds(10))
    }

    // MARK: turns

    /// Starts a turn whose events go to `sink`. Without a turn id the sink
    /// has finished, and `released` says no turn can be left running. A start
    /// whose outcome is unknown (no reply in time, a broken link, a malformed
    /// reply) ends the helper: only its confirmed exit releases the turn.
    /// `retry` means the helper turned the start away while exiting idle: the
    /// sink is untouched and the start belongs on a fresh helper.
    func startTurn(_ request: CodexRequest, sink: AsyncStream<CodexEvent>.Continuation) async -> (turn: String?, released: Bool, retry: Bool) {
        var params: [String: Any] = [
            "cwd": request.cwd.path, "prompt": request.prompt,
            "mode": request.mode == .workspaceWrite ? "workspaceWrite" : "readOnly",
        ]
        params["threadId"] = request.threadID
        let reply: JSON
        do {
            reply = try await call("turn.start", params)
        } catch let error as HelperError {
            if error.code == "unavailable", idling { return (nil, true, true) }
            sink.yield(.finished(Self.outcome(error.code)))
            sink.finish()
            return (nil, true, false)
        } catch {
            return await unknown(sink)
        }
        guard let turn = reply["turnId"]?.string, !turn.isEmpty, sinks[turn] == nil else { return await unknown(sink) }
        let pending = early.removeValue(forKey: turn) ?? []
        if failed {
            for event in pending { sink.yield(event) }
            if pending.last.map(Self.isFinish) == true {
                sink.finish()
                return (nil, true, false)
            }
            return await unknown(sink)
        }
        sinks[turn] = sink
        for event in pending { deliver(event, turn) }
        return (turn, true, false)
    }

    private func unknown(_ sink: AsyncStream<CodexEvent>.Continuation) async -> (turn: String?, released: Bool, retry: Bool) {
        let gone = await fail()
        sink.yield(.finished(gone ? .crashed : .stopUnconfirmed))
        sink.finish()
        return (nil, gone, false)
    }

    private static func outcome(_ code: String) -> CodexOutcome {
        switch code {
        case "authRequired": .authenticationRequired
        case "limitReached": .limitReached
        case "unsupported": .unsupported
        default: .failed
        }
    }

    func answer(turn: String, approval: String, allow: Bool) async -> Bool {
        (try? await call("turn.answer", ["turnId": turn, "approvalId": approval, "allow": allow]))?["accepted"]?.bool == true
    }

    func stop(turn: String) async -> Bool {
        if failed { return await ended() }
        return (try? await call("turn.stop", ["turnId": turn]))?["stopped"]?.bool == true
    }

    /// After a broken link: true once the helper's process group is gone, trying the kill again.
    func ended() async -> Bool {
        if await fail() { return true }
        return await channel.terminate()
    }

    private static func isFinish(_ event: CodexEvent) -> Bool {
        if case .finished = event { true } else { false }
    }

    // MARK: the link

    /// Every harness event from now on, ending when the link does. Call before the first harness request.
    func harnessEvents() -> AsyncStream<HarnessEvent> {
        let (events, sink) = AsyncStream<HarnessEvent>.makeStream()
        if failed { sink.finish() } else { harnessSink = sink }
        return events
    }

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
            _ = await self?.fail()
        }
    }

    func call(_ method: String, _ params: [String: Any], limit: Duration? = nil) async throws -> JSON {
        guard !failed, !idling else { throw HelperError(code: "unavailable") }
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

    func expire(_ id: Int) {
        replies.removeValue(forKey: id)?.resume(throwing: HelperFailure.timeout)
    }

    /// One line from the helper; false ends the link.
    private func receive(_ line: Data) -> Bool {
        guard let message = try? JSONDecoder().decode(JSON.self, from: line), case .object = message else { return false }
        if let id = message["id"]?.int {
            guard let continuation = replies.removeValue(forKey: id) else { return true }
            if let error = message["error"] {
                continuation.resume(throwing: HelperError(error))
            } else {
                if let harnessSink, let event = HarnessEvent(reply: message["result"] ?? .null) { harnessSink.yield(event) }
                continuation.resume(returning: message["result"] ?? .null)
            }
            return true
        }
        guard let name = message["event"]?.string else { return false }
        let params = message["params"] ?? .null
        if name == "idle.exit" {
            idling = true
            return true
        }
        if name == "auth" {
            if let auth = HelperAuth(params) {
                self.auth = auth
                authSink.yield(auth)
            }
            return true
        }
        if let harnessSink {
            guard let event = HarnessEvent(name, params) else { return name != "turn.approval" }
            harnessSink.yield(event)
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

    static func event(_ name: String, _ params: JSON) -> CodexEvent? {
        switch name {
        case "turn.thread": return params["threadId"]?.string.map(CodexEvent.thread)
        case "turn.delta": return params["text"]?.string.map { .delta($0, item: params["id"]?.string) }
        case "turn.correction":
            guard let item = params["id"]?.string, let text = params["text"]?.string else { return nil }
            return .correction(item: item, text: text)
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

    /// The link broke: the helper is ended, then every reply fails and every
    /// open turn ends crashed once its process group is confirmed gone, else
    /// unconfirmed. Later callers get the same answer.
    private func fail() async -> Bool {
        if let ending { return await ending.value }
        failed = true
        let clean = idling && sinks.isEmpty && early.isEmpty
        let ending = Task { [channel] in
            if clean, await channel.exited(within: .seconds(5)) { return true }
            return await channel.terminate()
        }
        self.ending = ending
        let gone = await ending.value
        if greeted {
            log(.helperExited(reason: shuttingDown ? .shutdown : clean ? .idle : .unexpected, status: channel.status,
                              confirmed: gone, after: .now - began))
        }
        for continuation in replies.values { continuation.resume(throwing: HelperFailure.transport) }
        replies.removeAll()
        for sink in sinks.values {
            sink.yield(.finished(gone ? .crashed : .stopUnconfirmed))
            sink.finish()
        }
        sinks.removeAll()
        early.removeAll()
        harnessSink?.finish()
        if !(clean && gone) {
            auth = HelperAuth(state: .unavailable)
            authSink.yield(HelperAuth(state: .unavailable))
        }
        authSink.finish()
        return gone
    }
}

/// One turn's runner. It takes its helper when the turn starts, so a helper
/// that exited idle is replaced, and a start the helper turned away while
/// exiting idle is tried once more on the next one.
actor HelperTurn: CodexRunning {
    private let source: @Sendable () async throws -> CodeHelper
    private var helper: CodeHelper?
    private var turn: String?
    private var started = false
    /// Stopped before it started: it never starts.
    private var cancelled = false
    /// Known once `turn.start` has an outcome; a Stop before then waits for it.
    private var settled = false
    private var released = true
    private var waiting: [CheckedContinuation<Void, Never>] = []

    init(source: @escaping @Sendable () async throws -> CodeHelper) { self.source = source }

    func start(_ request: CodexRequest) async -> AsyncStream<CodexEvent> {
        let (events, sink) = AsyncStream<CodexEvent>.makeStream()
        guard !started, !cancelled else {
            sink.yield(.finished(started ? .failed : .stopped))
            sink.finish()
            return events
        }
        started = true
        for attempt in 0..<2 {
            guard let helper = try? await source() else {
                sink.yield(.finished(.failed))
                sink.finish()
                break
            }
            self.helper = helper
            let outcome = await helper.startTurn(request, sink: sink)
            (turn, released) = (outcome.turn, outcome.released)
            guard outcome.retry else { break }
            if attempt == 1 {
                sink.yield(.finished(.failed))
                sink.finish()
            }
        }
        settled = true
        for continuation in waiting { continuation.resume() }
        waiting.removeAll()
        return events
    }

    func answer(id: String, allow: Bool) async -> Bool {
        guard let turn, let helper else { return false }
        return await helper.answer(turn: turn, approval: id, allow: allow)
    }

    func stop() async -> Bool {
        guard started else {
            cancelled = true
            return true
        }
        if !settled { await withCheckedContinuation { waiting.append($0) } }
        guard let helper else { return true }
        if let turn { return await helper.stop(turn: turn) }
        if !released { released = await helper.ended() }
        return released
    }
}
