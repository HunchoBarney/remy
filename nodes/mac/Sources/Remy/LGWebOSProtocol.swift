import Foundation

enum LGWebOSError: LocalizedError, Equatable {
    case disconnected, timedOut, invalidReply, rejected, notPaired, identityChanged, storeFailed

    var errorDescription: String? {
        switch self {
        case .disconnected: "The LG TV didn’t answer. Check that it’s on and connected to this Wi-Fi."
        case .timedOut: "The LG TV took too long to respond."
        case .invalidReply: "The LG TV sent a reply that Remy couldn’t use."
        case .rejected: "The LG TV didn’t allow that request."
        case .notPaired: "Set up your LG TV in Remy Home and choose Allow on the TV."
        case .identityChanged: "This LG TV’s identity changed. Set it up again in Remy Home before using it."
        case .storeFailed: "Remy couldn’t save its LG TV pairing securely."
        }
    }
}

protocol LGWebOSLink: Sendable {
    func send(_ frame: String) async throws
    func receive(until deadline: ContinuousClock.Instant) async throws -> Data
}

struct LGWebOSProtocol {
    private struct Reply: Decodable {
        let type: String
        let id: String?
        let payload: [String: JSONValue]?
    }

    private let link: any LGWebOSLink
    private var nextID = 0

    init(link: any LGWebOSLink) { self.link = link }

    func identify(timeout: Duration = .seconds(5)) async throws {
        try await send(["id": .string("hello"), "type": .string("hello"), "payload": .object([:])])
        let reply = try await read(until: .now + timeout)
        guard reply.type == "hello",
              reply.payload?["deviceOS"]?.string?.caseInsensitiveCompare("webOS") == .orderedSame,
              reply.payload?["deviceType"]?.string?.caseInsensitiveCompare("tv") == .orderedSame
        else { throw LGWebOSError.invalidReply }
    }

    func register(key: String?, prompted: @Sendable () -> Void = {}) async throws -> String {
        try await identify()
        do {
            _ = try await request("system/getSystemInfo", payload: [:], id: "get_sys_info")
        } catch LGWebOSError.rejected {}
        var payload: [String: JSONValue] = [
            "forcePairing": .bool(key == nil),
            "pairingType": .string("PROMPT"),
            "manifest": .object([
                "manifestVersion": .number(1),
                "appVersion": .string("1.0"),
                "permissions": .array([
                    "LAUNCH", "CONTROL_AUDIO", "CONTROL_INPUT_MEDIA_PLAYBACK", "CONTROL_POWER",
                    "READ_APP_STATUS", "READ_INSTALLED_APPS", "READ_POWER_STATE",
                    "CONTROL_INPUT_TEXT", "CONTROL_MOUSE_AND_KEYBOARD",
                ].map(JSONValue.string)),
            ]),
        ]
        if let key { payload["client-key"] = .string(key) }
        let id = "register_0"
        try await send(["id": .string(id), "type": .string("register"), "payload": .object(payload)])
        let deadline = ContinuousClock.now + (key == nil ? .seconds(90) : .seconds(5))
        var informed = false
        while true {
            let reply = try await read(until: deadline)
            guard reply.id == id else { continue }
            switch reply.type {
            case "registered":
                if key == nil && !informed { throw LGWebOSError.invalidReply }
                if let raw = reply.payload?["client-key"] {
                    guard let received = raw.string, (1...256).contains(received.utf8.count),
                          received.utf8.allSatisfy({ (33...126).contains($0) }) else { throw LGWebOSError.invalidReply }
                    guard key == nil || received == key else { throw LGWebOSError.notPaired }
                    return received
                }
                if let key { return key }
                throw LGWebOSError.invalidReply
            case "response":
                if reply.payload?["returnValue"]?.bool == false { throw LGWebOSError.rejected }
                if reply.payload?["pairingType"]?.string == "PROMPT" {
                    guard key == nil else { throw LGWebOSError.notPaired }
                    if !informed { prompted() }
                    informed = true
                }
            case "error":
                throw key == nil ? LGWebOSError.rejected : LGWebOSError.notPaired
            default:
                continue
            }
        }
    }

    mutating func request(_ endpoint: String, payload: [String: JSONValue] = [:]) async throws -> [String: JSONValue] {
        nextID += 1
        return try await request(endpoint, payload: payload, id: "remy_\(nextID)")
    }

    private func request(_ endpoint: String, payload: [String: JSONValue], id: String) async throws -> [String: JSONValue] {
        try await send([
            "id": .string(id), "type": .string("request"), "uri": .string("ssap://" + endpoint),
            "payload": .object(payload),
        ])
        let deadline = ContinuousClock.now + .seconds(5)
        while true {
            let reply = try await read(until: deadline)
            guard reply.id == id else { continue }
            if reply.type == "error" { throw LGWebOSError.rejected }
            guard reply.type == "response", let answer = reply.payload else { throw LGWebOSError.invalidReply }
            if answer["returnValue"]?.bool == false { throw LGWebOSError.rejected }
            return answer
        }
    }

    private func read(until deadline: ContinuousClock.Instant) async throws -> Reply {
        try Task.checkCancellation()
        guard ContinuousClock.now < deadline else { throw LGWebOSError.timedOut }
        let data = try await link.receive(until: deadline)
        guard data.count <= 1_048_576, let reply = try? JSONDecoder().decode(Reply.self, from: data) else {
            throw LGWebOSError.invalidReply
        }
        return reply
    }

    private func send(_ frame: [String: JSONValue]) async throws {
        try Task.checkCancellation()
        let bytes = try JSONEncoder().encode(frame)
        try await link.send(String(decoding: bytes, as: UTF8.self))
    }
}
