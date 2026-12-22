import Foundation

/// One account's Code server helper, started only when Code needs it: when
/// the Code surface opens or work reaches the helper. A helper that exits
/// idle is dropped and the next need starts a fresh one once it has exited;
/// nothing polls it.
public actor HelperLink {
    public typealias Spawn = @Sendable () throws -> CodeHelper
    private let spawn: Spawn
    private let log: CodeLog
    private var current: CodeHelper?
    private var starting: Task<(CodeHelper, HelperHello), Error>?
    /// The helper the start spawned, kept if its hello fails until its exit is confirmed.
    private var spawned: CodeHelper?
    /// Set when shutdown begins: no helper starts after it.
    private var sealed = false
    private let authSink: AsyncStream<HelperAuth>.Continuation
    /// The sign-in state of whichever helper is current.
    public nonisolated let authUpdates: AsyncStream<HelperAuth>

    public init(log: @escaping CodeLog = systemCodeLog, spawn: @escaping Spawn) {
        self.log = log
        self.spawn = spawn
        (authUpdates, authSink) = AsyncStream.makeStream(bufferingPolicy: .bufferingNewest(1))
    }

    /// The current helper, or a new one once its hello succeeds.
    public func helper() async throws -> CodeHelper {
        guard !sealed else { throw HelperFailure.transport }
        if let current, await current.isOpen { return current }
        if let starting { return try await starting.value.0 }
        let old = current
        let task = Task { [spawn, log] in
            if let old, !(await old.ended()) { throw HelperFailure.transport }
            guard !self.sealed else { throw HelperFailure.transport }
            let helper: CodeHelper
            do { helper = try spawn() } catch {
                log(.helperFailed(reason: "spawn"))
                throw error
            }
            self.spawned = helper
            return (helper, try await helper.start())
        }
        starting = task
        defer {
            starting = nil
            spawned = nil
        }
        let helper: CodeHelper, hello: HelperHello
        do { (helper, hello) = try await task.value } catch {
            if let spawned { current = spawned }
            throw error
        }
        current = helper
        authSink.yield(hello.auth)
        Task { [weak self] in
            for await auth in helper.authUpdates {
                guard let self else { return }
                await self.relay(auth, from: helper)
            }
        }
        return helper
    }

    /// Only the current helper speaks for the account's sign-in.
    private func relay(_ auth: HelperAuth, from helper: CodeHelper) {
        if current === helper { authSink.yield(auth) }
    }

    /// Confirmed when no helper is running, or the current one, or the one
    /// starting, confirms its exit. The link starts no helper afterwards.
    public func shutdown() async -> Bool {
        sealed = true
        let started = await (try? starting?.value)?.0
        guard let helper = started ?? spawned ?? current else { return true }
        guard await helper.shutdown() else { return false }
        if current === helper { current = nil }
        return true
    }
}
