import Foundation

enum TizenError: LocalizedError, Equatable {
    case rejected, notPaired, invalidReply, notReady, noInventory, noKeyboard, storeFailed

    var errorDescription: String? {
        switch self {
        case .rejected: "The Samsung TV didn’t allow control. Open TV setup to pair it again."
        case .notPaired: "Set up your Samsung TV in Remy Home and choose Allow on the TV."
        case .invalidReply: "The Samsung TV sent a reply that Remy couldn’t use."
        case .notReady: "The Samsung TV didn’t finish connecting."
        case .noInventory: "This Samsung TV didn’t report its apps. Open the app with remote buttons instead."
        case .noKeyboard: "Put the cursor in a text field on the Samsung TV first."
        case .storeFailed: "Remy couldn’t save its Samsung TV pairing securely."
        }
    }
}

struct TizenRemote {
    static let path = "/api/v2/channels/samsung.remote.control"
    static let clientName = "UmVteQ=="

    struct App {
        enum LaunchAction: String {
            case deepLink = "DEEP_LINK"
            case native = "NATIVE_LAUNCH"
        }

        let id: String
        let name: String
        let action: LaunchAction
    }

    private struct Event: Decodable {
        let event: String
        let data: JSONValue?
    }

    private let link: any TVWebSocketLink
    private var allowed = false
    private var keyboard = false

    init(link: any TVWebSocketLink) { self.link = link }

    static func query(token: String?) throws -> String {
        if let token {
            guard validToken(token) else { throw TizenError.invalidReply }
            return "name=\(clientName)&token=\(token)"
        }
        return "name=\(clientName)"
    }

    mutating func authorize(token: String?) async throws -> String {
        allowed = false
        keyboard = false
        let deadline = ContinuousClock.now + (token == nil ? .seconds(75) : .seconds(5))
        while true {
            let message = try await next(until: deadline)
            switch message.event {
            case "ms.channel.connect":
                let nested = message.data?["id"]?.string.flatMap { id in
                    message.data?["clients"]?.array?.first {
                        $0["id"]?.string == id && $0["attributes"]?["name"]?.string == Self.clientName
                    }?["attributes"]?["token"]?.string
                }
                let issued = message.data?["token"]?.string ?? nested
                if let issued, !Self.validToken(issued) || (token != nil && token != issued) {
                    throw TizenError.rejected
                }
                guard let accepted = token ?? issued else { throw TizenError.invalidReply }
                allowed = true
                return accepted
            case "ms.channel.unauthorized":
                if token != nil { throw TizenError.rejected }
            case "ms.channel.timeOut":
                throw TizenError.notReady
            default:
                continue
            }
        }
    }

    func key(_ code: String) async throws {
        try await control(["Cmd": .string("Click"), "DataOfCmd": .string(code),
                           "Option": .string("false"), "TypeOfRemote": .string("SendRemoteKey")])
    }

    mutating func prepareText() async throws {
        let deadline = ContinuousClock.now + .milliseconds(650)
        do {
            while !keyboard { _ = try await next(until: deadline) }
        } catch TVWebSocketError.timedOut {
            throw TizenError.noKeyboard
        }
    }

    func beginText() async throws {
        guard keyboard else { throw TizenError.noKeyboard }
        try await emit("custom.remote.textReceived", to: "broadcast")
    }

    func text(_ text: String) async throws {
        guard keyboard else { throw TizenError.noKeyboard }
        try await control(["Cmd": .string(Data(text.utf8).base64EncodedString()), "DataOfCmd": .string("base64"),
                           "TypeOfRemote": .string("SendInputString")])
    }

    func endText() async throws {
        try await control(["TypeOfRemote": .string("SendInputEnd")])
    }

    mutating func apps() async throws -> [App] {
        try await emit("ed.installedApp.get")
        let deadline = ContinuousClock.now + .seconds(3)
        do {
            while true {
                let response = try await next(until: deadline)
                if response.event == "ms.error" { throw TizenError.noInventory }
                guard response.event == "ed.installedApp.get" else { continue }
                guard let items = response.data?["data"]?.array else { throw TizenError.noInventory }
                return items.compactMap { item in
                    guard let id = item["appId"]?.string, id.wholeMatch(of: #/[A-Za-z0-9._-]{1,100}/#) != nil,
                          let name = item["name"]?.string, !name.isEmpty, name.count <= 100 else { return nil }
                    let action: App.LaunchAction
                    switch item["app_type"]?.integer {
                    case 2: action = .deepLink
                    case 4: action = .native
                    default: return nil
                    }
                    return App(id: id, name: name, action: action)
                }
            }
        } catch TVWebSocketError.timedOut {
            throw TizenError.noInventory
        }
    }

    func launch(_ app: App) async throws {
        try await emit("ed.apps.launch", data: [
            "appId": .string(app.id), "action_type": .string(app.action.rawValue), "metaTag": .string(""),
        ])
    }

    private mutating func next(until time: ContinuousClock.Instant) async throws -> Event {
        try Task.checkCancellation()
        guard ContinuousClock.now < time else { throw TVWebSocketError.timedOut }
        let frame = try await link.receive(until: time)
        guard frame.count <= 1_048_576, let message = try? JSONDecoder().decode(Event.self, from: frame) else {
            throw TizenError.invalidReply
        }
        if allowed && message.event == "ms.channel.unauthorized" {
            allowed = false
            keyboard = false
            throw TizenError.rejected
        }
        if allowed {
            if message.event == "ms.remote.imeStart" { keyboard = true }
            if message.event == "ms.remote.imeEnd" { keyboard = false }
        }
        return message
    }

    private func control(_ params: [String: JSONValue]) async throws {
        try await send(method: "ms.remote.control", params: params)
    }

    private func emit(_ event: String, to target: String = "host", data: [String: JSONValue]? = nil) async throws {
        var params: [String: JSONValue] = ["event": .string(event), "to": .string(target)]
        if let data { params["data"] = .object(data) }
        try await send(method: "ms.channel.emit", params: params)
    }

    private func send(method: String, params: [String: JSONValue]) async throws {
        guard allowed else { throw TizenError.notPaired }
        try Task.checkCancellation()
        let frame = ["method": JSONValue.string(method), "params": .object(params)]
        let bytes = try JSONEncoder().encode(frame)
        try await link.send(String(decoding: bytes, as: UTF8.self))
    }

    static func validToken(_ token: String) -> Bool {
        (1...1_024).contains(token.utf8.count) && token.utf8.allSatisfy {
            (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0) || [45, 46, 95, 126].contains($0)
        }
    }
}
