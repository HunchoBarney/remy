import AppKit
import ApplicationServices
import Foundation
import os

/// One tool call's answer to the brain. `consent` is the question to ask
/// before a consequential step; the brain sends the same text back as
/// `approved` once the person says yes.
struct NodeResult: Sendable {
    var ok = true
    var text: String?
    var image: String?
    var consent: String?
    var error: String?

    static func failed(_ error: String) -> NodeResult { NodeResult(ok: false, error: error) }

    var json: [String: Any] {
        var out: [String: Any] = ["ok": ok]
        if let text { out["text"] = text }
        if let image { out["image"] = image }
        if let consent { out["consent"] = consent }
        if let error { out["error"] = error }
        return out
    }
}

/// The Mac's hands: what the brain may ask this node to do. Everything that
/// touches the screen goes through cua-driver; app integrations use their
/// own AppleScript and EventKit interfaces. The deny list and the
/// consequential-press check (CuaPolicy, Consequence, TypedPayloadDeny) run
/// here, whatever the brain asks.
@MainActor
final class NodeTools {
    private static let log = Logger(subsystem: "com.karanvirkang.remy", category: "tools")
    /// The cua-driver tools the brain may call directly.
    static let passthrough: Set<String> = [
        "list_apps", "list_windows", "get_window_state", "click", "type_text", "set_value",
        "press_key", "hotkey", "scroll", "invoke_menu",
    ]
    private static let session = "remy"
    /// The long edge of the screenshots the brain sees: small enough to keep a
    /// GPT-6.2 call near a few cents, sharp enough to read a page.
    private static let screenshotEdge = 1280

    private var connection: CuaConnection?
    private let integrations = AppIntegrations.live
    /// Element labels from the last accessibility reads, by element token,
    /// so a press by token is checked against what it presses.
    private var labels: [String: String] = [:]

    // MARK: cua-driver

    func cua() async throws -> CuaConnection {
        if let connection, await connection.connected { return connection }
        let socket = try await CuaDaemonHost.shared.socket()
        let fresh = CuaConnection()
        try await fresh.connect(socket: socket)
        connection = fresh
        return fresh
    }

    /// cua-driver's own descriptions of the passthrough tools, for the brain.
    func describeTools() async -> [[String: Any]] {
        guard let tools = try? await cua().tools() else { return [] }
        return tools.compactMap { tool -> [String: Any]? in
            guard let name = tool["name"]?.string, Self.passthrough.contains(name) else { return nil }
            return ["name": name, "description": tool["description"]?.string ?? "",
                    "input_schema": tool["inputSchema"]?.foundation ?? ["type": "object"]]
        }
    }

    // MARK: dispatch

    func run(_ tool: String, _ args: [String: JSONValue]) async -> NodeResult {
        do {
            switch tool {
            case "computer": return try await computer(args["action"] ?? .null, approved: args["approved"]?.string)
            case "open_app": return try await openApp(args["name"]?.string ?? "")
            case "open_url": return try await openURL(args["url"]?.string ?? "", app: args["app"]?.string)
            case "spotify_play":
                let query = args["query"]?.string ?? ""
                return await spotifyPlay(uri: args["uri"]?.string, query: query, track: args["track"]?.string ?? query)
            case "media": return await media(args["key"]?.string ?? "")
            case "now_playing": return await nowPlaying()
            case "dark_mode": return await darkMode(args["on"]?.bool ?? true)
            case "new_note": return await newNote(title: args["title"]?.string ?? "", body: args["body"]?.string ?? "")
            case "new_event": return await newEvent(args)
            case _ where Self.passthrough.contains(tool): return try await passthrough(tool, args)
            default: return .failed("This Mac has no tool called \(tool).")
            }
        } catch {
            Self.log.error("tool_failed \(tool, privacy: .public) \(error.localizedDescription, privacy: .public)")
            return .failed(error.localizedDescription)
        }
    }

    // MARK: consent

    /// The deny list and the consequential-press check for one step.
    /// `approved` is the question the person said yes to; it lets exactly that
    /// step through once. An unlabeled press goes ahead: screenshots name
    /// what the model clicks, and asking about every unnamed pixel made the
    /// old app unusable.
    private func check(_ tool: String, _ args: [String: JSONValue], label: String?, approved: String?) -> NodeResult? {
        let args = args.filter { $0.key != "approved" }
        switch CuaPolicy.decide(tool: tool, args: args, elementText: label, standingGrant: true) {
        case .allow, .needsConfirm: return nil
        case .deny(let why): return .failed(why)
        case .askFirst(.unnamed): return nil
        case .askFirst(let consequence):
            let question = consequence.question(target: label ?? "")
            if approved == question { return nil }
            return NodeResult(ok: false, consent: question)
        }
    }

    // MARK: computer tool

    /// Maps from the last screenshot's pixels to screen points.
    private var shotScale = 1.0

    private func computer(_ action: JSONValue, approved: String?) async throws -> NodeResult {
        let kind = action["type"]?.string ?? ""
        let x = action["x"]?.double ?? 0, y = action["y"]?.double ?? 0
        let desktop: [String: JSONValue] = ["scope": .string("desktop"), "session": .string(Self.session)]
        switch kind {
        case "screenshot":
            guard CGPreflightScreenCaptureAccess() else {
                return .failed("Remy can't see the screen without Screen Recording. Use the accessibility tools instead.")
            }
            let file = FileManager.default.temporaryDirectory.appendingPathComponent("remy-desktop-\(UUID().uuidString).png")
            defer { try? FileManager.default.removeItem(at: file) }
            _ = try await cua().callResult("get_desktop_state", arguments: [
                "max_image_dimension": .number(Double(Self.screenshotEdge)),
                "screenshot_out_file": .string(file.path), "session": .string(Self.session)])
            let png = try Data(contentsOf: file)
            guard let source = CGImageSourceCreateWithData(png as CFData, nil),
                  let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
                  let width = properties[kCGImagePropertyPixelWidth] as? Int, width > 0 else {
                return .failed("cua-driver returned no screenshot.")
            }
            shotScale = CGDisplayBounds(CGMainDisplayID()).width / Double(width)
            return NodeResult(image: png.base64EncodedString())
        case "click", "double_click":
            let label = elementLabel(atPixel: x, y)
            let tool = kind == "double_click" ? "double_click" : "click"
            if let stop = check(tool, [:], label: label, approved: approved) { return stop }
            var args = desktop.merging(["x": .number(x), "y": .number(y)]) { $1 }
            if kind == "double_click" { args["count"] = .number(2) }
            if let button = action["button"]?.string, button == "right" || button == "middle" { args["button"] = .string(button) }
            return try await cuaCall("click", args)
        case "type":
            let text = action["text"]?.string ?? ""
            if focusedIsSecure() { return .failed("Refused: I never type passwords.") }
            if let stop = check("type_text", ["text": .string(text)], label: focusedLabel(), approved: approved) { return stop }
            for (index, line) in text.split(separator: "\n", omittingEmptySubsequences: false).enumerated() {
                if index > 0 { _ = try await cuaCall("press_key", desktop.merging(["key": .string("return")]) { $1 }) }
                if !line.isEmpty { _ = try await cuaCall("type_text", desktop.merging(["text": .string(String(line))]) { $1 }) }
            }
            return NodeResult(text: "Typed \(text.count) characters.")
        case "keypress":
            let keys = (action["keys"]?.array ?? []).compactMap(\.string).map(Self.keyName)
            if let stop = check(keys.count > 1 ? "hotkey" : "press_key", ["keys": .array(keys.map { .string($0) })],
                                label: focusedLabel(), approved: approved) { return stop }
            let modifierNames: Set<String> = ["cmd", "shift", "option", "ctrl", "fn"]
            guard let key = keys.last(where: { !modifierNames.contains($0) }) else { return .failed("No key to press.") }
            let modifiers = keys.filter(modifierNames.contains)
            return try await cuaCall("press_key", desktop.merging([
                "key": .string(key), "modifiers": .array(modifiers.map { .string($0) })]) { $1 })
        case "scroll":
            let dy = action["scroll_y"]?.double ?? 0, dx = action["scroll_x"]?.double ?? 0
            let direction = abs(dy) >= abs(dx) ? (dy > 0 ? "down" : "up") : (dx > 0 ? "right" : "left")
            let notches = max(1, min(25, Int((max(abs(dx), abs(dy)) / 100).rounded(.up))))
            return try await cuaCall("scroll", desktop.merging([
                "x": .number(x), "y": .number(y), "direction": .string(direction), "amount": .number(Double(notches))]) { $1 })
        case "move":
            return try await cuaCall("move_cursor", desktop.merging(["x": .number(x), "y": .number(y)]) { $1 })
        case "drag":
            let path = (action["path"]?.array ?? []).compactMap { point -> (Double, Double)? in
                if let x = point["x"]?.double, let y = point["y"]?.double { return (x, y) }
                if let pair = point.array, pair.count == 2, let x = pair[0].double, let y = pair[1].double { return (x, y) }
                return nil
            }
            guard let from = path.first, let to = path.last, path.count >= 2 else { return .failed("A drag needs two points.") }
            if let stop = check("drag", [:], label: elementLabel(atPixel: from.0, from.1), approved: approved) { return stop }
            return try await cuaCall("drag", desktop.merging([
                "from_x": .number(from.0), "from_y": .number(from.1), "to_x": .number(to.0), "to_y": .number(to.1)]) { $1 })
        case "wait":
            try await Task.sleep(for: .seconds(1))
            return NodeResult(text: "waited")
        default:
            return .failed("Unknown computer action \(kind).")
        }
    }

    /// The computer tool's key names in cua-driver's vocabulary.
    private static func keyName(_ key: String) -> String {
        switch key.lowercased() {
        case "enter": "return"
        case "esc": "escape"
        case "arrowup": "up"
        case "arrowdown": "down"
        case "arrowleft": "left"
        case "arrowright": "right"
        case "meta", "command", "super": "cmd"
        case "control": "ctrl"
        case "alt", "opt": "option"
        case "backspace": "delete"
        case "pgup": "pageup"
        case "pgdn": "pagedown"
        default: key.lowercased()
        }
    }

    private func cuaCall(_ tool: String, _ args: [String: JSONValue]) async throws -> NodeResult {
        let result = try await cua().callResult(tool, arguments: args)
        let text = result.content.compactMap { $0["text"]?.string }.joined(separator: "\n")
        return NodeResult(text: String(text.prefix(4000)))
    }

    // MARK: accessibility reads for the consent check

    private func elementLabel(atPixel x: Double, _ y: Double) -> String? {
        var element: AXUIElement?
        let point = (x * shotScale, y * shotScale)
        guard AXUIElementCopyElementAtPosition(AXUIElementCreateSystemWide(), Float(point.0), Float(point.1), &element) == .success,
              let element else { return nil }
        return Self.label(of: element)
    }

    private func focused() -> AXUIElement? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(AXUIElementCreateSystemWide(), kAXFocusedUIElementAttribute as CFString, &value) == .success,
              let value, CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
        return (value as! AXUIElement)
    }

    private func focusedLabel() -> String? { focused().flatMap(Self.label(of:)) }

    private func focusedIsSecure() -> Bool {
        guard let element = focused() else { return false }
        let role = Self.attribute(element, kAXRoleAttribute) ?? ""
        let subrole = Self.attribute(element, kAXSubroleAttribute) ?? ""
        return DriveCandidates.isSecure(role: role + " " + subrole, label: Self.label(of: element) ?? "")
    }

    private static func label(of element: AXUIElement) -> String? {
        for key in [kAXTitleAttribute, kAXDescriptionAttribute, kAXHelpAttribute, kAXPlaceholderValueAttribute as String] {
            if let text = attribute(element, key as String), !text.isEmpty { return text }
        }
        return nil
    }

    private static func attribute(_ element: AXUIElement, _ key: String) -> String? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, key as CFString, &value) == .success else { return nil }
        return value as? String
    }

    // MARK: cua-driver passthrough

    private func passthrough(_ tool: String, _ args: [String: JSONValue]) async throws -> NodeResult {
        let approved = args["approved"]?.string
        var args = args.filter { $0.key != "approved" }
        if tool != "get_window_state" && !CuaPolicy.observationTools.contains(tool) {
            let token = args["element_token"]?.string
            let label = token.flatMap { labels[$0] } ?? (CuaPolicy.typingTools.contains(tool) ? focusedLabel() : nil)
            if let stop = check(tool, args, label: label, approved: approved) { return stop }
        }
        if tool == "get_window_state" && !CGPreflightScreenCaptureAccess() { args["include_screenshot"] = .bool(false) }
        let result = try await cua().callResult(tool, arguments: args)
        if tool == "get_window_state" { remember(result.structured) }
        let text = result.content.compactMap { $0["text"]?.string }.joined(separator: "\n")
        return NodeResult(text: String(text.prefix(20_000)))
    }

    private func remember(_ state: JSONValue) {
        for element in state["elements"]?.array ?? [] {
            guard let token = element["element_token"]?.string else { continue }
            let label = [element["title"], element["label"], element["description"], element["name"]]
                .compactMap { $0?.string }.first { !$0.isEmpty }
            if let label { labels[token] = label }
        }
        if labels.count > 5000 { labels.removeAll() }
    }

    // MARK: apps and links

    private func open(_ arguments: [String]) async -> Bool {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/open")
        process.arguments = arguments
        do { try process.run() } catch { return false }
        await Task.detached { process.waitUntilExit() }.value
        return process.terminationStatus == 0
    }

    private func openApp(_ name: String) async throws -> NodeResult {
        guard !name.isEmpty else { return .failed("Which app?") }
        guard await open(["-a", name]) else { return .failed("There's no app called \(name) on this Mac.") }
        for _ in 0..<20 {
            if let front = NSWorkspace.shared.frontmostApplication?.localizedName,
               front.localizedCaseInsensitiveContains(name) || name.localizedCaseInsensitiveContains(front) {
                return NodeResult(text: "\(front) is open and in front.")
            }
            try? await Task.sleep(for: .milliseconds(150))
        }
        let front = NSWorkspace.shared.frontmostApplication?.localizedName ?? "another app"
        return NodeResult(text: "\(name) was opened, but \(front) is in front.")
    }

    private func openURL(_ url: String, app: String?) async throws -> NodeResult {
        guard let parsed = URL(string: url), let scheme = parsed.scheme?.lowercased(), ["http", "https"].contains(scheme) else {
            return .failed("Only web addresses open this way.")
        }
        if let stop = check("browser_navigate", ["url": .string(url)], label: nil, approved: nil) { return stop }
        guard await open((app.map { ["-a", $0] } ?? []) + [url]) else { return .failed("The page didn't open.") }
        try? await Task.sleep(for: .milliseconds(400))
        let front = NSWorkspace.shared.frontmostApplication?.localizedName ?? "the browser"
        return NodeResult(text: "Opened \(url); \(front) is in front.")
    }

    // MARK: music

    private func spotifyPlay(uri: String?, query: String, track: String) async -> NodeResult {
        let spotify = PlayerScript.spotify
        if NSRunningApplication.runningApplications(withBundleIdentifier: spotify.bundleID).isEmpty {
            _ = await open(["-g", "-b", spotify.bundleID])
            for _ in 0..<40 where await spotify.state(integrations) == nil { try? await Task.sleep(for: .milliseconds(250)) }
        }
        guard let uri else { return await spotifySearchAndPlay(query: query, track: track) }
        let played = await integrations.script("""
            on run argv
                tell application id "com.spotify.client" to play track (item 2 of argv)
                return "ok"
            end run
            """, [uri])
        guard played == "ok" else { return .failed("Spotify didn't take the request (is Automation allowed for Remy?).") }
        let id = uri.split(separator: ":").last.map(String.init) ?? uri
        for _ in 0..<20 {
            if let state = await spotify.state(integrations), state.playing, state.trackID.hasSuffix(id) {
                return NodeResult(text: Self.verdict(state, track: track))
            }
            try? await Task.sleep(for: .milliseconds(150))
        }
        return await nowPlaying()
    }

    /// What plays, read back from Spotify, and whether its title is the one asked for.
    private static func verdict(_ state: PlayerScript.State, track: String) -> String {
        let matches = plain(state.track).hasPrefix(plain(track)) || plain(track).hasPrefix(plain(state.track))
        return "Spotify is playing \(PlayerScript.describe(state)), which \(matches ? "matches" : "does NOT match") “\(track)”."
    }

    private static func plain(_ text: String) -> String {
        text.folding(options: [.caseInsensitive, .diacriticInsensitive], locale: nil)
            .unicodeScalars.filter { CharacterSet.alphanumerics.contains($0) || $0 == " " }
            .map(String.init).joined().split(separator: " ").joined(separator: " ")
    }

    /// Without a track URI: Spotify's own search, then Play on the result
    /// titled as asked (never just the top hit), read back afterwards.
    /// From the old app's agent branch (jara-81).
    private func spotifySearchAndPlay(query: String, track: String) async -> NodeResult {
        let spotify = PlayerScript.spotify
        let uri = "spotify:search:" + (query.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? query)
        guard await open([uri]), let app = NSRunningApplication.runningApplications(withBundleIdentifier: spotify.bundleID).first else {
            return .failed("Spotify didn't open its search.")
        }
        let element = AXUIElementCreateApplication(app.processIdentifier)
        AXUIElementSetAttributeValue(element, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)
        var results: [(name: String, element: AXUIElement)] = []
        for _ in 0..<40 where results.isEmpty {
            results = Self.spotifyPlayButtons(element)
            if results.isEmpty { try? await Task.sleep(for: .milliseconds(250)) }
        }
        let shown = results.prefix(8).map(\.name).joined(separator: "; ")
        guard !results.isEmpty else { return .failed("Spotify searched for “\(query)” but showed no results.") }
        let title = Self.plain(track)
        guard let chosen = results.first(where: { Self.plain($0.name).hasPrefix(title) }) else {
            return .failed("No result is titled “\(track)”, so nothing played. Results: \(shown).")
        }
        let before = await spotify.state(integrations)
        AXUIElementPerformAction(chosen.element, kAXPressAction as CFString)
        for _ in 0..<24 {
            if let now = await spotify.state(integrations), now.playing, now.trackID != before?.trackID || before?.playing == false {
                return NodeResult(text: Self.verdict(now, track: track) + " Other results: \(shown).")
            }
            try? await Task.sleep(for: .milliseconds(250))
        }
        return .failed("I pressed Play on “\(chosen.name)”, but Spotify didn't start it.")
    }

    /// The Play buttons inside Spotify's search results, without their "Play " prefix.
    private static func spotifyPlayButtons(_ app: AXUIElement) -> [(name: String, element: AXUIElement)] {
        func children(_ element: AXUIElement, _ name: String = kAXChildrenAttribute) -> [AXUIElement] {
            var value: AnyObject?
            guard AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success, let value else { return [] }
            if CFGetTypeID(value) == AXUIElementGetTypeID() { return [value as! AXUIElement] }
            return value as? [AXUIElement] ?? []
        }
        func text(_ element: AXUIElement, _ name: String) -> String { attribute(element, name) ?? "" }
        func label(_ element: AXUIElement) -> String {
            [kAXTitleAttribute, kAXDescriptionAttribute].lazy.map { text(element, $0) }.first { !$0.isEmpty } ?? ""
        }
        func find(_ root: AXUIElement, _ matches: (AXUIElement) -> Bool) -> [AXUIElement] {
            var found: [AXUIElement] = []
            func walk(_ element: AXUIElement, _ depth: Int) {
                guard depth < 60 else { return }
                if matches(element) { found.append(element) }
                for child in children(element) { walk(child, depth + 1) }
            }
            walk(root, 0)
            return found
        }
        guard let window = children(app, kAXMainWindowAttribute).first,
              let results = find(window, { label($0) == "Search results" }).first else { return [] }
        return find(results) { text($0, kAXRoleAttribute) == kAXButtonRole && label($0).hasPrefix("Play ") }
            .map { (String(label($0).dropFirst(5)), $0) }
    }

    private func nowPlaying() async -> NodeResult {
        for player in PlayerScript.all {
            if let state = await player.state(integrations), !state.track.isEmpty {
                return NodeResult(text: "\(player.name) is \(state.playing ? "playing" : "paused on") \(PlayerScript.describe(state)).")
            }
        }
        return NodeResult(text: "Nothing is playing.")
    }

    private func media(_ key: String) async -> NodeResult {
        let volume: [String: String] = [
            "volume_up": "set volume output volume ((output volume of (get volume settings)) + 10)",
            "volume_down": "set volume output volume ((output volume of (get volume settings)) - 10)",
            "mute": "set volume output muted (not (output muted of (get volume settings)))",
        ]
        if let line = volume[key] {
            return await integrations.script(line + "\nreturn \"ok\"", []) == "ok" ? NodeResult(text: "Done.") : .failed("The volume didn't change.")
        }
        let command: PlayerScript.Command? = ["play": .play, "pause": .pause, "next": .next, "previous": .previous][key]
        guard let command else { return .failed("Unknown media key \(key).") }
        for player in PlayerScript.all where await player.send(command, integrations) {
            try? await Task.sleep(for: .milliseconds(400))
            guard let state = await player.state(integrations) else { return .failed("\(player.name) stopped answering.") }
            if command == .pause && state.playing { return .failed("\(player.name) is still playing.") }
            if command == .play && !state.playing { return .failed("\(player.name) didn't start playing.") }
            return NodeResult(text: "\(player.name) is \(state.playing ? "playing" : "paused on") \(PlayerScript.describe(state)).")
        }
        return .failed("Neither Spotify nor Music is open.")
    }

    // MARK: settings, notes, calendar

    private func darkMode(_ on: Bool) async -> NodeResult {
        let now = await integrations.script("""
            tell application "System Events" to tell appearance preferences
                set dark mode to \(on)
                return dark mode as string
            end tell
            """, [])
        return now == String(on) ? NodeResult(text: "Dark mode is \(on ? "on" : "off").") : .failed("The appearance didn't change.")
    }

    private func newNote(title: String, body: String) async -> NodeResult {
        let html = "<h1>\(Self.escape(title))</h1>" + body.split(separator: "\n", omittingEmptySubsequences: false)
            .map { "<div>\(Self.escape(String($0)))</div>" }.joined()
        guard let id = await integrations.script(AppIntegrations.noteScript, [html]), !id.isEmpty else {
            return .failed("Notes didn't make the note (is Automation allowed for Remy?).")
        }
        _ = await integrations.script("""
            on run argv
                tell application id "com.apple.Notes"
                    show note id (item 2 of argv)
                    activate
                end tell
                return "ok"
            end run
            """, [id])
        return NodeResult(text: "Made a note titled \(title) and opened it.")
    }

    private static func escape(_ text: String) -> String {
        text.replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(of: "<", with: "&lt;")
            .replacingOccurrences(of: ">", with: "&gt;")
    }

    private func newEvent(_ args: [String: JSONValue]) async -> NodeResult {
        let iso = ISO8601DateFormatter()
        guard let title = args["title"]?.string, let start = args["start"]?.string.flatMap(iso.date(from:)),
              let end = args["end"]?.string.flatMap(iso.date(from:)), end > start else {
            return .failed("An event needs a title and a start before its end, in ISO 8601.")
        }
        switch await integrations.addEvent(title, start, end) {
        case .saved: return NodeResult(text: "Added \(title) to the calendar.")
        case .denied: return .failed("Remy isn't allowed to use Calendar.")
        case .failed: return .failed("Calendar didn't save the event.")
        }
    }
}
