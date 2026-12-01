import AppKit
import ApplicationServices
import CoreServices
import CryptoKit
import Foundation
import os

/// One tool call's answer to the brain. `consent` is the question to ask
/// before a consequential step, and `consentToken` its key, which the brain
/// sends back as `approval` once the person answers (LocalConsent).
struct NodeResult: Sendable {
    var ok = true
    var text: String?
    var image: String?
    var consent: String?
    var consentToken: String?
    /// What answers `consent`: "spoken" (his spoken yes) or "tap" (Approve, or a typed yes).
    var consentTier: String?
    var error: String?
    /// The app another run is working in, and that run, when this call didn't start because of it.
    var busy: (app: String, run: String)?
    /// cua-driver's own verdict on a write ("confirmed" when it read the change back), so the brain knows which "done" needs a check.
    var effect: String?
    /// The write may have happened but couldn't be confirmed, so neither Live nor the brain runs it again.
    var unsure = false
    var didScroll = false
    /// For a brain without `reads_unsure`: main's done text when main reported this write done, else main's failure.
    var legacyDone: String?
    var typingMethod: String?
    var typingVerification: String?
    var resultCode: String?

    static func failed(_ error: String) -> NodeResult { NodeResult(ok: false, error: error) }
    static func unsure(_ error: String) -> NodeResult { NodeResult(ok: false, error: error, unsure: true) }

    var json: [String: Any] {
        var out: [String: Any] = ["ok": ok]
        if let text { out["text"] = text }
        if let image { out["image"] = image }
        if let consent { out["consent"] = consent }
        if let consentToken { out["consent_token"] = consentToken }
        if let consentTier { out["consent_tier"] = consentTier }
        if let error { out["error"] = error }
        if let busy { out["busy"] = ["app": busy.app, "run": busy.run] }
        if let effect { out["effect"] = effect }
        if unsure { out["unsure"] = true }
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
    static let passthrough = MacCuaReleaseCut.readableTools
    /// cua-driver session label; a new one after each run, since an ended session rejects later calls.
    private var session = "remy"
    /// The agent run these tools work for when the brain runs several at once; nil for the Mac's own tools.
    let run: AgentRun?
    /// The run is over: a call still in flight can't open a new session or claim a window for it.
    private var finished = false

    /// The questions this Mac asked and the yes it saw; tests pass their own.
    let consent: LocalConsent
    /// This run stopped on a question to the person, so the run that carries his yes takes its window reads (`handOff`).
    private(set) var asked = false
    var showRemyView: ((HomeWindow.View, @escaping () -> Bool) async -> NodeResult)?

    private let fixtureConnect: (@MainActor () async throws -> CuaConnection)?

    init(run: AgentRun? = nil, consent: LocalConsent = .shared,
         fixtureConnect: (@MainActor () async throws -> CuaConnection)? = nil) {
        self.run = run
        self.consent = consent
        self.fixtureConnect = fixtureConnect
        if let run { session = run.session }
    }
    /// The long edge of the screenshots the brain sees: small enough to keep a
    /// GPT-6.2 call near a few cents, sharp enough to read a page.
    private static let screenshotEdge = 1280

    private var connection: CuaConnection?
    private let integrations = AppIntegrations.live
    /// Element labels from the last accessibility reads, by element token,
    /// so a press by token is checked against what it presses.
    private var labels: [String: String] = [:]
    /// Where those elements sit (screen points), in which window of which
    /// app, so a type cua-driver won't deliver by element can go to the
    /// field's position instead.
    private var fields: [String: (pid: Int, window: Int, rect: CGRect, origin: CGPoint?, secure: Bool)] = [:]
    /// Where those elements sit in their window's screenshot pixels, the space of a pixel drag, so a drag is judged by
    /// what it drops on.
    private var pixels: [String: CGRect] = [:]
    /// The newest read of each window, by window id: a pixel drag is judged only by it, since positions go stale with
    /// every scroll or relayout.
    private var latestRead: [Int: String] = [:]
    /// The cua-driver snapshots this run's own window reads returned. cua-driver accepts any live element
    /// token, whichever session read it, so a run that guesses or borrows another run's token could act
    /// in that run's window; a run may use only tokens from its own snapshots.
    private var snapshots: Set<String> = []
    /// The app each of those snapshots read, so a token names its app even when its element came without a frame.
    private var snapshotApps: [String: Int32] = [:]
    /// The last few reads Eyes made of the window he was looking at, newest
    /// last, so a badge he answers after Eyes read again still resolves. Any
    /// run may press their elements: he chose that element with his eyes, and
    /// a press still asks first exactly as it would from the run's own read.
    private static var gazeReads: [(state: JSONValue, pid: Int, window: Int)] = []
    // MARK: cua-driver

    func cua() async throws -> CuaConnection {
        if finished { throw RunEnded() }
        if let fixtureConnect { return try await fixtureConnect() }
        if let connection, await connection.connected {
            if finished { throw RunEnded() }
            return connection
        }
        let socket = try await CuaDaemonHost.shared.socket()
        if finished { throw RunEnded() }
        let fresh = CuaConnection()
        try await fresh.connect(socket: socket)
        if finished {
            await fresh.close()
            throw RunEnded()
        }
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

    private static var clipboardInUse = false
    private static let clipboardTools: Set<String> = ["type_text", "clipboard_read", "clipboard_write",
                                                       "run_steps", "computer", "click", "double_click", "right_click",
                                                       "press_key", "hotkey", "invoke_menu"]

    func run(_ tool: String, _ args: [String: JSONValue], onMinimized: ((Windows.MinimizedWindow) -> Void)? = nil) async -> NodeResult {
        guard !finished, !Task.isCancelled else { return .failed("This request was stopped or ended.") }
        guard !MacCuaReleaseCut.blocks(tool, args) else { return .failed(MacCuaReleaseCut.refusal) }
        let usesClipboard = Self.clipboardTools.contains(tool) || Phone.names.contains(tool)
        if usesClipboard {
            guard !Self.clipboardInUse else { return .failed("I was finishing another clipboard action, so this one didn't start.") }
            Self.clipboardInUse = true
        }
        defer { if usesClipboard { Self.clipboardInUse = false } }
        var result = await perform(tool, args, onMinimized: onMinimized)
        if result.ok, Self.screenTools.contains(tool) || Self.passthrough.contains(tool),
           result.text?.contains("Mission Control") != true, MissionControl.isOpen {
            result.text = (result.text ?? "Done.") + MissionControl.coveringNote
        }
        return result
    }

    /// Tools whose effect he sees on screen, so a report after one says when
    /// Mission Control covers it.
    private static let screenTools: Set<String> = ["computer", "open_app", "open_url", "window", "scroll_page", "scroll_until"]

    private func perform(_ tool: String, _ args: [String: JSONValue], onMinimized: ((Windows.MinimizedWindow) -> Void)?) async -> NodeResult {
        var args = args
        args.removeValue(forKey: "agent")
        args.removeValue(forKey: "private")
        args.removeValue(forKey: "approved")
        let approval = args.removeValue(forKey: "approval")?.string
        let tier: LocalConsent.Tier = Self.tapSteps.contains(tool) ? .tap : .spoken
        let confirm = { [unowned self] (question: String) in self.confirm(question, step: tool, approval: approval, tier: tier) }
        do {
            switch tool {
            case "computer": return try await computer(args["action"] ?? .null)
            case "open_app":
                let name = args["name"]?.string ?? ""
                if Self.namesRemy(name) { return .failed(Self.ownWindowRefusal) }
                return try await openApp(name, background: args["background"]?.bool ?? false)
            case "remy_show_view":
                guard let view = args["view"]?.string.flatMap(HomeWindow.View.init(rawValue:)) else { return .failed("Choose Remy Home, Settings, Chat, or Activity.") }
                guard let showRemyView else { return .failed("Remy's window isn't available here.") }
                return await showRemyView(view) { [weak self] in self?.finished == false }
            case "open_url":
                return try await openURL(args["url"]?.string ?? "", app: args["app"]?.string, background: args["background"]?.bool ?? false, newTab: args["new_tab"]?.bool ?? false,
                                         approval: approval)
            case "spotify_play":
                let query = args["query"]?.string ?? ""
                return await spotifyPlay(uri: args["uri"]?.string, track: args["track"]?.string ?? query)
            case "media": return await media(args["key"]?.string ?? "")
            case "now_playing": return await nowPlaying()
            case "dark_mode": return await darkMode(args["on"]?.bool ?? true)
            case "new_note": return await newNote(title: args["title"]?.string ?? "", body: args["body"]?.string ?? "")
            case "new_event": return await newEvent(args)
            case "switch_desktop": return await Desktops.go(to: args["to"]?.string ?? "next")
            case "mission_control": return args["open"]?.bool == false ? await MissionControl.closeReport() : await MissionControl.open()
            case "window":
                if Self.namesRemy(args["app"]?.string) || Self.namesRemy(args["other_app"]?.string)
                    || (args["app"] == nil && NSWorkspace.shared.frontmostApplication?.processIdentifier == ProcessInfo.processInfo.processIdentifier) {
                    return .failed(Self.ownWindowRefusal)
                }
                let wait = args["wait_for_window"]?.bool == true
                if args["action"]?.string == "side_by_side" {
                    return try Windows.sideBySide(left: args["app"]?.string, right: args["other_app"]?.string) { try claim($0) }
                }
                if wait, let name = args["app"]?.string, Self.isBrowser(name), let browser = Self.handler(for: "https://example.com") {
                    args["app"] = .string(browser)
                }
                if (run != nil || wait), case .success(let app) = Windows.application(named: args["app"]?.string) {
                    if wait { try await Windows.waitForWindow(app) }
                    guard !finished else { throw RunEnded() }
                    try claim(app.processIdentifier)
                }
                return await Windows.run(args, onMinimized: onMinimized, live: { [unowned self] in !self.finished && !Task.isCancelled }) { [unowned self] question, tier in
                    self.confirm(question, step: tool, approval: approval, tier: tier)
                }
            case "system": return SystemControls.run(args, confirm: confirm)
            case _ where ShortcutsTool.names.contains(tool): return await ShortcutsTool.run(tool, args, confirm: confirm)
            case _ where CalendarTool.names.contains(tool): return await CalendarTool.run(tool, args, confirm: confirm)
            case _ where RemindersTool.names.contains(tool): return await RemindersTool.run(tool, args, integrations)
            case _ where TimersTool.names.contains(tool): return await TimersTool.run(tool, args)
            case _ where SystemToggles.names.contains(tool): return await SystemToggles.run(tool, args, confirm: confirm)
            case _ where MailTool.names.contains(tool):
                return await MailTool.run(tool, args, integrations) { [unowned self] question, send in
                    self.confirm(question, step: "\(tool)|\(Self.digest(send))", approval: approval, tier: tier, quiet: false)
                }
            case _ where MessagesTool.names.contains(tool):
                return await MessagesTool.run(tool, args, confirm: { [unowned self] question, send in
                    self.confirm(question, step: "\(tool)|\(Self.digest(send))", approval: approval, tier: tier, quiet: false)
                }, live: { [unowned self] in !self.finished && !Task.isCancelled },
                   script: { await AppIntegrations.runAppleScriptOutcome($0, arguments: $1) })
            case _ where Phone.names.contains(tool):
                let hands = LivePhoneHands(session: session) { [unowned self] in try await self.cua().callResult($0, arguments: $1) }
                return await Phone.shared.run(tool, args, hands: hands, settings: PhoneSettings(.standard),
                                              confirm: { [unowned self] question in self.confirm(question, step: tool, approval: approval, tier: Self.phoneTier(question)) },
                                              claim: { [unowned self] in try self.claim($0) })
            case "tv_screen":
                try claimTV()
                return await TVScreens.run(args, settings: { TVSettings(.standard) }, active: { !self.finished },
                                           shell: { try await TVLink.shared.screenShell($0, authorize: $1) })
            case _ where TV.names.contains(tool):
                if !TV.reads.contains(tool) { try claimTV() }
                let settings = TVSettings(.standard)
                if settings.brand == TVFound.Brand.samsung.rawValue {
                    return await SamsungTV.run(tool, args, runIsActive: { !self.finished }) { question, step in
                        self.confirm(question, step: step, approval: approval)
                    }
                }
                if settings.brand == TVFound.Brand.lg.rawValue {
                    return await LGWebOS.run(tool, args, runIsActive: { !self.finished }) { question, step in
                        self.confirm(question, step: step, approval: approval)
                    }
                }
                if settings.brand == TVFound.Brand.googleTV.rawValue {
                    return await GoogleTV.run(tool, args, runIsActive: { !self.finished }) { question, step in
                        self.confirm(question, step: step, approval: approval)
                    }
                }
                if tool == "tv_setup", settings.enabled, let address = args["host"]?.string.flatMap(TV.cleanHost),
                   address != settings.host {
                    async let google = GoogleTV.answers(address)
                    async let lg = LGWebOS.answers(address)
                    async let samsung = SamsungTV.identify(address)
                    if await google { return .failed(GoogleTVError.notPaired.localizedDescription) }
                    if await lg { return .failed(LGWebOSError.notPaired.localizedDescription) }
                    if await samsung != nil { return .failed(TizenError.notPaired.localizedDescription) }
                }
                if await Roku.meant(tool, args, settings: settings) { return await Roku.run(tool, args, link: RokuHTTP(), settings: settings, confirm: confirm) }
                return await TV.run(tool, args, tv: TVLink.shared, settings: settings, confirm: confirm)
            case _ where Self.passthrough.contains(tool): return try await passthroughRead(tool, args)
            default: return .failed("This Mac has no tool called \(tool).")
            }
        } catch let taken as AppTaken {
            return NodeResult(ok: false, error: taken.errorDescription, busy: (taken.app, taken.run))
        } catch let uncertain as CuaUncertainOutcome {
            return .unsure(uncertain.localizedDescription)
        } catch {
            Self.log.error("tool_failed \(tool, privacy: .public) \(error.localizedDescription, privacy: .public)")
            return .failed(error.localizedDescription)
        }
    }

    /// The app a call works in, for the buddy: the app its pid, name or
    /// chat points at, else the window Remy works in. Nil when it works in
    /// no app.
    func targetApp(_ tool: String, _ args: [String: JSONValue]) -> String? {
        guard !MacCuaReleaseCut.blocks(tool, args) else { return nil }
        func named(_ pid: Int32?) -> String? { pid.flatMap { NSRunningApplication(processIdentifier: $0)?.localizedName } }
        if let pid = args["pid"]?.integer ?? args["steps"]?.array?.lazy.compactMap({ Self.batchStep($0)?.1["pid"]?.integer }).first {
            return named(Int32(pid))
        }
        switch tool {
        case "window": return try? Windows.application(named: args["app"]?.string).get().localizedName
        case "open_app":
            let asked = args["name"]?.string ?? ""
            if Self.isBrowser(asked) { return Self.handler(for: "https://example.com") }
            if case .one(let found) = AppNames.match(asked, among: AppNames.running.compactMap(\.localizedName) + AppNames.installed) { return found }
            return asked.isEmpty ? nil : asked
        case "open_url":
            if let app = args["app"]?.string, !Self.isBrowser(app) {
                return NSWorkspace.shared.runningApplications.first { $0.localizedName?.localizedCaseInsensitiveContains(app) == true }?.localizedName ?? app
            }
            return Self.handler(for: args["url"]?.string ?? "")
        case "spotify_play": return "Spotify"
        case "new_note": return "Notes"
        case "new_event": return "Calendar"
        case "computer", "scroll_page", "scroll_until": return named(Self.taskWindow(preferring: workingPID)?.pid)
        case _ where CalendarTool.names.contains(tool): return "Calendar"
        case _ where MailTool.names.contains(tool): return "Mail"
        case _ where MessagesTool.names.contains(tool): return "Messages"
        case _ where RemindersTool.names.contains(tool): return "Reminders"
        case "launch_app":
            if let name = args["name"]?.string, !name.isEmpty { return name }
            return args["bundle_id"]?.string.flatMap { NSWorkspace.shared.urlForApplication(withBundleIdentifier: $0) }?.deletingPathExtension().lastPathComponent
        case "list_apps", "list_windows", "clipboard_read", "clipboard_write": return nil
        case _ where Phone.names.contains(tool): return "iPhone"
        case "tv_screen": return "TV"
        case _ where TV.names.contains(tool): return "TV"
        case _ where Self.passthrough.contains(tool): return named(workingPID)
        default: return nil
        }
    }

    private static func handler(for url: String) -> String? {
        URL(string: url).flatMap { NSWorkspace.shared.urlForApplication(toOpen: $0) }?.deletingPathExtension().lastPathComponent
    }

    // MARK: consent

    /// The deny list and the consequential-press check for one step, in the
    /// app with `pid`. `approval` releases exactly that step once, after the
    /// person's own yes on this Mac (LocalConsent). An unlabeled press goes
    /// ahead: screenshots name what the model clicks, and asking about every
    /// unnamed pixel made the old app unusable. Typing that holds a newline
    /// presses Return, so it's checked as Return too.
    private func check(_ tool: String, _ args: [String: JSONValue], label: String?, pid: Int32?, approval: String?, near: (() -> String?)? = nil) async -> NodeResult? {
        guard !finished else { return .failed("This request was stopped or ended.") }
        let decision = CuaPolicy.decide(tool: tool, args: args, elementText: label, standingGrant: true)
        if case .deny(let why) = decision { return .failed(why) }
        if let file = CodeSurfaces.runnable(tool, args, app: pid.flatMap { NSRunningApplication(processIdentifier: $0)?.bundleIdentifier }, label: label),
           let stop = confirm(CodeSurfaces.openQuestion(file), step: "\(tool)|\(pid.map(String.init) ?? "")|runs|\(file)", approval: approval, tier: .tap) { return stop }
        if let pid, let app = NSRunningApplication(processIdentifier: pid), let kind = CodeSurfaces.kind(of: app.bundleIdentifier, label: label) {
            let pending = CodeSurfaces.pending(in: pid)
            let clipboard = { NSPasteboard.general.string(forType: .string) }
            let command = CodeSurfaces.command(tool, args, kind: kind, pending: pending, screen: codeText(in: pid, kind: kind), label: label, clipboard: clipboard)
            if let command, CodeSurfaces.canWaitForSpeech(tool, args), consent.stagedSpeechMayName(command, run: run?.id) {
                guard await canContinueAfterSpeechSettles() else { return .failed("This request was stopped.") }
                if CuaPolicy.typingTools.contains(tool), focusedIsSecure(in: pid) { return .failed("Refused: I never type passwords.") }
                let currentLabel = Self.focusTools.contains(tool) && args["element_token"]?.string == nil ? focusedLabel(in: pid) : label
                return await check(tool, args, label: currentLabel, pid: pid, approval: approval, near: near)
            }
            if let command, !CodeSurfaces.named(command, in: consent.said(run?.id), spoken: consent.spoke(run?.id)) {
                let step = [tool, String(pid), args["window_id"]?.integer.map(String.init) ?? "", "code", command].joined(separator: "|")
                if let stop = confirm(CodeSurfaces.question(command, kind: kind, app: app.localizedName ?? "that app"), step: step, approval: approval, tier: .tap) { return stop }
            }
            CodeSurfaces.remember(CodeSurfaces.pending(after: tool, args, ran: command != nil, pending: pending, clipboard: clipboard), in: pid)
            if command != nil { return nil }
        }
        switch decision {
        case .deny(let why): return .failed(why)
        case .askFirst(.unnamed):
            guard let shown = near?() ?? readConsequence(pid: pid, window: args["window_id"]?.integer, around: tool == "drag" ? nil : args["element_token"]?.string) else { break }
            return confirm(Consequence.unnamed.question(target: shown, dropping: tool == "drag"), step: Self.pressStep(tool, args, pid: pid, label: "unnamed"), approval: approval,
                           tier: Self.tier(of: shown))
        case .askFirst(let consequence) where consequence != .unnamed:
            let named = Self.tapConsequences.contains(consequence) || !Consequence.all(control: label ?? "").isDisjoint(with: Self.tapConsequences)
            let beside = named || !["press_key", "hotkey"].contains(tool) ? nil : formSubmit(tool, args, pid: pid)
            let paying = !named && CuaPolicy.pressTools.contains(tool) && paymentNear(pid: pid, window: args["window_id"]?.integer, around: args["element_token"]?.string)
            let guarded = named || paying || beside.map { !Consequence.all(control: $0).isDisjoint(with: Self.tapConsequences) } == true
            let app = pid.flatMap { NSRunningApplication(processIdentifier: $0)?.bundleIdentifier }
            return confirm(consequence.question(target: label ?? "", dropping: tool == "drag"), step: Self.pressStep(tool, args, pid: pid, label: label ?? ""), approval: approval,
                           tier: guarded ? .tap : .spoken,
                           quiet: guarded || !Self.spokenSend(label ?? "", app: app) || !CuaPolicy.pressTools.contains(tool) || tool == "invoke_menu"
                               || args["element_token"]?.string.flatMap { labels[$0] } != label)
        case .allow, .needsConfirm, .askFirst: break
        }
        if let shown = formSubmit(tool, args, pid: pid) {
            let field = label.map { "\u{201C}\($0)\u{201D}" } ?? "this field"
            let beside = shown == Self.unchecked ? "I couldn't check what it would submit" : "\u{201C}\(shown)\u{201D} is right there"
            let question = "That key in \(field) could submit it, and \(beside). Do you want me to press it? Say \u{201C}yes\u{201D}, or \u{201C}not yet\u{201D}."
            let app = pid.map(String.init) ?? ""
            let window = args["window_id"]?.integer.map(String.init) ?? ""
            let typed: String = (args["text"] ?? args["value"])?.string ?? ""
            return confirm(question, step: [tool, app, window, "submit", label ?? "", typed].joined(separator: "|"), approval: approval,
                           tier: shown == Self.unchecked ? .tap : Self.tier(of: shown))
        }
        let typed = CuaPolicy.typingTools.contains(tool) ? (args["text"] ?? args["value"])?.string ?? "" : ""
        guard typed.contains(where: \.isNewline) else { return nil }
        return await check("press_key", ["key": .string("return"), "text": .string(typed), "window_id": args["window_id"] ?? .null, "element_token": args["element_token"] ?? .null],
                     label: label, pid: pid, approval: approval)
    }

    func canContinueAfterSpeechSettles() async -> Bool {
        await consent.waitForSpeech(run?.id) && !Task.isCancelled && !finished
    }

    /// The step a press's yes releases: the control, and where it is (its element token, pixel, menu path or drag points),
    /// so his yes to one Send never presses another Send in the same window (JARA-174 gap 12).
    static func pressStep(_ tool: String, _ args: [String: JSONValue], pid: Int32?, label: String) -> String {
        let place: String = ["x", "y", "element_token", "path", "from_x", "from_y", "to_x", "to_y"].compactMap { args[$0].map { "\($0)" } }.joined(separator: ",")
        let app: String = pid.map(String.init) ?? ""
        let window: String = args["window_id"]?.integer.map(String.init) ?? ""
        let typed: String = (args["text"] ?? args["value"])?.string ?? ""
        return [tool, app, window, label, place, typed].joined(separator: "|")
    }

    /// Asks before a step only the person can approve, such as a send or a
    /// delete: the first call returns the question and its token, and the
    /// same step with that token as `approval` goes ahead once, after the
    /// person's own yes on this Mac for this run. A replay that asks something else instead (the send changed route, say)
    /// drops the question its yes was for, so the new question is the only one open and his next yes counts.
    /// Every question keeps main's quiet-room rule for a spoken yes unless it's a send Remy identified itself (Messages
    /// and Mail sends, a press of a Send control this run read on screen), which takes his yes from anywhere (owner, KAR-353).
    func confirm(_ question: String, step: String, approval: String?, tier: LocalConsent.Tier = .spoken, quiet: Bool = true) -> NodeResult? {
        if consent.approves(approval, question: question, step: step, run: run?.id, tier: tier) { return nil }
        asked = true
        let token = consent.ask(question, step: step, by: run?.id, tier: tier, quiet: quiet)
        if approval != token { consent.drop(approval) }
        return NodeResult(ok: false, consent: question, consentToken: token, consentTier: tier.rawValue)
    }

    /// A control label that plainly sends a message or post, so his yes to it counts from anywhere (owner: email, texts and
    /// posts). Submit, Share, Call and the like keep the quiet-room rule.
    static let plainSend = #/(?i)^\s*(send|send message|send email|send now|reply|reply all|post|forward|tweet|publish)\s*$/#

    /// Apps where a plain Send is a message or post. A Send on a web page or in any other app could be a payment's
    /// confirmation, so it keeps the quiet-room rule.
    static let messagingApps: Set<String> = [
        "com.apple.MobileSMS", "com.apple.mail", "com.tinyspeck.slackmacgap", "com.hnc.Discord", "net.whatsapp.WhatsApp", "desktop.WhatsApp",
        "ru.keepcoder.Telegram", "org.telegram.desktop", "org.whispersystems.signal-desktop", "com.microsoft.Outlook", "com.microsoft.teams2",
    ]

    /// A press his yes counts for from anywhere: a plain Send in a messaging app.
    static func spokenSend(_ label: String, app: String?) -> Bool {
        label.contains(plainSend) && app.map(messagingApps.contains) == true
    }

    /// A Pay control this run read beside the pressed one, so a plain Send on a payment screen takes a tap.
    func paymentNear(pid: Int32?, window: Int?, around token: String?) -> Bool {
        guard let pid, let token, let area = fields[token]?.rect.insetBy(dx: -240, dy: -160) else { return false }
        return fields.contains { other, field in
            other != token && Int32(exactly: field.pid) == pid && (window == nil || field.window == window) && area.intersects(field.rect)
                && labels[other].map { Consequence.all(control: $0).contains(.pay) } == true
        }
    }

    /// The owner's line (KAR-353, 11-30): a tap only for paying, deleting, and account or security changes. A press
    /// takes the tier of what it does, so window control is never a way round it (JARA-116).
    static let tapConsequences: Set<Consequence> = [.pay, .account, .delete, .permission, .restart]
    /// A shortcut can do anything, so his yes to one takes a tap (JARA-229).
    static let tapSteps: Set<String> = ["delete_event", "run_shortcut"]

    /// The tier for a control Remy found but couldn't name a consequence for: a tap, unless it's plainly a send.
    static func tier(of shown: String) -> LocalConsent.Tier {
        let found = Consequence.all(control: shown)
        return !found.isEmpty && found.isSubset(of: [.send, .call]) ? .spoken : .tap
    }

    /// A phone question's tier from what PhoneSafety found on the screen: a payment, delete or sign-in approval takes a
    /// tap whatever the button says (PhoneSafety leaves a chat's own words out of a Send in its composer, so Send in a
    /// chat that mentions deleting stays spoken); otherwise only a button whose label names nothing but a send or post
    /// (or Return after typing a message or on a post) can take a spoken yes.
    static func phoneTier(_ question: String) -> LocalConsent.Tier {
        if ["a payment or order", "a sign-in approval", "a delete"].contains(where: question.contains) { return .tap }
        if question.hasPrefix("Swipe across") { return .tap }
        if question.hasPrefix("Press Return to send") || question.hasPrefix("Tap what looks like Send") { return .spoken }
        if question.hasPrefix("Press Return on your iPhone"), question.hasSuffix("showing a post?") { return .spoken }
        guard let open = question.firstIndex(of: "\u{201C}"), let close = question[open...].firstIndex(of: "\u{201D}") else { return .tap }
        let label = String(question[question.index(after: open)..<close])
        if label.contains(PhoneSafety.protected) { return .tap }
        if Consequence.all(control: label).isEmpty, !Set(ContactsLookup.words(label)).isDisjoint(with: ["publish", "tweet", "upload"]) { return .spoken }
        return tier(of: label)
    }

    /// A short, stable fingerprint of what a step sends, so his yes covers exactly that send.
    static func digest(_ value: Any) -> String {
        let data = (value as? [String: JSONValue]).flatMap { try? JSONSerialization.data(withJSONObject: JSONValue.object($0).foundation ?? [:], options: .sortedKeys) }
            ?? Data(String(describing: value).utf8)
        return SHA256.hash(data: data).prefix(12).map { String(format: "%02x", $0) }.joined()
    }

    /// The person's yes to this run's question starts a new run, which replays the step it asked about. It can press
    /// that step's element token and see the same label and app only with this run's window reads, so it takes them.
    func handOff(to next: NodeTools) {
        next.snapshots.formUnion(snapshots)
        next.snapshotApps.merge(snapshotApps) { mine, _ in mine }
        next.labels.merge(labels) { mine, _ in mine }
        next.fields.merge(fields) { mine, _ in mine }
        next.pixels.merge(pixels) { mine, _ in mine }
        next.latestRead.merge(latestRead) { mine, _ in mine }
        next.workingPID = next.workingPID ?? workingPID
    }

    /// Claims the app with `pid` for this run, so no other run acts in it; throws when another run holds it. The Mac's own tools claim nothing.
    func claim(_ pid: Int32?) throws {
        guard let run, let pid, !finished else { return }
        guard AppLocks.claim(pid, for: run.id) else { throw AppTaken(pid: pid, run: AppLocks.owner(of: pid) ?? "") }
    }

    /// Claims the TV for this run, so two runs never press its remote at once. A Mac run never waits for it.
    func claimTV() throws {
        guard let run, !finished else { return }
        guard AppLocks.claim(device: "TV", for: run.id) else { throw AppTaken(pid: 0, run: AppLocks.owner(ofDevice: "TV") ?? "", device: "TV") }
    }

    /// Claims every app a call, a run_steps batch or one of its steps may act in: its own target, its `wait_for` and
    /// `expect` checks and its end `observe`, whose windows later steps inherit. A `window` title with no app or pid
    /// matches any app's window in cua-driver, so it's refused.
    func claimTargets(_ args: [String: JSONValue]) throws {
        guard run != nil else { return }
        let checks = [args["wait_for"], args["observe"]].compactMap { $0?.object } + (args["expect"]?.array ?? [args["expect"]].compactMap { $0 }).compactMap(\.object)
        for target in [args] + checks {
            let pids = apps(of: target)
            if pids.isEmpty, target["window"]?.string != nil, target["app"] == nil, target["element_token"] == nil { throw WindowWithoutApp() }
            for pid in pids { try claim(pid) }
        }
    }

    /// Typing and keys land in the focused element, so they're checked against what the app says has focus, never a name the model gave.
    static let focusTools: Set<String> = CuaPolicy.typingTools.union(["press_key", "hotkey"])

    /// A key or typing call with `x`/`y` clicks there to focus first, so the field the check reads isn't the one that
    /// gets the key: a Return, Enter, ⌘ chord or newline sent that way is refused unless an element_token names the field.
    static func pixelFocusRefusal(_ tool: String, _ args: [String: JSONValue]) -> NodeResult? {
        guard focusTools.contains(tool), args["element_token"] == nil, args["x"] != nil || args["y"] != nil else { return nil }
        let typed = (args["text"] ?? args["value"])?.string ?? ""
        guard typed.contains(where: \.isNewline) || !CuaPolicy.keyNames(args).isDisjoint(with: ["return", "enter", "kp_enter", "cmd"]) else { return nil }
        return .failed("That clicks to focus first, so I can't check where the key lands. Click the field in its own call, then send the key, or give it the field's element_token.")
    }

    static let ownWindowRefusal = "Refused: Remy never reads or presses its own windows. Its questions are for the person to answer. Ask to show Remy Home, Settings, Chat or Activity instead."

    private static func namesRemy(_ name: String?) -> Bool {
        guard let name = name?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() else { return false }
        return ["remy", "remy home", "remy settings", "remy chat", "remy activity", Bundle.main.bundleIdentifier?.lowercased()].compactMap { $0 }.contains(name)
    }

    /// Whether a call acts in or reads Remy's own windows (the Buddy's Approve, Home's composer), through its own target or
    /// its `wait_for`, `expect` and `observe` checks: a run that could press them could answer its own question.
    func touchesRemy(_ args: [String: JSONValue]) -> Bool {
        let own = ProcessInfo.processInfo.processIdentifier
        return Self.checks(args).contains { apps(of: $0).contains(own) } || apps(of: args).contains(own) || (args["pid"] == nil && args["element_token"] == nil && args["window_id"] == nil && args["app"] == nil && workingPID == own)
    }

    /// A call's `wait_for`, `expect` and `observe` checks, which read their own targets.
    static func checks(_ args: [String: JSONValue]) -> [[String: JSONValue]] {
        [args["wait_for"], args["observe"]].compactMap { $0?.object } + (args["expect"]?.array ?? [args["expect"]].compactMap { $0 }).compactMap(\.object)
    }

    /// The app a step acts in, the way cua-driver finds it: its pid, its element token's app, its window's owner or the
    /// apps its name matches, from the step and then the batch, else the app Remy is working in. Among apps a name
    /// matches, a code surface comes first, so its check isn't skipped.
    private func target(_ calls: [String: JSONValue]...) -> Int32? {
        for args in calls {
            let pids = apps(of: args)
            if let pid = pids.first(where: { CodeSurfaces.kind(of: NSRunningApplication(processIdentifier: $0)?.bundleIdentifier) != nil }) ?? pids.first {
                return pid
            }
        }
        return workingPID
    }

    /// Refuses a call whose pid and element token are in different apps, so the check can't read one app while the key lands in the other.
    private func tokenMismatch(_ args: [String: JSONValue]) -> NodeResult? {
        guard args["pid"] != nil, let token = args["element_token"], let owner = apps(of: ["element_token": token]).first,
              !apps(of: ["pid": args["pid"] ?? .null]).contains(owner) else { return nil }
        return .failed("That pid and element_token are in different apps. Give the token's own pid, or leave pid out.")
    }

    /// The apps a call acts in: its pid, its element token's app, its window's owner, or every running app its `app` names
    /// the way cua-driver matches it (a case-insensitive name or substring of one, or a bundle id).
    private func apps(of args: [String: JSONValue]) -> [Int32] {
        if let pid = args["pid"]?.integer { return Int32(exactly: pid).map { [$0] } ?? [] }
        if let token = args["element_token"]?.string,
           let pid = fields[token].map({ Int32($0.pid) }) ?? token.split(separator: ":").first.flatMap({ snapshotApps[String($0)] }) { return [pid] }
        if let window = args["window_id"]?.integer.flatMap({ AppLocks.app(ofWindow: $0) }) { return [window] }
        guard let app = args["app"]?.string?.trimmingCharacters(in: .whitespaces), !app.isEmpty else { return [] }
        return NSWorkspace.shared.runningApplications.filter {
            $0.localizedName?.localizedCaseInsensitiveContains(app) == true || $0.bundleIdentifier?.caseInsensitiveCompare(app) == .orderedSame
        }.map(\.processIdentifier)
    }

    // MARK: computer tool

    /// The app Remy is working in, which may sit behind the person's own
    /// windows: screenshots and screen actions go to its top window.
    private var workingPID: Int32?
    /// The clipboard text any run read in the last ten minutes, so an address that would carry it off the Mac asks first,
    /// in that run or a later one.
    static var copied: [(text: String, at: ContinuousClock.Instant)] = []
    static let copiedLifetime: Duration = .seconds(10 * 60)
    static func carriesCopied(_ url: String, now: ContinuousClock.Instant = .now) -> Bool {
        copied.contains { now - $0.at < copiedLifetime && carries(url, $0.text) }
    }

    /// Password managers: Remy never reads, screenshots or types in them, whoever asks.
    static let passwordManagers: Set<String> = [
        "com.1password.1password", "com.agilebits.onepassword7", "com.bitwarden.desktop", "com.apple.keychainaccess", "com.apple.Passwords",
        "com.lastpass.LastPass", "com.dashlane.dashlanephonefinal", "in.sinew.Enpass-Desktop", "org.keepassxc.keepassxc",
    ]
    static let pathRefusal = "Apps open by name, never by a path: opening a file there could run it as a program."
    static let passwordManagerRefusal = "Refused: Remy never reads or types in a password manager. Open it yourself."

    static func isPasswordManager(_ pids: [Int32]) -> Bool {
        pids.contains { NSRunningApplication(processIdentifier: $0)?.bundleIdentifier.map(passwordManagers.contains) == true }
    }

    /// Whether an address carries copied text: all of it, or any word of it eight characters or longer.
    static func carries(_ url: String, _ copied: String) -> Bool {
        let address = (url.replacingOccurrences(of: "+", with: " ").removingPercentEncoding ?? url).lowercased()
        let text = copied.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if text.count >= 4, address.contains(text) { return true }
        return text.split(whereSeparator: \.isWhitespace).contains { $0.count >= 8 && address.contains($0) }
    }

    /// The working app's top window, else the topmost ordinary window on
    /// screen that isn't Remy's own.
    private static func taskWindow(preferring pid: Int32?) -> (pid: Int32, windowID: Int, frame: CGRect)? {
        let own = ProcessInfo.processInfo.processIdentifier
        let windows = (CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[CFString: Any]] ?? [])
            .compactMap { window -> (pid: Int32, windowID: Int, frame: CGRect)? in
                guard (window[kCGWindowLayer] as? Int) == 0, let owner = window[kCGWindowOwnerPID] as? Int32, owner != own,
                      let id = window[kCGWindowNumber] as? Int, (window[kCGWindowAlpha] as? Double ?? 1) > 0,
                      let bounds = window[kCGWindowBounds] as? NSDictionary,
                      let frame = CGRect(dictionaryRepresentation: bounds), frame.width > 50, frame.height > 50 else { return nil }
                return (owner, id, frame)
            }
        return windows.first { $0.pid == pid } ?? windows.first
    }

    private func computer(_ action: JSONValue) async throws -> NodeResult {
        let kind = action["type"]?.string ?? ""
        if kind == "screenshot" {
            guard CGPreflightScreenCaptureAccess() else {
                return .failed("Remy can't see the screen without Screen Recording. Use the accessibility tools instead.")
            }
            guard let front = Self.taskWindow(preferring: workingPID) else { return .failed("No window is open on screen.") }
            if Self.isPasswordManager([front.pid]) { return .failed(Self.passwordManagerRefusal) }
            try claim(front.pid)
            let file = FileManager.default.temporaryDirectory.appendingPathComponent("remy-window-\(UUID().uuidString).png")
            defer { try? FileManager.default.removeItem(at: file) }
            _ = try await cua().callResult("get_window_state", arguments: [
                "pid": .number(Double(front.pid)), "window_id": .number(Double(front.windowID)),
                "include_accessibility_tree": .bool(false), "max_image_dimension": .number(Double(Self.screenshotEdge)),
                "screenshot_out_file": .string(file.path), "session": .string(session)])
            let png = try Data(contentsOf: file)
            guard CGImageSourceCreateWithData(png as CFData, nil) != nil else {
                return .failed("cua-driver returned no screenshot.")
            }
            workingPID = front.pid
            return NodeResult(image: png.base64EncodedString())
        }
        if kind == "wait" {
            try await Task.sleep(for: .seconds(1))
            return NodeResult(text: "waited")
        }
        return .failed(MacCuaReleaseCut.refusal)
    }

    func endRun() async {
        let ended = advanceSession()
        guard let connection else { return }
        _ = try? await connection.callResult("end_session", arguments: ["session": .string(ended)])
    }

    private func advanceSession() -> String {
        let ended = session
        session = "remy-\(UUID().uuidString.prefix(8).lowercased())"
        return ended
    }

    /// This agent run is over: its windows are free, its cursor leaves the
    /// screen, and its cua-driver connection closes.
    func finishRun() async {
        guard let run else { return }
        finished = true
        AppLocks.release(run.id)
        guard let connection else { return }
        _ = try? await connection.callResult("end_session", arguments: ["session": .string(session)], timeout: 5)
        await connection.close()
        self.connection = nil
    }

    func invalidate() { finished = true }

    func stopLocalWork() {
        let ended = advanceSession()
        guard let connection else { return }
        Task { _ = try? await connection.callResult("end_session", arguments: ["session": .string(ended)]) }
    }

    // MARK: accessibility reads for the consent check

    private static func pressLabel(_ element: AXUIElement) -> String? {
        var node: AXUIElement? = element
        for _ in 0..<6 {
            guard let current = node else { break }
            let role = attribute(current, kAXRoleAttribute) ?? ""
            if textEntry.contains(role) { return label(of: current) }
            if pressable.contains(role) { return label(of: current) ?? label(of: element) }
            node = parent(of: current)
        }
        return label(of: element)
    }

    /// Fields a person types in: text a hit test finds inside one is what's typed there, never the field's name.
    private static let textEntry: Set<String> = ["AXTextField", "AXTextArea", "AXComboBox"]

    /// Roles a press acts on, whose label is what the press does.
    private static let pressable: Set<String> = ["AXButton", "AXLink", "AXMenuItem", "AXMenuButton", "AXPopUpButton", "AXMenuBarItem", "AXCheckBox", "AXRadioButton"]

    private static func parent(of element: AXUIElement) -> AXUIElement? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, kAXParentAttribute as CFString, &value) == .success, let value,
              CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
        return (value as! AXUIElement)
    }

    private static func children(of element: AXUIElement) -> [AXUIElement] {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, kAXChildrenAttribute as CFString, &value) == .success else { return [] }
        return value as? [AXUIElement] ?? []
    }

    /// What a press nobody can name, or a key that could submit a form, asks about: a Send, Pay or Delete nearby. A Share
    /// button opens a sheet that asks for itself, and sits in most toolbars, so it doesn't count.
    private static let submitting: Set<Consequence> = [.pay, .send, .delete]
    static func submits(_ label: String) -> Bool {
        let found = Consequence.all(control: label)
        if found.contains(.account), !label.contains(#/(?i)^\s*(sign|log) ?in\s*$/#) { return true }
        guard !found.isDisjoint(with: submitting) else { return false }
        return !label.lowercased().contains("share")
    }

    /// A Send, Pay or Delete this run read in that window, beside the pressed element when its frame is known.
    func readConsequence(pid: Int32?, window: Int?, around token: String? = nil) -> String? {
        guard let pid else { return nil }
        let area = token.flatMap { fields[$0]?.rect }.map { $0.insetBy(dx: -240, dy: -160) }
        for token in fields.keys.sorted() {
            guard let field = fields[token], Int32(exactly: field.pid) == pid, window == nil || field.window == window,
                  area.map({ $0.intersects(field.rect) }) != false, let label = labels[token], Self.submits(label) else { continue }
            return label
        }
        return nil
    }

    /// What nearby and formSubmit give when they couldn't finish looking: the scan ran out of time or elements, or the
    /// focused element couldn't be read. It still asks, without naming a control.
    static let unchecked = ""

    /// A Send, Pay or Delete control around an element: up to a few containers up, short of the whole page or window,
    /// then that container's controls, within a budget of elements and time so a stalled app can't hang Remy. A scan
    /// that runs out of either gives unchecked, so it asks rather than presses.
    static func nearby<Node>(_ start: Node, parent: (Node) -> Node?, children: (Node) -> [Node], role: (Node) -> String?, label: (Node) -> String?,
                             levels: Int = 4, budget: Int = 200, deadline: ContinuousClock.Instant = .now + .milliseconds(300)) -> String? {
        var scope = start
        for _ in 0..<levels {
            guard let up = parent(scope), !["AXWebArea", "AXWindow", "AXApplication"].contains(role(up) ?? "") else { break }
            scope = up
        }
        var queue = [scope]
        var seen = 0
        while !queue.isEmpty, seen < budget, ContinuousClock.now < deadline {
            let node = queue.removeFirst()
            seen += 1
            if pressable.contains(role(node) ?? ""), let text = label(node), submits(text) { return text }
            queue += children(node)
        }
        return queue.isEmpty ? nil : unchecked
    }

    private static func nearby(_ element: AXUIElement) -> String? {
        let patient = { (element: AXUIElement) in AXUIElementSetMessagingTimeout(element, 0.25) }
        patient(element)
        return nearby(element, parent: { patient($0); return parent(of: $0) }, children: { patient($0); return children(of: $0) },
                      role: { patient($0); return attribute($0, kAXRoleAttribute) }, label: { label(of: $0) })
    }

    /// The Send, Pay or Delete a key would submit to: Return in any field (a checkout's card number, a chat's "Ask
    /// anything", an unlabelled box) submits its form, and Space or Return on an unlabelled button presses it. ⌃, ⌥ and ⇧
    /// Return submit like Return. When focus can't be read, a Return gives unchecked and asks.
    func formSubmit(_ tool: String, _ args: [String: JSONValue], pid: Int32?) -> String? {
        let keys = CuaPolicy.keyNames(args)
        let returnKeys: Set<String> = ["return", "enter", "kp_enter"]
        let returns = !keys.isDisjoint(with: returnKeys)
        let pressed = returns ? keys.isSubset(of: returnKeys.union(["shift", "ctrl", "alt", "option", "opt"])) : keys.contains("space") && keys.isSubset(of: ["space", "shift"])
        guard ["press_key", "hotkey"].contains(tool), pressed else { return nil }
        if let token = args["element_token"]?.string {
            guard returns || labels[token] == nil else { return nil }
            return readConsequence(pid: pid, window: args["window_id"]?.integer, around: token)
        }
        guard let element = focused(in: pid) else { return returns ? Self.unchecked : nil }
        let button = Self.pressable.contains(Self.attribute(element, kAXRoleAttribute) ?? "")
        guard returns || button else { return nil }
        return Self.nearby(element)
    }

    /// What a pixel drag drops on, from this run's newest read of its window: among the elements whose screenshot frame
    /// holds the drop point, the smallest whose label a drop asks about (a compose area holding a labelled chip still
    /// sends), else the smallest of them all, nil when it has no label so it asks as unnamed. cua-driver drags by pixel
    /// only, so no element token names it.
    func dropLabel(_ args: [String: JSONValue], pid: Int32?) -> String? {
        guard let pid, let window = args["window_id"]?.integer, let read = latestRead[window],
              let x = args["to_x"]?.double, let y = args["to_y"]?.double else { return nil }
        let under = pixels.filter { token, rect in
            guard token.split(separator: ":").first.map(String.init) == read, let field = fields[token], Int32(exactly: field.pid) == pid,
                  field.window == window else { return false }
            return rect.contains(CGPoint(x: x, y: y))
        }.sorted { ($0.value.width * $0.value.height, $0.key) < ($1.value.width * $1.value.height, $1.key) }
        return under.compactMap { labels[$0.key] }.first { CuaPolicy.dropConsequence($0) != nil } ?? under.first.flatMap { labels[$0.key] }
    }

    /// The label a run_steps step's check reads. A drag's is only what its drop point lands on in this run's reads, never
    /// a token or name the model gave the step, so no argument can make a drop on the Trash harmless. A drag step without
    /// its own window_id drops in the batch's window, as cua-driver finds it.
    func stepLabel(_ name: String, _ stepArgs: [String: JSONValue], batch: [String: JSONValue] = [:], pid: Int32?) -> String? {
        if name == "drag" { return dropLabel(stepArgs.merging(batch.filter { $0.key == "window_id" }) { step, _ in step }, pid: pid) }
        return stepArgs["element_token"]?.string.flatMap { labels[$0] }
            ?? (name == "invoke_menu" ? stepArgs["path"]?.array?.last?.string : nil)
            ?? (Self.focusTools.contains(name) ? focusedLabel(in: pid) : Self.selectorLabel(name, stepArgs))
    }

    /// The label a run_steps step's own selector gives its press, only when it names a Send, Pay or Delete: the model
    /// wrote it, so it can add a question but never stand in for what the screen says.
    static func selectorLabel(_ tool: String, _ args: [String: JSONValue]) -> String? {
        guard CuaPolicy.pressTools.contains(tool), let name = (args["name"] ?? args["label"])?.string, Consequence.of(control: name) != nil else { return nil }
        return name
    }

    /// The focused element in the app Remy is acting in, which may sit behind
    /// the person's own front app; system-wide only when no app is known.
    private func focused(in pid: Int32?) -> AXUIElement? {
        var value: CFTypeRef?
        let root = pid.map(AXUIElementCreateApplication) ?? AXUIElementCreateSystemWide()
        guard AXUIElementCopyAttributeValue(root, kAXFocusedUIElementAttribute as CFString, &value) == .success,
              let value, CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
        return (value as! AXUIElement)
    }

    private func focusedLabel(in pid: Int32?) -> String? { focused(in: pid).flatMap { Self.label(of: $0) } }

    private func focusedIsSecure(in pid: Int32?) -> Bool {
        guard let element = focused(in: pid) else { return false }
        let role = Self.attribute(element, kAXRoleAttribute) ?? ""
        let subrole = Self.attribute(element, kAXSubroleAttribute) ?? ""
        return DriveCandidates.isSecure(role: role + " " + subrole, label: Self.label(of: element) ?? "")
    }

    /// What a code surface shows where Remy is typing: a terminal's last line, or a script editor's script.
    private func codeText(in pid: Int32, kind: CodeSurfaces.Kind) -> String? {
        guard let element = focused(in: pid), let value = Self.attribute(element, kAXValueAttribute) else { return nil }
        switch kind {
        case .terminal: return value.split(whereSeparator: \.isNewline).last { !$0.trimmingCharacters(in: .whitespaces).isEmpty }.map(String.init)
        case .scriptEditor: return value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : value
        }
    }

    /// An element's name: its title, description, help or placeholder; for text, a button or a link, the text it
    /// shows (a web link or a custom button often has nothing else). A text field's value is what's typed in it, never its name.
    private static func label(of element: AXUIElement, depth: Int = 0) -> String? {
        for key in [kAXTitleAttribute, kAXDescriptionAttribute, kAXHelpAttribute, kAXPlaceholderValueAttribute as String] {
            if let text = attribute(element, key as String), !text.isEmpty { return text }
        }
        let role = attribute(element, kAXRoleAttribute) ?? ""
        guard role == "AXStaticText" || pressable.contains(role) else { return nil }
        if let value = attribute(element, kAXValueAttribute), !value.isEmpty { return value }
        guard depth < 2 else { return nil }
        return children(of: element).prefix(6).lazy.compactMap { label(of: $0, depth: depth + 1) }.first
    }

    private static func attribute(_ element: AXUIElement, _ key: String) -> String? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, key as CFString, &value) == .success else { return nil }
        return value as? String
    }

    // MARK: cua-driver passthrough

    private func passthroughRead(_ tool: String, _ input: [String: JSONValue]) async throws -> NodeResult {
        var args = input
        args["session"] = .string(session)
        if let stop = Self.takesThePointer(args) { return stop }
        if let foreign = foreignToken(args) { return foreign }
        let ownWindowList = tool == "list_windows" && (Self.namesRemy(args["app"]?.string) || apps(of: args).contains(ProcessInfo.processInfo.processIdentifier))
        if ownWindowList || (tool == "get_window_state" && touchesRemy(args)) { return .failed(Self.ownWindowRefusal) }
        if let stop = tokenMismatch(args) { return stop }
        if tool == "get_window_state" {
            let targets = apps(of: args)
            if Self.isPasswordManager((targets.isEmpty ? [workingPID].compactMap { $0 } : targets) + Self.checks(args).flatMap(apps(of:))) {
                return .failed(Self.passwordManagerRefusal)
            }
            args.removeValue(forKey: "screenshot_out_file")
            if !CGPreflightScreenCaptureAccess() { args["include_screenshot"] = .bool(false) }
        }
        if let pid = args["pid"]?.integer { workingPID = Int32(exactly: pid) }
        let result = try await cua().callResult(tool, arguments: args)
        if tool == "clipboard_read" {
            let now = ContinuousClock.now
            Self.copied = Self.copied.filter { now - $0.at < Self.copiedLifetime } + [(result.content.compactMap { $0["text"]?.string }.joined(separator: "\n"), now)]
        }
        let read = Self.windowRead(tool, result.structured)
        if let read { remember(read, pid: read["pid"]?.integer ?? args["pid"]?.integer, window: read["window_id"]?.integer ?? args["window_id"]?.integer) }
        var text = result.content.compactMap { $0["text"]?.string }.joined(separator: "\n")
        if let snapshot = read?["snapshot_id"]?.string, !text.contains(snapshot) {
            text = "Element tokens from this read are \(snapshot):<index>, like \(snapshot):1.\n" + text
        }
        return NodeResult(text: String(text.prefix(20_000)), effect: result.structured["effect"]?.string)
    }

    /// Desktop scope would take the person's own pointer, so it's refused.
    private static func takesThePointer(_ args: [String: JSONValue]) -> NodeResult? {
        if args["scope"]?.string == "desktop" || args["target"]?["kind"]?.string == "desktop" {
            return .failed("Remy never uses the person's own pointer: target a window (pid and window_id) or an element_token. Mission Control and desktops go through the window tool.")
        }
        return nil
    }

    /// Foreground delivery (or run_steps' foreground fallback) would front
    /// the window and take his keyboard; a key or click sent to the window's
    /// pid does the same job behind him, so a call that asks for foreground
    /// runs in the background instead. run_steps' own delivery_mode is the
    /// default for its steps.
    static func inBackground(_ args: [String: JSONValue]) -> [String: JSONValue] {
        var args = args
        if args["delivery_mode"]?.string == "foreground" { args.removeValue(forKey: "delivery_mode") }
        args.removeValue(forKey: "foreground_fallback")
        if case .array(let steps)? = args["steps"] {
            args["steps"] = .array(steps.map { step in
                guard case .object(var object) = step else { return step }
                if case .object(let inner)? = object["args"] { object["args"] = .object(inBackground(inner)) }
                if object["delivery_mode"]?.string == "foreground" { object.removeValue(forKey: "delivery_mode") }
                return .object(object)
            })
        }
        return args
    }

    /// The tools cua-driver 0.38.0 runs inside run_steps.
    private static let batchable: Set<String> = [
        "click", "double_click", "right_click", "set_value", "type_text", "press_key", "hotkey", "scroll", "drag", "move_cursor",
    ]

    /// One run_steps step as cua-driver 0.38.0 resolves it: {tool, args} or
    /// {<tool>: args}, its aliases ("type", "press", "key"), a key name as
    /// the tool ("return"), and "triple_click". Each step then gets the
    /// checks its direct call would. An empty name is a step that only
    /// waits or checks; nil is a step Remy can't read, which is refused.
    private static func batchStep(_ step: JSONValue) -> (String, [String: JSONValue])? {
        guard let object = step.object else { return nil }
        let stepKeys: Set<String> = ["tool", "args", "wait_for", "expect", "timeout_ms"]
        let actions = object.filter { key, value in
            if stepKeys.contains(key) { return false }
            if case .null = value { return false }
            return true
        }
        var name: String, args: [String: JSONValue]
        switch (object["tool"], actions.count) {
        case (nil, 0): return ("", [:])
        case (nil, 1): (name, args) = (actions.first!.key, actions.first!.value.object ?? [:])
        case (.string(let tool)?, 0): (name, args) = (tool, object["args"]?.object ?? [:])
        default: return nil
        }
        let keys: Set<String> = ["return", "enter", "tab", "escape", "esc", "space", "backspace", "up", "down", "left", "right", "home", "end", "pageup", "pagedown"]
        let aliases = ["key": "press_key", "keypress": "press_key", "type": "type_text", "set": "set_value",
                       "hover": "move_cursor", "mouse_move": "move_cursor", "triple_click": "click"]
        if name == "press" {
            name = args["key"] == nil ? "click" : "press_key"
        } else if keys.contains(name.lowercased()) {
            args["key"] = args["key"] ?? .string(name.lowercased())
            name = "press_key"
        } else {
            name = aliases[name] ?? name
        }
        return batchable.contains(name) ? (name, args) : nil
    }

    /// A token from Eyes' read becomes this run's own, with its labels, so the
    /// usual checks see what it presses.
    private func adoptGazeRead(_ args: [String: JSONValue]) {
        let tokens = ([args["element_token"]?.string] + (args["steps"]?.array ?? []).map { Self.batchStep($0)?.1["element_token"]?.string }).compactMap { $0 }
        for read in Self.gazeReads {
            guard let snapshot = read.state["snapshot_id"]?.string, !snapshots.contains(snapshot),
                  tokens.contains(where: { $0.hasPrefix(snapshot + ":") }) else { continue }
            remember(read.state, pid: read.pid, window: read.window)
        }
    }

    /// Eyes' read of the window under his gaze: its pressable elements, or,
    /// when the app shows fewer than three, the lines of text Vision reads
    /// off it (only with Screen Recording already allowed). Reads only; it
    /// never raises a permission prompt.
    func gazeTargets(pid: Int32, window: Int) async -> [GazeTarget] {
        let target: [String: JSONValue] = ["pid": .number(Double(pid)), "window_id": .number(Double(window)), "session": .string(session)]
        guard let state = try? await cua().callResult("get_window_state", arguments: target.merging(["include_screenshot": .bool(false)]) { $1 }).structured else { return [] }
        Self.gazeReads = Array((Self.gazeReads + [(state, Int(pid), window)]).suffix(4))
        remember(state, pid: Int(pid), window: window)
        let elements = GazeSnapper.targets(in: state)
        guard elements.count < 3, CGPreflightScreenCaptureAccess() else { return elements }
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("remy-gaze-\(UUID().uuidString).png")
        defer { try? FileManager.default.removeItem(at: file) }
        guard let shot = try? await cua().callResult("get_window_state", arguments: target.merging([
                  "include_accessibility_tree": .bool(false), "max_image_dimension": .number(0), "screenshot_out_file": .string(file.path)]) { $1 }).structured,
              let bounds = shot["window_bounds"], let left = bounds["x"]?.double, let top = bounds["y"]?.double,
              let width = bounds["width"]?.double, width > 0,
              let source = CGImageSourceCreateWithURL(file as CFURL, nil), let image = CGImageSourceCreateImageAtIndex(source, 0, nil),
              let lines = try? await LivePhoneHands.recognize(image) else { return elements }
        let scale = width / Double(image.width)
        return elements + lines.map { line in
            GazeTarget(token: nil, role: "text", label: line.text,
                       frame: CGRect(x: left + line.box.minX * scale, y: top + line.box.minY * scale, width: line.box.width * scale, height: line.box.height * scale))
        }
    }

    /// Refuses an agent run's element token that none of its own window reads returned.
    func foreignToken(_ args: [String: JSONValue]) -> NodeResult? {
        guard run != nil, let token = args["element_token"]?.string else { return nil }
        let snapshot = token.split(separator: ":").first.map(String.init) ?? token
        guard !snapshots.contains(snapshot) else { return nil }
        return .failed("That element_token isn't from one of your own window reads. Call get_window_state on your window and use a token from it.")
    }

    /// The window read a call's result carries: get_window_state's own, or the end `observe` of run_steps.
    static func windowRead(_ tool: String, _ structured: JSONValue) -> JSONValue? {
        switch tool {
        case "get_window_state": structured
        case "run_steps": structured["observation"]?["state"]
        default: nil
        }
    }

    func remember(_ state: JSONValue, pid: Int?, window: Int?) {
        if snapshots.count >= 5000 {
            snapshots.removeAll()
            snapshotApps.removeAll()
        }
        if let snapshot = state["snapshot_id"]?.string {
            snapshots.insert(snapshot)
            if let pid = pid.flatMap({ Int32(exactly: $0) }) { snapshotApps[snapshot] = pid }
            if let window { latestRead[window] = snapshot }
        }
        let origin = state["window_bounds"].flatMap { bounds in
            bounds["x"]?.double.flatMap { x in bounds["y"]?.double.map { CGPoint(x: x, y: $0) } }
        }
        for element in state["elements"]?.array ?? [] {
            guard let token = element["element_token"]?.string else { continue }
            let label = [element["title"], element["label"], element["description"], element["name"]]
                .compactMap { $0?.string }.first { !$0.isEmpty }
            if let label { labels[token] = label }
            if let pid, let window, let frame = element["frame"], let x = frame["x"]?.double, let y = frame["y"]?.double,
               let w = frame["w"]?.double, let h = frame["h"]?.double {
                let secure = DriveCandidates.isSecure(role: element["role"]?.string ?? "", label: label ?? "")
                fields[token] = (pid, window, CGRect(x: x, y: y, width: w, height: h), origin, secure)
            }
            if let frame = element["screenshot_frame"], let x = frame["x"]?.double, let y = frame["y"]?.double,
               let w = (frame["w"] ?? frame["width"])?.double, let h = (frame["h"] ?? frame["height"])?.double {
                pixels[token] = CGRect(x: x, y: y, width: w, height: h)
            }
        }
        if labels.count > 5000 { labels.removeAll() }
        if fields.count > 5000 { fields.removeAll() }
        if pixels.count > 5000 { pixels.removeAll() }
    }

    // MARK: apps and links

    private func open(_ arguments: [String]) async -> Bool {
        guard !finished, !Task.isCancelled else { return false }
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/open")
        process.arguments = arguments
        do { try process.run() } catch { return false }
        await Task.detached { process.waitUntilExit() }.value
        return process.terminationStatus == 0
    }

    /// Opens an app. In the background it launches without activating, and
    /// Remy works in it there while the person keeps the front.
    private func openApp(_ asked: String, background: Bool) async throws -> NodeResult {
        guard !asked.isEmpty else { return .failed("Which app?") }
        if asked.contains("/") || CodeSurfaces.isRunnable(asked) { return .failed(Self.pathRefusal) }
        let name: String
        if Self.isBrowser(asked) {
            name = Self.handler(for: "https://example.com") ?? asked
        } else {
            switch AppNames.match(asked, among: AppNames.running.compactMap(\.localizedName) + AppNames.installed) {
            case .one(let found): name = found
            case .ask(let names): return .failed("No app is called exactly \(asked). Ask him if he means \(names.prefix(4).joined(separator: " or ")).")
            case .none: name = asked
            }
        }
        if Self.namesRemy(name) { return .failed(Self.ownWindowRefusal) }
        if let why = CuaPolicy.neverReason(text: name) { return .failed(why) }
        if name.localizedCaseInsensitiveCompare("Mission Control") == .orderedSame { return await MissionControl.open() }
        if !background, MissionControl.isOpen, !(await MissionControl.close()) {
            return .failed("Mission Control is open over the screen and didn't close, so \(name) can't come forward.")
        }
        if !background, let running = AppNames.running.first(where: { $0.localizedName == name }),
           let shown = await ScriptableBrowser.bringForward(running) {
            workingPID = running.processIdentifier
            return shown
        }
        guard await open((background ? ["-g"] : []) + ["-a", name]) else { return .failed("There's no app called \(name) on this Mac.") }
        let matches = { (app: NSRunningApplication) in
            let found = app.localizedName ?? ""
            return !found.isEmpty && (found.localizedCaseInsensitiveContains(name) || name.localizedCaseInsensitiveContains(found))
        }
        for _ in 0..<20 {
            if background, let app = NSWorkspace.shared.runningApplications.first(where: matches) {
                workingPID = app.processIdentifier
                return NodeResult(text: "\(app.localizedName ?? name) is open in the background.")
            }
            if !background, let front = NSWorkspace.shared.frontmostApplication, matches(front) {
                workingPID = front.processIdentifier
                return NodeResult(text: "\(front.localizedName ?? name) is open and in front.")
            }
            try? await Task.sleep(for: .milliseconds(150))
        }
        let front = NSWorkspace.shared.frontmostApplication?.localizedName ?? "another app"
        return NodeResult(text: background ? "\(name) was opened, but isn't running yet." : "\(name) was opened, but \(front) is in front.")
    }

    private static func isBrowser(_ name: String) -> Bool {
        ["browser", "my browser", "the browser", "default browser", "web browser"].contains(name.lowercased().trimmingCharacters(in: .whitespaces))
    }

    private func openURL(_ url: String, app asked: String?, background: Bool, newTab: Bool, approval: String? = nil) async throws -> NodeResult {
        let app = asked.flatMap { Self.isBrowser($0) ? nil : $0 }
        guard let parsed = URL(string: url), let scheme = parsed.scheme?.lowercased(),
              ["http", "https", "x-apple.systempreferences"].contains(scheme) else {
            return .failed("Only web addresses and Settings pages open this way.")
        }
        if let stop = await check("browser_navigate", ["url": .string(url)], label: app, pid: nil, approval: nil) { return stop }
        if Self.carriesCopied(url),
           let stop = confirm("Open \(parsed.host() ?? "that page") with what you copied in its address? Say \u{201C}yes\u{201D}, or \u{201C}not yet\u{201D}.",
                              step: "open_url|\(url)", approval: approval) { return stop }
        if !background, MissionControl.isOpen, !(await MissionControl.close()) {
            return .failed("Mission Control is open over the screen and didn't close, so the page can't come forward.")
        }
        if scheme == "x-apple.systempreferences" {
            guard await open([parsed.absoluteString]) else { return .failed("That Settings page didn't open.") }
            for _ in 0..<20 {
                if let settings = NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.systempreferences").first {
                    workingPID = settings.processIdentifier
                    break
                }
                try? await Task.sleep(for: .milliseconds(150))
            }
            return NodeResult(text: "System Settings is open at that page.")
        }
        let running = Self.browser(app, for: parsed)
        try claim(running?.processIdentifier)
        if let running, let shown = await ScriptableBrowser.show(parsed, in: running, front: !background) {
            workingPID = running.processIdentifier
            return shown
        }
        if !background, !newTab, !ScriptableBrowser.isSearch(parsed), let running, let shown = Self.frontTabURL(of: running), ScriptableBrowser.sameSite(shown, parsed) {
            let name = running.localizedName ?? "The browser"
            if ScriptableBrowser.samePage(shown, parsed) {
                running.activate()
                return NodeResult(text: "\(name)'s front tab already shows that page.")
            }
            return .failed("\(name)'s front tab is already on \(parsed.host() ?? "that site"), so I didn't open another tab. Click what he means on that page (get_window_state with a query of its words); open a new tab only if he asks for one (new_tab: true).")
        }
        let refusal = running.flatMap(ScriptableBrowser.refusal)
        if refusal != nil, !background, let running {
            running.activate()
            try? await Task.sleep(for: .seconds(1))
        }
        guard await open((background ? ["-g"] : []) + (app.map { ["-a", $0] } ?? []) + [url]) else { return .failed("The page didn't open.") }
        try? await Task.sleep(for: .milliseconds(400))
        let browser = Self.browser(app, for: parsed)
        if let browser { workingPID = browser.processIdentifier }
        let name = browser?.localizedName ?? "the browser"
        let note = refusal.map { " " + $0 } ?? ""
        if background { return NodeResult(text: "Opened \(url) in \(name) in the background.\(note)") }
        let front = NSWorkspace.shared.frontmostApplication?.localizedName ?? name
        return NodeResult(text: "Opened \(url); \(front) is in front.\(note)")
    }

    /// The page a browser's front window shows, from its web area's AXURL;
    /// nil when it shows no page or doesn't say.
    static func frontTabURL(of app: NSRunningApplication) -> URL? {
        let root = AXUIElementCreateApplication(app.processIdentifier)
        AXUIElementSetMessagingTimeout(root, 0.5)
        var window: CFTypeRef?
        if AXUIElementCopyAttributeValue(root, kAXFocusedWindowAttribute as CFString, &window) != .success {
            AXUIElementCopyAttributeValue(root, kAXMainWindowAttribute as CFString, &window)
        }
        guard let window, CFGetTypeID(window) == AXUIElementGetTypeID() else { return nil }
        func find(_ element: AXUIElement, _ depth: Int) -> URL? {
            if attribute(element, kAXRoleAttribute) == "AXWebArea" {
                var value: CFTypeRef?
                guard AXUIElementCopyAttributeValue(element, kAXURLAttribute as CFString, &value) == .success else { return nil }
                return value as? URL ?? (value as? String).flatMap(URL.init(string:))
            }
            var children: CFTypeRef?
            guard depth < 10, AXUIElementCopyAttributeValue(element, kAXChildrenAttribute as CFString, &children) == .success else { return nil }
            for child in children as? [AXUIElement] ?? [] {
                if let url = find(child, depth + 1) { return url }
            }
            return nil
        }
        return find(window as! AXUIElement, 0)
    }

    /// The running browser a URL goes to: the asked app when he named one,
    /// otherwise the URL's handler.
    private static func browser(_ app: String?, for url: URL) -> NSRunningApplication? {
        if let app { return NSWorkspace.shared.runningApplications.first { $0.localizedName?.localizedCaseInsensitiveContains(app) == true } }
        return NSWorkspace.shared.urlForApplication(toOpen: url).flatMap { Bundle(url: $0)?.bundleIdentifier }
            .flatMap { NSRunningApplication.runningApplications(withBundleIdentifier: $0).first }
    }

    // MARK: music

    private func spotifyPlay(uri: String?, track: String) async -> NodeResult {
        let spotify = PlayerScript.spotify
        let id: String
        let played: String?
        do {
            (id, played) = try await Self.playSpotifyTrack(uri, prepare: {
                if NSRunningApplication.runningApplications(withBundleIdentifier: spotify.bundleID).isEmpty {
                    _ = await open(["-g", "-b", spotify.bundleID])
                    for _ in 0..<40 {
                        guard !Task.isCancelled else { return }
                        if await spotify.state(integrations) != nil { break }
                        do { try await Task.sleep(for: .milliseconds(250)) } catch { return }
                    }
                }
            }, play: { uri in
                await integrations.script("""
                    on run argv
                        tell application id "com.spotify.client" to play track (item 2 of argv)
                        return "ok"
                    end run
                    """, [uri])
            })
        } catch is MacCuaReleaseCut.Refused {
            return .failed(MacCuaReleaseCut.refusal)
        } catch {
            return .failed("The Spotify request was stopped.")
        }
        guard played == "ok" else { return .failed("Spotify didn't take the request (is Automation allowed for Remy?).") }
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
            .unicodeScalars.filter { CharacterSet.alphanumerics.contains($0) }
            .map(String.init).joined()
    }

    static func playSpotifyTrack(_ uri: String?, prepare: () async -> Void,
                                 play: (String) async -> String?) async throws -> (String, String?) {
        guard let uri, let id = MacCuaReleaseCut.spotifyTrackID(uri) else { throw MacCuaReleaseCut.Refused() }
        try Task.checkCancellation()
        await prepare()
        try Task.checkCancellation()
        return (id, await play(uri))
    }

    private func nowPlaying() async -> NodeResult {
        for player in PlayerScript.all {
            if let state = await player.state(integrations), !state.track.isEmpty {
                return NodeResult(text: "\(player.name) is \(state.playing ? "playing" : "paused on") \(PlayerScript.describe(state)).")
            }
        }
        return NodeResult(text: "Nothing is playing.")
    }

    func media(_ key: String) async -> NodeResult {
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
        for player in PlayerScript.all {
            guard !finished, !Task.isCancelled else { return .failed("This request was stopped.") }
            guard await player.send(command, integrations) else { continue }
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
        let allDay = args["all_day"]?.bool ?? false
        let event = AppIntegrations.NewEvent(title: title, start: start, end: end, allDay: allDay, place: args["place"]?.string, notes: args["notes"]?.string)
        switch await integrations.addEvent(event) {
        case .saved: return NodeResult(text: "Added \(title) to the calendar, \(CalendarTool.when(start, allDay: allDay)).")
        case .exists: return NodeResult(text: "\(title) is already on the calendar, \(CalendarTool.when(start, allDay: allDay)).")
        case .denied: return .failed("Remy isn't allowed to use Calendar.")
        case .failed: return .failed("Calendar didn't save the event.")
        }
    }
}
