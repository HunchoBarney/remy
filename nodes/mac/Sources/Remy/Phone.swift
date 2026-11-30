import AppKit
import Foundation

/// One line of text Vision read off the iPhone, in the capture's pixels
/// (top-left origin), the space cua-driver's window clicks take.
struct PhoneText: Equatable, Sendable {
    var text: String
    var box: CGRect
    var center: CGPoint { CGPoint(x: box.midX.rounded(), y: box.midY.rounded()) }
}

/// The iPhone Mirroring window as macOS shows it.
enum PhoneWindow: Equatable {
    case notRunning, hidden
    case shown(pid: Int32, window: Int)
}

/// One look at the phone: the capture's size in pixels, the text on it, and the PNG.
struct PhoneShot {
    var size: CGSize
    var texts: [PhoneText]
    var png: Data
}

/// What the phone tool needs from the Mac: the Mirroring window, its capture
/// and text, input sent to it in the background, and the Mac's own state.
/// Live it's cua-driver, Vision and IOKit (PhoneLive.swift); tests fake it.
@MainActor
protocol PhoneHands: AnyObject {
    func window() -> PhoneWindow
    func capture(pid: Int32, window: Int) async throws -> (png: Data, image: CGImage)
    func recognize(_ image: CGImage) async throws -> [PhoneText]
    func tap(pid: Int32, window: Int, at point: CGPoint) async throws
    /// A press-move-release from one point to another; the same point held makes a long press.
    func drag(pid: Int32, window: Int, from: CGPoint, to: CGPoint, ms: Int, foreground: Bool) async throws
    func scroll(pid: Int32, window: Int, at point: CGPoint, direction: String, amount: Int) async throws
    /// Types as key events, never through the clipboard.
    func type(pid: Int32, window: Int, _ text: String) async throws
    func press(pid: Int32, window: Int, keys: [String]) async throws
    var macOS: OperatingSystemVersion { get }
    /// Seconds since the person last touched the keyboard, mouse or trackpad.
    func idleSeconds() -> Double
    var clipboardCount: Int { get }
    func clipboardItems() -> [[String: Data]]
    func restoreClipboard(_ items: [[String: Data]])
    func pause(ms: Int) async
}

/// The owner's settings for the phone tool, from the app's defaults.
///
///     defaults write com.karanvirkang.remy phone.enabled -bool YES
///     defaults write com.karanvirkang.remy phone.allowedApps -array "Chase"
///     defaults write com.karanvirkang.remy phone.blockedApps -array "Robinhood"
struct PhoneSettings {
    /// Off unless the owner turns it on, so beta testers never get it.
    var enabled = false
    /// Money apps he unblocked one by one.
    var allowed: [String] = []
    /// Apps he blocked on top of the money apps.
    var blocked: [String] = []

    init(enabled: Bool = false, allowed: [String] = [], blocked: [String] = []) {
        (self.enabled, self.allowed, self.blocked) = (enabled, allowed, blocked)
    }

    init(_ defaults: UserDefaults) {
        enabled = defaults.bool(forKey: "phone.enabled")
        allowed = defaults.stringArray(forKey: "phone.allowedApps") ?? []
        blocked = defaults.stringArray(forKey: "phone.blockedApps") ?? []
    }

    /// Money apps, blocked until he allows one by name.
    static let moneyApps = [
        "Wallet", "Venmo", "Cash App", "PayPal", "Zelle", "Chase", "Bank of America", "Wells Fargo", "Citi", "Capital One",
        "U.S. Bank", "PNC", "Truist", "TD Bank", "Ally", "Discover", "American Express", "Amex", "Schwab", "Charles Schwab",
        "Fidelity", "Vanguard", "Robinhood", "Coinbase", "SoFi", "Chime", "Marcus", "Navy Federal", "USAA", "Revolut",
        "Monzo", "Wise", "Citizens", "Fifth Third", "Regions", "KeyBank", "Huntington", "Apple Cash", "Apple Card",
    ]
    /// Any app whose name says it's a bank or a wallet.
    private static let moneyWords = #/(?i)\b(bank|banking|credit union|wallet|apple pay)\b/#

    /// The blocked app a name or label means, or nil when it may be used.
    func blockedApp(_ name: String) -> String? {
        let name = PhoneScreen.plain(name)
        guard !name.isEmpty, !allowed.contains(where: { PhoneScreen.plain($0) == name }) else { return nil }
        if let app = (blocked + Self.moneyApps).first(where: { PhoneScreen.plain($0) == name }) { return app }
        return name.contains(Self.moneyWords) ? name : nil
    }

    /// The blocked app a short line of screen text names, the way an app's
    /// name shows in Spotlight, the App Switcher or its own title.
    func blockedName(_ line: String) -> String? {
        PhoneScreen.plain(line).split(separator: " ").count <= 4 ? blockedApp(line) : nil
    }

    /// The blocked app a screen seems to belong to, however it was opened:
    /// a title just below the status bar that is a blocked app's name or
    /// starts with one ("Venmo", "Chase Checking ...1234").
    func blockedScreen(_ texts: [PhoneText], size: CGSize) -> String? {
        for line in texts where line.box.minY > size.height * 0.05 && line.box.minY < size.height * 0.2 {
            let plain = PhoneScreen.plain(line.text)
            if allowed.contains(where: { plain == PhoneScreen.plain($0) || plain.hasPrefix(PhoneScreen.plain($0) + " ") }) { continue }
            if let app = blockedName(line.text) { return app }
            if let app = (blocked + Self.moneyApps).first(where: { plain.hasPrefix(PhoneScreen.plain($0) + " ") }), let named = blockedApp(app) { return named }
        }
        return nil
    }
}

/// Reading the phone's screen from its text alone: what state Mirroring is
/// in, where a label sits, and what a point means.
enum PhoneScreen {
    enum Problem: Equatable { case inUse, notConnected, auth, permission }

    static func plain(_ text: String) -> String {
        text.replacingOccurrences(of: "’", with: "'").lowercased()
            .trimmingCharacters(in: .whitespacesAndNewlines.union(.punctuationCharacters).subtracting(CharacterSet(charactersIn: "$'")))
    }

    /// Why the phone can't be used right now, from its text. A passcode
    /// keypad shows its letter rows (ABC, DEF...), so it's found even when the
    /// sheet's title isn't read.
    static func problem(_ texts: [PhoneText]) -> Problem? {
        let lines = texts.map { plain($0.text) }
        let all = lines.joined(separator: "\n")
        if all.contains("iphone in use") || (all.contains("in use") && all.contains("lock your iphone")) { return .inUse }
        if ["mirroring paused", "has paused", "connection lost", "unable to connect", "couldn't connect", "not connected", "connecting to"].contains(where: all.contains) {
            return .notConnected
        }
        let keypad = ["abc", "def", "ghi", "jkl", "mno", "pqrs", "tuv", "wxyz"].filter(lines.contains).count
        let sheets = ["enter passcode", "enter iphone passcode", "enter your passcode", "passcode required", "face id", "touch id", "try face id again", "use passcode"]
        if keypad >= 5 || lines.contains(where: sheets.contains) { return .auth }
        if all.contains("would like to"), lines.contains(where: { $0 == "allow" || $0 == "don't allow" || $0.hasPrefix("allow while") }) { return .permission }
        return nil
    }

    /// The lines a tap by text means: exactly that text first, then lines
    /// starting with it, then lines containing it.
    static func find(_ wanted: String, in texts: [PhoneText]) -> [PhoneText] {
        let wanted = plain(wanted)
        guard !wanted.isEmpty else { return [] }
        let rules: [(String) -> Bool] = [{ $0 == wanted }, { $0.hasPrefix(wanted) }, { $0.contains(wanted) }]
        for rule in rules {
            let hits = texts.filter { rule(plain($0.text)) }.sorted { ($0.box.minY, $0.box.minX) < ($1.box.minY, $1.box.minX) }
            if !hits.isEmpty { return hits }
        }
        return []
    }

    /// The label at a point: the line whose own box it's in, give or take
    /// 8 px. Nearby text never stands in for an icon, because consent is
    /// judged from this label.
    static func label(at point: CGPoint, in texts: [PhoneText]) -> String? {
        texts.first { $0.box.insetBy(dx: -8, dy: -8).contains(point) }?.text
    }

    /// The lines that answer a query: each line containing one of its words,
    /// with the lines just below it (an authenticator's code sits under its
    /// account name). Every line when the query is empty.
    static func lines(_ texts: [PhoneText], query: String?) -> [PhoneText] {
        let sorted = texts.sorted { ($0.box.minY, $0.box.minX) < ($1.box.minY, $1.box.minX) }
        let words = plain(query ?? "").split(separator: " ").map(String.init).filter { $0.count > 1 }
        guard !words.isEmpty else { return sorted }
        let hits = sorted.filter { line in words.contains { plain(line.text).contains($0) } }
        return sorted.filter { line in
            hits.contains { hit in
                line == hit || (line.box.minY >= hit.box.minY && line.box.minY <= hit.box.maxY + hit.box.height * 2.5
                                && line.box.maxX >= hit.box.minX - hit.box.width && line.box.minX <= hit.box.maxX + hit.box.width * 3)
            }
        }
    }

    /// The Home Screen label under an app icon tapped at point: the nearest
    /// line starting just below it, centered on it.
    static func iconLabel(below point: CGPoint, in texts: [PhoneText], size: CGSize) -> String? {
        texts.filter { abs($0.center.x - point.x) <= size.width * 0.08 && $0.box.minY >= point.y && $0.box.minY - point.y <= size.height * 0.07 }
            .min { $0.box.minY < $1.box.minY }?.text
    }

    /// Whether the screen asks for a password or PIN in a field, which Remy never types.
    static func asksForPassword(_ texts: [PhoneText]) -> Bool {
        texts.contains { ["password", "enter password", "apple account password", "passcode", "pin", "enter pin", "enter your pin"].contains(plain($0.text)) }
    }
}

/// Which phone steps need the person's yes or their own hands, judged from
/// the tap target's label and the screen around it.
enum PhoneSafety {
    /// A tap target that sends, pays, buys, deletes, approves or posts.
    static let consequential = #/(?i)\b(send|pay|buy|purchase|checkout|check out|place order|order now|order again|reorder|confirm order|request|book|confirm|approve|accept|deny|post|publish|share|tweet|upload|delete|remove|erase|clear all|transfer|withdraw|tip|donate|subscribe|submit|sign out|log out|unlock|disarm|it'?s me|slide to|swipe to)\b/#
    /// A tap target that pays, deletes or changes sign-in or security, so his yes to it takes a tap whatever else it says.
    static let protected = #/(?i)\b(pay|buy|purchase|checkout|check out|place order|order now|order again|reorder|confirm order|request|book|transfer|withdraw|tip|donate|subscribe|delete|remove|erase|clear all|sign out|log out|unlock|disarm|approve|deny|it'?s me|slide to|swipe to)\b/#
    /// A button that only goes ahead with whatever the screen is about.
    static let proceed = #/(?i)^(continue|next|done|ok|okay|yes|go|agree|got it|→|›|>)$/#
    /// Screens where going ahead has consequences, and what they're about, for the question.
    static let contexts: [(pattern: Regex<Substring>, about: String)] = [
        (#/(?i)\b(?:are you trying to sign in|approve sign[- ]in|sign[- ]in request|login request|is (?:this|it) you|verify it'?s you|enter the number)/#, "a sign-in approval"),
        (#/(?i)\b(?:total|checkout|payment|pay with|place order|send money|purchase|subscription)\b/#, "a payment or order"),
        (#/(?i)\b(?:delete|erase|are you sure)\b/#, "a delete"),
        (#/(?i)\b(?:new post|share to|caption|publish)\b/#, "a post"),
    ]
    /// A control that is plainly a message's Send, the only label a chat's own words are left out for.
    static let sendLabel = #/(?i)^send( message)?$/#
    /// A compose box's placeholder ("iMessage", Slack's "Message #general",
    /// "Signal message"), where an unlabeled button near the bottom right is Send.
    static let compose = #/(?i)^(imessage|text message|rcs message|signal message|message|message( .+|…|\.\.\.)|type a message|(add a comment|write a (message|reply|comment)|send a message|reply)( .+|…|\.\.\.)?)$/#
    /// A mail compose screen, whose Send arrow sits at the top right.
    static let composeScreen = #/(?i)^(cc\/bcc(, from)?:?|subject:.*)$/#

    static func composing(_ texts: [PhoneText]) -> Bool {
        texts.contains { $0.text.contains(compose) || $0.text.contains(composeScreen) }
    }

    /// Whether text just typed is a message being written, which Return or a
    /// tap in the Send corner would send: a compose box showed before it was
    /// typed, or it landed in the bottom 40% of the screen, where chat apps
    /// keep theirs, or it can't be seen at all.
    static func drafting(_ text: String, before: [PhoneText], after: [PhoneText], size: CGSize) -> Bool {
        if composing(before) { return true }
        let tail = PhoneScreen.plain(String(text.suffix(24)))
        let lines = after.filter { PhoneScreen.plain($0.text).contains(tail) }
        return lines.isEmpty || lines.contains { $0.box.maxY > size.height * 0.6 }
    }

    /// Where Send sits once something is typed: the bottom right (chats) or the top right (mail).
    static func sendCorner(_ point: CGPoint, size: CGSize) -> Bool {
        point.x > size.width * 0.6 && (point.y > size.height * 0.75 || point.y < size.height * 0.16)
    }

    /// What the person must do on the phone itself, when a step needs Face ID, the camera or the microphone.
    static func handoff(_ label: String?) -> String? {
        guard let label = label.map(PhoneScreen.plain) else { return nil }
        if label.contains(#/\b(face id|touch id)\b/#) {
            return "That needs Face ID, which doesn't work through iPhone Mirroring. Ask him to do it on his phone and lock it again, then I'll carry on."
        }
        if label.contains(#/\b(scan|qr code|camera|take (a )?photo|record video|video call)\b/#) {
            return "That needs the iPhone's camera, which doesn't work through iPhone Mirroring. Ask him to do that part on his phone."
        }
        if label.contains(#/^(call|facetime|facetime audio|voice call|voice message|record|dictate|hold to talk)$|\bcall (back|now)\b/#) {
            return "That needs the iPhone's microphone, which doesn't work through iPhone Mirroring. Ask him to do that part on his phone."
        }
        return nil
    }

    /// The question before a sideways swipe or drag across a third of the
    /// screen or more, which on a list row deletes or archives it.
    static func sideways(from: CGPoint, to: CGPoint, size: CGSize, app: String?) -> String? {
        let (dx, dy) = (abs(to.x - from.x), abs(to.y - from.y))
        guard dx > dy, dx >= size.width / 3 else { return nil }
        return "Swipe across your iPhone\(app.map { " in \($0)" } ?? "")? On a list row, a swipe can delete or archive it."
    }

    /// The question to ask before a step, or nil when it just runs. "tap",
    /// "long_press" and "drag" carry the target's text in label (nil for an
    /// unlabeled spot) at point in a capture of size; "type" and "submit"
    /// are typing and pressing Return. drafted means text was typed into a
    /// message and not sent yet, so Return or a tap in the Send corner asks
    /// whatever the screen shows; draftedElsewhere means that draft was typed
    /// in another app, or something was tapped since, so this screen may not be
    /// its composer. In a composer, only a control plainly labeled Send leaves
    /// out a delete or post the chat mentions: Return or an unlabeled press
    /// could land on a dialog in front of it, and payment and sign-in wording
    /// always counts, since OCR can't tell a chat from a checkout or an
    /// approval behind it. The status bar (the top 7%) never counts, so
    /// the question stays the same from one look to the next.
    static func question(action: String, label: String?, point: CGPoint?, size: CGSize, screen: [PhoneText], app: String?, drafted: Bool = false, draftedElsewhere: Bool = false) -> String? {
        let place = app.map { " in \($0)" } ?? ""
        let body = screen.filter { $0.box.minY > size.height * 0.07 }
        let context = contexts.first { context in body.contains { $0.text.contains(context.pattern) } }?.about
        let composing = composing(body)
        let chat = (composing || (drafted && !draftedElsewhere)) && (context == "a delete" || context == "a post")
        let approval = context == "a sign-in approval"
        let target = label.map { "“" + $0.replacingOccurrences(of: "“", with: "\"").replacingOccurrences(of: "”", with: "\"") + "”" } ?? "the unlabeled button"
        switch action {
        case "type":
            return approval ? "Type that on your iPhone\(place), on a sign-in approval?" : nil
        case "submit":
            if let context { return "Press Return on your iPhone\(place), on a screen showing \(context)?" }
            return composing || drafted ? "Press Return to send what's typed on your iPhone\(place)?" : nil
        default:
            if let label, label.contains(consequential) || !Consequence.all(control: label).isEmpty {
                let shown = chat && label.contains(sendLabel) ? nil : context
                return "Tap \(target) on your iPhone\(place)" + (shown.map { ", on a screen showing \($0)" } ?? "") + "?"
            }
            if approval { return "Tap \(target) on your iPhone\(place), on a sign-in approval?" }
            let corner = point.map { drafted ? sendCorner($0, size: size) : label == nil && composing && $0.y > size.height * 0.75 && $0.x > size.width * 0.6 } ?? false
            if let context, label.map({ $0.contains(proceed) }) ?? true {
                return "Tap \(target) on your iPhone\(place), on a screen showing \(context)?"
            }
            return corner ? "Tap what looks like Send on your iPhone\(place)?" : nil
        }
    }
}

/// The owner's iPhone, driven through macOS iPhone Mirroring: read its
/// screen with Vision, open apps through Spotlight, and tap, type, swipe,
/// scroll and drag in the Mirroring window in the background, the way
/// cua-driver drives Mac apps. One phone, so one step at a time, whoever asks.
///
/// Safety runs here whatever the brain asks: money apps stay blocked until
/// he allows them one by one, however the phone gets to them; a tap whose
/// label or screen sends, pays, buys, deletes, approves or posts asks him
/// first, and so does Return or Send after typing a message; nothing is typed on a
/// password or passcode screen; Face ID, camera and microphone steps go back
/// to him; a permission prompt on the phone is his to answer; typed text
/// never stays on the clipboard. Screenshots are deleted as soon as they're
/// read, and BrainLink keeps phone calls out of the request log.
@MainActor
final class Phone {
    static let shared = Phone()
    static let names: Set<String> = ["phone_read", "phone_open", "phone_tap", "phone_type", "phone_swipe", "phone_scroll", "phone_drag", "phone_go"]
    static let bundleID = "com.apple.ScreenContinuity"
    /// macOS 27.3 drops background input into the Mirroring window (mirroir-mcp #84), so input there takes the screen.
    static let backgroundInputEnds = OperatingSystemVersion(majorVersion: 27, minorVersion: 3, patchVersion: 0)
    /// How long he must have been away before Remy takes the screen.
    static let idleNeeded = 120.0

    /// The app Remy last opened on the phone, until it goes elsewhere.
    fileprivate(set) var app: String?
    /// Where phone_go last put the phone, until a step may have left it.
    enum Place { case home, switcher, spotlight }
    fileprivate(set) var place: Place?
    /// Text was typed into a message and hasn't been sent. Leaving the app
    /// keeps the draft on the phone, so this holds until Return or Send runs.
    fileprivate var draft = false
    /// The app the draft was typed in.
    fileprivate var draftApp: String?
    /// What a typing step typed before asking to press Return. The yes
    /// repeats that step, which must not type it twice.
    fileprivate var held: String?
    private var queue: Task<Void, Never>?

    typealias Confirm = (String) -> NodeResult?

    func run(_ tool: String, _ args: [String: JSONValue], hands: PhoneHands, settings: PhoneSettings,
             confirm: @escaping Confirm, claim: @escaping (Int32) throws -> Void) async -> NodeResult {
        let previous = queue
        let work = Task { @MainActor () -> NodeResult in
            await previous?.value
            return await self.perform(tool, args, hands: hands, settings: settings, confirm: confirm, claim: claim)
        }
        queue = Task { _ = await work.value }
        return await work.value
    }

    fileprivate struct Stop: Error { let result: NodeResult }

    private func perform(_ tool: String, _ args: [String: JSONValue], hands: PhoneHands, settings: PhoneSettings,
                         confirm: @escaping Confirm, claim: (Int32) throws -> Void) async -> NodeResult {
        let held = self.held
        self.held = nil
        guard settings.enabled else { return .failed("iPhone control is off on this Mac.") }
        guard Self.names.contains(tool) else { return .failed("This Mac has no phone tool called \(tool).") }
        let pid: Int32, window: Int
        switch hands.window() {
        case .notRunning: return .failed("iPhone Mirroring isn't open. Ask him to open it on the Mac with his iPhone locked and nearby.")
        case .hidden: return .failed("iPhone Mirroring is minimized or hidden. It can sit behind his windows, but it has to be on screen.")
        case .shown(let p, let w): (pid, window) = (p, w)
        }
        do {
            try claim(pid)
            let input = tool != "phone_read" || !(args["app"]?.string ?? "").isEmpty
            let os = hands.macOS, ends = Self.backgroundInputEnds
            if input, (os.majorVersion, os.minorVersion, os.patchVersion) >= (ends.majorVersion, ends.minorVersion, ends.patchVersion),
               hands.idleSeconds() < Self.idleNeeded {
                return .failed("On this macOS, acting on the iPhone takes over the Mac's screen, so I only do it while he's away from the Mac. Tell him, and try again once he's been away a couple of minutes.")
            }
            let shot = try await look(pid, window, hands, input: input)
            let step = Step(phone: self, hands: hands, settings: settings, confirm: confirm, pid: pid, window: window, shot: shot, held: held)
            if ["phone_tap", "phone_type", "phone_swipe", "phone_scroll", "phone_drag"].contains(tool), let stop = step.onBlockedApp(shot) { return stop }
            switch tool {
            case "phone_read": return try await step.read(app: args["app"]?.string, query: args["query"]?.string, look: args["look"]?.bool ?? false)
            case "phone_open": return try await step.open(args["app"]?.string ?? "")
            case "phone_tap": return try await step.tap(args)
            case "phone_type": return try await step.type(args["text"]?.string ?? "", submit: args["submit"]?.bool ?? false)
            case "phone_swipe": return try await step.swipe(args["direction"]?.string ?? "")
            case "phone_scroll": return try await step.scroll(args["direction"]?.string ?? "down", amount: args["amount"]?.integer ?? 5)
            case "phone_drag": return try await step.drag(args)
            default: return try await step.go(args["to"]?.string ?? "")
            }
        } catch let stop as Stop {
            return stop.result
        } catch let taken as AppTaken {
            return NodeResult(ok: false, error: taken.errorDescription, busy: (taken.app, taken.run))
        } catch {
            return .failed("The iPhone step didn't go through: \(error.localizedDescription)")
        }
    }

    /// A fresh capture and its text, refused when Mirroring can't be used.
    /// A permission prompt may be read, never acted on.
    fileprivate func look(_ pid: Int32, _ window: Int, _ hands: PhoneHands, input: Bool) async throws -> PhoneShot {
        let (png, image) = try await hands.capture(pid: pid, window: window)
        let shot = PhoneShot(size: CGSize(width: image.width, height: image.height), texts: try await hands.recognize(image), png: png)
        switch PhoneScreen.problem(shot.texts) {
        case .inUse?: throw Stop(result: .failed("His iPhone is unlocked and in use, which pauses Mirroring. Ask him to lock it and leave it near the Mac, then try again."))
        case .notConnected?: throw Stop(result: .failed("iPhone Mirroring isn't connected. Ask him to click its window to reconnect (it may ask for his Mac password), then try again."))
        case .auth?: throw Stop(result: .failed("His iPhone is asking for Face ID or its passcode, which I can't do through Mirroring and never type. Ask him to do it on the phone and lock it again, then I'll carry on."))
        case .permission? where input: throw Stop(result: .failed("His iPhone is showing a permission prompt (an app asking for access). That's his to answer on the phone; I never answer those."))
        default: return shot
        }
    }

    fileprivate func opened(_ name: String?, at place: Place? = nil) { (app, self.place) = (name, place) }
}

/// One phone step, on one fresh look at the screen.
@MainActor
private struct Step {
    let phone: Phone
    let hands: PhoneHands
    let settings: PhoneSettings
    let confirm: Phone.Confirm
    let pid: Int32
    let window: Int
    let shot: PhoneShot
    let held: String?

    func read(app: String?, query: String?, look: Bool) async throws -> NodeResult {
        var shot = self.shot
        var opened = ""
        if let app, !app.isEmpty {
            let result = try await open(app)
            guard result.ok else { return result }
            shot = try await phone.look(pid, window, hands, input: false)
            opened = "\(phone.app ?? app) is open. "
        }
        if let stop = onBlockedApp(shot) { return stop }
        let lines = PhoneScreen.lines(shot.texts, query: query)
        let source = phone.app.map { " (last opened app: \($0))" } ?? ""
        var text = opened + "iPhone screen\(source), \(Int(shot.size.width))×\(Int(shot.size.height)) px. "
        if !lines.isEmpty {
            text += "Text top to bottom, with tap points: " + describe(lines.prefix(80))
        } else if let query {
            text += "Nothing on screen matches “\(query)”. Text on screen: " + describe(PhoneScreen.lines(shot.texts, query: nil).prefix(40))
        } else {
            text += "No text on screen."
        }
        return NodeResult(text: text, image: look ? shot.png.base64EncodedString() : nil)
    }

    func open(_ asked: String) async throws -> NodeResult {
        let name = asked.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty else { return .failed("Which app?") }
        if let blocked = settings.blockedApp(name) { return blockedResult(blocked) }
        try await hands.press(pid: pid, window: window, keys: ["cmd", "3"])
        await hands.pause(ms: 800)
        try await typeKeys(name)
        await hands.pause(ms: 1200)
        let results = try await phone.look(pid, window, hands, input: true)
        let exact = results.texts.filter { PhoneScreen.plain($0.text) == PhoneScreen.plain(name) }
        guard let hit = exact.min(by: { $0.box.height < $1.box.height }) else {
            try await hands.press(pid: pid, window: window, keys: ["cmd", "1"])
            return .failed("Spotlight on his iPhone found no app called \(name).")
        }
        try await hands.tap(pid: pid, window: window, at: hit.center)
        await hands.pause(ms: 1500)
        let now = try await phone.look(pid, window, hands, input: false)
        if now.texts.filter({ PhoneScreen.plain($0.text) == PhoneScreen.plain(name) }).count == exact.count, exact.count > 1 {
            try await hands.press(pid: pid, window: window, keys: ["cmd", "1"])
            return .failed("Spotlight on his iPhone showed \(name), but tapping it didn't open it.")
        }
        phone.opened(hit.text)
        return NodeResult(text: "Opened \(hit.text) on his iPhone. The screen shows: " + describe(PhoneScreen.lines(now.texts, query: nil).prefix(30)))
    }

    func tap(_ args: [String: JSONValue]) async throws -> NodeResult {
        let long = args["long"]?.bool ?? false
        let point: CGPoint, label: String?
        if let text = args["text"]?.string, !text.isEmpty {
            let hits = PhoneScreen.find(text, in: shot.texts)
            guard !hits.isEmpty else {
                return .failed("No “\(text)” on the iPhone screen. Text on screen: " + describe(PhoneScreen.lines(shot.texts, query: nil).prefix(40)))
            }
            let index = args["index"]?.integer ?? (hits.count == 1 ? 1 : 0)
            guard hits.indices.contains(index - 1) else {
                return .failed("“\(text)” shows \(hits.count) times: " + describe(hits) + ". Pass index (1 is the top one) or tap by point.")
            }
            (point, label) = (hits[index - 1].center, hits[index - 1].text)
        } else if let x = args["x"]?.double, let y = args["y"]?.double {
            point = scaled(CGPoint(x: x, y: y), args)
            guard point.x >= 0, point.y >= 0, point.x <= shot.size.width, point.y <= shot.size.height else {
                return .failed("That point is outside the iPhone screen (\(Int(shot.size.width))×\(Int(shot.size.height)) px).")
            }
            label = PhoneScreen.label(at: point, in: shot.texts)
        } else {
            return .failed("Tap needs the text to tap, or x and y from the last read.")
        }
        if let stop = guarded(action: long ? "long_press" : "tap", label: label, point: point) { return stop }
        if phone.draft { PhoneSafety.sendCorner(point, size: shot.size) ? (phone.draft = false) : (phone.draftApp = nil) }
        phone.place = nil
        let name = label.map { "“" + $0 + "”" } ?? "(\(Int(point.x)), \(Int(point.y)))"
        if long { return try await gesture(done: "Long-pressed \(name)", doing: "Long-pressing \(name)", from: point, to: point, ms: 900) }
        try await hands.tap(pid: pid, window: window, at: point)
        return try await settled("Tapped \(name)")
    }

    func type(_ text: String, submit: Bool) async throws -> NodeResult {
        guard !text.isEmpty || submit else { return .failed("What should I type?") }
        guard !text.contains("\n") else { return .failed("Type one line at a time; pass submit to press Return.") }
        if PhoneScreen.asksForPassword(shot.texts) {
            return .failed("Refused: this iPhone screen asks for a password or PIN, and I never type those. He can type it on the phone.")
        }
        let launch = submit && (phone.place != nil || !PhoneSafety.composing(shot.texts))
        if launch, let blocked = settings.blockedName(text) { return returnBlocked(blocked) }
        if !text.isEmpty, let question = PhoneSafety.question(action: "type", label: nil, point: nil, size: shot.size, screen: shot.texts, app: phone.app),
           let stop = confirm(question) { return stop }
        var now = shot
        if !text.isEmpty, held != text {
            try await typeKeys(text)
            await hands.pause(ms: 700)
            now = try await phone.look(pid, window, hands, input: false)
            if PhoneSafety.drafting(text, before: shot.texts, after: now.texts, size: now.size) { (phone.draft, phone.draftApp) = (true, phone.app) }
        }
        if submit {
            if launch, let blocked = now.texts.lazy.compactMap({ settings.blockedName($0.text) }).first { return returnBlocked(blocked) }
            if let question = PhoneSafety.question(action: "submit", label: nil, point: nil, size: now.size, screen: now.texts, app: phone.app,
                                                   drafted: phone.draft, draftedElsewhere: phone.draft && (phone.draftApp == nil || phone.draftApp != phone.app)) {
                if let stop = confirm(question) {
                    if !text.isEmpty { phone.held = text }
                    return stop
                }
            }
            try await hands.press(pid: pid, window: window, keys: ["return"])
            (phone.draft, phone.place) = (false, nil)
            await hands.pause(ms: 700)
            now = try await phone.look(pid, window, hands, input: false)
        }
        let tail = PhoneScreen.plain(String(text.suffix(24)))
        let seen = submit || now.texts.contains { PhoneScreen.plain($0.text).contains(tail) }
        let did = [text.isEmpty ? nil : "Typed \(text.count) characters", submit ? "pressed Return" : nil].compactMap { $0 }.joined(separator: " and ")
        return NodeResult(text: did + (seen ? "." : ", but I can't see the text on screen; check the field had focus.")
                          + " The screen shows: " + describe(PhoneScreen.lines(now.texts, query: nil).prefix(30)))
    }

    func swipe(_ direction: String) async throws -> NodeResult {
        let (w, h) = (shot.size.width, shot.size.height)
        let ends: [String: (CGPoint, CGPoint)] = [
            "left": (CGPoint(x: w * 0.8, y: h / 2), CGPoint(x: w * 0.2, y: h / 2)),
            "right": (CGPoint(x: w * 0.2, y: h / 2), CGPoint(x: w * 0.8, y: h / 2)),
            "up": (CGPoint(x: w / 2, y: h * 0.75), CGPoint(x: w / 2, y: h * 0.25)),
            "down": (CGPoint(x: w / 2, y: h * 0.25), CGPoint(x: w / 2, y: h * 0.75)),
        ]
        guard let (from, to) = ends[direction] else { return .failed("Swipe left, right, up or down.") }
        if let question = PhoneSafety.sideways(from: from, to: to, size: shot.size, app: phone.app), let stop = confirm(question) { return stop }
        try await hands.drag(pid: pid, window: window, from: from, to: to, ms: 250, foreground: false)
        return try await settled("Swiped \(direction)")
    }

    func scroll(_ direction: String, amount: Int) async throws -> NodeResult {
        guard ["up", "down", "left", "right"].contains(direction) else { return .failed("Scroll up, down, left or right.") }
        try await hands.scroll(pid: pid, window: window, at: CGPoint(x: shot.size.width / 2, y: shot.size.height / 2),
                               direction: direction, amount: max(1, min(amount, 25)))
        return try await settled("Scrolled \(direction)")
    }

    func drag(_ args: [String: JSONValue]) async throws -> NodeResult {
        guard let fx = args["from_x"]?.double, let fy = args["from_y"]?.double, let tx = args["to_x"]?.double, let ty = args["to_y"]?.double else {
            return .failed("A drag needs from_x, from_y, to_x and to_y from the last read.")
        }
        let from = scaled(CGPoint(x: fx, y: fy), args), to = scaled(CGPoint(x: tx, y: ty), args)
        let label = PhoneScreen.label(at: from, in: shot.texts)
        if let stop = guarded(action: "drag", label: label, point: from) { return stop }
        if let question = PhoneSafety.sideways(from: from, to: to, size: shot.size, app: phone.app), let stop = confirm(question) { return stop }
        phone.place = nil
        let name = label.map { "“" + $0 + "”" } ?? "from (\(Int(from.x)), \(Int(from.y)))"
        return try await gesture(done: "Dragged \(name)", doing: "Dragging \(name)", from: from, to: to, ms: 600)
    }

    func go(_ to: String) async throws -> NodeResult {
        switch to {
        case "home":
            try await hands.press(pid: pid, window: window, keys: ["cmd", "1"])
            phone.opened(nil, at: .home)
            return try await settled("Went to the Home Screen")
        case "app_switcher":
            try await hands.press(pid: pid, window: window, keys: ["cmd", "2"])
            phone.opened(nil, at: .switcher)
            return try await settled("Opened the App Switcher")
        case "spotlight":
            try await hands.press(pid: pid, window: window, keys: ["cmd", "3"])
            phone.opened(nil, at: .spotlight)
            return try await settled("Opened Spotlight")
        case "back":
            phone.place = nil
            let (w, h) = (shot.size.width, shot.size.height)
            let back = shot.texts.first { line in
                line.box.minY > h * 0.04 && line.box.maxY < h * 0.16 && line.box.minX < w * 0.4
                    && (line.text.hasPrefix("<") || line.text.hasPrefix("‹") || PhoneScreen.plain(line.text) == "back")
            }
            if let back {
                try await hands.tap(pid: pid, window: window, at: back.center)
                return try await settled("Went back (tapped “\(back.text)”)")
            }
            try await hands.drag(pid: pid, window: window, from: CGPoint(x: 2, y: h / 2), to: CGPoint(x: w * 0.7, y: h / 2), ms: 300, foreground: false)
            return try await settled("Went back (swiped from the left edge)")
        default:
            return .failed("Go home, back, app_switcher or spotlight.")
        }
    }

    // MARK: helpers

    /// Refused while the screen seems to belong to a blocked app, however it
    /// was opened. Not on the Home Screen, in Spotlight or in the App
    /// Switcher, where app names are only labels.
    func onBlockedApp(_ shot: PhoneShot) -> NodeResult? {
        guard phone.place == nil, let app = settings.blockedScreen(shot.texts, size: shot.size) else { return nil }
        return .failed("Refused: his iPhone looks like it's showing \(app), which is blocked (money apps are, until he allows one in Remy's settings, phone.allowedApps). Go home before anything else.")
    }

    /// The checks every tap and drag passes: blocked apps, Face ID, camera
    /// and microphone handoffs, and his yes for a consequential step.
    private func guarded(action: String, label: String?, point: CGPoint) -> NodeResult? {
        if let app = phone.app, let blocked = settings.blockedApp(app) { return blockedResult(blocked) }
        if let label, let blocked = settings.blockedApp(label) { return blockedResult(blocked) }
        let icon = PhoneScreen.iconLabel(below: point, in: shot.texts, size: shot.size)
        if let icon, let blocked = settings.blockedApp(icon) { return blockedResult(blocked) }
        if phone.place == .switcher || phone.place == .spotlight, let blocked = shot.texts.lazy.compactMap({ settings.blockedName($0.text) }).first {
            return .failed("Refused: \(blocked) shows in the \(phone.place == .switcher ? "App Switcher" : "Spotlight results"), and it's blocked on his iPhone, so I don't tap there while it does. Open apps with phone_open instead.")
        }
        if phone.place == .home, label == nil, icon == nil {
            return .failed("Refused: that spot on the Home Screen has no app name under it (the Dock or a widget), so I can't tell it isn't a blocked app. Open apps with phone_open instead.")
        }
        if let handoff = PhoneSafety.handoff(label) { return .failed(handoff) }
        guard let question = PhoneSafety.question(action: action, label: label, point: point, size: shot.size, screen: shot.texts, app: phone.app,
                                                  drafted: phone.draft, draftedElsewhere: phone.draft && (phone.draftApp == nil || phone.draftApp != phone.app)) else { return nil }
        return confirm(question)
    }

    /// A long press or drag: in the background first; when the screen didn't
    /// change, once more in the foreground, which takes his screen for about
    /// a second, so only while he's away or after he says yes.
    private func gesture(done: String, doing: String, from: CGPoint, to: CGPoint, ms: Int) async throws -> NodeResult {
        try await hands.drag(pid: pid, window: window, from: from, to: to, ms: ms, foreground: false)
        await hands.pause(ms: 700)
        let after = try await phone.look(pid, window, hands, input: false)
        if after.texts.map(\.text) != shot.texts.map(\.text) {
            return NodeResult(text: "\(done). The screen shows: " + describe(PhoneScreen.lines(after.texts, query: nil).prefix(30)))
        }
        if hands.idleSeconds() < Phone.idleNeeded, let stop = confirm("\(doing) on your iPhone needs your screen for about a second. Okay?") { return stop }
        try await hands.drag(pid: pid, window: window, from: from, to: to, ms: ms, foreground: true)
        return try await settled("\(done) (taking the Mac's pointer for a second)")
    }

    /// Types as keys, and puts the clipboard back if anything put text on it meanwhile.
    private func typeKeys(_ text: String) async throws {
        let count = hands.clipboardCount
        let saved = hands.clipboardItems()
        defer { if hands.clipboardCount != count { hands.restoreClipboard(saved) } }
        try await hands.type(pid: pid, window: window, text)
    }

    /// What a step did, once the screen settles, and whether it changed.
    private func settled(_ done: String) async throws -> NodeResult {
        await hands.pause(ms: 700)
        let after = try await phone.look(pid, window, hands, input: false)
        let changed = after.texts.map(\.text) != shot.texts.map(\.text)
        return NodeResult(text: "\(done)." + (changed ? "" : " The screen didn't change, so it may not have landed.")
                          + " The screen shows: " + describe(PhoneScreen.lines(after.texts, query: nil).prefix(30)))
    }

    /// A point from a read whose capture was width wide, in this capture's pixels.
    private func scaled(_ point: CGPoint, _ args: [String: JSONValue]) -> CGPoint {
        guard let width = args["width"]?.double, width > 0, width != shot.size.width else { return point }
        let scale = shot.size.width / width
        return CGPoint(x: point.x * scale, y: point.y * scale)
    }

    private func returnBlocked(_ app: String) -> NodeResult {
        .failed("Refused: Return here could open \(app), which is blocked on his iPhone (money apps are, until he allows one in Remy's settings, phone.allowedApps).")
    }

    private func blockedResult(_ app: String) -> NodeResult {
        .failed("Refused: \(app) is blocked on his iPhone (money apps are, until he allows one in Remy's settings, phone.allowedApps).")
    }

    private func describe<S: Sequence>(_ lines: S) -> String where S.Element == PhoneText {
        lines.map { "“" + $0.text + "” (\(Int($0.center.x)), \(Int($0.center.y)))" }.joined(separator: "; ")
    }
}
