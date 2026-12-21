import CryptoKit
import Foundation

struct LGWebOSPairing: Codable, Sendable {
    let host: String
    let pin: Data
    let key: String
}

enum LGWebOS {
    private static let account = "tv.lg.pairing"
    @MainActor private static var revision = 0

    @MainActor static func invalidate() { revision &+= 1 }

    static let service = "urn:lge-com:service:webos-second-screen:1"

    static func discover(timeout: Duration, found: @escaping @Sendable (TVFound) -> Void) async -> [TVFound] {
        let search = Task.detached {
            TVSSDP.search(service, for: timeout) { TVSSDP.host(fromReply: $0, service: service) }
        }
        return await withTaskCancellationHandler {
            let addresses = await search.value
            guard !Task.isCancelled else { return [] }
            return addresses.map { address in
                let tv = TVFound(name: "LG TV", host: address, brand: .lg)
                found(tv)
                return tv
            }
        } onCancel: { search.cancel() }
    }

    static func answers(_ host: String) async -> Bool {
        guard TV.cleanHost(host) == host,
              let socket = try? TVWebSocket(host: host, port: 3001, trust: .pairing, openTimeout: .seconds(1)) else { return false }
        defer { socket.close() }
        return (try? await LGWebOSProtocol(link: socket).identify(timeout: .seconds(1))) != nil
    }

    static func pair(_ tv: TVFound, prompted: @escaping @Sendable () -> Void) async throws {
        guard TV.cleanHost(tv.host) == tv.host else { throw LGWebOSError.notPaired }
        let attempt = await revision
        let socket = try TVWebSocket(host: tv.host, port: 3001, trust: .pairing)
        defer { socket.close() }
        let key = try await LGWebOSProtocol(link: socket).register(key: nil, prompted: prompted)
        guard let pin = socket.peerPin else { throw LGWebOSError.invalidReply }
        let record = LGWebOSPairing(host: tv.host, pin: pin, key: key)
        let encoded = try JSONEncoder().encode(record).base64EncodedString()
        await TVLink.shared.disconnect()
        try await MainActor.run {
            try Task.checkCancellation()
            guard revision == attempt else { throw LGWebOSError.notPaired }
            let defaults = UserDefaults.standard
            try TVPairingSlot.replace(defaults) {
                guard Keychain.write(account, encoded) else { throw LGWebOSError.storeFailed }
                defaults.set(tv.host, forKey: "tv.host")
                defaults.set(tv.name, forKey: "tv.name")
                defaults.set(TVFound.Brand.lg.rawValue, forKey: "tv.brand")
                defaults.removeObject(forKey: "tv.service")
                defaults.removeObject(forKey: "tv.mac")
                invalidate()
            }
        }
    }

    static func forget() { Keychain.delete(account) }

    @MainActor
    static func run(_ tool: String, _ args: [String: JSONValue], runIsActive: @escaping @MainActor @Sendable () -> Bool,
                    confirm: (String, String) -> NodeResult?) async -> NodeResult {
        let settings = TVSettings(.standard)
        guard settings.enabled else { return .failed("TV control is off on this Mac.") }
        guard settings.brand == TVFound.Brand.lg.rawValue, let host = settings.host, TV.cleanHost(host) == host,
              let encoded = Keychain.read(account), let data = Data(base64Encoded: encoded),
              let record = try? JSONDecoder().decode(LGWebOSPairing.self, from: data), record.host == host
        else { return .failed(LGWebOSError.notPaired.localizedDescription) }
        if tool == "tv_setup", let requested = args["host"]?.string, !requested.isEmpty, TV.cleanHost(requested) != host {
            return .failed(LGWebOSError.notPaired.localizedDescription)
        }
        if tool == "tv_look" { return .failed("LG webOS remote control doesn’t share the screen. Ask for status instead.") }
        if tool == "tv_power", args["action"]?.string == "on" {
            return .failed("Wake this LG TV with its remote; Remy hasn’t set up network wake.")
        }
        let attempt = revision
        let active: @MainActor @Sendable () throws -> Void = {
            try Task.checkCancellation()
            guard runIsActive() else { throw CancellationError() }
            let current = TVSettings(.standard)
            guard current.enabled else { throw LGWebOSError.notPaired }
            guard current.brand == settings.brand, current.host == host, revision == attempt else { throw LGWebOSError.notPaired }
        }
        do {
            try active()
            let socket = try TVWebSocket(host: host, port: 3001, trust: .pinned(record.pin))
            defer { socket.close() }
            var tv = LGWebOSProtocol(link: socket)
            _ = try await tv.register(key: record.key)
            try active()
            return try await command(tool, args, tv: &tv, active: active, confirm: { question, action in
                confirm(question, "lg_tv|\(host)|\(record.pin.base64EncodedString())|\(action)")
            }, pointer: { path, buttons in
                guard let resource = pointerResource(path, host: host) else { throw LGWebOSError.invalidReply }
                let pointer = try TVWebSocket(host: host, port: 3001, path: resource, trust: .pinned(record.pin))
                defer { pointer.close() }
                try await pointer.ready()
                for button in buttons {
                    try active()
                    try await pointer.send("type:button\nname:\(button)\n\n")
                }
            })
        } catch is CancellationError {
            return .failed("The run stopped.")
        } catch let error as LGWebOSError {
            return .failed(error.localizedDescription)
        } catch let error as TVWebSocketError {
            return .failed(error.localizedDescription)
        } catch {
            return .failed(LGWebOSError.disconnected.localizedDescription)
        }
    }

    static func pointerResource(_ path: String, host: String) -> String? {
        guard path.utf8.count <= 1_024, let url = URLComponents(string: path), url.scheme == "wss",
              url.host?.caseInsensitiveCompare(host) == .orderedSame, url.port == 3001, url.user == nil, url.password == nil,
              url.query == nil, url.fragment == nil, url.percentEncodedPath.hasPrefix("/resources/") else { return nil }
        return url.percentEncodedPath
    }

    @MainActor
    static func command(_ tool: String, _ args: [String: JSONValue], tv: inout LGWebOSProtocol,
                        active: @MainActor () throws -> Void, confirm: (String, String) -> NodeResult?,
                        pointer: (String, [String]) async throws -> Void) async throws -> NodeResult {
        switch tool {
        case "tv_setup": return NodeResult(text: "Remy connected to your paired LG TV.")
        case "tv_status":
            let power: [String: JSONValue]?
            do {
                power = try await tv.request("com.webos.service.tvpower/power/getPowerState")
            } catch LGWebOSError.rejected {
                power = nil
            }
            try active()
            if ["Suspend", "Active Standby", "Screen Off"].contains(power?["state"]?.string ?? "") {
                return NodeResult(text: "The LG TV is in standby or its screen is off.")
            }
            let foreground = try await tv.request("com.webos.applicationManager/getForegroundAppInfo")
            try active()
            let app = foreground["appId"]?.string ?? ""
            let title = appNames.first(where: { $0.value.contains(app) })?.key
            return NodeResult(text: title.map { "The LG TV is on, in \($0)." } ?? "The LG TV is on.")
        case "tv_open":
            let name = args["app"]?.string ?? ""
            let alias = TV.squash(name)
            if ["home", "homescreen", "thehomescreen"].contains(alias) {
                return try await sendKeys(["HOME"], tv: &tv, active: active, pointer: pointer)
            }
            let installed = try await tv.request("com.webos.applicationManager/listApps")["apps"]?.array ?? []
            let known = appNames.first(where: { TV.squash($0.key) == alias })?.value ?? []
            guard !alias.isEmpty, let app = installed.first(where: {
                known.contains($0["id"]?.string ?? "") || TV.squash($0["title"]?.string ?? "") == alias
            }), let id = app["id"]?.string, id.wholeMatch(of: #/[A-Za-z0-9._-]{1,200}/#) != nil else {
                return .failed("I couldn’t find that app on the LG TV.")
            }
            try active()
            if ["com.webos.app.discovery", "com.webos.app.lgstore"].contains(id),
               let ask = confirm("Open the LG app store? It can install or buy apps.", "open|\(id)") { return ask }
            _ = try await tv.request("system.launcher/launch", payload: ["id": .string(id)])
            let note = args["query"]?.string?.isEmpty == false || args["url"]?.string?.isEmpty == false
                ? " LG remote control can open the app, but not that link or search." : ""
            return NodeResult(text: "Asked the LG TV to open \(name)." + note)
        case "tv_key":
            let names = (args["keys"]?.array?.compactMap(\.string) ?? [args["key"]?.string].compactMap { $0 })
                .map { $0.lowercased().replacingOccurrences(of: " ", with: "_").replacingOccurrences(of: "-", with: "_") }
            let times = min(max(args["times"]?.integer ?? 1, 1), 20)
            guard !names.isEmpty, names.count <= 20 / times, args["long"]?.bool != true else {
                return .failed("Send up to 20 short LG remote presses at once.")
            }
            if names.contains("play_pause") {
                return .failed("LG webOS doesn’t have a play/pause toggle. Use Play or Pause.")
            }
            if names.count == 1, times == 1, ["play", "pause", "stop", "rewind", "fast_forward"].contains(names[0]) {
                let action = names[0] == "fast_forward" ? "fastForward" : names[0]
                try active()
                _ = try await tv.request("media.controls/\(action)")
                return NodeResult(text: "Sent \(names[0]) to the LG TV.")
            }
            let buttons = names.compactMap { keys[$0] }
            guard buttons.count == names.count else { return .failed("The LG TV remote doesn’t offer that button.") }
            if buttons.contains("ENTER") {
                guard buttons.count == 1, times == 1 else { return .failed("Press Select once, on its own.") }
                if let ask = confirm("LG webOS doesn’t show me what Select will choose. Press it?", "key|enter") { return ask }
            }
            return try await sendKeys(buttons.flatMap { Array(repeating: $0, count: times) }, tv: &tv, active: active, pointer: pointer)
        case "tv_type":
            let text = args["text"]?.string ?? ""
            guard !text.isEmpty, text.utf16.count <= 200, !text.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains)
            else { return .failed("Say up to 200 characters to type.") }
            let submit = args["submit"]?.bool == true
            if submit, let ask = confirm("LG webOS doesn’t show what Enter will choose. Type the text and press Enter?",
                                         "submit|\(SHA256.hash(data: Data(text.utf8)))") { return ask }
            try active()
            _ = try await tv.request("com.webos.service.ime/insertText", payload: ["text": .string(text), "replace": .bool(false)])
            if submit {
                try active()
                _ = try await tv.request("com.webos.service.ime/sendEnterKey")
            }
            return NodeResult(text: submit ? "Sent the text and Enter to the LG TV." : "Sent the text to the LG TV.")
        case "tv_volume":
            let action = args["action"]?.string ?? ""
            switch action {
            case "up", "down":
                for _ in 0..<min(max(args["steps"]?.integer ?? 3, 1), 30) {
                    try active()
                    _ = try await tv.request(action == "up" ? "audio/volumeUp" : "audio/volumeDown")
                }
            case "mute", "unmute":
                try active()
                _ = try await tv.request("audio/setMute", payload: ["mute": .bool(action == "mute")])
            case "set":
                guard let level = args["level"]?.integer, (0...100).contains(level) else { return .failed("Set a level from 0 to 100.") }
                try active()
                _ = try await tv.request("audio/setVolume", payload: ["volume": .number(Double(level))])
            default: return .failed("Volume takes up, down, mute, unmute or set.")
            }
            return NodeResult(text: "Sent the volume command to the LG TV.")
        case "tv_power":
            switch args["action"]?.string {
            case "off":
                try active()
                _ = try await tv.request("system/turnOff")
                return NodeResult(text: "Asked the LG TV to turn off.")
            default:
                return .failed("LG webOS can turn the TV off.")
            }
        default: return .failed("This Mac has no tool called \(tool).")
        }
    }

    @MainActor
    private static func sendKeys(_ buttons: [String], tv: inout LGWebOSProtocol, active: @MainActor () throws -> Void,
                                 pointer: (String, [String]) async throws -> Void) async throws -> NodeResult {
        try active()
        let reply = try await tv.request("com.webos.service.networkinput/getPointerInputSocket")
        guard let path = reply["socketPath"]?.string else { throw LGWebOSError.invalidReply }
        try await pointer(path, buttons)
        return NodeResult(text: "Sent the buttons to the LG TV.")
    }

    private static let keys = [
        "home": "HOME", "back": "BACK", "up": "UP", "down": "DOWN", "left": "LEFT", "right": "RIGHT",
        "select": "ENTER", "ok": "ENTER", "enter": "ENTER", "center": "ENTER", "menu": "MENU",
        "volume_up": "VOLUMEUP", "volume_down": "VOLUMEDOWN", "mute": "MUTE",
    ]

    private static let appNames: [String: Set<String>] = [
        "Netflix": ["netflix"], "YouTube": ["youtube.leanback.v4"], "Prime Video": ["amazon"],
        "Disney+": ["com.disney.disneyplus-prod"], "Hulu": ["hulu"], "Apple TV": ["com.apple.appletv"],
    ]
}
