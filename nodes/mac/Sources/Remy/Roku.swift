import Darwin
import Foundation

/// A Roku's External Control Protocol: plain HTTP on port 8060 with no pairing, on any Roku player or Roku TV on his
/// Wi-Fi. Live it's URLSession (RokuHTTP); tests fake it.
protocol RokuLink: Sendable {
    /// GETs `path` on the Roku at `host`, or POSTs it when `post`, and returns the HTTP status and body.
    func request(_ host: String, _ path: String, post: Bool) async throws -> (status: Int, body: Data)
}

struct RokuHTTP: RokuLink {
    func request(_ host: String, _ path: String, post: Bool) async throws -> (status: Int, body: Data) {
        guard let url = URL(string: "http://\(host):8060/\(path)") else { throw TVError.lost }
        var request = URLRequest(url: url, timeoutInterval: 4)
        request.httpMethod = post ? "POST" : "GET"
        do {
            let (body, response) = try await URLSession.shared.data(for: request)
            return ((response as? HTTPURLResponse)?.statusCode ?? 0, body)
        } catch let error as URLError where [.cannotConnectToHost, .timedOut, .cannotFindHost, .networkConnectionLost, .notConnectedToInternet].contains(error.code) {
            throw TVError.off(host)
        } catch {
            throw TVError.lost
        }
    }
}

/// The elements of one ECP reply: each one's name, attributes and text.
struct RokuXML: Sendable {
    struct Element: Equatable, Sendable {
        var name: String
        var attributes: [String: String]
        var text: String
    }

    let elements: [Element]

    init(_ data: Data) {
        let reader = Reader()
        let parser = XMLParser(data: data)
        parser.delegate = reader
        parser.parse()
        elements = reader.done
    }

    func text(_ name: String) -> String? { elements.first { $0.name == name }.flatMap { $0.text.isEmpty ? nil : $0.text } }

    func all(_ name: String) -> [Element] { elements.filter { $0.name == name } }

    private final class Reader: NSObject, XMLParserDelegate {
        var open: [Element] = []
        var done: [Element] = []

        func parser(_ parser: XMLParser, didStartElement name: String, namespaceURI: String?, qualifiedName: String?,
                    attributes: [String: String] = [:]) {
            open.append(Element(name: name, attributes: attributes, text: ""))
        }

        func parser(_ parser: XMLParser, foundCharacters string: String) {
            if !open.isEmpty { open[open.count - 1].text += string }
        }

        func parser(_ parser: XMLParser, didEndElement name: String, namespaceURI: String?, qualifiedName: String?) {
            guard var element = open.popLast() else { return }
            element.text = element.text.trimmingCharacters(in: .whitespacesAndNewlines)
            done.append(element)
        }
    }
}

/// What a Roku says about itself in query/device-info.
struct RokuDevice: Equatable, Sendable {
    var name: String
    /// A Roku TV, which can turn its own screen off; a player can't.
    var isTV: Bool
    var on: Bool
    var mac: String?
    /// Control by mobile apps is set to Limited, so keys and launches are refused.
    var limited: Bool

    init?(_ data: Data) {
        let xml = RokuXML(data)
        guard xml.elements.contains(where: { $0.name == "device-info" }) else { return nil }
        name = xml.text("user-device-name") ?? xml.text("friendly-device-name") ?? xml.text("friendly-model-name") ?? "Roku"
        isTV = xml.text("is-tv") == "true"
        on = (xml.text("power-mode") ?? "PowerOn") == "PowerOn"
        mac = xml.text("network-type") == "ethernet" ? xml.text("ethernet-mac") : xml.text("wifi-mac") ?? xml.text("ethernet-mac")
        limited = xml.text("ecp-setting-mode") == "limited"
    }
}

/// One Roku at its address.
struct RokuTV: Sendable {
    struct App: Equatable, Sendable {
        let id: String
        let name: String
    }

    let host: String
    let link: RokuLink

    func get(_ path: String) async throws -> RokuXML {
        let (status, body) = try await link.request(host, path, post: false)
        try check(status)
        return RokuXML(body)
    }

    func post(_ path: String) async throws {
        let (status, _) = try await link.request(host, path, post: true)
        try check(status)
    }

    private func check(_ status: Int) throws {
        if status == 403 { throw TVError.rokuLimited }
        guard (200..<300).contains(status) else { throw TVError.lost }
    }

    func device() async throws -> RokuDevice {
        let (status, body) = try await link.request(host, "query/device-info", post: false)
        try check(status)
        guard let device = RokuDevice(body) else { throw TVError.notTheTV(host) }
        return device
    }

    /// The channel in front, or nil on the Home screen, and whether the screensaver is up.
    func active() async throws -> (app: App?, screensaver: Bool) {
        let xml = try await get("query/active-app")
        let app = xml.all("app").first.flatMap { element in element.attributes["id"].map { App(id: $0, name: element.text) } }
        return (app, !xml.all("screensaver").isEmpty)
    }

    func apps() async throws -> [App] {
        try await get("query/apps").all("app").compactMap { element in element.attributes["id"].map { App(id: $0, name: element.text) } }
    }

    /// The media player's state: play, pause, buffer, close, stop or none.
    func player() async throws -> String? {
        try await get("query/media-player").all("player").first?.attributes["state"]
    }

    func press(_ key: String) async throws { try await post("keypress/" + key) }
}

/// A Roku player or Roku TV over ECP: channels by name, remote keys, typing, volume steps and power. Viewing control
/// just runs. A Roku can't show its screen, so a select asks first everywhere except the channels that sell nothing
/// on the TV (the owner's call for Fire TV, 2026-11-27), and always in the Channel Store. It never adds or removes a
/// channel itself.
@MainActor
enum Roku {
    /// Remote buttons by name, as ECP keys.
    static let keys: [String: String] = [
        "home": "Home", "back": "Back", "up": "Up", "down": "Down", "left": "Left", "right": "Right", "select": "Select",
        "ok": "Select", "center": "Select", "enter": "Enter", "menu": "Info", "search": "Search", "play_pause": "Play",
        "play": "Play", "pause": "Play", "next": "Fwd", "previous": "Rev", "rewind": "Rev", "fast_forward": "Fwd",
        "replay": "InstantReplay", "volume_up": "VolumeUp", "volume_down": "VolumeDown", "mute": "VolumeMute",
        "sleep": "PowerOff", "wake": "PowerOn",
    ]
    /// The Roku Channel Store, where one select adds a channel or buys one.
    static let store = "11"
    /// Netflix and YouTube, which sell nothing on the TV, so a select there runs without asking.
    static let unreadable: Set<String> = ["12", "837"]

    static func run(_ tool: String, _ args: [String: JSONValue], link: RokuLink, settings: TVSettings,
                    defaults: UserDefaults = .standard, confirm: (String) -> NodeResult?) async -> NodeResult {
        guard settings.enabled else { return .failed("TV control is off on this Mac.") }
        do {
            if tool == "tv_setup" { return try await setup(args, link: link, settings: settings, defaults: defaults, confirm: confirm) }
            guard let host = settings.host else { return .failed("No TV is set up on this Mac yet. Set it up in Remy's Home, under Your devices.") }
            let roku = RokuTV(host: host, link: link)
            switch tool {
            case "tv_status": return NodeResult(text: try await status(roku))
            case "tv_open": return try await open(args, roku: roku, confirm: confirm)
            case "tv_key": return try await press(args, roku: roku, confirm: confirm)
            case "tv_type": return try await type(args, roku: roku, confirm: confirm)
            case "tv_volume": return try await volume(args, roku: roku)
            case "tv_power": return try await power(args["action"]?.string ?? "", roku: roku, mac: settings.mac)
            case "tv_look": return .failed("A Roku doesn't share its screen, so I can't look at it. Status says which channel is open and whether it's playing.")
            default: return .failed("This Mac has no tool called \(tool).")
            }
        } catch let error as TVError {
            return .failed(error.errorDescription ?? "The TV didn't answer.")
        } catch {
            return .failed(TVError.lost.localizedDescription)
        }
    }

    /// Checks the Roku at `tv`'s address answers and lets Remy control it, then remembers it as his TV. Returns its name.
    nonisolated static func pair(_ tv: TVFound, link: RokuLink = RokuHTTP(), defaults: UserDefaults = .standard) async throws -> String {
        let device = try await RokuTV(host: tv.host, link: link).device()
        if device.limited { throw TVError.rokuLimited }
        let name = tv.name == tv.host ? device.name : tv.name
        try TVPairingSlot.replace(defaults) {
            try Task.checkCancellation()
            defaults.set(tv.host, forKey: "tv.host")
            defaults.set(TVFound.Brand.roku.rawValue, forKey: "tv.brand")
            defaults.set(name, forKey: "tv.name")
            defaults.removeObject(forKey: "tv.service")
            defaults.set(device.mac, forKey: "tv.mac")
        }
        return name
    }

    /// Whether a Roku answers at `host`, a Limited one included.
    nonisolated static func answers(_ host: String, link: RokuLink = RokuHTTP()) async -> Bool {
        do {
            _ = try await RokuTV(host: host, link: link).device()
            return true
        } catch TVError.rokuLimited {
            return true
        } catch {
            return false
        }
    }

    /// Whether a TV tool goes to a Roku: setup with an address goes to whatever answers there, every other call to the
    /// saved TV's kind.
    nonisolated static func meant(_ tool: String, _ args: [String: JSONValue], settings: TVSettings,
                                  link: RokuLink = RokuHTTP()) async -> Bool {
        guard tool == "tv_setup", settings.enabled, let host = args["host"]?.string.flatMap(TV.cleanHost) else {
            return settings.brand == TVFound.Brand.roku.rawValue
        }
        return await answers(host, link: link)
    }

    static func setup(_ args: [String: JSONValue], link: RokuLink, settings: TVSettings, defaults: UserDefaults,
                      confirm: (String) -> NodeResult?) async throws -> NodeResult {
        let said = args["host"]?.string.flatMap { $0.trimmingCharacters(in: .whitespaces).isEmpty ? nil : $0 }
        let typed = said.flatMap(TV.cleanHost)
        if said != nil, typed == nil { return .failed("The TV has to be on this Wi-Fi: give its address, like 192.168.1.20.") }
        guard let host = typed ?? settings.host else { return .failed("No TV is set up on this Mac yet. Set it up in Remy's Home, under Your devices.") }
        if let typed, let saved = settings.host, typed != saved, let ask = confirm("Switch the TV from \(saved) to \(typed)?") { return ask }
        let name = try await pair(TVFound(name: host, host: host, brand: .roku), link: link, defaults: defaults)
        return NodeResult(text: "Connected to \(name). Remy will find it again from now on.")
    }

    static func place(_ app: RokuTV.App?) -> String { app.map { "in \($0.name)" } ?? "on the Home screen" }

    static func status(_ roku: RokuTV) async throws -> String {
        guard try await roku.device().on else { return "The TV is off (in standby)." }
        let (app, screensaver) = try await roku.active()
        if screensaver { return "The TV is on, showing its screensaver." }
        guard let app else { return "The TV is on, on the Roku Home screen." }
        let state = try? await roku.player()
        let playing = ["play": ", playing", "pause": ", paused", "buffer": ", loading"][state ?? ""] ?? ""
        return "The TV is on, in \(app.name)\(playing)."
    }

    /// The installed channel he means: one of the known apps by its name or another name for it, else the shortest
    /// channel whose name contains what he said.
    static func match(_ name: String, _ apps: [RokuTV.App]) -> RokuTV.App? {
        let plain = TV.squash(name)
        guard !plain.isEmpty else { return nil }
        let known = TV.apps.first { ([$0.name] + $0.aliases).contains { TV.squash($0) == plain } }
        let wanted = Set(([name] + (known.map { [$0.name] + $0.aliases } ?? [])).map(TV.squash))
        if let exact = apps.first(where: { wanted.contains(TV.squash($0.name)) }) { return exact }
        guard plain.count >= 3 else { return nil }
        return apps.filter { TV.squash($0.name).contains(plain) }.min { $0.name.count < $1.name.count }
    }

    /// The launch parameters for a link the channel can open itself: a YouTube video or a Netflix title.
    static func content(_ link: String, app: String) -> String? {
        switch app {
        case "837":
            guard let id = link.firstMatch(of: #/(?:youtube\.com/watch\?(?:.*&)?v=|youtu\.be/)([A-Za-z0-9_\-]{6,20})/#)?.1 else { return nil }
            return "contentId=\(id)"
        case "12":
            guard let id = link.firstMatch(of: #/netflix\.com/(?:[a-z\-]+/)?(?:title|watch)/(\d+)/#)?.1 else { return nil }
            return "contentId=\(id)&mediaType=movie"
        default: return nil
        }
    }

    static func open(_ args: [String: JSONValue], roku: RokuTV, confirm: (String) -> NodeResult?) async throws -> NodeResult {
        let name = args["app"]?.string?.trimmingCharacters(in: .whitespaces) ?? ""
        if ["home", "home screen", "the home screen"].contains(name.lowercased()) {
            try await roku.press("Home")
            return NodeResult(text: "The TV is on the Home screen.")
        }
        let apps = try await roku.apps()
        guard let app = match(name, apps) else {
            return .failed("\(name.isEmpty ? "That app" : name) isn't on the TV. It has \(apps.map(\.name).joined(separator: ", ")).")
        }
        if app.id == store, let ask = confirm("Open the Channel Store on the TV? One select there can add a channel or buy one.") { return ask }
        let query = args["query"]?.string?.trimmingCharacters(in: .whitespaces) ?? ""
        let url = args["url"]?.string?.trimmingCharacters(in: .whitespaces) ?? ""
        let content = url.isEmpty ? nil : content(url, app: app.id)
        var note = ""
        if !url.isEmpty, content == nil { note = " A Roku can't open that link, so I opened the app." }
        else if url.isEmpty, !query.isEmpty { note = " \(app.name) has no search link on a Roku, so look up the title in it with keys and typing." }
        try await roku.post("launch/\(app.id)" + (content.map { "?" + $0 } ?? ""))
        for _ in 0..<12 {
            if try await roku.active().app?.id == app.id {
                return NodeResult(text: (content == nil ? "\(app.name) is open on the TV." : "\(app.name) is opening that on the TV.") + note)
            }
            try await Task.sleep(for: .milliseconds(500))
        }
        return .failed("I asked the TV to open \(app.name), but it's still \(place(try await roku.active().app)).")
    }

    static func press(_ args: [String: JSONValue], roku: RokuTV, confirm: (String) -> NodeResult?) async throws -> NodeResult {
        let names = (args["keys"]?.array?.compactMap(\.string) ?? [args["key"]?.string].compactMap { $0 })
            .map { $0.lowercased().replacingOccurrences(of: " ", with: "_").replacingOccurrences(of: "-", with: "_") }
        guard !names.isEmpty else { return .failed("Say which button: \(keys.keys.sorted().joined(separator: ", ")).") }
        var buttons: [String] = []
        for name in names {
            guard let key = keys[name] else {
                return .failed("The Roku remote has no \(name) button. It has \(keys.keys.sorted().joined(separator: ", ")).")
            }
            buttons.append(key)
        }
        let times = min(max(args["times"]?.integer ?? 1, 1), 20)
        if names.count == 1, times == 1, let want = ["play": "play", "pause": "pause"][names[0]], (try? await roku.player()) == want {
            return NodeResult(text: "The TV is already \(want == "play" ? "playing" : "paused"), so I didn't press \(want).")
        }
        if names.contains(where: TV.presses.contains) {
            guard names.count == 1, times == 1 else {
                return .failed("Press select on its own, once, after the arrows have moved the focus, so I can check what it chooses.")
            }
            if let question = try await pressCheck(roku), let ask = confirm(question) { return ask }
        }
        if args["long"]?.bool == true, buttons.count == 1, times == 1, let button = buttons.first {
            try await roku.post("keydown/" + button)
            try await Task.sleep(for: .seconds(1))
            try await roku.post("keyup/" + button)
        } else {
            for button in buttons {
                for _ in 0..<times { try await roku.press(button) }
            }
        }
        try await Task.sleep(for: .milliseconds(300))
        let said = names.map { $0.replacingOccurrences(of: "_", with: " ") }.joined(separator: ", ")
        return NodeResult(text: "Pressed \(said)\(times > 1 ? " \(times) times" : "") on the TV. It's \(place(try await roku.active().app)).")
    }

    /// The question to ask before a select, or nil in the channels that sell nothing on the TV.
    static func pressCheck(_ roku: RokuTV) async throws -> String? {
        let app = try await roku.active().app
        if app?.id == store { return "Choose this in the Channel Store? One select there can add a channel or buy one." }
        if let id = app?.id, unreadable.contains(id) { return nil }
        return "A Roku doesn't show me its screen, so I can't check what this select chooses \(place(app)). Press it?"
    }

    static func type(_ args: [String: JSONValue], roku: RokuTV, confirm: (String) -> NodeResult?) async throws -> NodeResult {
        let text = args["text"]?.string ?? ""
        let submit = args["submit"]?.bool == true
        guard !text.isEmpty, text.count <= 200, text.unicodeScalars.allSatisfy({ $0.isASCII && $0.value >= 32 && $0.value < 127 }) else {
            return .failed(text.isEmpty ? "Say what to type." : "The TV only types plain letters, digits and punctuation.")
        }
        if submit, let question = try await pressCheck(roku), let ask = confirm(question) { return ask }
        for character in text {
            try await roku.press("Lit_" + (String(character).addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? ""))
        }
        if submit { try await roku.press("Enter") }
        return NodeResult(text: "Typed “\(text)” on the TV\(submit ? " and pressed enter" : "").")
    }

    static func volume(_ args: [String: JSONValue], roku: RokuTV) async throws -> NodeResult {
        let action = args["action"]?.string ?? ""
        let steps = min(max(args["steps"]?.integer ?? 3, 1), 30)
        switch action {
        case "up", "down":
            for _ in 0..<steps { try await roku.press(action == "up" ? "VolumeUp" : "VolumeDown") }
            return NodeResult(text: "Turned the TV's volume \(action) \(steps) steps.")
        case "mute", "unmute":
            try await roku.press("VolumeMute")
            return NodeResult(text: "Pressed mute on the TV.")
        case "set": return .failed("A Roku doesn't say its volume, so set it with up and down.")
        default: return .failed("Volume takes up, down, mute or set.")
        }
    }

    static func power(_ action: String, roku: RokuTV, mac: String?) async throws -> NodeResult {
        switch action {
        case "off":
            let device = try await roku.device()
            guard device.on else { return NodeResult(text: "The TV is already off.") }
            guard device.isTV else { return .failed("This Roku is a player plugged into the TV, so it can't turn the TV off. Use the TV's own remote.") }
            try await roku.press("PowerOff")
            try await Task.sleep(for: .milliseconds(1500))
            return try await roku.device().on ? .failed("I pressed power, but the TV is still on.") : NodeResult(text: "The TV is off.")
        case "on":
            let device: RokuDevice
            do {
                device = try await roku.device()
            } catch TVError.off(let host) {
                guard let mac else { throw TVError.off(host) }
                WakeOnLAN.send(mac: mac, near: host)
                device = try await awake(roku, host: host)
            }
            if device.on { return NodeResult(text: "The TV is already on.") }
            try await roku.press("PowerOn")
            for _ in 0..<6 {
                try await Task.sleep(for: .milliseconds(500))
                if try await roku.device().on { return NodeResult(text: "The TV is on.") }
            }
            return .failed("I pressed power, but the TV didn't come on.")
        default: return .failed("Power takes on or off.")
        }
    }

    /// The Roku's device info once it answers again after Wake-on-LAN, for up to 15 seconds.
    private static func awake(_ roku: RokuTV, host: String) async throws -> RokuDevice {
        for _ in 0..<15 {
            try await Task.sleep(for: .seconds(1))
            if let device = try? await roku.device() { return device }
        }
        throw TVError.off(host)
    }
}

/// Finds Rokus on the Wi-Fi with SSDP, an M-SEARCH for roku:ecp, the way Roku's own apps do.
enum RokuDiscovery {
    /// Every Roku that answers within `timeout`, named the way it names itself, each told to `found` as it answers.
    static func all(timeout: Duration = .seconds(3), link: RokuLink = RokuHTTP(),
                    found: @escaping @Sendable (TVFound) -> Void) async -> [TVFound] {
        let hosts = await Task.detached { TVSSDP.search("roku:ecp", for: timeout, host: host(fromReply:)) }.value
        return await withTaskGroup(of: TVFound.self) { group in
            for host in hosts {
                group.addTask {
                    let device = try? await RokuTV(host: host, link: link).device()
                    let tv = TVFound(name: device?.name ?? "Roku", host: host, brand: .roku)
                    found(tv)
                    return tv
                }
            }
            var tvs: [TVFound] = []
            for await tv in group { tvs.append(tv) }
            return tvs
        }
    }

    /// The Roku's address in an SSDP reply, from its LOCATION header, or nil for anything that isn't a Roku on his network.
    static func host(fromReply reply: String) -> String? {
        TVSSDP.host(fromReply: reply, service: "roku:ecp")
    }
}

enum TVSSDP {
    static func host(fromReply reply: String, service: String) -> String? {
        var location: URL?
        var namesService = false
        for line in reply.split(whereSeparator: \.isNewline) {
            let fields = line.split(separator: ":", maxSplits: 1)
            guard fields.count == 2 else { continue }
            let value = fields[1].trimmingCharacters(in: .whitespaces)
            switch fields[0].trimmingCharacters(in: .whitespaces).lowercased() {
            case "location": location = URL(string: value)
            case "st": namesService = namesService || value.caseInsensitiveCompare(service) == .orderedSame
            case "usn": namesService = namesService || value.lowercased().hasSuffix("::" + service.lowercased())
            default: break
            }
        }
        guard namesService, let location, ["http", "https"].contains(location.scheme?.lowercased() ?? ""),
              location.user == nil, location.password == nil else { return nil }
        return location.host.flatMap(TV.cleanHost)
    }

    /// Sends the M-SEARCH twice and collects the addresses that reply.
    static func search(_ service: String, for timeout: Duration, host: (String) -> String?) -> [String] {
        let socket = Darwin.socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP)
        guard socket >= 0 else { return [] }
        defer { close(socket) }
        var wait = timeval(tv_sec: 0, tv_usec: 250_000)
        setsockopt(socket, SOL_SOCKET, SO_RCVTIMEO, &wait, socklen_t(MemoryLayout<timeval>.size))
        var ttl: UInt8 = 2
        setsockopt(socket, IPPROTO_IP, IP_MULTICAST_TTL, &ttl, socklen_t(MemoryLayout<UInt8>.size))
        var group = sockaddr_in()
        group.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        group.sin_family = sa_family_t(AF_INET)
        group.sin_port = in_port_t(1900).bigEndian
        group.sin_addr.s_addr = inet_addr("239.255.255.250")
        let message = Array("M-SEARCH * HTTP/1.1\r\nHost: 239.255.255.250:1900\r\nMan: \"ssdp:discover\"\r\nST: \(service)\r\nMX: 2\r\n\r\n".utf8)
        func send() {
            _ = withUnsafePointer(to: &group) {
                $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { sendto(socket, message, message.count, 0, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) }
            }
        }
        send()
        let end = ContinuousClock.now + timeout
        var again = ContinuousClock.now + timeout / 3
        var hosts: [String] = []
        var buffer = [UInt8](repeating: 0, count: 2048)
        while ContinuousClock.now < end, !Task.isCancelled {
            if ContinuousClock.now >= again {
                send()
                again = end
            }
            let count = recv(socket, &buffer, buffer.count, 0)
            guard count > 0 else { continue }
            if let host = host(String(decoding: buffer[0..<count], as: UTF8.self)), !hosts.contains(host) { hosts.append(host) }
        }
        return hosts
    }
}
