import CryptoKit
import Foundation

enum SamsungTV {
    private struct Pairing: Codable {
        let host: String
        let pin: Data
        let token: String
    }

    private final class NoRedirects: NSObject, URLSessionTaskDelegate, Sendable {
        func urlSession(_ session: URLSession, task: URLSessionTask,
                        willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
                        completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
            completionHandler(nil)
        }
    }

    private static let account = "tv.samsung.pairing"
    private static let renderer = "urn:schemas-upnp-org:device:MediaRenderer:1"
    @MainActor private static var revision = 0

    @MainActor static func invalidate() { revision &+= 1 }

    static func discover(timeout: Duration, found: @escaping @Sendable (TVFound) -> Void) async -> [TVFound] {
        let search = Task.detached {
            TVSSDP.search(renderer, for: timeout) { TVSSDP.host(fromReply: $0, service: renderer) }
        }
        let hosts = await withTaskCancellationHandler { await search.value } onCancel: { search.cancel() }
        guard !Task.isCancelled else { return [] }
        return await withTaskGroup(of: TVFound?.self) { group in
            for host in hosts.prefix(16) {
                group.addTask {
                    guard let name = await identify(host) else { return nil }
                    let tv = TVFound(name: name, host: host, brand: .samsung)
                    found(tv)
                    return tv
                }
            }
            var tvs: [TVFound] = []
            for await tv in group {
                if let tv { tvs.append(tv) }
            }
            return tvs
        }
    }

    static func identify(_ host: String) async -> String? {
        guard !Task.isCancelled, TV.cleanHost(host) == host, let url = URL(string: "http://\(host):8001/api/v2/") else { return nil }
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 2
        config.timeoutIntervalForResource = 3
        config.httpCookieStorage = nil
        config.urlCredentialStorage = nil
        let client = URLSession(configuration: config, delegate: NoRedirects(), delegateQueue: nil)
        defer { client.invalidateAndCancel() }
        guard let (stream, response) = try? await client.bytes(from: url),
              (response as? HTTPURLResponse)?.statusCode == 200 else { return nil }
        var body = Data()
        do {
            for try await byte in stream {
                guard body.count < 65_536 else { return nil }
                body.append(byte)
            }
            return modelName(body)
        } catch {
            return nil
        }
    }

    static func modelName(_ metadata: Data) -> String? {
        guard let body = try? JSONDecoder().decode(JSONValue.self, from: metadata),
              let device = body["device"], device["OS"]?.string?.lowercased() == "tizen",
              let supports = device["TokenAuthSupport"], supports.bool == true || supports.string?.lowercased() == "true"
        else { return nil }
        let candidate = device["name"]?.string ?? body["name"]?.string ?? device["modelName"]?.string ?? "Samsung TV"
        let name = String(String.UnicodeScalarView(candidate.unicodeScalars.filter {
            !CharacterSet.controlCharacters.contains($0)
        }.prefix(60)))
        return name.isEmpty ? "Samsung TV" : name
    }

    static func pair(_ tv: TVFound, prompted: @escaping @Sendable () -> Void) async throws {
        guard TV.cleanHost(tv.host) == tv.host else { throw TizenError.notPaired }
        let attempt = await revision
        let socket = try open(host: tv.host, record: nil)
        defer { socket.close() }
        try await socket.ready()
        prompted()
        var control = TizenRemote(link: socket)
        let token = try await control.authorize(token: nil)
        guard let pin = socket.peerPin else { throw TizenError.invalidReply }
        let record = Pairing(host: tv.host, pin: pin, token: token)
        let encoded = try JSONEncoder().encode(record).base64EncodedString()
        await TVLink.shared.disconnect()
        try await MainActor.run {
            try Task.checkCancellation()
            guard revision == attempt else { throw TizenError.notPaired }
            let defaults = UserDefaults.standard
            try TVPairingSlot.replace(defaults) {
                guard Keychain.write(account, encoded) else { throw TizenError.storeFailed }
                defaults.set(tv.host, forKey: "tv.host")
                defaults.set(tv.name, forKey: "tv.name")
                defaults.set(TVFound.Brand.samsung.rawValue, forKey: "tv.brand")
                defaults.removeObject(forKey: "tv.service")
                defaults.removeObject(forKey: "tv.mac")
                invalidate()
            }
        }
    }

    static func forget() { Keychain.delete(account) }

    private static func open(host: String, record: Pairing?) throws -> TVWebSocket {
        let query = try TizenRemote.query(token: record?.token)
        return try TVWebSocket(host: host, port: 8002, path: TizenRemote.path, query: query,
                               trust: record.map { .pinned($0.pin) } ?? .pairing)
    }

    @MainActor
    static func run(_ tool: String, _ args: [String: JSONValue], runIsActive: @escaping @MainActor @Sendable () -> Bool,
                    confirm: (String, String) -> NodeResult?) async -> NodeResult {
        let settings = TVSettings(.standard)
        guard settings.enabled else { return .failed("TV control is off on this Mac.") }
        guard settings.brand == TVFound.Brand.samsung.rawValue, let host = settings.host, TV.cleanHost(host) == host,
              let encoded = Keychain.read(account), let data = Data(base64Encoded: encoded),
              let record = try? JSONDecoder().decode(Pairing.self, from: data), record.host == host
        else { return .failed(TizenError.notPaired.localizedDescription) }
        if tool == "tv_setup", let requested = args["host"]?.string, !requested.isEmpty, TV.cleanHost(requested) != host {
            return .failed(TizenError.notPaired.localizedDescription)
        }
        if tool == "tv_look" { return .failed("Samsung TV remote control doesn’t share the screen.") }
        if tool == "tv_power", args["action"]?.string == "on" {
            return .failed("Wake the Samsung TV with its remote; Remy doesn’t know whether its network is listening in standby.")
        }
        let attempt = revision
        let active: @MainActor @Sendable () throws -> Void = {
            try Task.checkCancellation()
            guard runIsActive() else { throw CancellationError() }
            let now = TVSettings(.standard)
            guard now.enabled, now.brand == settings.brand, now.host == host, revision == attempt else { throw TizenError.notPaired }
        }
        do {
            try active()
            let socket = try open(host: host, record: record)
            defer { socket.close() }
            var tv = TizenRemote(link: socket)
            _ = try await tv.authorize(token: record.token)
            try active()
            return try await command(tool, args, tv: &tv, active: active) { question, effect in
                confirm(question, "samsung_tv|\(host)|\(record.pin.base64EncodedString())|\(effect)")
            }
        } catch is CancellationError {
            return .failed("The run stopped.")
        } catch let error as TizenError {
            return .failed(error.localizedDescription)
        } catch let error as TVWebSocketError {
            return .failed(error.localizedDescription)
        } catch {
            return .failed(TVWebSocketError.disconnected.localizedDescription)
        }
    }

    @MainActor
    static func command(_ tool: String, _ args: [String: JSONValue], tv: inout TizenRemote,
                        active: @MainActor () throws -> Void, confirm: (String, String) -> NodeResult?) async throws -> NodeResult {
        switch tool {
        case "tv_setup": return NodeResult(text: "Connected to your paired Samsung TV.")
        case "tv_status":
            return NodeResult(text: "The Samsung TV’s remote is connected. It didn’t report what’s on screen or whether it’s in standby.")
        case "tv_open":
            let name = args["app"]?.string ?? ""
            let wanted = TV.squash(name)
            if ["home", "homescreen", "thehomescreen"].contains(wanted) {
                try active()
                try await tv.key("KEY_HOME")
                return NodeResult(text: "Sent Home to the Samsung TV.")
            }
            guard !wanted.isEmpty else { return .failed("Say which app to open on the Samsung TV.") }
            try active()
            let apps = try await tv.apps()
            try active()
            let matches = apps.filter { TV.squash($0.name) == wanted }
            guard let app = matches.first else {
                return .failed("I couldn’t find that app in the Samsung TV’s list.")
            }
            guard matches.dropFirst().allSatisfy({ $0.id == app.id && $0.action == app.action }) else {
                return .failed("The Samsung TV listed more than one app with that name. Open it with the remote buttons instead.")
            }
            if ["apps", "store", "appstore", "samsungapps"].contains(wanted),
               let ask = confirm("Open the Samsung app store? It can install or buy apps.", "open|\(app.id)") { return ask }
            try await tv.launch(app)
            let note = args["query"]?.string?.isEmpty == false || args["url"]?.string?.isEmpty == false
                ? " This remote can’t open that link or search." : ""
            return NodeResult(text: "Sent the request to open \(name). I can’t confirm it opened." + note)
        case "tv_key":
            let names = (args["keys"]?.array?.compactMap(\.string) ?? [args["key"]?.string].compactMap { $0 })
                .map { $0.lowercased().replacingOccurrences(of: " ", with: "_").replacingOccurrences(of: "-", with: "_") }
            let times = min(max(args["times"]?.integer ?? 1, 1), 20)
            let buttons = names.compactMap { keys[$0] }
            guard !buttons.isEmpty, buttons.count == names.count, buttons.count <= 20 / times, args["long"]?.bool != true
            else { return .failed("Send up to 20 supported short Samsung remote presses at once.") }
            if buttons.contains("KEY_ENTER") {
                guard buttons.count == 1, times == 1 else { return .failed("Press Select once, on its own.") }
                if let ask = confirm("The Samsung TV doesn’t show me what Select will choose. Press it?", "key|enter") { return ask }
            }
            for button in buttons {
                for _ in 0..<times {
                    try active()
                    try await tv.key(button)
                }
            }
            return NodeResult(text: "Sent \(names.joined(separator: ", ")) to the Samsung TV.")
        case "tv_type":
            let text = args["text"]?.string ?? ""
            guard !text.isEmpty, text.utf16.count <= 200, !text.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains)
            else { return .failed("Say up to 200 characters to type.") }
            try active()
            try await tv.prepareText()
            let submit = args["submit"]?.bool == true
            try active()
            if submit, let ask = confirm("The Samsung TV doesn’t show me what submitting will do. Type the text and submit it?",
                                        "submit|\(SHA256.hash(data: Data(text.utf8)))") { return ask }
            try await tv.beginText()
            try active()
            try await tv.text(text)
            if submit {
                try active()
                try await tv.endText()
            }
            return NodeResult(text: submit ? "Sent the text and asked the Samsung TV to submit it. I can’t confirm it submitted." : "Sent the text to the Samsung TV.")
        case "tv_volume":
            guard let action = args["action"]?.string, action == "up" || action == "down" else {
                return .failed("Use volume up or down. This Samsung remote doesn’t report volume or mute state.")
            }
            for _ in 0..<min(max(args["steps"]?.integer ?? 3, 1), 20) {
                try active()
                try await tv.key(action == "up" ? "KEY_VOLUP" : "KEY_VOLDOWN")
            }
            return NodeResult(text: "Sent volume \(action) to the Samsung TV.")
        case "tv_power":
            guard args["action"]?.string == "off" else { return .failed("This Samsung remote can only request power off.") }
            try active()
            try await tv.key("KEY_POWEROFF")
            return NodeResult(text: "Sent power off to the Samsung TV. I can’t confirm it turned off.")
        default: return .failed("This Mac has no tool called \(tool).")
        }
    }

    private static let keys = [
        "home": "KEY_HOME", "back": "KEY_RETURN", "up": "KEY_UP", "down": "KEY_DOWN", "left": "KEY_LEFT", "right": "KEY_RIGHT",
        "select": "KEY_ENTER", "ok": "KEY_ENTER", "enter": "KEY_ENTER", "center": "KEY_ENTER", "menu": "KEY_MENU",
        "volume_up": "KEY_VOLUP", "volume_down": "KEY_VOLDOWN", "mute": "KEY_MUTE",
        "play_pause": "KEY_PLAYPAUSE", "play": "KEY_PLAY", "pause": "KEY_PAUSE", "stop": "KEY_STOP",
        "rewind": "KEY_REWIND", "fast_forward": "KEY_FF",
    ]
}
