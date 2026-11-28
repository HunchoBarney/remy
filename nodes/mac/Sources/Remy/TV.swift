import CoreGraphics
import Foundation
import ImageIO

/// What the TV tools need from the TV: shell commands, a screenshot, setup and
/// waking. Live it's TVLink over adb (TVLive.swift); tests fake it.
protocol TVShell: AnyObject, Sendable {
    func shell(_ command: String) async throws -> String
    /// The screen as a PNG.
    func screencap() async throws -> Data
    /// Connects to \`host\` (or the saved or discovered TV when nil) and remembers it; returns what the TV calls itself.
    func setup(host: String?, promptWait: Duration) async throws -> String
    /// Sends Wake-on-LAN to a TV that doesn't answer and waits for it to come back.
    func wake() async throws
}

/// Why the TV can't be reached, in words he can act on.
enum TVError: LocalizedError, Equatable {
    case notFound
    case off(String)
    case adbOff(String)
    case allowPrompt
    case localNetwork
    case lost
    case tls

    init(_ error: Error, host: String) {
        switch error {
        case let error as TVError: self = error
        case ADBError.refused: self = .adbOff(host)
        case ADBError.notAllowed: self = .allowPrompt
        case ADBError.localNetworkDenied: self = .localNetwork
        case ADBError.tlsRequired: self = .tls
        case ADBError.unreachable, ADBError.timedOut: self = .off(host)
        default: self = .lost
        }
    }

    var errorDescription: String? {
        switch self {
        case .notFound: "I can't find the Fire TV on this Wi-Fi. Tell me its IP address: on the TV it's in Settings, My Fire TV, About, Network."
        case .off(let host): "The TV is off or off the Wi-Fi: nothing answers at \(host)."
        case .adbOff(let host): "ADB debugging is off on the TV (\(host) refused the connection). On the TV: Settings, My Fire TV, Developer options, ADB debugging on."
        case .allowPrompt: "Allow the prompt on the TV: tick “Always allow from this computer”, choose OK, then ask again."
        case .localNetwork: "macOS keeps Remy off the local network. Allow Remy in System Settings, Privacy & Security, Local Network."
        case .lost: "The connection to the TV dropped. Ask again."
        case .tls: "This TV only takes wireless debugging with a pairing code, which Remy doesn't support."
        }
    }
}

/// The owner's settings for the TV tools, from the app's defaults.
///
///     defaults write com.karanvirkang.remy tv.enabled -bool YES
///     defaults write com.karanvirkang.remy tv.host 192.168.1.154
struct TVSettings {
    /// Off unless the owner turns it on, so beta testers never get it.
    var enabled = false
    /// The TV's address, once he said it or Remy found it.
    var host: String?
    /// Its Bonjour name, to find it again when its address changes.
    var service: String?
    /// Its Wi-Fi MAC address, for Wake-on-LAN.
    var mac: String?

    init(enabled: Bool = false, host: String? = nil) { (self.enabled, self.host) = (enabled, host) }

    init(_ defaults: UserDefaults) {
        enabled = defaults.bool(forKey: "tv.enabled")
        host = defaults.string(forKey: "tv.host").flatMap { $0.isEmpty ? nil : $0 }
        service = defaults.string(forKey: "tv.service")
        mac = defaults.string(forKey: "tv.mac")
    }
}

/// The owner's Fire TV (an Insignia Fire TV Edition set) through adb over Wi-Fi: apps by package and intent, remote
/// keys, typing, volume, power and a screenshot. Viewing control just runs; a select on something that buys, rents or
/// subscribes, or anything chosen in Settings, asks him first. Nothing here installs, uninstalls or resets.
@MainActor
enum TV {
    static let names: Set<String> = ["tv_status", "tv_open", "tv_key", "tv_type", "tv_volume", "tv_power", "tv_look", "tv_setup"]
    /// Tools that only look, so they don't hold the TV against another run.
    static let reads: Set<String> = ["tv_status", "tv_look"]

    struct App {
        let name: String
        let aliases: [String]
        /// Its package on Fire TV, then other packages the same app ships under.
        let packages: [String]
        /// Its search page, which the app opens from a VIEW intent; the query is appended, URL-encoded.
        var search: String?
    }

    static let apps: [App] = [
        App(name: "Netflix", aliases: [], packages: ["com.netflix.ninja"]),
        App(name: "YouTube", aliases: ["youtube app"], packages: ["com.amazon.firetv.youtube", "com.google.android.youtube.tv"],
            search: "https://www.youtube.com/results?search_query="),
        App(name: "YouTube Kids", aliases: [], packages: ["com.amazon.firetv.youtube.kids"]),
        App(name: "YouTube TV", aliases: [], packages: ["com.amazon.firetv.youtube.tv"]),
        App(name: "Prime Video", aliases: ["prime", "amazon prime", "amazon prime video", "amazon video"], packages: ["com.amazon.firebat", "com.amazon.avod", "com.amazon.amazonvideo.livingroom"]),
        App(name: "Disney+", aliases: ["disney plus", "disney"], packages: ["com.disney.disneyplus"]),
        App(name: "Hulu", aliases: [], packages: ["com.hulu.plus", "com.hulu.livingroomplus"]),
        App(name: "Apple TV", aliases: ["apple tv plus", "apple tv+", "appletv"], packages: ["com.apple.atve.amazon.appletv"]),
        App(name: "Max", aliases: ["hbo max", "hbo"], packages: ["com.wbd.stream", "com.hbo.hbonow"]),
        App(name: "Peacock", aliases: [], packages: ["com.peacocktv.peacockandroid"]),
        App(name: "Paramount+", aliases: ["paramount plus", "paramount"], packages: ["com.cbs.ott"]),
        App(name: "Spotify", aliases: [], packages: ["com.spotify.tv.android"]),
        App(name: "Plex", aliases: [], packages: ["com.plexapp.android"]),
        App(name: "Tubi", aliases: [], packages: ["com.tubitv"]),
        App(name: "Pluto TV", aliases: ["pluto"], packages: ["tv.pluto.android"]),
        App(name: "Sling TV", aliases: ["sling"], packages: ["com.sling"]),
        App(name: "Twitch", aliases: [], packages: ["tv.twitch.android.viewer", "tv.twitch.android.app"]),
        App(name: "Silk Browser", aliases: ["silk", "browser", "internet"], packages: ["com.amazon.cloud9"]),
        App(name: "Settings", aliases: ["tv settings", "fire tv settings"], packages: ["com.amazon.tv.settings.v2", "com.amazon.tv.settings"]),
    ]

    /// Packages of the TV's own Settings, where every select asks first.
    static let settingsPackages: Set<String> = ["com.amazon.tv.settings.v2", "com.amazon.tv.settings", "com.android.settings"]
    /// The Fire TV home screen.
    static let launchers: Set<String> = ["com.amazon.tv.launcher", "com.amazon.firehomestarter"]

    /// Remote buttons by name, as Android key codes.
    static let keys: [String: Int] = [
        "home": 3, "back": 4, "up": 19, "down": 20, "left": 21, "right": 22, "select": 23, "ok": 23, "center": 23, "enter": 66,
        "menu": 82, "search": 84, "play_pause": 85, "play": 126, "pause": 127, "stop": 86, "next": 87, "previous": 88,
        "rewind": 89, "fast_forward": 90, "volume_up": 24, "volume_down": 25, "mute": 164, "captions": 175,
        "sleep": 223, "wake": 224,
    ]
    /// Keys that press what's on screen, so they get the purchase and Settings check.
    static let presses: Set<String> = ["select", "ok", "center", "enter"]

    // MARK: running a tool

    static func run(_ tool: String, _ args: [String: JSONValue], tv: TVShell, settings: TVSettings,
                    confirm: (String) -> NodeResult?) async -> NodeResult {
        guard settings.enabled else { return .failed("TV control is off on this Mac.") }
        do {
            switch tool {
            case "tv_status": return NodeResult(text: try await status(tv))
            case "tv_open": return try await open(args, tv: tv)
            case "tv_key": return try await press(args, tv: tv, confirm: confirm)
            case "tv_type": return try await type(args, tv: tv, confirm: confirm)
            case "tv_volume": return try await volume(args, tv: tv)
            case "tv_power": return try await power(args["action"]?.string ?? "", tv: tv)
            case "tv_look": return try await look(tv)
            case "tv_setup":
                let wait = Double(args["wait"]?.integer ?? 20)
                let name = try await tv.setup(host: args["host"]?.string.flatMap(cleanHost), promptWait: .seconds(min(max(wait, 5), 120)))
                return NodeResult(text: "Connected to \(name). Remy will find it again from now on.")
            default: return .failed("This Mac has no tool called \(tool).")
            }
        } catch let error as TVError {
            return .failed(error.errorDescription ?? "The TV didn't answer.")
        } catch {
            return .failed(TVError.lost.errorDescription!)
        }
    }

    /// An IPv4 address or a host name he said, without spaces or a port; nil when it's neither.
    static func cleanHost(_ text: String) -> String? {
        let host = text.trimmingCharacters(in: .whitespaces).replacingOccurrences(of: #":5555$"#, with: "", options: .regularExpression)
        return host.wholeMatch(of: #/[A-Za-z0-9][A-Za-z0-9.\-]{0,252}/#) != nil ? host : nil
    }

    // MARK: status

    static func status(_ tv: TVShell) async throws -> String {
        let out = try await tv.shell("dumpsys power | grep -m1 mWakefulness=; dumpsys window | grep -m1 -E 'mCurrentFocus=|mFocusedApp='; dumpsys media_session")
        let awake = wakefulness(out)
        guard awake != false else { return "The TV is asleep (its screen is off)." }
        let front = foreground(out)
        var text = "The TV is on, " + (front.map(place) ?? "but I can't tell which app is in front") + "."
        if let media = nowPlaying(out), media.package == front || front == nil || launchers.contains(front ?? "") {
            text += " \(appName(media.package)) is \(media.playing ? "playing" : "paused on") “\(media.title)”."
        }
        return text
    }

    /// "in Netflix", or "on the Home screen".
    static func place(_ package: String) -> String {
        launchers.contains(package) ? "on the Home screen" : "in " + appName(package)
    }

    static func appName(_ package: String) -> String {
        apps.first { $0.packages.contains(package) }?.name ?? package
    }

    /// true for Awake, false for Asleep or Dozing, nil when the output doesn't say.
    static func wakefulness(_ out: String) -> Bool? {
        guard let match = out.firstMatch(of: #/mWakefulness=(\w+)/#) else { return nil }
        return match.1 == "Awake" || match.1 == "Dreaming"
    }

    /// The package of the app in front, from dumpsys window.
    static func foreground(_ out: String) -> String? {
        for line in out.split(separator: "\n") where line.contains("mCurrentFocus=") || line.contains("mFocusedApp=") {
            if let match = line.firstMatch(of: #/ ([A-Za-z][\w]*(?:\.[\w]+)+)\//#) { return String(match.1) }
        }
        return nil
    }

    /// What a media session is playing or paused on, from dumpsys media_session: the first active session with a title.
    static func nowPlaying(_ out: String) -> (package: String, playing: Bool, title: String)? {
        var found: [(package: String, active: Bool, state: Int?, title: String?)] = []
        for raw in out.split(separator: "\n") {
            let line = raw.trimmingCharacters(in: .whitespaces)
            if line.hasPrefix("package=") { found.append((String(line.dropFirst(8)), false, nil, nil)); continue }
            guard !found.isEmpty else { continue }
            if line == "active=true" { found[found.count - 1].active = true }
            if let match = line.firstMatch(of: #/state=PlaybackState \{state=(\d+)/#) { found[found.count - 1].state = Int(match.1) }
            if let match = line.firstMatch(of: #/description=(.+)$/#) {
                let parts = match.1.split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty && $0 != "null" }
                if !parts.isEmpty { found[found.count - 1].title = parts.joined(separator: ", ") }
            }
        }
        guard let best = found.first(where: { $0.active && $0.state == 3 && $0.title != nil })
                ?? found.first(where: { $0.active && $0.state == 2 && $0.title != nil }) else { return nil }
        return (best.package, best.state == 3, best.title!)
    }

    // MARK: apps

    /// The installed package an app name means: the catalog's package that's installed, else an installed package
    /// whose name contains the spoken name's letters ("crunchyroll" finds com.crunchyroll.crunchyroid).
    static func package(for name: String, installed: Set<String>) -> String? {
        let plain = squash(name)
        guard !plain.isEmpty else { return nil }
        if installed.contains(name.trimmingCharacters(in: .whitespaces)) { return name.trimmingCharacters(in: .whitespaces) }
        if let app = apps.first(where: { ([$0.name] + $0.aliases).contains { squash($0) == plain } }) {
            return app.packages.first(where: installed.contains)
        }
        guard plain.count >= 3 else { return nil }
        return installed.filter { squash($0).contains(plain) }.sorted { $0.count < $1.count }.first
    }

    static func squash(_ text: String) -> String {
        text.lowercased().replacingOccurrences(of: "+", with: "plus").filter { $0.isLetter || $0.isNumber }
    }

    static func installed(_ tv: TVShell) async throws -> Set<String> {
        Set(try await tv.shell("pm list packages").split(separator: "\n").compactMap { line in
            line.hasPrefix("package:") ? String(line.dropFirst(8)).trimmingCharacters(in: .whitespaces) : nil
        })
    }

    static func open(_ args: [String: JSONValue], tv: TVShell) async throws -> NodeResult {
        let name = args["app"]?.string?.trimmingCharacters(in: .whitespaces) ?? ""
        if ["home", "home screen", "the home screen"].contains(name.lowercased()) {
            _ = try await tv.shell("input keyevent 3")
            return NodeResult(text: "The TV is on the Home screen.")
        }
        let installed = try await installed(tv)
        guard let package = package(for: name, installed: installed) else {
            let known = apps.filter { $0.packages.contains(where: installed.contains) }.map(\.name)
            return .failed("\(name.isEmpty ? "That app" : name) isn't on the TV. It has \(known.joined(separator: ", ")).")
        }
        let app = appName(package)
        let query = args["query"]?.string?.trimmingCharacters(in: .whitespaces) ?? ""
        let url = args["url"]?.string?.trimmingCharacters(in: .whitespaces) ?? ""
        let link = !url.isEmpty ? url : apps.first(where: { $0.packages.contains(package) })?.search
            .flatMap { search in query.isEmpty ? nil : search + (query.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? query) }
        var note = ""
        if let link {
            guard let command = deepLink(link, package: package) else { return .failed("That isn't a link the TV can open.") }
            let out = try await tv.shell(command)
            if out.contains("Error") {
                note = " Its link didn't open, so I opened the app."
                _ = try await launch(package, tv: tv)
            }
        } else {
            guard try await launch(package, tv: tv) else { return .failed("The TV wouldn't open \(app).") }
            if !query.isEmpty { note = " \(app) has no search link, so look, then search in it with keys and typing." }
        }
        for _ in 0..<12 {
            let front = foreground(try await tv.shell("dumpsys window | grep -m1 -E 'mCurrentFocus=|mFocusedApp='"))
            if front == package { return NodeResult(text: (link == nil ? "\(app) is open on the TV." : "\(app) is opening that on the TV.") + note) }
            try await Task.sleep(for: .milliseconds(500))
        }
        let front = foreground(try await tv.shell("dumpsys window | grep -m1 -E 'mCurrentFocus=|mFocusedApp='"))
        return .failed("I asked the TV to open \(app), but it's still \(front.map(place) ?? "showing something else").")
    }

    /// Starts an app at its launcher activity: Fire TV apps declare LAUNCHER, Android TV apps LEANBACK_LAUNCHER.
    static func launch(_ package: String, tv: TVShell) async throws -> Bool {
        for category in ["android.intent.category.LAUNCHER", "android.intent.category.LEANBACK_LAUNCHER"] {
            let out = try await tv.shell("monkey -p \(package) -c \(category) --pct-syskeys 0 1")
            if !out.contains("No activities found"), !out.contains("aborted") { return true }
        }
        return false
    }

    /// The am command that opens a link in the app. A Netflix title page goes in as Netflix's own deep link.
    static func deepLink(_ link: String, package: String) -> String? {
        guard let scheme = URL(string: link)?.scheme?.lowercased(), ["http", "https"].contains(scheme) else { return nil }
        if package == "com.netflix.ninja", let id = link.firstMatch(of: #/netflix\.com/(?:[a-z\-]+/)?(?:title|watch)/(\d+)/#)?.1 {
            return "am start -n com.netflix.ninja/.MainActivity -a android.intent.action.VIEW -d netflix://title/\(id) -f 0x10000020 -e amzn_deeplink_data \(id)"
        }
        return "am start -a android.intent.action.VIEW -d \(quoted(link)) \(package)"
    }

    static func quoted(_ text: String) -> String { "'" + text.replacingOccurrences(of: "'", with: "'\\''") + "'" }

    // MARK: keys and typing

    static func press(_ args: [String: JSONValue], tv: TVShell, confirm: (String) -> NodeResult?) async throws -> NodeResult {
        let names = (args["keys"]?.array?.compactMap(\.string) ?? [args["key"]?.string].compactMap { $0 })
            .map { $0.lowercased().replacingOccurrences(of: " ", with: "_").replacingOccurrences(of: "-", with: "_") }
        guard !names.isEmpty else { return .failed("Say which button: \(keys.keys.sorted().joined(separator: ", ")).") }
        if let unknown = names.first(where: { keys[$0] == nil }) {
            return .failed("The remote has no \(unknown) button. It has \(keys.keys.sorted().joined(separator: ", ")).")
        }
        let times = min(max(args["times"]?.integer ?? 1, 1), 20)
        if names.contains(where: presses.contains) {
            guard names.count == 1, times == 1 else {
                return .failed("Press select on its own, once, after the arrows have moved the focus, so I can check what it chooses.")
            }
            if let question = try await pressCheck(tv), let ask = confirm(question) { return ask }
        }
        let codes = names.flatMap { name in Array(repeating: String(keys[name]!), count: times) }
        let long = args["long"]?.bool == true && codes.count == 1
        _ = try await tv.shell("input keyevent " + (long ? "--longpress " : "") + codes.joined(separator: " "))
        try await Task.sleep(for: .milliseconds(300))
        let front = foreground(try await tv.shell("dumpsys window | grep -m1 -E 'mCurrentFocus=|mFocusedApp='"))
        let said = names.map { $0.replacingOccurrences(of: "_", with: " ") }.joined(separator: ", ")
        return NodeResult(text: "Pressed \(said)\(times > 1 ? " \(times) times" : "") on the TV. It's \(front.map(place) ?? "showing something I can't name").")
    }

    /// The question to ask before a select, or nil: anything chosen in Settings, and a focused control that buys,
    /// rents, subscribes, uninstalls or resets. When nothing on screen is focused but it offers a purchase, it asks too.
    static func pressCheck(_ tv: TVShell) async throws -> String? {
        let out = try await tv.shell("dumpsys window | grep -m1 -E 'mCurrentFocus=|mFocusedApp='; timeout 6 uiautomator dump /data/local/tmp/remy-ui.xml >/dev/null 2>&1; cat /data/local/tmp/remy-ui.xml 2>/dev/null; rm -f /data/local/tmp/remy-ui.xml")
        let nodes = uiNodes(out)
        let focused = focusedLabel(nodes)
        if let front = foreground(out), settingsPackages.contains(front) {
            return "Select\(focused.map { " “\($0)”" } ?? "") in the TV's Settings? Settings changes need your yes."
        }
        if let focused {
            if focused.contains(money) { return "Select “\(focused)” on the TV? It may buy, rent or subscribe." }
            if focused.contains(danger) { return "Select “\(focused)” on the TV?" }
            return nil
        }
        if nodes.contains(where: { $0.label.contains(money) }) {
            return "The TV shows a buy, rent or subscribe option and I can't tell what's selected. Press select?"
        }
        return nil
    }

    static let money = #/(?i)\b(buy|rent|rental|purchase|subscribe|subscription|free trial|start (your )?(free )?trial|sign up|upgrade|pay|checkout|check out|place (your )?order|add to cart|join prime|1-click)\b|[$€£]\s?\d/#
    static let danger = #/(?i)\b(uninstall|factory|reset|erase|clear data|clear storage|delete|remove|sign out|log out|deregister)\b/#

    struct UINode: Equatable {
        var label: String
        var focused: Bool
        var bounds: CGRect
    }

    /// The nodes of a uiautomator dump: each one's text or description, whether it has focus, and where it is.
    static func uiNodes(_ xml: String) -> [UINode] {
        xml.matches(of: #/<node\b[^>]*>/#).compactMap { match in
            var attributes: [Substring: String] = [:]
            for found in match.0.matches(of: #/ ([\w\-]+)="([^"]*)"/#) { attributes[found.1] = unescaped(String(found.2)) }
            let label = [attributes["text"], attributes["content-desc"]].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " ")
            let numbers = (attributes["bounds"] ?? "").matches(of: #/-?\d+/#).compactMap { Double($0.0) }
            let bounds = numbers.count == 4 ? CGRect(x: numbers[0], y: numbers[1], width: numbers[2] - numbers[0], height: numbers[3] - numbers[1]) : .zero
            return UINode(label: label, focused: attributes["focused"] == "true", bounds: bounds)
        }
    }

    /// The focused control's words: its own text, else the text inside its bounds. Nil when nothing has focus or it has no words.
    static func focusedLabel(_ nodes: [UINode]) -> String? {
        guard let focus = nodes.last(where: \.focused) else { return nil }
        let words = focus.label.isEmpty
            ? nodes.filter { !$0.label.isEmpty && focus.bounds.contains($0.bounds) }.map(\.label).joined(separator: " ")
            : focus.label
        return words.isEmpty ? nil : String(words.prefix(120))
    }

    static func unescaped(_ text: String) -> String {
        var out = text
        for (entity, character) in [("&lt;", "<"), ("&gt;", ">"), ("&quot;", "\""), ("&apos;", "'"), ("&#10;", " "), ("&amp;", "&")] {
            out = out.replacingOccurrences(of: entity, with: character)
        }
        return out
    }

    static func type(_ args: [String: JSONValue], tv: TVShell, confirm: (String) -> NodeResult?) async throws -> NodeResult {
        let text = args["text"]?.string ?? ""
        let submit = args["submit"]?.bool == true
        guard let typed = typed(text) else {
            return .failed(text.isEmpty ? "Say what to type." : "The TV only types plain letters, digits and punctuation.")
        }
        if submit, let question = try await pressCheck(tv), let ask = confirm(question) { return ask }
        _ = try await tv.shell("input text " + typed)
        if submit { _ = try await tv.shell("input keyevent 66") }
        return NodeResult(text: "Typed “\(text)” on the TV\(submit ? " and pressed enter" : "").")
    }

    /// The argument \`input text\` takes for \`text\`: spaces as %s, shell-quoted. Nil for empty or non-ASCII text, which it can't type.
    static func typed(_ text: String) -> String? {
        guard !text.isEmpty, text.count <= 200, text.unicodeScalars.allSatisfy({ $0.isASCII && $0.value >= 32 && $0.value < 127 }) else { return nil }
        return quoted(text.replacingOccurrences(of: " ", with: "%s"))
    }

    // MARK: volume and power

    static func volume(_ args: [String: JSONValue], tv: TVShell) async throws -> NodeResult {
        let action = args["action"]?.string ?? ""
        let steps = min(max(args["steps"]?.integer ?? 3, 1), 30)
        switch action {
        case "up", "down":
            _ = try await tv.shell("input keyevent " + Array(repeating: action == "up" ? "24" : "25", count: steps).joined(separator: " "))
        case "mute", "unmute":
            _ = try await tv.shell("input keyevent 164")
        case "set":
            guard let level = args["level"]?.integer, let now = try await currentVolume(tv) else { return .failed("The TV didn't say its volume, so set it with up and down.") }
            let target = min(max(level, 0), now.max)
            if target != now.level {
                _ = try await tv.shell("input keyevent " + Array(repeating: target > now.level ? "24" : "25", count: min(abs(target - now.level), 100)).joined(separator: " "))
            }
        default: return .failed("Volume takes up, down, mute or set.")
        }
        try await Task.sleep(for: .milliseconds(400))
        if let now = try await currentVolume(tv) {
            return NodeResult(text: now.muted ? "The TV is muted." : "The TV's volume is \(now.level) of \(now.max).")
        }
        return NodeResult(text: action == "mute" || action == "unmute" ? "Pressed mute on the TV." : "Turned the TV's volume \(action) \(steps) steps.")
    }

    static func currentVolume(_ tv: TVShell) async throws -> (level: Int, max: Int, muted: Bool)? {
        let out = try await tv.shell("media volume --stream 3 --get 2>/dev/null || cmd media_session volume --stream 3 --get 2>/dev/null; dumpsys audio | grep -m1 -A3 '\\- STREAM_MUSIC:'")
        return parseVolume(out)
    }

    static func parseVolume(_ out: String) -> (level: Int, max: Int, muted: Bool)? {
        guard let match = out.firstMatch(of: #/volume is (\d+) in range \[(\d+)\.\.(\d+)\]/#), let level = Int(match.1), let top = Int(match.3) else { return nil }
        return (level, top, out.contains("Muted: true"))
    }

    static func power(_ action: String, tv: TVShell) async throws -> NodeResult {
        switch action {
        case "off":
            guard wakefulness(try await tv.shell("dumpsys power | grep -m1 mWakefulness=")) != false else { return NodeResult(text: "The TV is already off.") }
            _ = try await tv.shell("input keyevent 223")
            try await Task.sleep(for: .milliseconds(1500))
            let after = try? await tv.shell("dumpsys power | grep -m1 mWakefulness=")
            return after.map(wakefulness) == true ? .failed("I pressed sleep, but the TV is still on.") : NodeResult(text: "The TV is off.")
        case "on":
            let before: String
            do {
                before = try await tv.shell("dumpsys power | grep -m1 mWakefulness=")
            } catch TVError.off {
                try await tv.wake()
                before = try await tv.shell("dumpsys power | grep -m1 mWakefulness=")
            }
            if wakefulness(before) == true { return NodeResult(text: "The TV is already on.") }
            _ = try await tv.shell("input keyevent 224")
            for _ in 0..<6 {
                try await Task.sleep(for: .milliseconds(500))
                if wakefulness(try await tv.shell("dumpsys power | grep -m1 mWakefulness=")) == true { return NodeResult(text: "The TV is on.") }
            }
            return .failed("I pressed wake, but the TV didn't come on.")
        default: return .failed("Power takes on or off.")
        }
    }

    // MARK: looking

    static func look(_ tv: TVShell) async throws -> NodeResult {
        let front = foreground(try await tv.shell("dumpsys window | grep -m1 -E 'mCurrentFocus=|mFocusedApp='"))
        let png = try await tv.screencap()
        guard let (small, dark) = shrunk(png) else { return .failed("The TV's screenshot didn't come through.") }
        let shown = front.map(place) ?? "showing an app I can't name"
        if dark { return NodeResult(text: "The TV is \(shown), but its picture is protected or black, so the screenshot shows nothing.") }
        return NodeResult(text: "The TV is \(shown). Its screen is attached.", image: small.base64EncodedString())
    }

    /// The screenshot at most \`edge\` pixels wide or tall, as a PNG, and whether it's all but black (protected video).
    static func shrunk(_ png: Data, edge: Int = 1280) -> (Data, Bool)? {
        guard let source = CGImageSourceCreateWithData(png as CFData, nil),
              let image = CGImageSourceCreateThumbnailAtIndex(source, 0, [kCGImageSourceCreateThumbnailFromImageAlways: true,
                                                                          kCGImageSourceThumbnailMaxPixelSize: edge] as CFDictionary) else { return nil }
        let out = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(out, "public.png" as CFString, 1, nil) else { return nil }
        CGImageDestinationAddImage(destination, image, nil)
        guard CGImageDestinationFinalize(destination) else { return nil }
        var pixels = [UInt8](repeating: 0, count: 16 * 16 * 4)
        let dark = pixels.withUnsafeMutableBytes { buffer -> Bool in
            guard let context = CGContext(data: buffer.baseAddress, width: 16, height: 16, bitsPerComponent: 8, bytesPerRow: 64,
                                          space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { return false }
            context.draw(image, in: CGRect(x: 0, y: 0, width: 16, height: 16))
            return buffer.enumerated().allSatisfy { $0.offset % 4 == 3 || $0.element < 16 }
        }
        return (out as Data, dark)
    }
}
