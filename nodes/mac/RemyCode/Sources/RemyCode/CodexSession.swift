import Foundation

final class CodexSession {
    typealias Object = [String: Any]

    private enum Stage: Int { case initialize = 1, thread, turn, running }
    private struct Pending {
        let key: Any
        let item: String
    }

    private let request: CodexRequest
    private let cwd: URL
    private let home: URL
    private let server: CodexProcess
    private let sink: AsyncStream<CodexEvent>.Continuation
    private var stage = Stage.initialize
    private var threadID = ""
    private var turnID = ""
    private var pending: [String: Pending] = [:]
    private var patches: [String: String] = [:]
    private var streamed = Set<String>()
    private let provider = "openai_chatgpt_plan"

    var active: Bool { stage == .running }

    init(request: CodexRequest, cwd: URL, home: URL, server: CodexProcess, sink: AsyncStream<CodexEvent>.Continuation) {
        self.request = request
        self.cwd = cwd
        self.home = home
        self.server = server
        self.sink = sink
    }

    func initialize() throws {
        let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0.0.0"
        try call("initialize", ["clientInfo": ["name": "remy", "title": "Remy", "version": version]])
    }

    private func call(_ method: String, _ params: Object) throws {
        try server.write(["id": stage.rawValue, "method": method, "params": params])
    }

    func interrupt() throws {
        guard active else { return }
        try call("turn/interrupt", ["threadId": threadID, "turnId": turnID])
    }

    func receive(_ message: Object) throws -> CodexOutcome? {
        guard let method = message["method"] as? String else {
            guard !active, message["id"] as? Int == stage.rawValue else { return .crashed }
            if let error = message["error"] as? Object { return outcome(error) }
            guard let result = message["result"] as? Object else { return .crashed }
            return try response(result)
        }
        let params = message["params"] as? Object ?? [:]
        if let key = message["id"] {
            try handleRequest(method, key: key, params: params)
            return nil
        }
        guard active, params["threadId"] as? String == threadID else { return nil }
        if method == "serverRequest/resolved", let key = params["requestId"] {
            invalidate(key: key)
            return nil
        }
        if method == "turn/completed", let turn = params["turn"] as? Object,
           turn["id"] as? String == turnID {
            return terminal(turn)
        }
        guard params["turnId"] as? String == turnID else { return nil }
        switch method {
        case "error":
            let result = outcome(params["error"] as? Object ?? [:])
            if result == .failed, params["willRetry"] as? Bool == true { return nil }
            return result
        case "item/started", "item/completed":
            if let item = params["item"] as? Object { try handle(item, starting: method == "item/started") }
        case "item/fileChange/patchUpdated":
            if let item = params["itemId"] as? String {
                try discard(item)
                patches[item] = patch(params)
            }
        case "item/agentMessage/delta", "item/commandExecution/outputDelta", "item/fileChange/outputDelta":
            guard let id = params["itemId"] as? String, let delta = params["delta"] as? String else { return .crashed }
            streamed.insert(id)
            sink.yield(method == "item/agentMessage/delta" ? .delta(delta) : .output(delta))
        case "turn/diff/updated":
            if let diff = params["diff"] as? String { sink.yield(.diff(diff)) }
        default:
            break
        }
        return nil
    }

    private func response(_ result: Object) throws -> CodexOutcome? {
        switch stage {
        case .initialize:
            guard result["codexHome"] as? String == home.path else { return .unsupported }
            try server.write(["method": "initialized"])
            stage = .thread
            var params: Object = [
                "cwd": cwd.path, "modelProvider": provider, "approvalPolicy": "on-request", "approvalsReviewer": "user",
                "sandbox": request.mode == .readOnly ? "read-only" : "workspace-write",
            ]
            if let thread = request.threadID {
                params["threadId"] = thread
                params["excludeTurns"] = true
            }
            try call(request.threadID == nil ? "thread/start" : "thread/resume", params)
        case .thread:
            guard let thread = result["thread"] as? Object, let id = thread["id"] as? String, !id.isEmpty,
                  (request.threadID == nil || id == request.threadID),
                  result["cwd"] as? String == cwd.path,
                  result["modelProvider"] as? String == provider,
                  result["approvalPolicy"] as? String == "on-request",
                  result["approvalsReviewer"] as? String == "user",
                  let policy = result["sandbox"] as? Object, validPolicy(policy)
            else { return .unsupported }
            threadID = id
            sink.yield(.thread(id))
            stage = .turn
            try call("turn/start", [
                "threadId": id, "cwd": cwd.path, "approvalPolicy": "on-request", "approvalsReviewer": "user",
                "sandboxPolicy": policy, "input": [["type": "text", "text": request.prompt]],
            ])
        case .turn:
            guard let turn = result["turn"] as? Object, let id = turn["id"] as? String, !id.isEmpty
            else { return .crashed }
            turnID = id
            stage = .running
            if turn["status"] as? String != "inProgress" { return terminal(turn) }
        case .running:
            return .crashed
        }
        return nil
    }

    private func validPolicy(_ policy: Object) -> Bool {
        guard policy["type"] as? String == request.mode.rawValue, policy["networkAccess"] as? Bool == false
        else { return false }
        if request.mode == .readOnly { return true }
        guard policy["excludeSlashTmp"] as? Bool == true, policy["excludeTmpdirEnvVar"] as? Bool == true,
              let roots = policy["writableRoots"] as? [String] else { return false }
        return roots.allSatisfy { $0 == cwd.path }
    }

    private func terminal(_ turn: Object) -> CodexOutcome {
        switch turn["status"] as? String {
        case "interrupted": .stopped
        case "completed": turn["error"] is Object ? .failed : .completed
        case "failed": outcome(turn["error"] as? Object ?? [:])
        default: .crashed
        }
    }

    private func outcome(_ error: Object) -> CodexOutcome {
        let data = error["data"] as? Object ?? error
        let info = data["codexErrorInfo"]
        if let kind = info as? String {
            if kind == "unauthorized" { return .authenticationRequired }
            if kind == "sessionBudgetExceeded" || kind.hasSuffix("LimitExceeded") { return .limitReached }
        }
        let connection = (info as? Object)?.values.first as? Object
        switch (connection?["httpStatusCode"] ?? data["httpStatusCode"] ?? error["code"]) as? Int {
        case 401, 403: return .authenticationRequired
        case 429: return .limitReached
        default: return .failed
        }
    }

    private func handle(_ item: Object, starting: Bool) throws {
        guard let id = item["id"] as? String else { return }
        try discard(id)
        let status = item["status"] as? String ?? ""
        switch item["type"] as? String {
        case "agentMessage":
            if !starting, !streamed.contains(id), let text = item["text"] as? String { sink.yield(.delta(text)) }
        case "commandExecution":
            if let command = item["command"] as? String { sink.yield(.step("\(status): \(command)")) }
            if !starting, !streamed.contains(id), let text = item["aggregatedOutput"] as? String { sink.yield(.output(text)) }
        case "fileChange":
            patches[id] = starting ? patch(item) : nil
            sink.yield(.step("File change: \(status)"))
        default:
            break
        }
    }

    private func patch(_ item: Object) -> String? {
        guard let changes = item["changes"] as? [Object], !changes.isEmpty else { return nil }
        var parts: [String] = []
        for change in changes {
            guard let path = change["path"] as? String, validPath(path),
                  let kind = change["kind"] as? Object, let type = kind["type"] as? String,
                  ["add", "update", "delete"].contains(type),
                  let diff = change["diff"] as? String else { return nil }
            var header = "\(type) \(path)"
            if let destination = kind["move_path"] as? String {
                guard validPath(destination) else { return nil }
                header += " → \(destination)"
            }
            parts.append(header + "\n" + diff)
        }
        return parts.joined(separator: "\n")
    }

    private func validPath(_ path: String) -> Bool {
        guard !path.isEmpty, !path.contains("\0"), !path.contains("\n"),
              !path.split(separator: "/").contains("..") else { return false }
        guard let file = CanonicalPath.resolveAllowingMissing(URL(fileURLWithPath: path, relativeTo: cwd)) else { return false }
        return file.path.hasPrefix(cwd.path + "/")
    }

    private func handleRequest(_ method: String, key: Any, params: Object) throws {
        guard key is String || key is Int else { throw CodexFailure.transport }
        invalidate(key: key)
        let command = method == "item/commandExecution/requestApproval"
        guard command || method == "item/fileChange/requestApproval" else {
            try server.write(["id": key, "error": ["code": -32601, "message": "Unsupported request"]])
            return
        }
        guard active, params["threadId"] as? String == threadID, params["turnId"] as? String == turnID,
              let item = params["itemId"] as? String, !item.isEmpty else {
            try respond(key, allow: false)
            return
        }
        try discard(item)
        let action = command ? params["command"] as? String : nil
        let changes = command ? nil : patches[item]
        let common = ["threadId", "turnId", "itemId", "startedAtMs", "reason"]
        let fields = command ? common + ["approvalId", "command", "commandActions", "cwd", "kind", "proposedExecpolicyAmendment"] : common
        guard params.allSatisfy({ fields.contains($0.key) || $0.value is NSNull }),
              params["kind"] == nil || params["kind"] as? String == "command",
              command ? (action?.isEmpty == false && params["cwd"] as? String == cwd.path) : changes != nil
        else {
            try respond(key, allow: false)
            return
        }
        let id = UUID().uuidString
        pending[id] = Pending(key: key, item: item)
        sink.yield(.approval(.init(id: id, command: action, changes: changes, cwd: cwd.path, reason: params["reason"] as? String)))
    }

    private func respond(_ key: Any, allow: Bool) throws {
        try server.write(["id": key, "result": ["decision": allow ? "accept" : "decline"]])
    }

    func answer(id: String, allow: Bool) throws -> Bool {
        guard let request = pending.removeValue(forKey: id) else { return false }
        sink.yield(.resolved(id))
        try respond(request.key, allow: allow)
        return true
    }

    private func discard(_ item: String) throws {
        for (id, request) in pending where request.item == item {
            _ = try answer(id: id, allow: false)
        }
    }

    func invalidate(key: Any? = nil) {
        for (id, request) in pending {
            if let key, (request.key as? NSObject)?.isEqual(key) != true { continue }
            pending.removeValue(forKey: id)
            sink.yield(.resolved(id))
        }
    }
}
