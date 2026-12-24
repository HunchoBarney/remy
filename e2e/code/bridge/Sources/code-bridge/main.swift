import Foundation
import RemyCode

/// Writes one JSON object per line to stdout.
final class Output: @unchecked Sendable {
    private let lock = NSLock()

    func send(_ message: [String: Any]) {
        guard var line = try? JSONSerialization.data(withJSONObject: message) else { return }
        line.append(10)
        lock.withLock { try? FileHandle.standardOutput.write(contentsOf: line) }
    }
}

/// What CodeHost sends the open document: each state once, and with the harness only what changed since the last.
actor Page {
    private let output: Output
    private var sent: (any CodePayload)?

    init(_ output: Output) { self.output = output }

    private func body(_ state: any CodePayload, since old: (any CodePayload)?) -> ([String: Any], Int)? {
        guard let data = try? state.payload(since: old),
              let body = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { return nil }
        return (body, data.count)
    }

    func documentChanged() { sent = nil }

    /// Sends one update and says how long to wait before the next, or nothing when a reply already carried it.
    func push(_ update: any CodePayload) -> Int? {
        guard !(update is HarnessSnapshot) || update.revision > (sent?.revision ?? -1), let (value, size) = body(update, since: sent) else { return nil }
        sent = update
        output.send([value["since"] == nil ? "snapshot" : "update": value])
        return max(40, size / 1000)
    }

    func reply(_ id: Int, _ state: any CodePayload, rejection: String?, to command: CodeRequest.Command) {
        let whole = if case .refresh = command { true } else { false }
        let read = if case .wake = command { false } else { true }
        let latest = if state is HarnessSnapshot, let sent, sent.revision > state.revision { sent } else { state }
        guard let (value, _) = body(latest, since: whole ? nil : sent) else { return output.send(["id": id, "error": "Closed"]) }
        if read { sent = latest }
        output.send(["id": id, "snapshot": value].merging(rejection.map { ["rejection": $0] } ?? [:]) { $1 })
    }
}

/// Questions the Mac app would put to the person in a panel, waiting for an answer line.
actor Asks {
    private var next = 0
    private var waiting: [Int: CheckedContinuation<[String: any Sendable], Never>] = [:]

    func ask(_ message: [String: any Sendable], on output: Output) async -> [String: any Sendable] {
        next += 1
        let id = next
        return await withCheckedContinuation { continuation in
            waiting[id] = continuation
            output.send(message.merging(["ask": id]) { $1 })
        }
    }

    func answer(_ id: Int, _ message: [String: any Sendable]) { waiting.removeValue(forKey: id)?.resume(returning: message) }

    func cancelAll() {
        for continuation in waiting.values { continuation.resume(returning: [:]) }
        waiting.removeAll()
    }
}

func option(_ name: String) -> String? {
    guard let at = CommandLine.arguments.firstIndex(of: name), at + 1 < CommandLine.arguments.count else { return nil }
    return CommandLine.arguments[at + 1]
}

func stop(_ message: String) -> Never {
    try? FileHandle.standardError.write(contentsOf: Data("code-bridge: \(message)\n".utf8))
    exit(2)
}

guard let directory = option("--directory"), let account = option("--account").flatMap(UUID.init(uuidString:)),
      let helper = option("--helper")
else { stop("usage: code-bridge --directory <dir> --account <uuid> --helper <executable> [--editing] [--worktrees <dir> --user-home <dir> [--github-token <token>]]") }

/// What BrainLink does for the Brain's coding work: the connection is the rig's stand-in Mac's, and its frames come and go as lines.
@MainActor
final class Work {
    private var terms = BrainRunner.Terms(name: "Studio Mac", publish: false, merge: false)
    private(set) var runner: BrainRunner!

    init(account: UUID, output: Output) {
        runner = BrainRunner(terms: { [unowned self] in terms }, send: { output.send(["brain": $0]) })
        runner.account = { account }
    }

    func take(_ message: [String: Any]) {
        if let name = message["name"] as? String { terms.name = name }
        if let publish = message["publish"] as? Bool { terms.publish = publish }
        if let merge = message["merge"] as? Bool { terms.merge = merge }
        if let features = message["features"] as? [String] { runner.connected(features: features) }
        if message["down"] as? Bool == true { runner.disconnected() }
        if let frame = message["frame"] as? [String: Any], let type = frame["type"] as? String, let data = try? JSONSerialization.data(withJSONObject: frame) {
            _ = runner.receive(type, data)
        }
    }
}

let output = Output()
let asks = Asks()
let page = Page(output)
let folder = { (path: String) in URL(fileURLWithPath: path, isDirectory: true) }
let work = Work(account: account, output: output)
let sessions: any CodeServing
do {
    sessions = try Wiring(
        directory: folder(directory), account: account,
        helper: URL(fileURLWithPath: helper), editing: CommandLine.arguments.contains("--editing"),
        harness: option("--worktrees").flatMap { worktrees in
            option("--user-home").map { HarnessPlace(worktrees: folder(worktrees), userHome: folder($0)) }
        },
        github: option("--github-token").map { RigGitHub(token: $0) },
        brain: work.runner
    ).open(
        pick: { (await asks.ask(["kind": "pick"], on: output)["path"] as? String).map { URL(fileURLWithPath: $0, isDirectory: true) } },
        confirm: { await asks.ask(["kind": "confirm", "detail": $0], on: output)["allow"] as? Bool ?? false },
        openURL: { output.send(["open": $0.absoluteString]) }
    )
} catch { stop("could not open Code: \(error)") }

output.send(["ready": true])

func pump(_ sessions: some CodeServing) {
    Task {
        for await update in sessions.updates {
            if let wait = await page.push(update) { try? await Task.sleep(for: .milliseconds(wait)) }
        }
    }
}
pump(sessions)

if let harness = sessions as? HarnessSessions {
    Task {
        for await _ in harness.terminalSignals {
            guard let data = try? JSONEncoder().encode(await harness.drainTerminals()), let values = try? JSONSerialization.jsonObject(with: data) else { continue }
            output.send(["terminals": values])
            try? await Task.sleep(for: .milliseconds(16))
        }
    }
}

/// CodeHost's reply to one page request: the state, with the reason when the command was refused.
@Sendable func perform(_ id: Int, _ request: Data) async {
    guard request.count <= 320_000, let request = try? JSONDecoder().decode(CodeRequest.self, from: request)
    else { return output.send(["id": id, "error": "Unavailable"]) }
    var rejection: String?
    let state: any CodePayload
    do { state = try await sessions.perform(request) } catch {
        rejection = CodeRefusal.message(for: error)
        state = await sessions.snapshot
    }
    await page.reply(id, state, rejection: rejection, to: request.command)
}

func close() async -> Never {
    await asks.cancelAll()
    let closed = await sessions.close()
    output.send(["closed": closed])
    // Not exit(): it waits for the lock the reading thread holds on stdin.
    _exit(closed ? 0 : 1)
}

let lines = AsyncStream<String> { sink in
    Thread.detachNewThread {
        while let line = readLine() { sink.yield(line) }
        sink.finish()
    }
}

for await line in lines {
    guard let message = (try? JSONSerialization.jsonObject(with: Data(line.utf8))) as? [String: Any] else { continue }
    if message["op"] as? String == "close" { await close() }
    if message["op"] as? String == "brain" { work.take(message) }
    if message["op"] as? String == "document" { await page.documentChanged() }
    if let id = message["answer"] as? Int {
        var answer: [String: any Sendable] = [:]
        answer["path"] = message["path"] as? String
        answer["allow"] = message["allow"] as? Bool
        await asks.answer(id, answer)
    } else if let id = message["id"] as? Int {
        let request = (message["request"]).flatMap { try? JSONSerialization.data(withJSONObject: $0) } ?? Data()
        Task { await perform(id, request) }
    }
}
await close()
