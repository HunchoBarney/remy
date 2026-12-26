import CryptoKit
import Foundation
import os
import Security

protocol TVWebSocketLink: Sendable {
    func send(_ frame: String) async throws
    func receive(until deadline: ContinuousClock.Instant) async throws -> Data
}

enum TVWebSocketError: LocalizedError, Equatable {
    case disconnected, timedOut, invalidReply, identityChanged

    var errorDescription: String? {
        switch self {
        case .disconnected: "The TV didn’t answer. Check that it’s on and connected to this Wi-Fi."
        case .timedOut: "The TV took too long to respond."
        case .invalidReply: "The TV sent a reply that Remy couldn’t use."
        case .identityChanged: "This TV’s identity changed. Set it up again in Remy Home before using it."
        }
    }
}

final class TVWebSocket: TVWebSocketLink, Sendable {
    enum Trust: Sendable {
        case pairing
        case pinned(Data)
    }

    private let session: URLSession
    private let task: URLSessionWebSocketTask
    private let handshake: Handshake
    private let openTimeout: Duration

    var peerPin: Data? { handshake.observedPin.withLock { $0 } }

    init(host: String, port: Int, path: String = "", query: String? = nil, trust: Trust,
         openTimeout: Duration = .seconds(5)) throws {
        var address = URLComponents()
        address.scheme = "wss"
        address.host = host
        address.port = port
        address.percentEncodedPath = path
        address.percentEncodedQuery = query
        guard let url = address.url else { throw TVWebSocketError.invalidReply }
        let delegate = PinningDelegate(host: host, port: port, trust: trust)
        let config = URLSessionConfiguration.ephemeral
        config.urlCache = nil
        config.httpCookieStorage = nil
        config.urlCredentialStorage = nil
        config.timeoutIntervalForRequest = 5
        let session = URLSession(configuration: config, delegate: delegate, delegateQueue: nil)
        self.session = session
        self.handshake = delegate.handshake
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
            var events = self.handshake.opened.stream.makeAsyncIterator()
            guard let _ = await events.next() else { throw TVWebSocketError.disconnected }
        }
    }

    func receive(until deadline: ContinuousClock.Instant) async throws -> Data {
        try await bounded(until: deadline) {
            switch try await self.task.receive() {
            case .string(let message): Data(message.utf8)
            case .data(let bytes): bytes
            @unknown default: throw TVWebSocketError.invalidReply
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
                    throw TVWebSocketError.timedOut
                }
                defer { group.cancelAll() }
                do {
                    guard let result = try await group.next() else { throw TVWebSocketError.disconnected }
                    return result
                } catch {
                    close()
                    if handshake.pinChanged.withLock({ $0 }) { throw TVWebSocketError.identityChanged }
                    if error is CancellationError { throw error }
                    throw (error as? TVWebSocketError) ?? .disconnected
                }
            }
        } onCancel: {
            close()
        }
    }

    private final class Handshake: Sendable {
        let observedPin = OSAllocatedUnfairLock(initialState: Optional<Data>.none)
        let pinChanged = OSAllocatedUnfairLock(initialState: false)
        let opened = AsyncStream.makeStream(of: Void.self, bufferingPolicy: .bufferingNewest(1))
    }

    private final class PinningDelegate: NSObject, URLSessionWebSocketDelegate, Sendable {
        let host: String
        let port: Int
        let trust: Trust
        let handshake = Handshake()

        init(host: String, port: Int, trust: Trust) {
            self.host = host
            self.port = port
            self.trust = trust
        }

        func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didOpenWithProtocol proto: String?) {
            handshake.opened.continuation.yield(())
            handshake.opened.continuation.finish()
        }

        func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
            handshake.opened.continuation.finish()
        }

        func urlSession(_ session: URLSession, didReceive challenge: URLAuthenticationChallenge) async
            -> (URLSession.AuthChallengeDisposition, URLCredential?) {
            let route = challenge.protectionSpace
            guard route.host.caseInsensitiveCompare(host) == .orderedSame, route.port == port,
                  route.authenticationMethod == NSURLAuthenticationMethodServerTrust,
                  let identity = route.serverTrust, let publicKey = SecTrustCopyKey(identity),
                  let representation = SecKeyCopyExternalRepresentation(publicKey, nil) as Data? else {
                return (.cancelAuthenticationChallenge, nil)
            }
            let fingerprint = Data(SHA256.hash(data: representation))
            if case .pinned(let expected) = trust, fingerprint != expected {
                handshake.pinChanged.withLock { $0 = true }
                return (.cancelAuthenticationChallenge, nil)
            }
            handshake.observedPin.withLock { $0 = fingerprint }
            return (.useCredential, URLCredential(trust: identity))
        }

        func urlSession(_ session: URLSession, task: URLSessionTask,
                        willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
                        completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
            completionHandler(nil)
        }
    }
}
