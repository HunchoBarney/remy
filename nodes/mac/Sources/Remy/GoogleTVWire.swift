import CryptoKit
import Foundation
import Network
import os
import Security

struct GoogleTVMessage: Sendable {
    private enum Value: Sendable {
        case integer(UInt64), bytes(Data)
    }

    private var fields: [UInt64: Value] = [:]

    init() {}

    init(_ data: Data) throws {
        var cursor = data.startIndex
        while cursor < data.endIndex {
            let tag = try Self.varint(data, cursor: &cursor)
            let number = tag >> 3
            guard (1...0x1fff_ffff).contains(number) else { throw GoogleTVError.protocolError }
            switch tag & 7 {
            case 0: fields[number] = .integer(try Self.varint(data, cursor: &cursor))
            case 2:
                let length = try Self.varint(data, cursor: &cursor)
                guard length <= data.endIndex - cursor else { throw GoogleTVError.protocolError }
                let end = cursor + Int(length)
                fields[number] = .bytes(Data(data[cursor..<end]))
                cursor = end
            case 1, 5:
                let length = tag & 7 == 1 ? 8 : 4
                guard length <= data.endIndex - cursor else { throw GoogleTVError.protocolError }
                cursor += length
            default: throw GoogleTVError.protocolError
            }
        }
    }

    func integer(_ field: UInt64) -> UInt64? {
        if case .integer(let number) = fields[field] { return number }
        return nil
    }

    func bytes(_ field: UInt64) -> Data? {
        if case .bytes(let data) = fields[field] { return data }
        return nil
    }

    func string(_ field: UInt64) -> String? {
        bytes(field).flatMap { String(data: $0, encoding: .utf8) }
    }

    func message(_ field: UInt64) throws -> Self? {
        try bytes(field).map(Self.init)
    }

    static func integer(_ field: UInt64, _ value: UInt64) -> Data {
        encode(field << 3) + encode(value)
    }

    static func bytes(_ field: UInt64, _ value: Data) -> Data {
        encode(field << 3 | 2) + encode(UInt64(value.count)) + value
    }

    static func string(_ field: UInt64, _ value: String) -> Data {
        bytes(field, Data(value.utf8))
    }

    static func encode(_ value: UInt64) -> Data {
        var value = value
        var result = Data()
        while value >= 128 {
            result.append(UInt8(truncatingIfNeeded: value) | 0x80)
            value >>= 7
        }
        result.append(UInt8(value))
        return result
    }

    private static func varint(_ data: Data, cursor: inout Data.Index) throws -> UInt64 {
        var value: UInt64 = 0
        for shift in stride(from: 0, to: 64, by: 7) {
            guard cursor < data.endIndex else { break }
            let byte = data[cursor]
            cursor += 1
            guard shift < 63 || byte <= 1 else { break }
            value |= UInt64(byte & 0x7f) << shift
            if byte < 128 { return value }
        }
        throw GoogleTVError.protocolError
    }
}

protocol GoogleTVFramedLink: Sendable {
    func send(_ data: Data) async throws
    func receive(until deadline: ContinuousClock.Instant) async throws -> GoogleTVMessage
}

struct GoogleTVWire: GoogleTVFramedLink {
    let socket: TCPTransport
    let peerCertificate: Data

    static func open(host: String, port: UInt16, identity: GoogleTVIdentity, pin: Data?) async throws -> Self {
        guard (port == 6467 && pin == nil) || (port == 6466 && pin?.count == SHA256.Digest.byteCount),
              let client = sec_identity_create(identity.identity) else { throw GoogleTVError.protocolError }
        let verified = OSAllocatedUnfairLock(initialState: (certificate: Optional<Data>.none, pinChanged: false))
        let tls = NWProtocolTLS.Options()
        let options = tls.securityProtocolOptions
        sec_protocol_options_set_min_tls_protocol_version(options, .TLSv12)
        sec_protocol_options_set_local_identity(options, client)
        sec_protocol_options_set_verify_block(options, { _, trust, complete in
            let trust = sec_trust_copy_ref(trust).takeRetainedValue()
            guard let chain = SecTrustCopyCertificateChain(trust) as? [SecCertificate],
                  let leaf = chain.first, let fingerprint = fingerprint(leaf) else { return complete(false) }
            let matches = pin == nil || pin == fingerprint
            verified.withLock {
                $0.certificate = SecCertificateCopyData(leaf) as Data
                $0.pinChanged = !matches
            }
            complete(matches)
        }, DispatchQueue.global())
        do {
            let socket = try await TCPTransport.open(host: host, port: port, tls: tls)
            guard let peer = verified.withLock({ $0.certificate }) else {
                socket.close()
                throw GoogleTVError.protocolError
            }
            return Self(socket: socket, peerCertificate: peer)
        } catch {
            if verified.withLock({ $0.pinChanged }) { throw GoogleTVError.changedIdentity }
            throw error
        }
    }

    static func fingerprint(_ leaf: SecCertificate) -> Data? {
        guard let key = SecCertificateCopyKey(leaf),
              let bytes = SecKeyCopyExternalRepresentation(key, nil) as Data?,
              ADBKey.rsaPublic(bytes) != nil else { return nil }
        return Data(SHA256.hash(data: bytes))
    }

    func send(_ data: Data) async throws {
        try Task.checkCancellation()
        try await socket.send(GoogleTVMessage.encode(UInt64(data.count)) + data)
    }

    func receive(until deadline: ContinuousClock.Instant) async throws -> GoogleTVMessage {
        var length = 0
        for shift in stride(from: 0, through: 14, by: 7) {
            try Task.checkCancellation()
            let byte = try await socket.receive(1, timeout: deadline - .now)[0]
            length |= Int(byte & 0x7f) << shift
            guard byte < 128 else { continue }
            guard (1...65_536).contains(length) else { throw GoogleTVError.protocolError }
            return try GoogleTVMessage(await socket.receive(length, timeout: deadline - .now))
        }
        throw GoogleTVError.protocolError
    }
}

enum GoogleTVPairingProtocol {
    static func run(_ wire: any GoogleTVFramedLink, clientCertificate: Data, peerCertificate: Data,
                    code: @Sendable () async -> String?) async throws -> Data {
        typealias Message = GoogleTVMessage
        let encoding = Message.integer(1, 3) + Message.integer(2, 6)
        try await step(10, Message.string(1, "atvremote") + Message.string(2, "Remy"), expects: 11, wire: wire)
        try await step(20, Message.bytes(1, encoding) + Message.integer(3, 1), expects: 20, wire: wire)
        try await step(30, Message.bytes(1, encoding) + Message.integer(2, 1), expects: 31, wire: wire)
        guard let entered = await code() else {
            try Task.checkCancellation()
            throw GoogleTVError.code
        }
        let proof = try GoogleTVIdentity.proof(code: entered, client: clientCertificate, server: peerCertificate)
        let acknowledged = try await step(40, Message.bytes(1, proof), expects: 41, wire: wire)
        guard acknowledged.bytes(1) == proof else { throw GoogleTVError.protocolError }
        guard let cert = SecCertificateCreateWithData(nil, peerCertificate as CFData),
              let pin = GoogleTVWire.fingerprint(cert) else { throw GoogleTVError.protocolError }
        return pin
    }

    @discardableResult
    private static func step(_ field: UInt64, _ value: Data, expects response: UInt64,
                             wire: any GoogleTVFramedLink) async throws -> GoogleTVMessage {
        typealias Message = GoogleTVMessage
        try await wire.send(Message.integer(1, 2) + Message.integer(2, 200) + Message.bytes(field, value))
        let reply = try await wire.receive(until: .now + .seconds(5))
        if reply.integer(2) == 402 { throw GoogleTVError.code }
        guard reply.integer(1) == 2, reply.integer(2) == 200, let response = try reply.message(response) else {
            throw GoogleTVError.protocolError
        }
        return response
    }
}
