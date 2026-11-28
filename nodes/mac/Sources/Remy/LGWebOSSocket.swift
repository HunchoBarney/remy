import CryptoKit
import Foundation
import os
import Security

final class LGWebOSSocket: LGWebOSLink, Sendable {
    enum Trust: Sendable {
        case pairing
        case pinned(Data)
    }

    private let session: URLSession
    private let task: URLSessionWebSocketTask
    private let delegate: PinningDelegate
    private let openTimeout: Duration

    var peerPin: Data? { delegate.observedPin.withLock { $0 } }

    init(host: String, path: String = "", trust: Trust, openTimeout: Duration = .seconds(5)) throws {
        guard path.isEmpty || path.hasPrefix("/resources/") else {
            throw LGWebOSError.invalidReply
        }
        var address = URLComponents()
        address.scheme = "wss"
        address.host = host
        address.port = 3001
        address.percentEncodedPath = path
        guard let url = address.url else { throw LGWebOSError.invalidReply }
        let delegate = PinningDelegate(host: host, trust: trust)
        let config = URLSessionConfiguration.ephemeral
        config.urlCache = nil
        config.httpCookieStorage = nil
        config.urlCredentialStorage = nil
        config.timeoutIntervalForRequest = 5
        let session = URLSession(configuration: config, delegate: delegate, delegateQueue: nil)
        self.session = session
        self.delegate = delegate
        self.openTimeout = openTimeout
        self.task = session.webSocketTask(with: url)
        task.maximumMessageSize = 1_048_576
        task.resume()
    }

    deinit { close() }

    func close() {
        task.cancel(with: .goingAway, reason: nil)
        session.invalidateAndCancel()
    }

    func send(_ frame: String) async throws {
        try await bounded(until: .now + openTimeout) {
            try await self.task.send(.string(frame))
        }
    }

    func ready() async throws {
        try await bounded(until: .now + openTimeout) {
            var events = self.delegate.opened.makeAsyncIterator()
            guard let _ = await events.next() else { throw LGWebOSError.disconnected }
        }
    }

    func receive(until deadline: ContinuousClock.Instant) async throws -> Data {
        try await bounded(until: deadline) {
            switch try await self.task.receive() {
            case .string(let message): Data(message.utf8)
            case .data(let bytes): bytes
            @unknown default: throw LGWebOSError.invalidReply
            }
        }
    }

    private func bounded<Result: Sendable>(until deadline: ContinuousClock.Instant,
                                           _ body: @escaping @Sendable () async throws -> Result) async throws -> Result {
        try await withTaskCancellationHandler {
            try await withThrowingTaskGroup(of: Result.self) { group in
                group.addTask(operation: body)
                group.addTask {
                    try await Task.sleep(until: deadline, clock: .continuous)
                    throw LGWebOSError.timedOut
                }
                defer { group.cancelAll() }
                do {
                    guard let result = try await group.next() else { throw LGWebOSError.disconnected }
                    return result
                } catch {
                    close()
                    if delegate.pinChanged.withLock({ $0 }) { throw LGWebOSError.identityChanged }
                    if error is CancellationError { throw error }
                    throw (error as? LGWebOSError) ?? .disconnected
                }
            }
        } onCancel: {
            close()
        }
    }

    private final class PinningDelegate: NSObject, URLSessionWebSocketDelegate, Sendable {
        let host: String
        let trust: Trust
        let observedPin = OSAllocatedUnfairLock(initialState: Optional<Data>.none)
        let pinChanged = OSAllocatedUnfairLock(initialState: false)
        let opened: AsyncStream<Void>
        private let event: AsyncStream<Void>.Continuation

        init(host: String, trust: Trust) {
            self.host = host
            self.trust = trust
            (opened, event) = AsyncStream.makeStream(of: Void.self, bufferingPolicy: .bufferingNewest(1))
        }

        func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didOpenWithProtocol proto: String?) {
            event.yield(())
            event.finish()
        }

        func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
            event.finish()
        }

        func urlSession(_ session: URLSession, didReceive challenge: URLAuthenticationChallenge) async
            -> (URLSession.AuthChallengeDisposition, URLCredential?) {
            let route = challenge.protectionSpace
            guard route.host.caseInsensitiveCompare(host) == .orderedSame, route.port == 3001,
                  route.authenticationMethod == NSURLAuthenticationMethodServerTrust,
                  let identity = route.serverTrust, let publicKey = SecTrustCopyKey(identity),
                  let representation = SecKeyCopyExternalRepresentation(publicKey, nil) as Data? else {
                return (.cancelAuthenticationChallenge, nil)
            }
            let fingerprint = Data(SHA256.hash(data: representation))
            if case .pinned(let expected) = trust, fingerprint != expected {
                pinChanged.withLock { $0 = true }
                return (.cancelAuthenticationChallenge, nil)
            }
            observedPin.withLock { $0 = fingerprint }
            return (.useCredential, URLCredential(trust: identity))
        }

        func urlSession(_ session: URLSession, task: URLSessionTask,
                        willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
                        completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
            completionHandler(nil)
        }
    }
}
