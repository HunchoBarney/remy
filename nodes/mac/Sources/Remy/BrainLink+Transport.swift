import AppKit
import os
import RemyCode

extension BrainLink {
    /// The Brain sends all the work that waits for this Mac in one message. Cloudflare carries none longer.
    private static let workLimit = 32 << 20

    /// What this link's hello offers; the required-receipt profile adds its own capability to the ordinary set.
    static func capabilities(requiresReceipts: Bool) -> [String] {
        [receiptsCapability, windowLayoutCapability, mailActionsCapability, consentTiersCapability, remyViewsCapability, typingVerifyCapability,
         scanProgressCapability, pipelineCapability]
            + (requiresReceipts ? [requiredReceiptsCapability] : [])
    }

    func start() {
        guard !running else { return }
        running = true
        backoff = 1
        generation += 1
        let generation = generation
        connecting = Task { await connect(generation) }
    }

    /// Connects now instead of waiting out the backoff, which starts over: he pressed Try again, the Mac woke, or the
    /// network came back. A connection that looks live is asked to prove it, since a socket can outlive a sleep on this side only.
    func reconnect(_ cause: ReconnectCause) {
        guard running else { return }
        connections.reconnecting(cause, connected: connected)
        backoff = 1
        if connected { return checkAnswers() }
        if retry.waiting { return retry.now() }
        if cause == .asked, attempt.map({ ContinuousClock.now - $0 < .seconds(10) }) ?? true { return }
        restart()
    }

    func restart(afterFailure: Bool = false) {
        generation += 1
        connecting?.cancel()
        disconnect(message: Self.disconnectedMessage, wasActive: connected, reconnecting: true)
        if !afterFailure { onRetry?(Date()) }
        let generation = generation
        connecting = Task {
            guard isCurrent(generation) else { return }
            if afterFailure, !(await waitAfterFailure()) { return }
            await connect(generation)
        }
    }

    private func checkAnswers() {
        guard let socket else { return }
        Task { [weak self] in
            let answered = await Self.answers { done in socket.sendPing { done($0 == nil) } }
            guard let self, !answered, self.socket === socket else { return }
            connections.failed(LinkFailure(step: .live, unanswered: true))
            restart()
        }
    }

    /// Whether a ping is answered within `limit`.
    static func answers(within limit: Duration = .seconds(5), ping: (@escaping @Sendable (Bool) -> Void) -> Void) async -> Bool {
        let (replies, reply) = AsyncStream.makeStream(of: Bool.self)
        ping { reply.yield($0) }
        let deadline = Task {
            try? await Task.sleep(for: limit)
            reply.yield(false)
        }
        defer { deadline.cancel() }
        for await answered in replies { return answered }
        return false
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

    func hello() async -> [String: Any] {
        var frame: [String: Any] = [
            "type": "hello", "device": "mac", "appOnly": appOnly, "runs": true,
            "time_zone": TimeZone.current.identifier, "remote_requester": !appOnly,
            "screen": false, "tools": [], "phone": false, "tv": false, "tv_paired": false,
        ]
        if UserDefaults.standard.bool(forKey: Onboarding.doneKey) { frame["onboarded"] = true }
        if let tools {
            let tv = TVSettings(.standard)
            frame["tools"] = await tools.describeTools()
            frame["screen"] = CGPreflightScreenCaptureAccess()
            frame["phone"] = PhoneSettings(.standard).enabled
            frame["tv"] = tv.enabled
            frame["tv_paired"] = tv.host != nil || tv.service != nil
            frame["capabilities"] = Self.capabilities(requiresReceipts: requiresReceipts)
                + (offerClarification ? [ClarificationPrompt.capability] : [])
                + ["bots.v1", Self.coreCapability, Self.coreAlertsCapability, Self.coreRemindersCapability, Self.offerAlertsCapability, SpokenConfirmations.capability] + (LocalSpeech.available ? Self.localSpeechCapabilities : [])
        } else {
            frame["capabilities"] = ["bots.v1", Self.coreCapability, Self.coreAlertsCapability, Self.coreRemindersCapability, Self.receiptsCapability, Self.mailActionsCapability, Self.consentTiersCapability, Self.scanProgressCapability, Self.partialReplyCapability]
                + (requiresReceipts ? [Self.requiredReceiptsCapability] : [])
                + (offerVoice ? [AppVoice.capability, Self.pipelineCapability] : [])
                + (chatTools == nil ? [] : [ChatTools.capability])
            if chatTools != nil { frame["tools"] = ChatTools.offer }
        }
        if github != nil { frame["capabilities"] = (frame["capabilities"] as? [String] ?? []) + [GitHubRelay.capability] }
        if runner != nil { frame["capabilities"] = (frame["capabilities"] as? [String] ?? []) + [BrainRunner.capability] }
        return frame
    }

    private func connect(_ generation: Int) async {
        while isCurrent(generation) {
            var signedIn = false
            attempt = .now
            connections.began()
            do {
                if let dial {
                    signedIn = true
                    try await dial()
                    throw URLError(.networkConnectionLost)
                }
                let token = try await Services.installToken()
                guard isCurrent(generation) else { return }
                signedIn = true
                var request = URLRequest(url: Services.brain.appending(path: "v1/node"))
                request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
                if let node = Services.pairedNodeToken { request.setValue(node, forHTTPHeaderField: "X-Remy-Node") }
                do {
                    for (name, value) in try await DeviceKey.connectHeaders(token: token) { request.setValue(value, forHTTPHeaderField: name) }
                } catch {
                    guard isCurrent(generation) else { return }
                    connections.failed(LinkFailure(step: .deviceKey, error: error))
                }
                guard isCurrent(generation) else { return }
                let socket = Services.session.webSocketTask(with: request)
                if runner != nil { socket.maximumMessageSize = Self.workLimit }
                self.socket = socket
                socket.resume()
                let hello = await hello()
                guard isCurrent(generation), self.socket === socket else { return }
                send(hello)
                let ponged = OSAllocatedUnfairLock(initialState: true)
                let pinger = Task { [weak self, weak socket] in
                    while !Task.isCancelled {
                        try? await Task.sleep(for: .seconds(20))
                        guard !Task.isCancelled, let socket else { return }
                        guard ponged.withLock({ $0 }) else {
                            Self.log.notice("brain_ping_unanswered")
                            self?.unanswered = true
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
                let response = socket?.response as? HTTPURLResponse
                let failure = LinkFailure(step: signedIn ? LinkFailure.step(connected: connected, status: response?.statusCode) : .signIn, error: error,
                                          response: response, close: socket?.closeCode.rawValue, unanswered: unanswered)
                connections.failed(failure)
                Self.log.error("brain_link step=\(failure.step.rawValue, privacy: .public) why=\(failure.why, privacy: .public) \(error.localizedDescription, privacy: .public)")
                if [401, 403].contains((socket?.response as? HTTPURLResponse)?.statusCode) || socket?.closeCode.rawValue == 4401 || socket?.response == nil {
                    onRefused?()
                }
            }
            guard isCurrent(generation) else { return }
            disconnect(message: Self.disconnectedMessage, reconnecting: true)
            guard await waitAfterFailure() else { return }
        }
    }

    private func waitAfterFailure() async -> Bool {
        let wait = backoff
        backoff = min(backoff * 2, 30)
        return await waitToRetry(seconds: wait)
    }

    /// Waits out the reconnect backoff, telling Home when the next try is, and again when a held request cuts the wait short.
    func waitToRetry(seconds: Double) async -> Bool {
        let cut = retry.cut
        onRetry?(Date().addingTimeInterval(seconds))
        guard await retry.wait(.seconds(seconds)) else { return false }
        if retry.cut != cut { onRetry?(Date()) }
        return true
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

    func send(_ object: [String: Any], sent: (() -> Void)? = nil, failed: (() -> Void)? = nil) {
        if let carry { return carry(object) { $0 ? sent?() : failed?() } }
        if let frames {
            sentRequest(object)
            frames(object)
            sent?()
            return
        }
        guard let socket, let data = try? JSONSerialization.data(withJSONObject: object),
              let text = String(data: data, encoding: .utf8) else {
            failed?()
            return
        }
        sentRequest(object)
        socket.send(.string(text)) { error in
            guard let error else {
                if let sent { Task { @MainActor in sent() } }
                return
            }
            Self.log.error("send_failed \(error.localizedDescription, privacy: .public)")
            if let failed { Task { @MainActor in failed() } }
        }
    }

    /// A request frame is going out: its local id, under a receipt too.
    private func sentRequest(_ object: [String: Any]) {
        guard object["type"] as? String == "request", let wire = object["id"] as? String else { return }
        onRequestSent?(localID(wire))
    }
}
