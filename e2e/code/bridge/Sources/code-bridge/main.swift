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

    func send(_ snapshot: CodeSnapshot, _ rest: [String: Any] = [:]) {
        guard let data = try? JSONEncoder().encode(snapshot), let body = try? JSONSerialization.jsonObject(with: data) else { return }
        send(rest.merging(["snapshot": body]) { $1 })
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
else { stop("usage: code-bridge --directory <dir> --account <uuid> --helper <executable> [--editing]") }

let output = Output()
let asks = Asks()
let sessions: CodeSessions
do {
    sessions = try Wiring(
        directory: URL(fileURLWithPath: directory, isDirectory: true), account: account,
        helper: URL(fileURLWithPath: helper), editing: CommandLine.arguments.contains("--editing")
    ).open(
        pick: { (await asks.ask(["kind": "pick"], on: output)["path"] as? String).map { URL(fileURLWithPath: $0, isDirectory: true) } },
        confirm: { await asks.ask(["kind": "confirm", "detail": $0], on: output)["allow"] as? Bool ?? false },
        openURL: { output.send(["open": $0.absoluteString]) }
    )
} catch { stop("could not open Code: \(error)") }

output.send(["ready": true])

Task {
    for await update in sessions.updates {
        output.send(update)
        try? await Task.sleep(for: .milliseconds(40))
    }
}

/// CodeHost's reply to one page request: the state, with the reason when the command was refused.
@Sendable func perform(_ id: Int, _ request: Data) async {
    guard request.count <= 320_000, let request = try? JSONDecoder().decode(CodeRequest.self, from: request)
    else { return output.send(["id": id, "error": "Unavailable"]) }
    do { output.send(try await sessions.perform(request), ["id": id]) } catch {
        let rejection = (error as? TerminalRefusal)?.message ?? (error as? FolderRefusal)?.message ?? (error as? CodeError ?? .unavailable).localizedDescription
        output.send(await sessions.snapshot, ["id": id, "rejection": rejection])
    }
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
