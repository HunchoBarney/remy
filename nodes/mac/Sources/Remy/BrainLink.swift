import AppKit
import os

/// The Mac's one outbound WebSocket to its home's brain. It says hello with
/// the tools this Mac offers, forwards each spoken request, runs the tool
/// calls the brain makes and reports the brain's status and replies.
@MainActor
final class BrainLink {
    private static let log = Logger(subsystem: "com.karanvirkang.remy", category: "brain")
    private static let disconnectedMessage = "Remy lost its connection before it could confirm the result. Check what happened before trying again."

    /// Whether a tool call stays out of the request log and the live
    /// thumbnail: every phone call (its screen can hold codes and messages),
    /// and any call the brain marks private because its run read the phone.
    static func isPrivate(_ tool: String, _ args: [String: JSONValue]) -> Bool {
        Phone.names.contains(tool) || tool == "tv_screen" || args["private"]?.bool == true
    }

    var onStatus: ((RemyState) -> Void)?
    /// `quiet`: a spoken stop already answered for this run, so its own reply isn't spoken.
    /// `brain`: the reply's model calls, each with its input, cached, cache_write and output tokens and ms.
    var onReply: ((_ id: String, _ text: String, _ state: String, _ ms: Int, _ quiet: Bool, _ brain: [[String: Int]]) -> Void)?
    var onReplyWithoutHistory: ((String) -> Void)?
    /// The brain ended a run without a reply: a newer request replaced it.
    var onRunEnded: ((_ id: String) -> Void)?
    var onConnected: ((Bool) -> Void)?
    /// Brain messages for the Home window: anything the Mac doesn't handle itself.
    var onHome: ((JSONValue) -> Void)?
    /// The extra features this brain turns on for this Mac, such as "eyes".
    var onFeatures: (([String]) -> Void)?
    /// The brain's progress on a request, for Home's Working on.
    var onRunStatus: ((JSONValue) -> Void)?
    /// Each screenshot a tool call takes, base64 PNG, and the run that took it, for Home's live thumbnail.
    var onFrame: ((String, String?) -> Void)?
    /// The brain refused the connection with 403: this install isn't
    /// signed in, or its account moved to another Mac.
    var onRefused: (() -> Void)?
    private(set) var connected = false
    /// The brain's answer to this socket's `device.relink`, while one is waiting.
    private var relinking: CheckedContinuation<String?, Never>?

    private let tools: NodeTools
    private var socket: URLSessionWebSocketTask?
    private var connecting: Task<Void, Never>?
    private var calls: [String: Task<Void, Never>] = [:]
    private var running = false
    private var generation = 0
    private var backoff = 1.0
    private var sentAt: [String: ContinuousClock.Instant] = [:]
    /// The brain's last "acting" status, shown once its call names the app.
    private var acting: (device: String, step: String)?
    /// The tools of each agent run the brain has going, by its request id: each has its own cua-driver session and cursor.
    var runs: [String: NodeTools] = [:]
    /// Every cua-driver session a run has used, so no later run reuses an ended one.
    private var sessions: Set<String> = []
    /// Runs that ended here, so a late status from one never ends the run that took its slot.
    private var ended: Set<String> = []
    /// Runs still ending their cua-driver session. Calls wait for it, since a run that carries on another's label and slot has the same session name.
    private(set) var ending: Task<Void, Never>?
    /// Ended runs that stopped on a question to the person, by request id, until his yes starts the run that answers it.
    private var askers: [String: (tools: NodeTools, expiry: Task<Void, Never>)] = [:]

    init(tools: NodeTools) {
        self.tools = tools
    }

    func start() {
        guard !running else { return }
        running = true
        backoff = 1
        generation += 1
        let generation = generation
        connecting = Task { await connect(generation) }
    }

    func stop(pausing: Bool = false) {
        let wasActive = running || connected || socket != nil
        let socket = self.socket
        let connecting = self.connecting
        running = false
        generation += 1
        self.connecting = nil
        disconnect(
            message: pausing ? "Remy paused before this request finished." : Self.disconnectedMessage,
            wasActive: wasActive,
            closeSocket: !pausing
        )
        guard pausing, let socket else {
            connecting?.cancel()
            return
        }
        Self.closeAfterStop(send: { frame, done in socket.send(.string(frame), completionHandler: done) }, close: {
            socket.cancel(with: .goingAway, reason: nil)
            connecting?.cancel()
        })
    }

    static func closeAfterStop(send: (String, @escaping @Sendable (Error?) -> Void) -> Void,
                               close: @escaping @Sendable () -> Void, grace: Duration = .seconds(1)) {
        let closing = OSAllocatedUnfairLock(initialState: false)
        let finish: @Sendable () -> Void = {
            let first = closing.withLock { closed in
                if closed { return false }
                closed = true
                return true
            }
            if first { close() }
        }
        let deadline = Task {
            do { try await Task.sleep(for: grace) } catch { return }
            finish()
        }
        send(#"{"type":"stop"}"#) { _ in
            deadline.cancel()
            finish()
        }
    }

    private func disconnect(message: String, wasActive: Bool = true, closeSocket: Bool = true) {
        if closeSocket { socket?.cancel(with: .goingAway, reason: nil) }
        socket = nil
        connected = false
        for call in calls.values { call.cancel() }
        calls.removeAll()
        answerRelink(nil)
        acting = nil
        for run in Array(runs.keys) { finish(run, keepQuestion: false) }
        for asker in Array(askers.keys) { retireAsker(asker) }
        ended.removeAll()
        let pending = Array(sentAt.keys)
        for id in pending { failRequest(id, message: message) }
        if wasActive { onConnected?(false) }
    }

    /// `lookingAt`: where he was looking as he spoke (Eyes), only on voice requests with eye tracking on.
    /// Every request is what he said or typed on this Mac, so a clear yes in one approves the question waiting for it.
    /// `aside`: what was said in the room just before, not to Remy: background for this request only, never acted on or remembered.
    func request(id: String, text: String, lookingAt: Any? = nil, aside: String = "", speech: SpeechTrust? = nil, receipt: Bool = false) {
        Self.log.notice("request id=\(id, privacy: .public)")
        RequestLog.shared.write("request", ["id": id, "text": text, "aside_chars": aside.count])
        recordRequest(id)
        let startedAt = sentAt[id]
        var message: [String: Any] = ["type": "request", "id": id, "text": text, "apps": AppNames.running.compactMap(\.localizedName)]
        message["via"] = speech == nil ? "typed" : "voice"
        if receipt { message["receipt"] = true }
        switch speech {
        case .provisional:
            LocalConsent.shared.stageSpeech(text, run: id)
            message["quiet"] = false
            message["final"] = false
        case .final(let quiet):
            LocalConsent.shared.heard(text, run: id, spoken: true, quiet: quiet)
            message["quiet"] = quiet
            message["final"] = true
        case nil:
            LocalConsent.shared.heard(text, run: id)
        }
        if let lookingAt { message["looking_at"] = lookingAt }
        if !aside.isEmpty { message["aside"] = aside }
        let local = MacPlace.usesLocation(text)
        if local {
            message["place"] = MacPlace.shared.cached?.json as Any? ?? NSNull()
            message["time_zone"] = TimeZone.autoupdatingCurrent.identifier
        }
        send(message) { [weak self] in
            guard let self, sentAt[id] == startedAt else { return }
            failRequest(id, message: "Remy can’t connect right now. Try again.")
        }
        if local, connected {
            if case .provisional = speech { return }
            MacPlace.shared.requestPermission()
        }
    }

    /// A one-time re-link code from the brain for this keyless install (`Relink`), bound to the key this socket proved;
    /// nil when the brain refuses or doesn't answer within 10 seconds.
    func relinkCode() async -> String? {
        guard connected, relinking == nil else { return nil }
        let timeout = Task { [weak self] in
            try? await Task.sleep(for: .seconds(10))
            if !Task.isCancelled { self?.answerRelink(nil) }
        }
        defer { timeout.cancel() }
        return await withCheckedContinuation { continuation in
            relinking = continuation
            send(["type": "device.relink"]) { [weak self] in self?.answerRelink(nil) }
        }
    }

    private func answerRelink(_ code: String?) {
        relinking?.resume(returning: code)
        relinking = nil
    }

    func recordRequest(_ id: String) { sentAt[id] = .now }

    private func failRequest(_ id: String, message: String) {
        guard let started = sentAt.removeValue(forKey: id) else { return }
        if runs[id] != nil { finish(id, keepQuestion: false) }
        onReplyWithoutHistory?(id)
        onReply?(id, message, "error", (ContinuousClock.now - started).milliseconds, false, [])
    }

    /// Stops one agent run, or all of them, including requests whose first tool call hasn't arrived yet.
    func stopRun(_ run: String? = nil) {
        let stopping = run.map { Set([$0]) } ?? Set(sentAt.keys).union(runs.keys)
        for id in stopping { finish(id, keepQuestion: false) }
        send(["type": "stop"].merging(run.map { ["run": $0] } ?? [:]) { $1 })
    }

    /// A Home window request for the brain, on this same socket.
    func forward(_ message: [String: Any], failed: @escaping () -> Void) { send(message, failed: failed) }

    private func connect(_ generation: Int) async {
        while isCurrent(generation) {
            do {
                let token = try await Services.installToken()
                guard isCurrent(generation) else { return }
                var request = URLRequest(url: Services.brain.appending(path: "v1/node"))
                request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
                if let node = Services.pairedNodeToken { request.setValue(node, forHTTPHeaderField: "X-Remy-Node") }
                for (name, value) in (try? await DeviceKey.connectHeaders(token: token)) ?? [:] { request.setValue(value, forHTTPHeaderField: name) }
                guard isCurrent(generation) else { return }
                let socket = URLSession.shared.webSocketTask(with: request)
                self.socket = socket
                socket.resume()
                let tools = await self.tools.describeTools()
                guard isCurrent(generation), self.socket === socket else { return }
                let tv = TVSettings(.standard)
                var hello: [String: Any] = ["type": "hello", "device": "mac", "remote_requester": true, "tools": tools, "time_zone": TimeZone.current.identifier,
                                            "screen": CGPreflightScreenCaptureAccess(), "runs": true, "phone": PhoneSettings(.standard).enabled,
                                            "tv": tv.enabled, "tv_paired": tv.host != nil || tv.service != nil]
                if UserDefaults.standard.bool(forKey: Onboarding.doneKey) { hello["onboarded"] = true }
                send(hello)
                let ponged = OSAllocatedUnfairLock(initialState: true)
                let pinger = Task { [weak socket] in
                    while !Task.isCancelled {
                        try? await Task.sleep(for: .seconds(20))
                        guard !Task.isCancelled, let socket else { return }
                        guard ponged.withLock({ $0 }) else {
                            Self.log.notice("brain_ping_unanswered")
                            socket.cancel(with: .goingAway, reason: nil)
                            return
                        }
                        ponged.withLock { $0 = false }
                        socket.sendPing { [weak socket] error in
                            guard let error else { return ponged.withLock { $0 = true } }
                            Self.log.notice("brain_ping_failed \(error.localizedDescription, privacy: .public)")
                            socket?.cancel(with: .goingAway, reason: nil)
                        }
                    }
                }
                defer { pinger.cancel() }
                try await receive(on: socket)
            } catch {
                guard isCurrent(generation) else { return }
                Self.log.error("brain_link \(error.localizedDescription, privacy: .public)")
                if [401, 403].contains((socket?.response as? HTTPURLResponse)?.statusCode) || socket?.closeCode.rawValue == 4401 || socket?.response == nil {
                    onRefused?()
                }
            }
            guard isCurrent(generation) else { return }
            disconnect(message: Self.disconnectedMessage)
            do { try await Task.sleep(for: .seconds(backoff)) } catch { return }
            backoff = min(backoff * 2, 30)
        }
    }

    private func isCurrent(_ generation: Int) -> Bool {
        running && generation == self.generation && !Task.isCancelled
    }

    private func receive(on socket: URLSessionWebSocketTask) async throws {
        while running {
            let message = try await socket.receive()
            guard running, self.socket === socket else { return }
            let data: Data
            switch message {
            case .string(let text): data = Data(text.utf8)
            case .data(let bytes): data = bytes
            @unknown default: continue
            }
            guard let value = try? JSONDecoder().decode(JSONValue.self, from: data) else { continue }
            handle(value)
        }
    }

    func handle(_ message: JSONValue) {
        switch message["type"]?.string {
        case "ready":
            backoff = 1
            connected = true
            onConnected?(true)
            Self.log.notice("brain_ready")
        case "call":
            guard let id = message["id"]?.string, let tool = message["tool"]?.string, calls[id] == nil else { return }
            let args = message["args"]?.object ?? [:]
            let run = message["run"]?.string
            let callSocket = socket
            let started = ContinuousClock.now
            calls[id] = Task {
                defer { if self.socket === callSocket, !Task.isCancelled { self.calls[id] = nil } }
                guard self.socket === callSocket, !Task.isCancelled else { return }
                let result = await dispatchCall(tool, args, run: run, slot: message["slot"]?.integer ?? 0, label: message["label"]?.string ?? "Agent") {
                    await $0.run($1, $2, batchDeadline: started + NodeTools.batchBudget)
                }
                guard self.socket === callSocket, !Task.isCancelled else { return }
                let quiet = Self.isPrivate(tool, args)
                if let image = result.image, !quiet { self.onFrame?(image, run) }
                let ms = (ContinuousClock.now - started).milliseconds
                Self.log.notice("tool \(tool, privacy: .public) ok=\(result.ok, privacy: .public) ms=\(ms, privacy: .public)")
                let argsText = (try? JSONSerialization.data(withJSONObject: JSONValue.object(args).foundation ?? [:]))
                    .flatMap { String(data: $0, encoding: .utf8) } ?? ""
                RequestLog.shared.write("tool", ["tool": tool, "args": quiet ? "private" : String(argsText.prefix(400)), "ok": result.ok, "ms": ms,
                                                 "result": quiet ? "private" : String((result.text ?? result.error ?? result.consent ?? (result.image == nil ? "" : "screenshot")).prefix(300))])
                send(["type": "result", "id": id].merging(result.json) { $1 })
            }
        case "status":
            if let id = message["id"]?.string { takeSlot(message["slot"]?.integer, for: id) }
            onRunStatus?(message)
            switch message["state"]?.string {
            case "thinking":
                acting = nil
                onStatus?(.thinking)
            case "acting": acting = (message["device"]?.string ?? "mac", message["step"]?.string ?? "")
            default: break
            }
        case "reply":
            guard let id = message["id"]?.string else { return }
            acting = nil
            let total = sentAt.removeValue(forKey: id).map { (ContinuousClock.now - $0).milliseconds } ?? 0
            Self.log.notice("reply id=\(id, privacy: .public) state=\(message["state"]?.string ?? "", privacy: .public) brain_ms=\(message["ms"]?.integer ?? 0, privacy: .public) round_trip_ms=\(total, privacy: .public)")
            let quiet = message["private"]?.bool == true || message["location_context"]?.bool == true
            RequestLog.shared.write("reply", ["id": id, "text": quiet ? "private" : message["text"]?.string ?? "", "state": message["state"]?.string ?? "",
                                              "brain_ms": message["ms"]?.integer ?? 0, "round_trip_ms": total,
                                              "actions": quiet ? [] : (message["actions"]?.array ?? []).compactMap(\.string)])
            finish(id)
            let brain = (message["model"]?.array ?? []).compactMap { $0.object?.compactMapValues(\.integer) }
            if message["history"]?.bool == false { onReplyWithoutHistory?(id) }
            onReply?(id, message["text"]?.string ?? "", message["state"]?.string ?? "done", total, message["quiet"]?.bool ?? false, brain)
        case "ended":
            guard let id = message["id"]?.string else { return }
            sentAt[id] = nil
            finish(id)
            onRunEnded?(id)
        case "device.relink":
            answerRelink(message["code"]?.string)
        case "features":
            onFeatures?((message["types"]?.array ?? []).compactMap(\.string))
            onHome?(message)
        case "confirm.cleared":
            if message["outcome"]?.string != "yes" {
                LocalConsent.shared.clear()
                for asker in Array(askers.keys) { retireAsker(asker) }
            }
            onHome?(message)
        default:
            onHome?(message)
        }
    }

    func dispatchCall(_ tool: String, _ args: [String: JSONValue], run: String?, slot: Int, label: String,
                      execute: (NodeTools, String, [String: JSONValue]) async -> NodeResult = { await $0.run($1, $2) }) async -> NodeResult {
        if let run, ended.contains(run) { return .failed("This request was stopped or ended.") }
        let callSocket = socket
        let target = run.map { runs[$0] ?? start($0, slot: slot, label: label) } ?? tools
        if let acting { onStatus?(.acting(device: acting.device, app: target.targetApp(tool, args) ?? "", step: acting.step)) }
        await ending?.value
        guard socket === callSocket, !Task.isCancelled else { return .failed("The brain disconnected.") }
        if let run, runs[run] !== target { return .failed("This request was stopped or ended.") }
        return await execute(target, tool, args)
    }

    /// A new agent run's tools. A run that carries the person's yes to an ended run's question takes that run's window
    /// reads, so it can press the element the question was about.
    func start(_ run: String, slot: Int, label: String) -> NodeTools {
        takeSlot(slot, for: run)
        let made = NodeTools(run: AgentRun(id: run, label: label, slot: slot, taken: sessions))
        sessions.insert(made.run!.session)
        runs[run] = made
        if let asker = made.consent.asker(ofYes: run), let asked = askers.removeValue(forKey: asker) {
            asked.expiry.cancel()
            asked.tools.handOff(to: made)
        }
        return made
    }

    /// One run is over: its windows are free and its cursor leaves the screen.
    private func finish(_ run: String, keepQuestion: Bool = true) {
        ended.insert(run)
        if !keepQuestion { retireAsker(run) }
        guard let tools = runs.removeValue(forKey: run) else { return }
        tools.invalidate()
        let preserve = keepQuestion && tools.asked
        if preserve {
            let expiry = Task { [weak self] in
                do { try await Task.sleep(for: LocalConsent.questionLifetime) } catch { return }
                self?.retireAsker(run)
            }
            askers[run] = (tools, expiry)
        }
        let previous = ending
        ending = Task {
            await previous?.value
            await tools.finishRun(keepSession: preserve)
        }
    }

    private func retireAsker(_ run: String) {
        guard let asked = askers.removeValue(forKey: run) else { return }
        asked.expiry.cancel()
        let previous = ending
        ending = Task {
            await previous?.value
            await asked.tools.finishRun()
        }
    }

    /// The brain gives each running run its own slot, so a run on a slot another run holds means that one is over,
    /// though it never got a reply: a newer request replaced it, and usually carries on its label and slot.
    func takeSlot(_ slot: Int?, for run: String) {
        guard let slot, !ended.contains(run) else { return }
        for (other, tools) in runs where other != run && tools.run?.slot == slot { finish(other) }
    }

    private func send(_ object: [String: Any], failed: (() -> Void)? = nil) {
        guard let socket, let data = try? JSONSerialization.data(withJSONObject: object),
              let text = String(data: data, encoding: .utf8) else {
            failed?()
            return
        }
        socket.send(.string(text)) { error in
            guard let error else { return }
            Self.log.error("send_failed \(error.localizedDescription, privacy: .public)")
            if let failed { Task { @MainActor in failed() } }
        }
    }
}

extension Duration {
    var milliseconds: Int { Int(components.seconds * 1000 + components.attoseconds / 1_000_000_000_000_000) }
}
