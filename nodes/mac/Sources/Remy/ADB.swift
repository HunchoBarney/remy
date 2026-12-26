import Foundation
import Network
import os
import Security

/// The part of the adb wire protocol Remy needs to drive a Fire TV over Wi-Fi:
/// connect, authenticate with an RSA key, and run shell commands. Written from
/// AOSP's adb/protocol.txt and adb's auth code (Apache-2.0). There is no
/// maintained Swift adb client, Tango needs a Node runtime Remy doesn't ship,
/// and Google's prebuilt adb binary may not be redistributed (Android SDK
/// License Agreement §3.3), so this is a small native client.
struct ADBMessage: Equatable {
    static let cnxn: UInt32 = 0x4e58_4e43
    static let auth: UInt32 = 0x4854_5541
    static let open: UInt32 = 0x4e45_504f
    static let okay: UInt32 = 0x5941_4b4f
    static let clse: UInt32 = 0x4553_4c43
    static let wrte: UInt32 = 0x4554_5257
    static let stls: UInt32 = 0x534c_5453

    /// AUTH's arg0: the device's token, the client's signature of it, or the client's public key.
    static let token: UInt32 = 1, signature: UInt32 = 2, publicKey: UInt32 = 3

    var command: UInt32
    var arg0: UInt32
    var arg1: UInt32
    var payload = Data()

    func encoded() -> Data {
        var data = Data(capacity: 24 + payload.count)
        let check = payload.reduce(UInt32(0)) { $0 &+ UInt32($1) }
        for word in [command, arg0, arg1, UInt32(payload.count), check, command ^ 0xffff_ffff] {
            withUnsafeBytes(of: word.littleEndian) { data.append(contentsOf: $0) }
        }
        return data + payload
    }

    /// A 24-byte header's command, arguments and payload length; nil when its magic doesn't match its command.
    static func header(_ data: Data) -> (command: UInt32, arg0: UInt32, arg1: UInt32, length: Int)? {
        guard data.count >= 24 else { return nil }
        let bytes = [UInt8](data.prefix(24))
        let word = { (i: Int) in (0..<4).reduce(UInt32(0)) { $0 | UInt32(bytes[i * 4 + $1]) << (8 * $1) } }
        guard word(5) == word(0) ^ 0xffff_ffff else { return nil }
        return (word(0), word(1), word(2), Int(word(3)))
    }
}

enum ADBError: Error, Equatable {
    /// The host refused the connection: nothing listens on the adb port.
    case refused
    /// The host didn't answer in time, or there's no route to it.
    case unreachable
    /// macOS keeps Remy off the local network until he allows it.
    case localNetworkDenied
    /// The device was sent Remy's key and nobody accepted it on the TV in time.
    case notAllowed
    /// The device wants TLS (Android 11 wireless debugging), which this client doesn't speak.
    case tlsRequired
    /// The connection dropped or the device answered out of turn.
    case closed
    /// The connection dropped after the device started the command, so it may have run and isn't retried.
    case dropped
    case timedOut
    /// The device connected without checking Remy's key. A Fire TV always checks, so this isn't one to trust.
    case unauthenticated
    /// The device sent more than the command could have written.
    case tooLarge
}

/// Bytes to and from the device. Live it's a TCP connection; tests play the device.
protocol ADBTransport: AnyObject, Sendable {
    func send(_ data: Data) async throws
    /// Exactly \`count\` bytes, waiting at most \`timeout\`. A timeout closes the transport.
    func receive(_ count: Int, timeout: Duration) async throws -> Data
    func close()
}

/// Remy's adb key: an RSA-2048 key whose public half the TV keeps once he picks "Always allow".
struct ADBKey: @unchecked Sendable {
    let privateKey: SecKey

    init(privateKey: SecKey) { self.privateKey = privateKey }

    private static func keyError(_ error: Unmanaged<CFError>?) -> Error {
        if let error { return error.takeRetainedValue() as Error }
        return NSError(domain: NSOSStatusErrorDomain, code: Int(errSecInternalComponent))
    }

    static func generate() throws -> ADBKey {
        var error: Unmanaged<CFError>?
        let attributes: [String: Any] = [kSecAttrKeyType as String: kSecAttrKeyTypeRSA, kSecAttrKeySizeInBits as String: 2048]
        guard let key = SecKeyCreateRandomKey(attributes as CFDictionary, &error) else { throw keyError(error) }
        return ADBKey(privateKey: key)
    }

    /// From its PKCS#1 DER, as \`pkcs1\` gives it.
    init(pkcs1: Data) throws {
        var error: Unmanaged<CFError>?
        let attributes: [String: Any] = [kSecAttrKeyType as String: kSecAttrKeyTypeRSA, kSecAttrKeyClass as String: kSecAttrKeyClassPrivate]
        guard let key = SecKeyCreateWithData(pkcs1 as CFData, attributes as CFDictionary, &error) else { throw Self.keyError(error) }
        privateKey = key
    }

    var pkcs1: Data { (SecKeyCopyExternalRepresentation(privateKey, nil) as Data?) ?? Data() }

    /// adb signs the device's 20-byte token as if it were a SHA-1 digest (RSA_sign with NID_sha1).
    func sign(_ token: Data) throws -> Data {
        var error: Unmanaged<CFError>?
        guard let signature = SecKeyCreateSignature(privateKey, .rsaSignatureDigestPKCS1v15SHA1, token as CFData, &error) else {
            throw Self.keyError(error)
        }
        return signature as Data
    }

    /// The public key as adb sends it: Android's mincrypt RSAPublicKey struct in base64, a space, a name, and a NUL.
    func publicKey(name: String) throws -> Data {
        guard let pub = SecKeyCopyPublicKey(privateKey), let der = SecKeyCopyExternalRepresentation(pub, nil) as Data?,
              let (modulus, exponent) = Self.rsaPublic(der) else { throw ADBError.closed }
        return Data((Self.mincrypt(modulus: modulus, exponent: exponent).base64EncodedString() + " " + name).utf8) + [0]
    }

    /// The modulus (big-endian, no sign byte) and exponent of a PKCS#1 RSAPublicKey: SEQUENCE { INTEGER n, INTEGER e }.
    static func rsaPublic(_ der: Data) -> (modulus: [UInt8], exponent: UInt32)? {
        let bytes = [UInt8](der)
        var at = 0
        func header(_ tag: UInt8) -> Int? {
            guard at + 2 <= bytes.count, bytes[at] == tag else { return nil }
            var length = Int(bytes[at + 1])
            at += 2
            if length & 0x80 != 0 {
                let count = length & 0x7f
                guard count <= 4, at + count <= bytes.count else { return nil }
                length = bytes[at..<at + count].reduce(0) { $0 << 8 | Int($1) }
                at += count
            }
            return at + length <= bytes.count ? length : nil
        }
        func integer() -> [UInt8]? {
            guard let length = header(0x02) else { return nil }
            defer { at += length }
            return Array(bytes[at..<at + length])
        }
        guard header(0x30) != nil, let n = integer(), let e = integer(), !e.isEmpty, e.count <= 4 else { return nil }
        return (Array(n.drop { $0 == 0 }), e.reduce(UInt32(0)) { $0 << 8 | UInt32($1) })
    }

    /// mincrypt's RSAPublicKey: len (64 words), n0inv = -1/n mod 2^32, n, rr = 2^4096 mod n, exponent; little-endian throughout.
    static func mincrypt(modulus: [UInt8], exponent: UInt32) -> Data {
        let n = words(modulus, count: 64)
        var data = Data()
        func put(_ word: UInt32) { withUnsafeBytes(of: word.littleEndian) { data.append(contentsOf: $0) } }
        put(64)
        put(0 &- inverse(n[0]))
        n.forEach(put)
        squaredRadix(n).forEach(put)
        put(exponent)
        return data
    }

    /// A big-endian number as \`count\` little-endian 32-bit words.
    static func words(_ bigEndian: [UInt8], count: Int) -> [UInt32] {
        var out = [UInt32](repeating: 0, count: count)
        for (i, byte) in bigEndian.reversed().enumerated() where i / 4 < count { out[i / 4] |= UInt32(byte) << (8 * (i % 4)) }
        return out
    }

    /// 1/a mod 2^32 for an odd a, by Newton's iteration (each step doubles the correct bits).
    static func inverse(_ a: UInt32) -> UInt32 {
        var x = a
        for _ in 0..<5 { x = x &* (2 &- a &* x) }
        return x
    }

    /// R² mod n for R = 2^(32·words): 1 doubled that many times, less n whenever it reaches n.
    static func squaredRadix(_ n: [UInt32]) -> [UInt32] {
        let m = n + [0]
        var r = [UInt32](repeating: 0, count: m.count)
        r[0] = 1
        func atLeastN() -> Bool {
            for i in stride(from: m.count - 1, through: 0, by: -1) where r[i] != m[i] { return r[i] > m[i] }
            return true
        }
        for _ in 0..<(64 * n.count) {
            var carry: UInt32 = 0
            for i in r.indices {
                let next = r[i] >> 31
                r[i] = r[i] << 1 | carry
                carry = next
            }
            guard atLeastN() else { continue }
            var borrow: UInt64 = 0
            for i in r.indices {
                let difference = UInt64(r[i]) &- UInt64(m[i]) &- borrow
                r[i] = UInt32(truncatingIfNeeded: difference)
                borrow = difference >> 63
            }
        }
        return Array(r.prefix(n.count))
    }
}

/// One authenticated adb connection. Streams run one at a time, in the order they were asked for.
actor ADBSession {
    private static let log = Logger(subsystem: "com.karanvirkang.remy", category: "adb")
    private let transport: ADBTransport
    private var nextLocal: UInt32 = 1
    private var tail: Task<Void, Never>?
    /// The device's banner from its CNXN, such as "device::ro.product.model=AFTEU014;...".
    private(set) var banner = ""
    /// The connection failed mid-stream and is closed; a new one is needed.
    private(set) var broken = false

    private init(_ transport: ADBTransport) { self.transport = transport }

    /// Connects and authenticates: signs the device's token with \`key\`; when the device doesn't know the key yet,
    /// sends it and waits up to \`promptWait\` for him to accept the prompt on the TV.
    /// `offered` runs when the key goes to the device, which is when the TV shows its prompt.
    static func connect(_ transport: ADBTransport, key: ADBKey, name: String, promptWait: Duration,
                        offered: (@Sendable () -> Void)? = nil) async throws -> ADBSession {
        let session = ADBSession(transport)
        do {
            try await session.handshake(key: key, name: name, promptWait: promptWait, offered: offered)
        } catch {
            transport.close()
            throw error
        }
        return session
    }

    private func handshake(key: ADBKey, name: String, promptWait: Duration, offered onOffer: (@Sendable () -> Void)?) async throws {
        try await write(ADBMessage(command: ADBMessage.cnxn, arg0: 0x0100_0001, arg1: 256 * 1024, payload: Data("host::\0".utf8)))
        var signed = false, offered = false
        while true {
            let message: ADBMessage
            do {
                message = try await read(timeout: offered ? promptWait : .seconds(8))
            } catch {
                throw offered ? ADBError.notAllowed : error
            }
            switch message.command {
            case ADBMessage.cnxn:
                guard signed else { throw ADBError.unauthenticated }
                banner = String(decoding: message.payload, as: UTF8.self).trimmingCharacters(in: CharacterSet(charactersIn: "\0"))
                return
            case ADBMessage.stls: throw ADBError.tlsRequired
            case ADBMessage.auth where message.arg0 == ADBMessage.token:
                if !signed {
                    signed = true
                    try await write(ADBMessage(command: ADBMessage.auth, arg0: ADBMessage.signature, arg1: 0, payload: try key.sign(message.payload)))
                } else if !offered {
                    offered = true
                    Self.log.notice("adb_key_offered")
                    try await write(ADBMessage(command: ADBMessage.auth, arg0: ADBMessage.publicKey, arg1: 0, payload: try key.publicKey(name: name)))
                    onOffer?()
                } else {
                    throw ADBError.notAllowed
                }
            default: throw ADBError.closed
            }
        }
    }

    /// The longest any one command may take, however the device trickles its answer.
    static let longest: Duration = .seconds(60)

    /// Runs a service such as "shell:input keyevent 3" or "exec:screencap -p" and returns everything it wrote, at most
    /// `limit` bytes. `timeout` bounds each wait for the device; the whole command ends after `longest`.
    func run(_ service: String, timeout: Duration = .seconds(15), limit: Int = 4 << 20,
             authorize: (@MainActor @Sendable () throws -> Void)? = nil) async throws -> Data {
        let previous = tail
        let task = Task { () throws -> Data in
            await previous?.value
            if let authorize {
                try Task.checkCancellation()
                try await authorize()
                try Task.checkCancellation()
            }
            return try await self.stream(service, timeout: timeout, limit: limit)
        }
        tail = Task { _ = try? await task.value }
        guard authorize != nil else { return try await task.value }
        return try await withTaskCancellationHandler {
            try await task.value
        } onCancel: {
            task.cancel()
        }
    }

    private func stream(_ service: String, timeout: Duration, limit: Int) async throws -> Data {
        guard !broken else { throw ADBError.closed }
        let deadline = ContinuousClock.now + Self.longest
        let local = nextLocal
        nextLocal &+= 1
        var remote: UInt32 = 0
        do {
            try await write(ADBMessage(command: ADBMessage.open, arg0: local, arg1: 0, payload: Data((service + "\0").utf8)))
            var output = Data()
            while true {
                let left = deadline - .now
                guard left > .zero else { throw ADBError.timedOut }
                let message = try await read(timeout: min(timeout, left))
                guard message.arg1 == local else {
                    if message.command == ADBMessage.clse { continue }
                    throw ADBError.closed
                }
                switch message.command {
                case ADBMessage.okay: remote = message.arg0
                case ADBMessage.wrte:
                    remote = message.arg0
                    guard output.count + message.payload.count <= limit else { throw ADBError.tooLarge }
                    output.append(message.payload)
                    try await write(ADBMessage(command: ADBMessage.okay, arg0: local, arg1: remote))
                case ADBMessage.clse:
                    if remote != 0 { try? await write(ADBMessage(command: ADBMessage.clse, arg0: local, arg1: remote)) }
                    return output
                default: throw ADBError.closed
                }
            }
        } catch {
            broken = true
            transport.close()
            if remote != 0, error as? ADBError == .closed { throw ADBError.dropped }
            throw error
        }
    }

    func close() {
        broken = true
        transport.close()
    }

    private func write(_ message: ADBMessage) async throws {
        try await transport.send(message.encoded())
    }

    private func read(timeout: Duration) async throws -> ADBMessage {
        let head = try await transport.receive(24, timeout: timeout)
        guard let header = ADBMessage.header(head), header.length <= 1 << 20 else { throw ADBError.closed }
        let payload = header.length > 0 ? try await transport.receive(header.length, timeout: timeout) : Data()
        return ADBMessage(command: header.command, arg0: header.arg0, arg1: header.arg1, payload: payload)
    }
}

/// adb over TCP through Network.framework.
final class TCPTransport: ADBTransport, @unchecked Sendable {
    private let connection: NWConnection
    private let queue = DispatchQueue(label: "com.karanvirkang.remy.adb")
    private let buffer = OSAllocatedUnfairLock(initialState: Data())

    private init(_ connection: NWConnection) { self.connection = connection }

    static func open(host: String, port: UInt16 = 5555, timeout: Duration = .seconds(4),
                     tls: NWProtocolTLS.Options? = nil) async throws -> TCPTransport {
        let tcp = NWProtocolTCP.Options()
        tcp.connectionTimeout = max(1, Int(timeout.components.seconds))
        tcp.noDelay = true
        guard let endpointPort = NWEndpoint.Port(rawValue: port) else { throw ADBError.unreachable }
        let connection = NWConnection(host: NWEndpoint.Host(host), port: endpointPort, using: NWParameters(tls: tls, tcp: tcp))
        let transport = TCPTransport(connection)
        let done = OSAllocatedUnfairLock(initialState: false)
        try await withThrowingTaskGroup(of: Void.self) { group in
            group.addTask {
                try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
                    let finish = { (result: Result<Void, Error>) in
                        guard done.withLock({ was in defer { was = true }; return !was }) else { return }
                        continuation.resume(with: result)
                    }
                    connection.stateUpdateHandler = { state in
                        switch state {
                        case .ready: finish(.success(()))
                        case .waiting(let error), .failed(let error):
                            if connection.currentPath?.unsatisfiedReason == .localNetworkDenied { return finish(.failure(ADBError.localNetworkDenied)) }
                            if case .posix(let code) = error, code == .ECONNREFUSED { return finish(.failure(ADBError.refused)) }
                            finish(.failure(ADBError.unreachable))
                        case .cancelled: finish(.failure(ADBError.unreachable))
                        default: break
                        }
                    }
                    connection.start(queue: transport.queue)
                }
            }
            group.addTask {
                try await Task.sleep(for: timeout)
                throw ADBError.unreachable
            }
            do {
                try await group.next()
                group.cancelAll()
            } catch {
                connection.cancel()
                throw error
            }
        }
        return transport
    }

    func send(_ data: Data) async throws {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            connection.send(content: data, completion: .contentProcessed { error in
                if error != nil { continuation.resume(throwing: ADBError.closed) } else { continuation.resume() }
            })
        }
    }

    func receive(_ count: Int, timeout: Duration) async throws -> Data {
        let deadline = ContinuousClock.now + timeout
        while true {
            if let chunk = buffer.withLock({ data -> Data? in
                guard data.count >= count else { return nil }
                defer { data.removeFirst(count) }
                return Data(data.prefix(count))
            }) { return chunk }
            let left = deadline - ContinuousClock.now
            guard left > .zero else {
                connection.cancel()
                throw ADBError.timedOut
            }
            let chunk = try await withThrowingTaskGroup(of: Data.self) { group in
                group.addTask { try await self.receiveChunk() }
                group.addTask {
                    try await Task.sleep(for: left)
                    throw ADBError.timedOut
                }
                do {
                    guard let first = try await group.next() else { throw ADBError.closed }
                    group.cancelAll()
                    return first
                } catch {
                    connection.cancel()
                    throw error
                }
            }
            buffer.withLock { $0.append(chunk) }
        }
    }

    private func receiveChunk() async throws -> Data {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Data, Error>) in
            connection.receive(minimumIncompleteLength: 1, maximumLength: 256 * 1024) { data, _, _, error in
                if let data, !data.isEmpty { return continuation.resume(returning: data) }
                continuation.resume(throwing: error.map { _ in ADBError.closed } ?? ADBError.closed)
            }
        }
    }

    func close() { connection.cancel() }
}
