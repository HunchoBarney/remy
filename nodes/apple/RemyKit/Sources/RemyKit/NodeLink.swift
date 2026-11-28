import Foundation
import os

/// The device's one WebSocket to its home's brain (docs/node-protocol.md):
/// it says hello as its kind, keeps the link alive with pings, reconnects
/// with backoff, and hands every brain message to `onMessage`. A close with
/// 4003, a 403 at connect, or a second 401 in a row (the first can be a stale
/// device proof) means this install is signed out, and the link stops until
/// it's started again. A 4401 (device key reset) just reconnects with a fresh proof.
@MainActor
public final class NodeLink {
    public enum State: Equatable, Sendable { case offline, connecting, online, signedOut }

    nonisolated private static let log = Logger(subsystem: "com.karanvirkang.remy.ios", category: "brain")

    public private(set) var state: State = .offline {
        didSet { if oldValue != state { onState?(state) } }
    }
    public var onState: ((State) -> Void)?
    public var onMessage: ((JSONValue) -> Void)?

    private let token: @MainActor () async throws -> String
    private let proof: @MainActor (String) async throws -> [String: String]
    private let hello: @MainActor () -> [String: Any]
    /// 401s in a row at connect: one can be a stale proof, two mean the install isn't admitted.
    private var refusals = 0
    private var socket: URLSessionWebSocketTask?
    private var running = false
    private var generation = 0
    private var backoff = 1.0
    private var waiters: [UUID: CheckedContinuation<Bool, Never>] = [:]

    /// `proof`: the device key's headers for a connect, fresh each time.
    /// `hello`: the message this device opens with, built fresh on each connect.
    public init(token: @escaping @MainActor () async throws -> String,
                proof: @escaping @MainActor (String) async throws -> [String: String] = { _ in [:] },
                hello: @escaping @MainActor () -> [String: Any]) {
        self.token = token
        self.proof = proof
        self.hello = hello
    }

    public func start() {
        guard !running else { return }
        running = true
        generation += 1
        backoff = 1
        let generation = generation
        Task { await connect(generation) }
    }

    public func stop() {
        running = false
        generation += 1
        socket?.cancel(with: .goingAway, reason: nil)
        socket = nil
        if state != .signedOut { state = .offline }
        resolveWaiters(false)
    }

    /// Starts the link if it isn't running and waits for the brain's ready.
    public func ready(within timeout: Duration = .seconds(10)) async -> Bool {
        if state == .online { return true }
        if state == .signedOut { return false }
        start()
        let id = UUID()
        let deadline = Task { [weak self] in
            try? await Task.sleep(for: timeout)
            self?.resolve(id, false)
        }
        defer { deadline.cancel() }
        return await withCheckedContinuation { waiters[id] = $0 }
    }

    /// False when the link is down, so the caller can say so at once. True
    /// means queued, not delivered: `failed` hears, on the main actor, when
    /// the socket then fails to send it.
    @discardableResult
    public func send(_ object: [String: Any], failed: (@MainActor @Sendable (String) -> Void)? = nil) -> Bool {
        guard state == .online, let socket, let data = try? JSONSerialization.data(withJSONObject: object),
              let text = String(data: data, encoding: .utf8) else { return false }
        socket.send(.string(text)) { error in
            guard let error else { return }
            Self.log.error("send_failed \(error.localizedDescription, privacy: .public)")
            guard let failed else { return }
            let reason = error.localizedDescription
            Task { @MainActor in failed(reason) }
        }
        return true
    }

    private func connect(_ generation: Int) async {
        while running, generation == self.generation {
            state = .connecting
            var refused = false
            do {
                let token = try await token()
                guard generation == self.generation else { return }
                var request = URLRequest(url: Services.brain.appending(path: "v1/node"))
                request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
                for (name, value) in try await proof(token) { request.setValue(value, forHTTPHeaderField: name) }
                guard generation == self.generation else { return }
                let socket = URLSession.shared.webSocketTask(with: request)
                self.socket = socket
                socket.resume()
                try await socket.send(.string(String(decoding: JSONSerialization.data(withJSONObject: hello()), as: UTF8.self)))
                let pinger = Task { [weak socket] in
                    while !Task.isCancelled {
                        try? await Task.sleep(for: .seconds(20))
                        guard !Task.isCancelled, let socket else { return }
                        socket.sendPing { error in
                            guard let error else { return }
                            Self.log.notice("brain_ping_failed \(error.localizedDescription, privacy: .public)")
                            socket.cancel(with: .goingAway, reason: nil)
                        }
                    }
                }
                defer { pinger.cancel() }
                do {
                    try await receive(on: socket, generation)
                } catch {
                    let status = (socket.response as? HTTPURLResponse)?.statusCode
                    refusals = status == 401 ? refusals + 1 : 0
                    refused = socket.closeCode.rawValue == 4003 || status == 403 || refusals >= 2
                    throw error
                }
            } catch {
                Self.log.error("brain_link \(error.localizedDescription, privacy: .public)")
            }
            guard generation == self.generation else { return }
            socket = nil
            if refused {
                Self.log.notice("brain_signed_out")
                running = false
                state = .signedOut
                resolveWaiters(false)
                return
            }
            state = .connecting
            guard running else { return }
            try? await Task.sleep(for: .seconds(backoff))
            backoff = min(backoff * 2, 30)
        }
    }

    private func receive(on socket: URLSessionWebSocketTask, _ generation: Int) async throws {
        while running, generation == self.generation {
            let message = try await socket.receive()
            let data: Data
            switch message {
            case .string(let text): data = Data(text.utf8)
            case .data(let bytes): data = bytes
            @unknown default: continue
            }
            guard let value = try? JSONDecoder().decode(JSONValue.self, from: data) else { continue }
            if value["type"]?.string == "ready" {
                backoff = 1
                refusals = 0
                state = .online
                resolveWaiters(true)
            }
            onMessage?(value)
        }
    }

    private func resolve(_ id: UUID, _ ok: Bool) {
        waiters.removeValue(forKey: id)?.resume(returning: ok)
    }

    private func resolveWaiters(_ ok: Bool) {
        let all = waiters
        waiters = [:]
        all.values.forEach { $0.resume(returning: ok) }
    }
}
