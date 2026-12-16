import AppKit
import ApplicationServices
import CoreServices
import CryptoKit
import Foundation
import IOKit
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
    var frame: [String: JSONValue]?
    var windowContext: String?

    static func failed(_ error: String) -> NodeResult { NodeResult(ok: false, error: error) }
    static func unsure(_ error: String) -> NodeResult { NodeResult(ok: false, error: error, unsure: true) }

    var json: [String: Any] {
        var out: [String: Any] = ["ok": ok]
        if let text { out["text"] = text }
        if let image { out["image"] = image }
        if let frame { out["frame"] = JSONValue.object(frame).foundation }
        if let windowContext { out["window_context"] = windowContext }
        if let consent { out["consent"] = consent }
        if let consentToken { out["consent_token"] = consentToken }
        if let consentTier { out["consent_tier"] = consentTier }
        if let error { out["error"] = error }
        if let busy { out["busy"] = ["app": busy.app, "run": busy.run] }
        if let effect { out["effect"] = effect }
        if unsure { out["unsure"] = true }
        if let resultCode { out["result_code"] = resultCode }
        if let typingVerification, typingVerification != "none" { out["typing_verification"] = typingVerification }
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
        "run_steps", "set_window_frame", "clipboard_read", "clipboard_write", "right_click", "double_click", "launch_app",
    ]
    /// cua-driver session label; a new one after each run, since an ended session rejects later calls.
    private var session = "remy"
    /// The agent run these tools work for when the brain runs several at once; nil for the Mac's own tools.
    let run: AgentRun?
    /// The run is over: a call still in flight can't open a new session or claim a window for it.
    private var finished = false
    private(set) var windowControl: WindowControl?
    private var liveWindow: LiveWindow?
    private var boundImage: WindowImage?
    /// A left click that, as far as accessibility showed right after it, only placed the caret in the focused field: it is
    /// attested only if that still holds once the window's next view was observed (posting is asynchronous).
    private var pendingCaret: (focus: WindowFocus, pid: Int32)?
    private var videoInput: VideoInput? {
        guard let liveWindow, let reader = liveWindow.frames else { return nil }
        return VideoInput(reader: reader, watch: liveWindow)
    }
    private var running: @MainActor () -> Bool { { [weak self] in self.map { !$0.finished } == true && !Task.isCancelled } }

    /// The questions this Mac asked and the yes it saw; tests pass their own.
    let consent: LocalConsent
    /// This run stopped on a question to the person, so the run that carries his yes takes its window reads (`handOff`).
    private(set) var asked = false
    var showRemyView: ((HomeWindow.View, @escaping () -> Bool) async -> NodeResult)?

    init(run: AgentRun? = nil, consent: LocalConsent = .shared) {
        self.run = run
        self.consent = consent
        if let run { session = run.session }
    }
    /// The long edge of the screenshots the brain sees: small enough to keep a
    /// GPT-6.2 call near a few cents, sharp enough to read a page.
    static let screenshotEdge = 1280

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
    /// Whether the agent cursor shows in the current cua-driver session.
    private var cursorShown: (session: String, connection: ObjectIdentifier, shown: Bool)?
    // MARK: cua-driver

    func cua() async throws -> CuaConnection {
        if finished { throw RunEnded() }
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
        } + [[
            "name": "type_focused",
            "description": "Type into the front app's focused text field, or its only native text field. Never presses Return or submits. Reports success only after verifying the text; never repeats an unconfirmed write.",
            "input_schema": ["type": "object", "properties": ["text": ["type": "string"]], "required": ["text"]],
        ]]
    }

    // MARK: dispatch

    /// Tools that click, type or press keys. In Messages they could send a text around its one verified route
    /// (MessagesVoiceLane, KAR-479), so they're refused there.
    private static let messagesWrites: Set<String> = ["type_focused", "type_text", "set_value", "run_steps", "computer", "click",
                                                      "double_click", "right_click", "press_key", "hotkey", "invoke_menu"]

    /// A write into Messages outside its verified route. Only the computer tool's own screenshot is a read.
    private func messagesRefusal(_ tool: String, _ args: [String: JSONValue]) -> Bool {
        Self.messagesWrites.contains(tool) && !(tool == "computer" && args["action"]?["type"]?.string == "screenshot") && targetsMessages(tool, args)
    }

    private func targetsMessages(_ tool: String, _ args: [String: JSONValue]) -> Bool {
        if tool == "type_focused", NSWorkspace.shared.frontmostApplication?.bundleIdentifier == "com.apple.MobileSMS" { return true }
        func isMessages(_ pid: Int32) -> Bool { NSRunningApplication(processIdentifier: pid)?.bundleIdentifier == "com.apple.MobileSMS" }
        let steps = tool == "run_steps" ? (args["steps"]?.array ?? []).map { Self.batchStep($0)?.1 ?? [:] } : []
        if Self.actingIn(args, steps: steps, apps: apps(of:), working: workingPID).contains(where: isMessages) { return true }
        let specs = Self.windowSpecs(args)
        if specs.flatMap(apps(of:)).contains(where: isMessages) { return true }
        if Self.namesUnresolvedTarget(specs), !NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.MobileSMS").isEmpty {
            return true
        }
        guard let app = targetApp(tool, args) else { return false }
        return app == "Messages" || NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.MobileSMS").contains { $0.localizedName == app }
    }

    /// Every app a call, and each step of its batch, could act in, the way each finds its target: everything its own pid,
    /// element token, window or app name resolves to, else the batch's, else the app Remy is working in.
    static func actingIn(_ args: [String: JSONValue], steps: [[String: JSONValue]], apps: ([String: JSONValue]) -> [Int32],
                         working: Int32?) -> [Int32] {
        let batch = apps(args)
        let fallback = batch.isEmpty ? [working].compactMap { $0 } : batch
        return fallback + steps.flatMap { step in
            let own = apps(step)
            return own.isEmpty ? fallback : own
        }
    }

    /// Every window spec a call names: its own and each batch step's, the step's args, `window`, and `wait_for` and
    /// `expect` checks with their `window`. cua-driver carries any of them forward as the window a later step acts in.
    static func windowSpecs(_ args: [String: JSONValue]) -> [[String: JSONValue]] {
        let steps = (args["steps"]?.array ?? []).compactMap(\.object)
        let calls = [args] + steps + steps.compactMap { batchStep(.object($0))?.1 }
        let specs = calls + calls.flatMap(checks)
        return specs + specs.compactMap { $0["window"]?.object }
    }

    /// A target Remy can't resolve the way cua-driver will, so it may be in any app, Messages included: a window named
    /// only by its title (cua-driver's "window": "<title>", or a title) with no pid, app or window_id, or a
    /// pid or window_id that isn't a plain number (cua-driver reads "123" as 123).
    static func namesUnresolvedTarget(_ specs: [[String: JSONValue]]) -> Bool {
        specs.contains { spec in
            let titled = spec["window"]?.string != nil || spec["title"] != nil
            let unnamed = ["pid", "app", "window_id"].allSatisfy { spec[$0] == nil || spec[$0] == .null }
            let loose = ["pid", "window_id"].contains { key in spec[key].map { $0 != .null && $0.integer == nil } ?? false }
            return titled && unnamed || loose
        }
    }

    /// The item a delete his yes released is for, so the result names it.
    private var approvedDelete: String?
    /// The control an approved delete by element token presses: the one the check read at the token's place, never the
    /// driver's stored element, which can point at another row once the list changed after the read.
    private var approvedPress: AXUIElement?
    private static let clipboardTools: Set<String> = ["type_focused", "type_text", "clipboard_read", "clipboard_write",
                                                       "run_steps", "computer", "click", "double_click", "right_click",
                                                       "press_key", "hotkey", "invoke_menu"]

    func run(_ tool: String, _ args: [String: JSONValue], onMinimized: ((Windows.MinimizedWindow) -> Void)? = nil) async -> NodeResult {
        guard !finished, !Task.isCancelled else { return .failed("This request was stopped or ended.") }
        if tool == "messages_send" || messagesRefusal(tool, args) { return .failed(MessagesVoiceLane.plannerRefusal) }
        let looking = tool == "computer" && args["action"]?["type"]?.string == "screenshot" && args["live_desktop"]?.bool == true
        let usesClipboard = !looking && (Self.clipboardTools.contains(tool) || Phone.names.contains(tool))
        if usesClipboard {
            guard await InputTurns.shared.take(live: { [weak self] in self?.finished == false }) else {
                return finished ? .failed("This request was stopped or ended.")
                    : .failed("Another Remy agent was still mid-step for \(InputTurns.patience.components.seconds) s, so this step didn't start. Try it again.")
            }
        }
        defer { if usesClipboard { InputTurns.shared.end() } }
        if !looking, let liveWindow, !(await liveWindow.mayAct()) { return .failed("This screen session ended.") }
        guard !finished, !Task.isCancelled else { return .failed("This request was stopped or ended.") }
        approvedDelete = nil
        approvedPress = nil
        if usesClipboard, messagesRefusal(tool, args) { return .failed(MessagesVoiceLane.plannerRefusal) }
        var result = await perform(tool, args, onMinimized: onMinimized)
        if result.ok, let item = approvedDelete {
            result.text = (result.text.map { $0 + " " } ?? "") + "That delete was for \u{201C}\(item)\u{201D}; most apps move deleted items to Trash or Recently Deleted, where they can be restored."
        }
        approvedDelete = nil
        approvedPress = nil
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
        let agent = (args.removeValue(forKey: "agent")?.bool ?? false) || run != nil
        args.removeValue(forKey: "private")
        args.removeValue(forKey: "approved")
        let approval = args.removeValue(forKey: "approval")?.string
        let live = args.removeValue(forKey: "live_desktop")?.bool == true
        if tool != "computer" {
            args.removeValue(forKey: "frame_ticket")
            args.removeValue(forKey: "known_ticket")
            args.removeValue(forKey: "wait_for_change")
            args.removeValue(forKey: "verify_after")
            args.removeValue(forKey: "window_context")
        }
        let tier: LocalConsent.Tier = Self.tapSteps.contains(tool) ? .tap : .spoken
        let confirm = { [unowned self] (question: String) in self.confirm(question, step: tool, approval: approval, tier: tier) }
        if Self.passthrough.contains(tool) || ["computer", "scroll_page", "scroll_until"].contains(tool) {
            if !live || args["action"]?["type"]?.string != "screenshot" { await showAgentCursor(agent) }
        }
        do {
            switch tool {
            case "computer" where live:
                guard let control = windowControl else { return .failed("This screen session ended.") }
                return try await control.perform(args, bind: { [self] target in
                    try claim(target.pid)
                    return try await captureWindow(target, preview: false)
                }, rebind: { [self] source in
                    try claim(source.window.pid)
                    guard source.frame != nil else { return try await captureWindow(source.window, preview: false) }
                    return await videoInput?.rebind(source, action: args["action"]?["type"]?.string ?? "")
                }, confirm: { [self] result in
                    defer { pendingCaret = nil }
                    guard let pending = pendingCaret, result.ok, result.error == nil, !result.unsure, result.busy == nil,
                          Self.onlyPlacedCaret(pending.focus, pid: pending.pid) else { return result }
                    var attested = result
                    attested.effect = "caret"
                    return attested
                }, act: { [self] action, image in
                    pendingCaret = nil
                    let target = image.window
                    guard !finished, !Task.isCancelled, liveWindow?.stillShowing(image) == true else { throw RunEnded() }
                    shot = Shot(pid: target.pid, windowID: target.windowID, frame: target.frame, width: Double(image.width))
                    workingPID = target.pid
                    boundImage = image
                    defer { boundImage = nil }
                    if messagesRefusal(tool, args) { return .failed(MessagesVoiceLane.plannerRefusal) }
                    return try await computer(action, approval: approval)
                })
            case "computer": return try await computer(args["action"] ?? .null, approval: approval)
            case "open_app":
                let name = args["name"]?.string ?? ""
                if Self.namesRemy(name) { return .failed(Self.ownWindowRefusal) }
                let background = args["background"]?.bool ?? false
                var result = try await openApp(name, background: background)
                if !background, result.ok, let workingPID {
                    result.windowContext = liveWindow?.context(for: workingPID)
                }
                return result
            case "remy_show_view":
                guard let view = args["view"]?.string.flatMap(HomeWindow.View.init(rawValue:)) else { return .failed("Choose Remy Home, Settings, Chat, or Activity.") }
                guard let showRemyView else { return .failed("Remy's window isn't available here.") }
                return await showRemyView(view) { [weak self] in self?.finished == false }
            case "open_url":
                return try await openURL(args["url"]?.string ?? "", app: args["app"]?.string, background: args["background"]?.bool ?? false, newTab: args["new_tab"]?.bool ?? false,
                                         approval: approval)
            case "spotify_play":
                let query = args["query"]?.string ?? ""
                return await spotifyPlay(uri: args["uri"]?.string, query: query, track: args["track"]?.string ?? query)
            case "media": return await media(args["key"]?.string ?? "")
            case "now_playing": return await nowPlaying()
            case "dark_mode": return await darkMode(args["on"]?.bool ?? true)
            case "new_note": return await newNote(title: args["title"]?.string ?? "", body: args["body"]?.string ?? "")
            case "new_event": return await newEvent(args)
            case "scroll_page":
                return try await scrollPage(args["direction"]?.string ?? "down", amount: args["amount"]?.string ?? "screen", pane: args["pane"]?.string)
            case "scroll_until":
                return try await scrollUntil(args["text"]?.string ?? "", direction: args["direction"]?.string ?? "down", pane: args["pane"]?.string)
            case "type_focused": return try await typeFocused(args["text"]?.string ?? "", approval: approval)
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
            case "system": return await SystemControls.run(args, confirm: confirm)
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
                                              },
                                              live: { [unowned self] in !self.finished && !Task.isCancelled },
                                              script: { await AppIntegrations.runAppleScriptOutcome($0, arguments: $1) }) { pid, window in
                    guard !finished, !Task.isCancelled else { throw RunEnded() }
                    try claim(pid)
                    _ = try await cuaCall("press_key", ["pid": .number(Double(pid)), "window_id": .number(Double(window)), "key": .string("return"), "session": .string(session)])
                }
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
            case _ where Self.passthrough.contains(tool): return try await passthrough(tool, args, approval: approval, dispatch: callDriver)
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
        func named(_ pid: Int32?) -> String? { pid.flatMap { NSRunningApplication(processIdentifier: $0)?.localizedName } }
        if let pid = Self.windowForChecks(args)?["pid"]?.integer ?? args["steps"]?.array?.lazy.compactMap({ Self.batchStep($0)?.1["pid"]?.integer }).first {
            return named(Int32(exactly: pid))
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
        case "computer" where args["action"]?["type"]?.string != "screenshot" && shot != nil: return named(shot?.pid)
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
    private func check(_ tool: String, _ args: [String: JSONValue], label: String?, pid: Int32?, approval: String?, near: (() -> String?)? = nil,
                       pressed: AXUIElement? = nil, batched: Bool = false) async -> NodeResult? {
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
                return await check(tool, args, label: currentLabel, pid: pid, approval: approval, near: near, pressed: pressed, batched: batched)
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
        case .askFirst(.delete):
            return deleteCheck(tool, args, label: label, pid: pid, approval: approval, pressed: pressed, batched: batched)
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

    /// KAR-455: a press that deletes is bound to the one item it acts on, read fresh at the press, and the question names
    /// it. His yes covers that item only (its name and its place or address): a replay that reads another item asks
    /// again. No single item, an item other than the one he named, or a delete inside a batch stops before dispatch.
    func deleteCheck(_ tool: String, _ args: [String: JSONValue], label: String?, pid: Int32?, approval: String?,
                             pressed: AXUIElement?, batched: Bool) -> NodeResult? {
        let control = label?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let that = control.isEmpty ? "that" : "\u{201C}\(control)\u{201D}"
        if batched {
            return .failed("I don't run a delete inside a batch: earlier steps or waits could change what it deletes. Run \(that) in its own call.")
        }
        let token = args["element_token"]?.string
        if token != nil, Self.focusTools.contains(tool) {
            return .failed("A delete key sent to an element token goes to an element I can't check against the screen now. Send \(that) without the token, so it acts on the selection I check.")
        }
        if token != nil, tool == "double_click" {
            return .failed("I press a delete once, so I didn't double-click \(that). Click it instead.")
        }
        var button: AXUIElement?
        if let token, CuaPolicy.pressTools.contains(tool), tool != "invoke_menu" {
            guard let pid, let found = tokenControl(token, pid: pid) else {
                return .failed("What's at \(that)'s place on screen isn't the control the last read showed there, so I didn't press it. Read the window again.")
            }
            button = found
        }
        let resolved = deletedItem(tool, args, pid: pid, pressed: pressed)
        let target: DestructiveTarget.Target
        var open = false
        switch resolved {
        case .unknown:
            return .failed("I can't tell which single item \(that) would delete, so I didn't press it. Ask him which item he means, then open or select just that one.")
        case .many(let items):
            let shown = items.prefix(3).map { "\u{201C}\($0)\u{201D}" }.joined(separator: ", ") + (items.count > 3 ? ", …" : "")
            return .failed("\(that.prefix(1).uppercased() + that.dropFirst()) would delete \(items.count) items (\(shown)), so I didn't press it. Ask him which one he means.")
        case .one(let found): target = found
        case .open(let found):
            target = found
            open = true
        }
        let said = consent.said(run?.id)
        if !DestructiveTarget.pointsOnly(said), !DestructiveTarget.named(target.name, in: said) {
            return .failed("\(that.prefix(1).uppercased() + that.dropFirst()) would delete \u{201C}\(target.name)\u{201D}, which isn't the item he named, so I didn't press it. Find the one he named first.")
        }
        if let stop = confirm(DestructiveTarget.question(control: control, item: target.name, open: open),
                              step: DestructiveTarget.step(Self.pressStep(tool, args, pid: pid, label: control), target, open: open), approval: approval, tier: .tap) {
            return stop
        }
        approvedDelete = target.name
        approvedPress = button
        return nil
    }

    /// The pressable control at an element token's place now, when its label is still the one the read gave the token.
    private func tokenControl(_ token: String, pid: Int32) -> AXUIElement? {
        guard let field = fields[token], Int32(exactly: field.pid) == pid, let read = labels[token] else { return nil }
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, 0.25)
        var hit: AXUIElement?
        guard AXUIElementCopyElementAtPosition(app, Float(field.rect.midX), Float(field.rect.midY), &hit) == .success else { return nil }
        var node = hit
        for _ in 0..<6 {
            guard let current = node else { return nil }
            if Self.pressable.contains(Self.attribute(current, kAXRoleAttribute) ?? "") {
                let names = [Self.attribute(current, kAXTitleAttribute), Self.attribute(current, kAXDescriptionAttribute), Self.label(of: current)]
                let wanted = read.trimmingCharacters(in: .whitespacesAndNewlines)
                return names.contains { $0?.trimmingCharacters(in: .whitespacesAndNewlines) == wanted } ? current : nil
            }
            node = Self.parent(of: current)
        }
        return nil
    }

    /// The item a delete acts on: what a drag picks up, a press's row, its list's selection, or the object its window has open.
    private func deletedItem(_ tool: String, _ args: [String: JSONValue], pid: Int32?, pressed: AXUIElement?) -> DestructiveTarget.Item {
        guard let pid else { return .unknown }
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, 0.25)
        var point = pressed
        if point == nil, let token = tool == "drag" ? dragToken(args, pid: pid) : args["element_token"]?.string, let field = fields[token],
           Int32(exactly: field.pid) == pid {
            var element: AXUIElement?
            if AXUIElementCopyElementAtPosition(app, Float(field.rect.midX), Float(field.rect.midY), &element) == .success { point = element }
        }
        let selected = { (element: AXUIElement) -> [AXUIElement] in
            for key in [kAXSelectedRowsAttribute, kAXSelectedChildrenAttribute] {
                var value: CFTypeRef?
                if AXUIElementCopyAttributeValue(element, key as CFString, &value) == .success, let list = value as? [AXUIElement], !list.isEmpty { return list }
            }
            return []
        }
        let name = { (element: AXUIElement) -> String? in
            (Self.attribute(element, kAXRoleAttribute) == "AXTextField" ? Self.attribute(element, kAXValueAttribute) : nil) ?? Self.label(of: element)
        }
        let place = { (element: AXUIElement) -> String in
            var index: CFTypeRef?
            let at = AXUIElementCopyAttributeValue(element, kAXIndexAttribute as CFString, &index) == .success ? (index as? Int).map(String.init) ?? "" : ""
            let frame = Panes.frame(of: element).map { "\(Int($0.minX)),\(Int($0.minY)),\(Int($0.width))x\(Int($0.height))" } ?? ""
            var link: CFTypeRef?
            let file = AXUIElementCopyAttributeValue(element, kAXURLAttribute as CFString, &link) == .success
                ? ((link as? URL)?.absoluteString ?? (link as? String)) : nil
            return [file.map { "url " + $0 }, "ax \(CFHash(element))", "row \(at)@\(frame)"].compactMap { $0 }.joined(separator: " ")
        }
        let page = { (area: AXUIElement) -> DestructiveTarget.Target? in
            guard let url = Self.url(of: area), DestructiveTarget.singleObject(url) else { return nil }
            return DestructiveTarget.Target(name: Self.attribute(area, kAXTitleAttribute).flatMap { $0.isEmpty ? nil : $0 } ?? url.absoluteString, id: url.absoluteString)
        }
        let focus = tool == "drag" ? nil : focused(in: pid)
        return DestructiveTarget.item(pressed: point, byPoint: tool != "invoke_menu" && CuaPolicy.pressTools.union(["right_click", "drag"]).contains(tool),
                                      drag: tool == "drag", focused: focus, opened: tool == "drag" ? nil : Self.openedDocument(pid: pid, near: point ?? focus),
                                      parent: { Self.parent(of: $0) }, children: { Self.children(of: $0) }, role: { Self.attribute($0, kAXRoleAttribute) },
                                      label: name, selected: selected, id: place, page: page)
    }

    /// The document file the window around `element` (else the app's focused window) has open, by its AXDocument.
    private static func openedDocument(pid: Int32, near element: AXUIElement?) -> DestructiveTarget.Target? {
        var value: CFTypeRef?
        var window: AXUIElement?
        if let element, AXUIElementCopyAttributeValue(element, kAXWindowAttribute as CFString, &value) == .success, let found = value,
           CFGetTypeID(found) == AXUIElementGetTypeID() {
            window = (found as! AXUIElement)
        } else {
            let root = AXUIElementCreateApplication(pid)
            AXUIElementSetMessagingTimeout(root, 0.25)
            if AXUIElementCopyAttributeValue(root, kAXFocusedWindowAttribute as CFString, &value) == .success, let found = value,
               CFGetTypeID(found) == AXUIElementGetTypeID() { window = (found as! AXUIElement) }
        }
        guard let window, let document = attribute(window, kAXDocumentAttribute), let url = URL(string: document), url.isFileURL,
              !url.lastPathComponent.isEmpty else { return nil }
        return DestructiveTarget.Target(name: url.lastPathComponent, id: url.path)
    }

    /// The element token a pixel drag starts on, from this run's newest read of its window: the smallest one under its start.
    private func dragToken(_ args: [String: JSONValue], pid: Int32) -> String? {
        guard let window = args["window_id"]?.integer, let read = latestRead[window],
              let x = args["from_x"]?.double, let y = args["from_y"]?.double else { return nil }
        return pixels.filter { token, rect in
            token.split(separator: ":").first.map(String.init) == read && fields[token].map { Int32(exactly: $0.pid) == pid && $0.window == window } == true
                && rect.contains(CGPoint(x: x, y: y))
        }.min { ($0.value.width * $0.value.height, $0.key) < ($1.value.width * $1.value.height, $1.key) }?.key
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
        for target in Self.claimInputs(args) {
            for pid in try appsToClaim(target) { try claim(pid) }
        }
    }

    private static func claimInputs(_ args: [String: JSONValue]) -> [[String: JSONValue]] {
        [args] + checks(args)
    }

    private func appsToClaim(_ target: [String: JSONValue]) throws -> [Int32] {
        let pids = apps(of: target)
        if pids.isEmpty, target["window"]?.string != nil, target["app"] == nil, target["element_token"] == nil { throw WindowWithoutApp() }
        return pids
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

    static func namesRemy(_ name: String?) -> Bool {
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

    private static func windowForChecks(_ args: [String: JSONValue]) -> [String: JSONValue]? {
        guard let target = args["target"], target["kind"] == .string("window") else { return args }
        guard target.object?.count == 3, args["scope"] == nil, args["pid"] == nil, args["window_id"] == nil,
              let pid = target["pid"]?.integer.flatMap(Int32.init(exactly:)), pid > 0,
              let window = target["window_id"]?.integer.flatMap(UInt32.init(exactly:)), window > 0 else { return nil }
        var checked = args
        checked["target"] = nil
        checked["pid"] = target["pid"]
        checked["window_id"] = target["window_id"]
        return checked
    }

    /// The apps a call acts in: its pid, its element token's app, its window's owner, or every running app its `app` names
    /// the way cua-driver matches it (a case-insensitive name or substring of one, or a bundle id).
    private func apps(of args: [String: JSONValue]) -> [Int32] {
        if let pid = Self.windowForChecks(args)?["pid"]?.integer { return Int32(exactly: pid).map { [$0] } ?? [] }
        if let token = args["element_token"]?.string,
           let pid = fields[token].map({ Int32($0.pid) }) ?? token.split(separator: ":").first.flatMap({ snapshotApps[String($0)] }) { return [pid] }
        if let window = args["window_id"]?.integer.flatMap({ AppLocks.app(ofWindow: $0) }) { return [window] }
        guard let app = args["app"]?.string?.trimmingCharacters(in: .whitespaces), !app.isEmpty else { return [] }
        return NSWorkspace.shared.runningApplications.filter {
            $0.localizedName?.localizedCaseInsensitiveContains(app) == true || $0.bundleIdentifier?.caseInsensitiveCompare(app) == .orderedSame
        }.map(\.processIdentifier)
    }

    // MARK: computer tool

    /// The window the last screenshot showed. Every computer action goes to
    /// this window through cua-driver's background route, in that
    /// screenshot's pixels, so only cua-driver's agent cursor moves: never
    /// the person's own pointer, which desktop-scope input would take.
    private struct Shot { var pid: Int32; var windowID: Int; var frame: CGRect; var width: Double }
    private var shot: Shot?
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

    func observe(_ watch: LiveWindow) {
        guard !finished, liveWindow !== watch else { return }
        liveWindow = watch
        windowControl = WindowControl(watch: watch)
    }

    static func makeWindowWatch() -> LiveWindow {
        let camera = NodeTools(run: AgentRun(id: UUID().uuidString, label: "Watch \(UUID().uuidString.prefix(8))", slot: 0))
        let events = WindowEvents()
        let video = WindowVideo.make(permitted: { CGPreflightScreenCaptureAccess() && AXIsProcessTrusted() })
        let reader = video?.liveFrames.map { FrameReader($0) }
        let watch = LiveWindow(permitted: { CGPreflightScreenCaptureAccess() && AXIsProcessTrusted() },
                               current: {
                                   let surface = camera.activeWindow()
                                   events.follow(surface?.window.pid)
                                   video?.follow(surface)
                                   return surface
                               },
                               incidental: { window, area in NodeTools.chromeOnly(window, area) },
                               capture: { target in
                                   if let reader, let image = await reader.look(target) { return image }
                                   return try await camera.captureWindow(target, preview: true)
                               })
        watch.frames = reader
        events.changed = { [weak watch] in watch?.wake() }
        video?.changed = { [weak watch] in watch?.wake() }
        if let video { _ = watch.listen { [weak video] _ in video?.captured() } }
        watch.release = {
            events.follow(nil)
            video?.stop()
            camera.invalidate()
            Task { await camera.finishRun() }
        }
        return watch
    }

    private func activeWindow() -> LiveWindow.Surface? {
        guard !finished, CGPreflightScreenCaptureAccess(), AXIsProcessTrusted(), !MissionControl.isOpen,
              let front = Self.taskWindow(preferring: nil), let owner = NSWorkspace.shared.frontmostApplication,
              owner.processIdentifier == front.pid, owner.activationPolicy == .regular, let bundle = owner.bundleIdentifier,
              !Self.passwordManagers.contains(bundle), let focus = Self.visibleFocus(front.pid) else { return nil }
        return (ObservedWindow(pid: front.pid, windowID: front.windowID, frame: front.frame), focus)
    }

    /// The focus a left click at `hit` could only move the insertion point in: the element hit is the editable text area or
    /// field that already has focus, with an attested selection and a known digest of its exposed text and formatting.
    static func caretPress(_ hit: AXUIElement, pid: Int32) -> WindowFocus? {
        guard let focus = visibleFocus(pid), let field = focus.field, CFGetTypeID(field) == AXUIElementGetTypeID(),
              CFEqual(hit, field), focus.anchored, focus.content != nil,
              [kAXTextAreaRole, kAXTextFieldRole].contains(attribute(hit, kAXRoleAttribute) ?? "") else { return nil }
        return focus
    }

    /// Whether, after the click, the same field still has focus with an empty selection and exactly the text and
    /// formatting it had: the press placed the caret and did nothing else the app exposes.
    static func onlyPlacedCaret(_ before: WindowFocus, pid: Int32) -> Bool {
        guard let after = visibleFocus(pid), after.sameElement(before), after.anchored, after.selection?.length == 0,
              let content = after.content, content == before.content, after.characters == before.characters else { return false }
        return true
    }

    static func mayObserveFocus(_ pid: Int32) -> Bool {
        visibleFocus(pid) != nil
    }

    private static func visibleFocus(_ pid: Int32) -> WindowFocus? {
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, 0.045)
        var value: CFTypeRef?
        let status = AXUIElementCopyAttributeValue(app, kAXFocusedUIElementAttribute as CFString, &value)
        if status == .noValue { return WindowFocus() }
        guard status == .success, let value, CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
        let field = value as! AXUIElement
        AXUIElementSetMessagingTimeout(field, 0.045)
        var fields: CFArray?
        let attributes = [kAXRoleAttribute, kAXSubroleAttribute, kAXTitleAttribute, kAXDescriptionAttribute, kAXHelpAttribute,
                          kAXPlaceholderValueAttribute as String, kAXSelectedTextRangeAttribute, kAXNumberOfCharactersAttribute,
                          kAXPositionAttribute, kAXSizeAttribute]
        guard AXUIElementCopyMultipleAttributeValues(field, attributes as CFArray, [], &fields) == .success,
              let values = fields as? [Any], values.count == attributes.count, let role = values[0] as? String else { return nil }
        let label = values[2..<6].compactMap { $0 as? String }.joined(separator: " ")
        guard !DriveCandidates.isSecure(role: role + " " + (values[1] as? String ?? ""), label: label) else { return nil }
        let count = (values[7] as? NSNumber)?.intValue
        let selection = typingRange(values[6] as CFTypeRef)
        var origin = CGPoint.zero, size = CGSize.zero
        let framed = CFGetTypeID(values[8] as CFTypeRef) == AXValueGetTypeID() && CFGetTypeID(values[9] as CFTypeRef) == AXValueGetTypeID()
            && AXValueGetValue(values[8] as! AXValue, .cgPoint, &origin) && AXValueGetValue(values[9] as! AXValue, .cgSize, &size)
        let caret = selection.flatMap { caretBounds(field, at: $0.location + $0.length) }
        return WindowFocus(field: field, selection: selection, characters: count,
                           caret: caret.flatMap { WindowFocus.attested($0, in: framed ? CGRect(origin: origin, size: size) : nil) },
                           content: count.flatMap { exposedContent(field, characters: $0) })
    }

    /// A digest of the field's exposed text and its formatting runs, for the focus stamp only: computed in memory on each
    /// read and never kept, logged or sent. Nil for a field that exposes no value or more than 8,000 characters.
    private static func exposedContent(_ field: AXUIElement, characters: Int) -> SHA256.Digest? {
        guard (0...8_000).contains(characters) else { return nil }
        var raw: CFTypeRef?
        guard AXUIElementCopyAttributeValue(field, kAXValueAttribute as CFString, &raw) == .success, let text = raw as? String else { return nil }
        var hash = SHA256()
        hash.update(data: Data(text.utf8))
        var range = CFRange(location: 0, length: characters)
        var styled: CFTypeRef?
        if characters > 0, let parameter = AXValueCreate(.cfRange, &range),
           AXUIElementCopyParameterizedAttributeValue(field, kAXAttributedStringForRangeParameterizedAttribute as CFString, parameter, &styled) == .success,
           let styled, CFGetTypeID(styled) == CFAttributedStringGetTypeID() {
            let string = styled as! NSAttributedString
            string.enumerateAttributes(in: NSRange(location: 0, length: string.length)) { attributes, run, _ in
                hash.update(data: Data("\(run.location):\(run.length)".utf8))
                for key in attributes.keys.map(\.rawValue).sorted() {
                    hash.update(data: Data("\(key)=\(styleValue(attributes[NSAttributedString.Key(key)]))".utf8))
                }
            }
        }
        return hash.finalize()
    }

    private static func styleValue(_ value: Any?) -> String {
        guard let value else { return "" }
        let object = value as CFTypeRef
        if CFGetTypeID(object) == CGColor.typeID {
            let color = object as! CGColor
            return (color.components ?? []).map { String(format: "%.4f", $0) }.joined(separator: ",")
        }
        if let dictionary = value as? [String: Any] {
            return dictionary.keys.sorted().map { "\($0):\(styleValue(dictionary[$0]))" }.joined(separator: ";")
        }
        if let number = value as? NSNumber { return number.stringValue }
        if let string = value as? String { return string }
        return String(CFGetTypeID(object))
    }

    /// Whether the app vouches that a changed area of its window (screen points) is only interface chrome: every probed
    /// point of it lies in one toolbar, status text, image, button or indicator whose own frame holds the whole area, with
    /// no text, scroll, web, table, list or document element around it. Anything unreadable counts as content.
    static func chromeOnly(_ window: ObservedWindow, _ area: CGRect) -> Bool {
        guard !area.isEmpty, window.frame.insetBy(dx: -1, dy: -1).contains(area) else { return false }
        let app = AXUIElementCreateApplication(window.pid)
        AXUIElementSetMessagingTimeout(app, 0.045)
        let inner = area.insetBy(dx: min(1, area.width / 2), dy: min(1, area.height / 2))
        let points = [CGPoint(x: area.midX, y: area.midY), CGPoint(x: inner.minX, y: inner.minY), CGPoint(x: inner.maxX, y: inner.minY),
                      CGPoint(x: inner.minX, y: inner.maxY), CGPoint(x: inner.maxX, y: inner.maxY)]
        return points.allSatisfy { chrome(app, at: $0, holding: area, pid: window.pid) }
    }

    private static let chromeRoles: Set<String> = [kAXToolbarRole, kAXStaticTextRole, kAXImageRole, kAXButtonRole, kAXCheckBoxRole,
        kAXRadioButtonRole, kAXMenuButtonRole, kAXPopUpButtonRole, kAXProgressIndicatorRole, kAXBusyIndicatorRole,
        kAXLevelIndicatorRole, kAXValueIndicatorRole, kAXRelevanceIndicatorRole]
    private static let contentRoles: Set<String> = [kAXTextAreaRole, kAXTextFieldRole, kAXComboBoxRole, kAXScrollAreaRole, kAXTableRole,
        kAXOutlineRole, kAXListRole, kAXGridRole, kAXBrowserRole, kAXCellRole, kAXRowRole, kAXColumnRole, kAXLayoutAreaRole,
        kAXLayoutItemRole, "AXWebArea", "AXDocument", "AXSheet"]

    private static func chrome(_ app: AXUIElement, at point: CGPoint, holding area: CGRect, pid: Int32) -> Bool {
        var hit: AXUIElement?
        guard AXUIElementCopyElementAtPosition(app, Float(point.x), Float(point.y), &hit) == .success, var element = hit else { return false }
        var owner: pid_t = 0
        guard AXUIElementGetPid(element, &owner) == .success, owner == pid else { return false }
        var holder: String?
        for _ in 0..<24 {
            AXUIElementSetMessagingTimeout(element, 0.045)
            var fields: CFArray?
            let attributes = [kAXRoleAttribute, kAXPositionAttribute, kAXSizeAttribute, kAXParentAttribute] as CFArray
            guard AXUIElementCopyMultipleAttributeValues(element, attributes, [], &fields) == .success,
                  let values = fields as? [Any], values.count == 4, let role = values[0] as? String else { return false }
            if role == kAXWindowRole || role == kAXApplicationRole { return holder != nil }
            if contentRoles.contains(role) { return false }
            if holder == nil, chromeRoles.contains(role) || role == kAXGroupRole {
                var origin = CGPoint.zero, size = CGSize.zero
                if CFGetTypeID(values[1] as CFTypeRef) == AXValueGetTypeID(), CFGetTypeID(values[2] as CFTypeRef) == AXValueGetTypeID(),
                   AXValueGetValue(values[1] as! AXValue, .cgPoint, &origin), AXValueGetValue(values[2] as! AXValue, .cgSize, &size),
                   CGRect(origin: origin, size: size).insetBy(dx: -1, dy: -1).contains(area) {
                    guard chromeRoles.contains(role) else { return false }
                    holder = role
                }
            }
            guard CFGetTypeID(values[3] as CFTypeRef) == AXUIElementGetTypeID() else { return false }
            element = values[3] as! AXUIElement
        }
        return false
    }

    private static func caretBounds(_ field: AXUIElement, at location: Int) -> CGRect? {
        var range = CFRange(location: location, length: 0)
        var raw: CFTypeRef?
        guard let parameter = AXValueCreate(.cfRange, &range),
              AXUIElementCopyParameterizedAttributeValue(field, kAXBoundsForRangeParameterizedAttribute as CFString, parameter, &raw) == .success,
              let raw, CFGetTypeID(raw) == AXValueGetTypeID() else { return nil }
        var rect = CGRect.null
        guard AXValueGetValue(raw as! AXValue, .cgRect, &rect), !rect.isNull else { return nil }
        return rect
    }

    private func captureWindow(_ window: ObservedWindow, preview: Bool) async throws -> WindowImage? {
        let driver = try await cua()
        guard !finished, !Task.isCancelled, let start = activeWindow(), start.window == window else { return nil }
        let captured = ContinuousClock.now
        let result = try await driver.callResult("get_window_state", arguments: [
            "pid": .number(Double(window.pid)), "window_id": .number(Double(window.windowID)),
            "include_screenshot": .bool(true), "include_accessibility_tree": .bool(false),
            "display_only": .bool(preview), "max_image_dimension": .number(Double(Self.screenshotEdge)),
            "session": .string(session),
        ], timeout: 1.2, retryRead: false)
        guard !finished, !Task.isCancelled, let end = activeWindow(), end.window == window, start.focus.matches(end.focus) else { return nil }
        return await Task.detached(priority: .userInitiated) {
            WindowImage.captured(result, window: window, preview: preview, at: captured)
        }.value
    }

    private func computer(_ action: JSONValue, approval: String?) async throws -> NodeResult {
        let kind = action["type"]?.string ?? ""
        let x = action["x"]?.double ?? 0, y = action["y"]?.double ?? 0
        if kind == "screenshot" {
            guard CGPreflightScreenCaptureAccess() else {
                return .failed("Remy can't see the screen without Screen Recording. Use the accessibility tools instead.")
            }
            guard let front = Self.taskWindow(preferring: workingPID) else { return .failed("No window is open on screen.") }
            if Self.isPasswordManager([front.pid]) { return .failed(Self.passwordManagerRefusal) }
            if focusedIsSecure(in: front.pid) { return .failed("I won't take a picture of a password field.") }
            try claim(front.pid)
            let result = try await cua().callResult("get_window_state", arguments: [
                "pid": .number(Double(front.pid)), "window_id": .number(Double(front.windowID)),
                "include_accessibility_tree": .bool(false), "max_image_dimension": .number(Double(Self.screenshotEdge)),
                "include_screenshot": .bool(true), "session": .string(session)])
            guard !finished, !Task.isCancelled, CGPreflightScreenCaptureAccess(),
                  let current = Self.taskWindow(preferring: workingPID), current == front, !focusedIsSecure(in: front.pid),
                  let png = result.content.first(where: { $0["type"]?.string == "image" })?["data"]?.string,
                  let width = result.structured["screenshot_width"]?.integer, width > 0 else {
                return .failed("cua-driver returned no screenshot.")
            }
            shot = Shot(pid: front.pid, windowID: front.windowID, frame: front.frame, width: Double(width))
            workingPID = front.pid
            return NodeResult(image: png)
        }
        if kind == "wait" {
            try await Task.sleep(for: .seconds(1))
            return NodeResult(text: "waited")
        }
        if MissionControl.isOpen {
            if kind == "keypress", (action["keys"]?.array ?? []).compactMap(\.string).map(Self.keyName) == ["escape"] {
                return await MissionControl.closeReport()
            }
            if ["click", "double_click", "type", "keypress", "scroll", "drag"].contains(kind), !(await MissionControl.close()) {
                return .failed("Mission Control is open over the screen and didn't close, so I didn't act.")
            }
        }
        guard let shot else { return .failed("Take a screenshot first: actions go to the window it shows.") }
        guard CGPreflightScreenCaptureAccess(), AXIsProcessTrusted(), !Self.isPasswordManager([shot.pid]),
              let current = Self.taskWindow(preferring: workingPID), current.pid == shot.pid,
              current.windowID == shot.windowID, current.frame == shot.frame else {
            return .failed("The window or its permissions changed; look again before acting.")
        }
        let window: [String: JSONValue] = [
            "pid": .number(Double(shot.pid)), "window_id": .number(Double(shot.windowID)), "session": .string(session)]
        switch kind {
        case "click", "double_click":
            let hit = hitElement(atPixel: x, y)
            let label = hit.flatMap(Self.pressLabel)
            let tool = kind == "double_click" ? "double_click" : "click"
            if let stop = await check(tool, ["window_id": .number(Double(shot.windowID)), "button": action["button"] ?? .string("left"), "x": .number(x), "y": .number(y)],
                                label: label, pid: shot.pid, approval: approval, near: { hit.flatMap(Self.nearby) }, pressed: hit) { return stop }
            let caret = kind == "click" && (action["button"]?.string ?? "left") == "left" ? hit.flatMap { Self.caretPress($0, pid: shot.pid) } : nil
            var result: NodeResult
            if let bound = boundImage, bound.frame != nil {
                guard let videoInput else { return NodeResult(ok: false, error: "The window changed before this input.", resultCode: "stale_view") }
                let button = action["button"]?.string ?? "left"
                result = await videoInput.pointer(.click(VideoInput.point(x, y, in: bound), count: kind == "double_click" ? 2 : 1,
                                                         button: ["right", "middle"].contains(button) ? button : "left"), image: bound, live: running)
            } else {
                var args = window.merging(["x": .number(x), "y": .number(y)]) { $1 }
                if let id = boundImage?.captureID { args["capture_id"] = .string(id) }
                if kind == "double_click" { args["count"] = .number(2) }
                if let button = action["button"]?.string, button == "right" || button == "middle" { args["button"] = .string(button) }
                result = try await cuaCall("click", args)
            }
            if let caret, boundImage != nil, result.ok, result.error == nil, !result.unsure, result.busy == nil,
               Self.onlyPlacedCaret(caret, pid: shot.pid) { pendingCaret = (caret, shot.pid) }
            return result
        case "type":
            let text = action["text"]?.string ?? ""
            if focusedIsSecure(in: shot.pid) { return .failed("Refused: I never type passwords.") }
            if let stop = await check("type_text", ["text": .string(text), "window_id": .number(Double(shot.windowID))], label: focusedLabel(in: shot.pid),
                                pid: shot.pid, approval: approval) { return stop }
            if boundImage != nil {
                guard !text.isEmpty else { return .failed("No text to type.") }
                return try await cuaCall("type_text", window.merging(["text": .string(text), "delay_ms": .number(8)]) { $1 })
            }
            for (index, line) in text.split(separator: "\n", omittingEmptySubsequences: false).enumerated() {
                if index > 0 { _ = try await cuaCall("press_key", window.merging(["key": .string("return")]) { $1 }) }
                if !line.isEmpty { _ = try await cuaCall("type_text", window.merging(["text": .string(String(line))]) { $1 }) }
            }
            return NodeResult(text: "Typed \(text.count) characters.")
        case "keypress":
            let keys = (action["keys"]?.array ?? []).compactMap(\.string).map(Self.keyName)
            if let stop = await check(keys.count > 1 ? "hotkey" : "press_key", ["keys": .array(keys.map { .string($0) }), "window_id": .number(Double(shot.windowID))],
                                label: focusedLabel(in: shot.pid), pid: shot.pid, approval: approval) { return stop }
            let modifierNames: Set<String> = ["cmd", "shift", "option", "ctrl", "fn"]
            guard let key = keys.last(where: { !modifierNames.contains($0) }) else { return .failed("No key to press.") }
            let modifiers = keys.filter(modifierNames.contains)
            return try await cuaCall("press_key", window.merging([
                "key": .string(key), "modifiers": .array(modifiers.map { .string($0) })]) { $1 })
        case "scroll":
            let dy = action["scroll_y"]?.double ?? 0, dx = action["scroll_x"]?.double ?? 0
            let direction = abs(dy) >= abs(dx) ? (dy > 0 ? "down" : "up") : (dx > 0 ? "right" : "left")
            let notches = max(1, Int(min(25, (max(abs(dx), abs(dy)) / 100).rounded(.up))))
            if let bound = boundImage, bound.frame != nil {
                guard let videoInput else { return NodeResult(ok: false, error: "The window changed before this input.", resultCode: "stale_view") }
                let lines = notches * 3
                let (lx, ly) = abs(dy) >= abs(dx) ? (0, dy > 0 ? lines : -lines) : (dx > 0 ? lines : -lines, 0)
                return await videoInput.pointer(.scroll(VideoInput.point(x, y, in: bound), dx: lx, dy: ly), image: bound, live: running)
            }
            return try await cuaCall("scroll", window.merging([
                "x": .number(x), "y": .number(y), "direction": .string(direction), "amount": .number(Double(notches))]) { $1 })
        case "move":
            if let bound = boundImage, bound.frame != nil {
                guard let videoInput else { return NodeResult(ok: false, error: "The window changed before this input.", resultCode: "stale_view") }
                return await videoInput.pointer(.move(VideoInput.point(x, y, in: bound)), image: bound, live: running)
            }
            return try await cuaCall("move_cursor", [
                "x": .number(x), "y": .number(y), "session": .string(session),
                "target": .object(["kind": .string("window"), "pid": .number(Double(shot.pid)), "window_id": .number(Double(shot.windowID))])])
        case "drag":
            let path = (action["path"]?.array ?? []).compactMap { point -> (Double, Double)? in
                if let x = point["x"]?.double, let y = point["y"]?.double { return (x, y) }
                if let pair = point.array, pair.count == 2, let x = pair[0].double, let y = pair[1].double { return (x, y) }
                return nil
            }
            guard let from = path.first, let to = path.last, path.count >= 2 else { return .failed("A drag needs two points.") }
            let points: [String: JSONValue] = ["from_x": .number(from.0), "from_y": .number(from.1), "to_x": .number(to.0), "to_y": .number(to.1)]
            let drop = hitElement(atPixel: to.0, to.1)
            if let stop = await check("drag", points.merging(["window_id": .number(Double(shot.windowID))]) { $1 }, label: drop.flatMap(Self.pressLabel), pid: shot.pid,
                                approval: approval, near: { drop.flatMap(Self.nearby) }, pressed: hitElement(atPixel: from.0, from.1)) { return stop }
            if let bound = boundImage, bound.frame != nil {
                guard let videoInput else { return NodeResult(ok: false, error: "The window changed before this input.", resultCode: "stale_view") }
                return await videoInput.pointer(.drag(path.map { VideoInput.point($0.0, $0.1, in: bound) }), image: bound, live: running)
            }
            return try await cuaCall("drag", window.merging(points) { $1 })
        default:
            return .failed("Unknown computer action \(kind).")
        }
    }

    // MARK: scrolling and navigation, as a person does it

    /// Wheel notches for one screen and for a bit. Measured: 8 notches moved
    /// a TextEdit window 12 lines.
    private static let screenNotches = 10, bitNotches = 3

    /// Where a scroll goes: the window, the wheel point in its capture's
    /// pixels, and the scroll area under that point when accessibility shows one.
    private struct ScrollTarget { var args: [String: JSONValue]; var area: Panes.Area?; var pid: Int32; var frame: CGRect }

    /// The working window and the pane to scroll in it, in the pixels of a
    /// fresh capture, which also grounds the window-local scroll point. With
    /// no pane named, the largest scroll area; the window's centre when
    /// accessibility shows none.
    private func scrollTarget(pane: String? = nil) async throws -> ScrollTarget? {
        guard let window = Self.taskWindow(preferring: workingPID) else { return nil }
        try claim(window.pid)
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("remy-scroll-\(UUID().uuidString).png")
        defer { try? FileManager.default.removeItem(at: file) }
        let connection = try await cua()
        try Task.checkCancellation()
        _ = try await connection.callResult("get_window_state", arguments: [
            "pid": .number(Double(window.pid)), "window_id": .number(Double(window.windowID)),
            "include_accessibility_tree": .bool(false), "max_image_dimension": .number(Double(Self.screenshotEdge)),
            "screenshot_out_file": .string(file.path), "session": .string(session)])
        guard let source = CGImageSourceCreateWithURL(file as CFURL, nil),
              let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              let width = properties[kCGImagePropertyPixelWidth] as? Int, let height = properties[kCGImagePropertyPixelHeight] as? Int else { return nil }
        workingPID = window.pid
        let area = Panes.area(pid: window.pid, window: window.frame, pane: pane)
        let scale = Double(width) / window.frame.width
        let x = area.map { ($0.frame.midX - window.frame.minX) * scale } ?? Double(width / 2)
        let y = area.map { ($0.frame.midY - window.frame.minY) * scale } ?? Double(height / 2)
        return ScrollTarget(args: ["pid": .number(Double(window.pid)), "window_id": .number(Double(window.windowID)),
                                   "x": .number(x.rounded()), "y": .number(y.rounded()), "session": .string(session)],
                            area: area, pid: window.pid, frame: window.frame)
    }

    /// One scroll of the working window in the background: verify movement for a bit or a screen, or the requested edge.
    func scrollPage(_ direction: String, amount: String, pane: String? = nil) async throws -> NodeResult {
        guard let target = try await scrollTarget(pane: pane) else { return .failed("There's no window to scroll.") }
        let toEdge = amount == "top" || amount == "bottom"
        let down = toEdge ? amount == "bottom" : direction != "up"
        let page = { Panes.window(pid: target.pid, frame: target.frame).flatMap { window in Self.webArea(in: window) { $0 } } }
        var probe = target.area?.element ?? page()
        if probe == nil, let app = NSRunningApplication(processIdentifier: target.pid), Self.exposeWebContent(of: app) {
            try await Task.sleep(for: .milliseconds(250))
            probe = page()
        }
        let app = NSRunningApplication(processIdentifier: target.pid)?.localizedName ?? "the window"
        if toEdge {
            func observedArea() -> AXUIElement? {
                guard let id = target.args["window_id"]?.integer, let window = Self.axWindow(pid: target.pid, windowID: id) else { return nil }
                let anchor = pane == nil ? focused(in: target.pid) : target.area?.element
                return Panes.focusedArea(from: anchor, parent: Self.parent(of:),
                                         role: { Self.attribute($0, kAXRoleAttribute) }, isTargetWindow: { CFEqual($0, window) })
            }
            let area = observedArea()
            let before = area.flatMap(Panes.verticalPosition(of:))
            if pane == nil {
                _ = try await cuaCall("press_key", ["pid": target.args["pid"]!, "window_id": target.args["window_id"]!,
                                                    "key": .string(amount == "top" ? "home" : "end"), "session": .string(session)])
            } else {
                for _ in 0..<4 {
                    _ = try await cuaCall("scroll", target.args.merging(["direction": .string(down ? "down" : "up"), "amount": .number(50)]) { $1 })
                }
            }
            return await DoneCheck.scrollToEdge(before: before, down: down, app: app, samePane: {
                guard let area, let current = observedArea() else { return false }
                return CFEqual(area, current)
            }) { area.flatMap(Panes.verticalPosition(of:)) }
        }
        let position = { probe.map(Panes.position(of:)) ?? "" }
        let before = position()
        let notches = amount == "bit" ? Self.bitNotches : Self.screenNotches
        _ = try await cuaCall("scroll", target.args.merging(["direction": .string(down ? "down" : "up"), "amount": .number(Double(notches))]) { $1 })
        var after = position()
        if DoneCheck.scroll(before: before, after: after, down: down) == .still {
            _ = await DoneCheck.settles(within: .milliseconds(600)) {
                after = position()
                return DoneCheck.scroll(before: before, after: after, down: down) != .still
            }
        }
        let edge = down ? "bottom" : "top"
        switch DoneCheck.scroll(before: before, after: after, down: down) {
        case .moved: return NodeResult(text: "Scrolled \(down ? "down" : "up").")
        case .atEdge: return NodeResult(text: "\(app) is already at the \(edge).")
        case .still: return .unsure("\(app) didn't move, so it may already be at the \(edge).")
        case .unread: return .unsure("I scrolled \(down ? "down" : "up"), but couldn't read \(app) to confirm it moved.")
        }
    }

    /// Scrolls a pane a screen at a time until something showing in it says
    /// `text`, reading accessibility after each scroll (no screenshots),
    /// and stops at the pane's end.
    func scrollUntil(_ text: String, direction: String, pane: String?) async throws -> NodeResult {
        guard !text.isEmpty else { return .failed("Say what to look for.") }
        guard let target = try await scrollTarget(pane: pane) else { return .failed("There's no window to scroll.") }
        guard let root = target.area?.element ?? Panes.window(pid: target.pid, frame: target.frame) else {
            return .failed("I can't read that window.")
        }
        let down = direction != "up"
        for scrolls in 0...30 {
            if let hit = Panes.find(text, under: root, visible: target.area?.frame ?? target.frame) {
                return NodeResult(text: "Found “\(hit.label.prefix(80))” after \(scrolls) scroll\(scrolls == 1 ? "" : "s").", didScroll: scrolls > 0)
            }
            let before = target.area.map { Panes.position(of: $0.element) }
            _ = try await cuaCall("scroll", target.args.merging(["direction": .string(down ? "down" : "up"),
                                                                 "amount": .number(Double(Self.screenNotches - 2))]) { $1 })
            try await Task.sleep(for: .milliseconds(250))
            if let before, let area = target.area, Panes.position(of: area.element) == before {
                return .failed("Reached the \(down ? "bottom" : "top") without finding “\(text)”.")
            }
        }
        return .failed("Scrolled 30 times without finding “\(text)”.")
    }

    /// A run is over: end cua-driver's session so its agent cursor leaves
    /// the screen. A continuous scroll keeps it until it stops.
    func endRun() async {
        guard scroller == nil else { return }
        let ended = advanceSession()
        _ = try? await cua().callResult("end_session", arguments: ["session": .string(ended)])
    }

    private func advanceSession() -> String {
        let ended = session
        session = "remy-\(UUID().uuidString.prefix(8).lowercased())"
        return ended
    }

    /// Runs one of this run's calls, counted so a stopped run can wait for the step it was on.
    func counting(_ call: () async -> NodeResult) async -> NodeResult {
        going += 1
        defer {
            going -= 1
            if going == 0 { wakeSettled() }
        }
        return await call()
    }

    /// How long a stopped run waits for the step it was on: cua-driver's own call timeout and a little more.
    static let stepGrace: Duration = .seconds(35)

    /// How long a run_steps batch can go on in cua-driver after it's sent: the driver starts steps for up to 60 s
    /// (MAX_BATCH_MS in batch_tools.rs, 0.38 to 0.75) and the last one may take its 10 s timeout and delay. It ignores
    /// MCP cancellation and our 30 s call timeout, and checks end_session only when a request comes in.
    static let batchBound: Duration = .seconds(75)
    /// When a call whose reply never came may still be acting, until then.
    var batchEnds: ContinuousClock.Instant?

    /// How long cua-driver 0.38 may go on acting on a call after it's sent, for the calls that can outlast our 30 s
    /// timeout. A type_text it can't write through accessibility goes out as keys, up to 24 ms plus `delay_ms` (default
    /// 30, at least 8) a character and a 2 s drain, which it admits for up to 100 s plus the 20 s it keeps for posting
    /// them (SYNTHESIS_BUDGET_MS in type_text.rs), and a batch may start such a step just before its 60 s are up.
    static func actingBound(_ tool: String, _ args: [String: JSONValue]) -> Duration? {
        func typing(_ args: [String: JSONValue]) -> Duration {
            let characters = args["text"]?.string?.unicodeScalars.count ?? 0
            let each = 24 + max(min(args["delay_ms"]?.integer ?? 30, 120_000), 8)
            return .milliseconds(min(characters * each + 2_000, 120_000))
        }
        switch tool {
        case "type_text": return typing(args) + .seconds(5)
        case "run_steps":
            let typed = (args["steps"]?.array ?? []).compactMap { batchStep($0) }.filter { $0.0 == "type_text" }
            return batchBound + (typed.map { typing($0.1) }.max() ?? .zero)
        default: return nil
        }
    }

    /// This agent run is over: nothing new starts, and once the step it was on is done its windows are free, its
    /// cursor leaves the screen, and its cua-driver connection closes. cua-driver 0.38 can't cancel a run_steps batch
    /// it has started, so until that batch ends the run keeps its apps, and no other agent walks into a window it is
    /// still typing in, and keeps its cursor, so the screen shows it finishing. A batch or typing whose reply never came
    /// (our call timed out) keeps them until its `actingBound` after it was sent, when cua-driver has stopped acting.
    func finishRun() async {
        guard let run else { return }
        invalidate()
        if going > 0 {
            let grace = Task { [weak self] in
                try? await Task.sleep(for: Self.stepGrace)
                guard !Task.isCancelled else { return }
                self?.wakeSettled()
            }
            await withCheckedContinuation { settled.append($0) }
            grace.cancel()
        }
        while let ends = batchEnds, ContinuousClock.now < ends, !Task.isCancelled {
            try? await Task.sleep(for: min(ends - ContinuousClock.now, .milliseconds(250)))
        }
        AppLocks.release(run.id)
        guard let connection else { return }
        _ = try? await connection.callResult("end_session", arguments: ["session": .string(session)], timeout: 5)
        await connection.close()
        self.connection = nil
    }

    func invalidate() {
        finished = true
        windowControl?.invalidate()
        liveWindow = nil
        boundImage = nil
    }

    /// Calls of this run still going, and the stop waiting for them to end.
    private(set) var going = 0
    private var settled: [CheckedContinuation<Void, Never>] = []

    private func wakeSettled() {
        let waiting = settled
        settled = []
        waiting.forEach { $0.resume() }
    }

    private var unlanded = FocusedTyping.Unlanded<AXUIElement>()

    /// The person's request is answered: a field that took nothing may be typed in again on the next one.
    func endTypingTurn() { unlanded.forget() }

    private var scroller: Task<Void, Never>?
    private var scrollGeneration = 0
    /// Notches per step of a continuous scroll; "faster" and "slower" change it.
    private(set) var scrollRate = 1

    var scrolling: Bool { scroller != nil }

    /// Keeps scrolling, a notch or a few at a time, until `stopScrolling`,
    /// the way Talon's "wheel downer" or Dragon's "start scrolling" do.
    func startScrolling(_ direction: String) async throws -> NodeResult {
        scrollGeneration += 1
        let generation = scrollGeneration
        scroller?.cancel()
        scroller = nil
        guard let target = try await scrollTarget()?.args else { return .failed("There's no window to scroll.") }
        guard generation == scrollGeneration, !Task.isCancelled else { return .failed("Scrolling was stopped.") }
        scrollRate = 1
        scroller = Task { [weak self] in
            let started = ContinuousClock.now
            while !Task.isCancelled, ContinuousClock.now - started < .seconds(120) {
                guard let self else { return }
                _ = try? await self.cuaCall("scroll", target.merging([
                    "direction": .string(direction == "up" ? "up" : "down"), "amount": .number(Double(self.scrollRate))]) { $1 })
                try? await Task.sleep(for: .milliseconds(180))
            }
            guard let self, !Task.isCancelled else { return }
            self.scroller = nil
            await self.endRun()
        }
        return NodeResult(text: "Scrolling \(direction == "up" ? "up" : "down").")
    }

    func changeScrollRate(faster: Bool) {
        scrollRate = faster ? min(scrollRate * 2, 8) : max(scrollRate / 2, 1)
    }

    func stopScrolling() {
        guard cancelScrolling() else { return }
        Task { await endRun() }
    }

    func stopLocalWork() {
        _ = cancelScrolling()
        let ended = advanceSession()
        guard let connection else { return }
        Task { _ = try? await connection.callResult("end_session", arguments: ["session": .string(ended)]) }
    }

    private func cancelScrolling() -> Bool {
        scrollGeneration += 1
        guard let scroller else { return false }
        scroller.cancel()
        self.scroller = nil
        return true
    }

    func goBack() async -> NodeResult {
        guard let app = NSWorkspace.shared.frontmostApplication,
              app.processIdentifier != ProcessInfo.processInfo.processIdentifier else {
            return .unsure("I couldn't identify the foreground app for Back.")
        }
        return await BackCheck.inForegroundApp(bundle: app.bundleIdentifier) { await self.goBack(in: app) }
    }

    private func goBack(in app: NSRunningApplication) async -> NodeResult {
        let missing = NodeResult.unsure("I couldn't identify the same window for Back.")
        let pid = app.processIdentifier, session = self.session
        let root = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(root, 0.12)
        func focusedWindow() -> (element: AXUIElement, id: Int)? {
            var raw: CFTypeRef?
            guard !self.finished, !Task.isCancelled, self.session == session, !app.isTerminated,
                  NSWorkspace.shared.frontmostApplication == app,
                  AXUIElementCopyAttributeValue(root, kAXFocusedWindowAttribute as CFString, &raw) == .success,
                  let raw, CFGetTypeID(raw) == AXUIElementGetTypeID() else { return nil }
            let focused = raw as! AXUIElement
            guard let window = Self.focusedTypingWindow(pid: pid, frame: Panes.frame(of: focused)) else { return nil }
            return (focused, window.id)
        }
        guard let (pinned, windowID) = focusedWindow() else { return missing }
        func live() -> Bool {
            guard let current = focusedWindow() else { return false }
            return current.id == windowID && CFEqual(current.element, pinned)
        }
        Self.exposeWebContent(of: app)
        let name = app.localizedName ?? "the app"
        do {
            let initial = try Self.backView(in: pinned)
            guard initial.view != nil, live() else { return missing }
            let driver = try await cua()
            guard live() else { return missing }
            let outcome = try await BackCheck.goBack(
                initial: initial.view,
                read: {
                    guard live() else { throw RunEnded() }
                    let state = try Self.backView(in: pinned)
                    guard live(), let view = state.view else { throw BackCheck.TargetChanged() }
                    return view
                },
                press: {
                    guard live() else { throw RunEnded() }
                    _ = try await driver.callResult("press_key", arguments: [
                        "pid": .number(Double(pid)), "window_id": .number(Double(windowID)),
                        "key": .string("["), "modifiers": .array([.string("cmd")]), "session": .string(session)])
                },
                prepareButton: { before in
                    let fresh = try Self.backView(in: pinned)
                    guard fresh.view == before, let button = fresh.button, let original = initial.button,
                          CFEqual(button, original), live() else { return nil }
                    return { AXUIElementPerformAction(button, kAXPressAction as CFString) == .success }
                })
            return BackCheck.result(outcome, app: name)
        } catch {
            return BackCheck.result(.unreadable, app: name)
        }
    }

    /// The accessibility window of `windowID`: the one of its app's windows at the window's frame on screen.
    private static func axWindow(pid: Int32, windowID: Int) -> AXUIElement? {
        guard let id = CGWindowID(exactly: windowID),
              let row = (CGWindowListCopyWindowInfo(.optionIncludingWindow, id) as? [[CFString: Any]])?.first,
              row[kCGWindowOwnerPID] as? Int32 == pid, let bounds = row[kCGWindowBounds] as? NSDictionary,
              let frame = CGRect(dictionaryRepresentation: bounds) else { return nil }
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, 0.25)
        var windows: CFTypeRef?
        guard AXUIElementCopyAttributeValue(app, kAXWindowsAttribute as CFString, &windows) == .success else { return nil }
        let matched = (windows as? [AXUIElement] ?? []).filter { window in
            Panes.frame(of: window).map {
                abs($0.minX - frame.minX) < 2 && abs($0.minY - frame.minY) < 2 && abs($0.width - frame.width) < 2 && abs($0.height - frame.height) < 2
            } == true
        }
        return matched.count == 1 ? matched[0] : nil
    }

    private struct BackTarget: Equatable {
        let window: AXUIElement
        let toolbar: AXUIElement?
        let tab: AXUIElement

        static func == (lhs: Self, rhs: Self) -> Bool {
            guard CFEqual(lhs.window, rhs.window), CFEqual(lhs.tab, rhs.tab) else { return false }
            switch (lhs.toolbar, rhs.toolbar) {
            case (nil, nil): return true
            case let (left?, right?): return CFEqual(left, right)
            default: return false
            }
        }
    }

    private static func backView(in window: AXUIElement) throws -> (view: BackCheck.View<BackTarget>?, button: AXUIElement?) {
        func selectedTab(_ group: AXUIElement) -> AXUIElement? {
            var selected: CFTypeRef?, tabs: CFTypeRef?
            guard AXUIElementCopyAttributeValue(group, kAXValueAttribute as CFString, &selected) == .success,
                  let selected, CFGetTypeID(selected) == AXUIElementGetTypeID(),
                  AXUIElementCopyAttributeValue(group, kAXTabsAttribute as CFString, &tabs) == .success,
                  let tabs = tabs as? [AXUIElement] else { return nil }
            let matching = tabs.filter { CFEqual($0, selected) }
            return matching.count == 1 ? matching[0] : nil
        }
        func tabContent(_ group: AXUIElement) -> AXUIElement? {
            var raw: CFTypeRef?
            guard AXUIElementCopyAttributeValue(group, kAXContentsAttribute as CFString, &raw) == .success,
                  let contents = raw as? [AXUIElement], contents.count == 1 else { return nil }
            return contents[0]
        }
        let deadline = ContinuousClock.now + .milliseconds(150)
        var queue = [(window, BackCheck.Scope<AXUIElement>())]
        var index = 0
        var area: AXUIElement?, toolbar: AXUIElement?, back: AXUIElement?, forward: AXUIElement?
        var pageInTab = false
        var selection: (group: AXUIElement, tab: AXUIElement, content: AXUIElement?)?
        while index < queue.count {
            guard index < 500, ContinuousClock.now < deadline, !Task.isCancelled else { return (nil, nil) }
            let (element, scope) = queue[index]
            index += 1
            guard let role = attribute(element, kAXRoleAttribute) else { return (nil, nil) }
            if role == "AXWebArea" {
                guard area == nil else { return (nil, nil) }
                area = element
                pageInTab = scope.inTab
                continue
            }
            var content: AXUIElement?
            if role == kAXTabGroupRole {
                guard selection == nil, let tab = selectedTab(element) else { return (nil, nil) }
                content = tabContent(element)
                selection = (element, tab, content)
            }
            if let bar = scope.toolbar, role == kAXButtonRole {
                let label = [kAXTitleAttribute, kAXDescriptionAttribute].compactMap { attribute(element, $0) }.first { !$0.isEmpty }
                if BackCheck.isBackLabel(label) || BackCheck.isForwardLabel(label) {
                    guard toolbar.map({ CFEqual($0, bar) }) ?? true else { return (nil, nil) }
                    toolbar = bar
                    if BackCheck.isBackLabel(label) {
                        guard back == nil else { return (nil, nil) }
                        back = element
                    } else {
                        guard forward == nil else { return (nil, nil) }
                        forward = element
                    }
                }
            }
            if ["AXList", "AXOutline", "AXTable", "AXButton", "AXTextField", "AXTextArea", "AXStaticText", "AXImage"].contains(role) { continue }
            let container = role == kAXToolbarRole ? element : nil
            var raw: CFTypeRef?
            let status = AXUIElementCopyAttributeValue(element, kAXChildrenAttribute as CFString, &raw)
            if status == .attributeUnsupported || status == .noValue { continue }
            guard status == .success, let children = raw as? [AXUIElement] else { return (nil, nil) }
            queue += children.map { child in
                (child, scope.child(enteringTab: content.map { CFEqual(child, $0) } == true, under: container))
            }
        }
        func destination(_ item: AXUIElement?) -> BackCheck.Neighbor {
            var enabled: CFTypeRef?
            guard pageInTab, back != nil, forward != nil, let item,
                  AXUIElementCopyAttributeValue(item, kAXEnabledAttribute as CFString, &enabled) == .success else { return .unknown }
            return .init(enabled: enabled as? Bool, url: url(of: item)?.absoluteString)
        }
        let page = area == nil ? attribute(window, kAXDocumentAttribute) : area.flatMap(url(of:))?.absoluteString
        let target = selection.map { BackTarget(window: window, toolbar: toolbar, tab: $0.tab) }
        let view = BackCheck.View(target: target, title: attribute(window, kAXTitleAttribute), page: page,
                                  pageTitle: area.flatMap { attribute($0, kAXTitleAttribute) }, back: destination(back), forward: destination(forward))
        if let selection {
            if let content = selection.content, tabContent(selection.group).map({ CFEqual($0, content) }) != true {
                throw BackCheck.TargetChanged()
            }
            guard selectedTab(selection.group).map({ CFEqual($0, selection.tab) }) == true else {
                throw BackCheck.TargetChanged()
            }
        }
        return (view, view.predecessor == nil ? nil : back)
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
        let connection = try await cua()
        try Task.checkCancellation()
        if finished { throw RunEnded() }
        if let boundImage {
            guard let liveWindow, liveWindow.stillShowing(boundImage), liveWindow.acceptingInput else {
                return .stale
            }
            if boundImage.frame != nil {
                guard VideoInput.actions.contains(Self.videoKind(tool)), let videoInput, await videoInput.cleared(boundImage, live: running) else {
                    return .stale
                }
            }
        }
        let result = try await boundedCall(connection, tool, args)
        let text = result.content.compactMap { $0["text"]?.string }.joined(separator: "\n")
        return NodeResult(text: String(text.prefix(4000)), effect: result.structured["effect"]?.string)
    }

    private static func videoKind(_ tool: String) -> String {
        switch tool {
        case "type_text": "type"
        case "press_key", "hotkey": "keypress"
        default: tool
        }
    }

    private func boundedCall(_ driver: CuaConnection, _ tool: String, _ args: [String: JSONValue]) async throws -> CuaToolResult {
        try Task.checkCancellation()
        if finished { throw RunEnded() }
        let ends = (Self.actingBound(tool, args) ?? (boundImage != nil ? Self.stepGrace : nil)).map { ContinuousClock.now + $0 }
        if let ends { batchEnds = max(batchEnds ?? ends, ends) }
        do {
            let result = try await driver.callResult(tool, arguments: args)
            if batchEnds == ends { batchEnds = nil }
            return result
        } catch let error as DriverConnectionError {
            if batchEnds == ends, error != .timedOut, error != .closed { batchEnds = nil }
            throw error
        }
    }

    // MARK: accessibility reads for the consent check

    /// What the control at a pixel says: the button, link or menu item it sits in, since a hit test often lands on the
    /// icon or text inside one.
    private func elementLabel(atPixel x: Double, _ y: Double) -> String? { hitElement(atPixel: x, y).flatMap(Self.pressLabel) }

    private func hitElement(atPixel x: Double, _ y: Double) -> AXUIElement? {
        guard let shot else { return nil }
        var element: AXUIElement?
        let scale = shot.frame.width / shot.width
        let point = (shot.frame.minX + x * scale, shot.frame.minY + y * scale)
        guard AXUIElementCopyElementAtPosition(AXUIElementCreateApplication(shot.pid), Float(point.0), Float(point.1), &element) == .success else { return nil }
        return element
    }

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

    /// What a code surface shows where Remy is typing: a terminal's last line, or a script editor's script.
    private func codeText(in pid: Int32, kind: CodeSurfaces.Kind) -> String? {
        guard let element = focused(in: pid), let value = Self.attribute(element, kAXValueAttribute) else { return nil }
        switch kind {
        case .terminal: return value.split(whereSeparator: \.isNewline).last { !$0.trimmingCharacters(in: .whitespaces).isEmpty }.map(String.init)
        case .scriptEditor: return value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : value
        }
    }

    private func typeFocused(_ text: String, approval: String?) async throws -> NodeResult {
        let text = String(String.UnicodeScalarView(text.unicodeScalars.map {
            CharacterSet.controlCharacters.contains($0) || CharacterSet.newlines.contains($0) ? " " : $0
        }))
        guard !text.trimmingCharacters(in: .whitespaces).isEmpty else { return .failed("What should I type?") }
        let hid = IOServiceGetMatchingService(kIOMainPortDefault, IOServiceMatching("IOHIDSystem"))
        guard hid != 0 else { return .failed("I couldn't detect keyboard or mouse activity safely, so I didn't type.") }
        defer { IOObjectRelease(hid) }
        guard let inputAtStart = FocusedTyping.lastPhysicalInput(hid) else {
            return .failed("I couldn't detect keyboard or mouse activity safely, so I didn't type.")
        }
        var interrupted = false
        guard let monitor = NSEvent.addGlobalMonitorForEvents(matching: [.keyDown, .flagsChanged, .leftMouseDown, .rightMouseDown, .otherMouseDown, .scrollWheel], handler: { event in
            if event.cgEvent?.getIntegerValueField(.eventSourceUnixProcessID) == 0 { interrupted = true }
        }) else { return .failed("I couldn't monitor the focus safely, so I didn't type.") }
        defer { NSEvent.removeMonitor(monitor) }
        func inputUnchanged() -> Bool {
            !interrupted && !finished && !Task.isCancelled
                && (FocusedTyping.lastPhysicalInput(hid).map { $0.overlaps(inputAtStart) } == true)
        }
        guard let front = NSWorkspace.shared.frontmostApplication, front.processIdentifier != ProcessInfo.processInfo.processIdentifier else {
            return .failed("I couldn't identify a focused text field.")
        }
        let pid = front.processIdentifier
        if Self.isPasswordManager([pid]) { return .failed(Self.passwordManagerRefusal) }
        try claim(pid)
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, 0.12)
        Self.exposeWebContent(of: front)
        func frontWindow() -> AXUIElement? {
            var value: CFTypeRef?
            guard AXUIElementCopyAttributeValue(app, kAXFocusedWindowAttribute as CFString, &value) == .success,
                  let value, CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
            return value as! AXUIElement
        }
        func settable(_ field: AXUIElement, _ name: String) -> Bool {
            var result = DarwinBoolean(false)
            return AXUIElementIsAttributeSettable(field, name as CFString, &result) == .success && result.boolValue
        }
        func secure(_ field: AXUIElement) -> Bool {
            let role = (Self.attribute(field, kAXRoleAttribute) ?? "") + " " + (Self.attribute(field, kAXSubroleAttribute) ?? "")
            return DriveCandidates.isSecure(role: role, label: Self.label(of: field) ?? "")
        }
        func entry(_ element: AXUIElement) -> Bool {
            Self.textEntry.contains(Self.attribute(element, kAXRoleAttribute) ?? "")
                || (settable(element, kAXValueAttribute) && Self.typingSelection(element) != nil)
        }
        var current = focused(in: pid)
        for _ in 0..<20 where current.map(entry) != true {
            try? await Task.sleep(for: .milliseconds(50))
            current = focused(in: pid)
        }
        guard let axWindow = frontWindow() else { return .failed("I couldn't identify the front window.") }
        AXUIElementSetMessagingTimeout(axWindow, 0.12)
        let field: AXUIElement
        let secureRefusal = NodeResult(ok: false, error: "Refused: I never type passwords.", resultCode: "secure_field")
        if let current, secure(current) { return secureRefusal }
        if let current, entry(current) {
            field = current
        } else {
            let candidates = Self.descendants(of: axWindow, depth: 14).filter { entry($0) && settable($0, kAXValueAttribute) }
            guard candidates.count == 1 else { return .failed("I couldn't identify a single text field in the front window.") }
            field = candidates[0]
        }
        AXUIElementSetMessagingTimeout(field, 0.12)
        guard !secure(field) else { return secureRefusal }
        if let said = unlanded.refusal(for: field, same: { CFEqual($0, $1) }) { return .failed(said) }
        let appName = front.localizedName ?? "the app"
        let label = Self.label(of: field)
        let place = label.map { "“\($0)” in \(appName)" } ?? appName
        let codeKind = CodeSurfaces.kind(of: front.bundleIdentifier, label: label)
        let priorCommand = codeKind == nil ? nil : CodeSurfaces.pending(in: pid)
        var typingOutcome: FocusedTyping.Outcome?
        defer {
            if codeKind != nil {
                CodeSurfaces.remember(typingOutcome == .verified || typingOutcome == .unconfirmed ? nil : priorCommand, in: pid)
            }
        }
        if let stop = await check("type_text", ["text": .string(text)], label: label, pid: pid, approval: approval) { return stop }
        func sameWindow() -> Bool {
            frontWindow().map { CFEqual($0, axWindow) } == true && NSWorkspace.shared.frontmostApplication?.processIdentifier == pid
                && inputUnchanged()
        }
        func sameField() -> Bool {
            focused(in: pid).map { CFEqual($0, field) } == true && !secure(field) && sameWindow()
        }
        let stillFocused = focused(in: pid)
        guard sameWindow(), current.map({ saved in stillFocused.map { CFEqual(saved, $0) } == true }) ?? (stillFocused == nil),
              stillFocused.map({ !secure($0) }) != false else {
            return .failed("The focused field changed before I could type.")
        }
        var ancestor: AXUIElement? = field
        var roles: [String] = []
        var reachedWindow = false
        for _ in 0..<32 {
            guard let element = ancestor, let role = Self.attribute(element, kAXRoleAttribute) else { break }
            roles.append(role)
            if CFEqual(element, axWindow) { reachedWindow = true; break }
            ancestor = Self.parent(of: element)
        }
        let native = FocusedTyping.isNative(roles: roles, reachedWindow: reachedWindow)
        guard let window = Self.focusedTypingWindow(pid: pid, frame: Panes.frame(of: axWindow)) else {
            return .failed("I couldn't identify the exact window for \(place), so I didn't type.")
        }
        func sameTarget() -> Bool {
            Self.focusedTypingWindow(pid: pid, frame: Panes.frame(of: axWindow))?.id == window.id && sameField()
        }
        let terminal = codeKind == .terminal
        let directSelection = !terminal && native && settable(field, kAXSelectedTextAttribute)
        if current.map({ CFEqual($0, field) }) != true {
            guard directSelection else { return .failed("I couldn't establish focus in \(place), so I didn't type.") }
            AXUIElementSetAttributeValue(field, kAXFocusedAttribute as CFString, kCFBooleanTrue)
        }
        guard sameField() else { return .failed("I couldn't focus \(place), so I didn't type.") }

        let before = Self.typingValue(field)
        let selection = Self.typingSelection(field)
        let directValue = !terminal && before?.isEmpty == true && settable(field, kAXValueAttribute)
        let driver = CGPreflightScreenCaptureAccess() ? (try? await cua()) : nil
        let beforeImage: CGImage?
        if let driver, let fieldFrame = Panes.frame(of: field), sameField() {
            beforeImage = await Self.typingCapture(driver, session: session, pid: pid, window: window, field: fieldFrame)
        } else {
            beforeImage = nil
        }
        guard before != nil || beforeImage != nil else {
            return .failed("\(appName) doesn't expose the text in \(place) and I can't capture the screen to read it back, so I didn't type.")
        }
        func unchanged() -> Bool {
            sameTarget() && Self.typingValue(field) == before && Self.typingSelection(field) == selection
                && NSWorkspace.shared.frontmostApplication?.processIdentifier == pid && inputUnchanged()
        }
        guard unchanged() else { return .failed("The text or selection in \(place) changed before I could type.") }
        var beforeOCR: [String]?
        var methods: [String] = []
        var verification = "none"
        var clipboardRestorationFailed = false
        var refusal = "I couldn't find a way to type into \(place), so I didn't type."
        func confirmsAX(_ typed: String, until deadline: ContinuousClock.Instant) async -> Bool {
            guard before != nil else { return false }
            while ContinuousClock.now < deadline, sameTarget() {
                if FocusedTyping.landed(typed, before: before, after: Self.typingValue(field), selection: selection), sameTarget() {
                    return true
                }
                try? await Task.sleep(for: .milliseconds(25))
            }
            return false
        }
        func shownBefore() async -> [String]? {
            if beforeOCR == nil, let beforeImage { beforeOCR = (try? await LivePhoneHands.recognize(beforeImage))?.map(\.text) }
            return beforeOCR
        }
        func shownNow() async -> [String]? {
            guard sameTarget(), let driver, let frame = Panes.frame(of: field),
                  let image = await Self.typingCapture(driver, session: session, pid: pid, window: window, field: frame),
                  sameTarget(), let lines = try? await LivePhoneHands.recognize(image), sameTarget() else { return nil }
            return lines.map(\.text)
        }
        func verifies(_ typed: String) async -> Bool {
            if await confirmsAX(typed, until: .now + .milliseconds(native ? 1000 : 1500)) {
                verification = "ax"
                return true
            }
            guard let old = await shownBefore(), let new = await shownNow(), FocusedTyping.seen(typed, before: old, after: new) else {
                return false
            }
            verification = "ocr"
            return true
        }
        func untouched() async -> Bool {
            for _ in 0..<5 {
                guard unchanged() else { return false }
                try? await Task.sleep(for: .milliseconds(200))
            }
            guard unchanged() else { return false }
            if before != nil, native || beforeImage == nil { return true }
            guard !FocusedTyping.words(text).isEmpty, let old = await shownBefore(), let new = await shownNow(), unchanged() else {
                return false
            }
            return FocusedTyping.shown(old) == FocusedTyping.shown(new)
        }

        let source = CGPreflightPostEventAccess() ? CGEventSource(stateID: .privateState) : nil
        let blockedModifiers: CGEventFlags = [.maskCommand, .maskControl, .maskAlternate, .maskShift]
        var deadline = ContinuousClock.now + .seconds(15)
        func eligible(_ requireUnchanged: Bool = false) -> Bool {
            (requireUnchanged ? unchanged() : sameTarget())
                && ContinuousClock.now < deadline && CGEventSource.flagsState(.hidSystemState).intersection(blockedModifiers).isEmpty
                && inputUnchanged()
        }
        func startable() -> Bool {
            unchanged() && current.map({ CFEqual($0, field) }) == true && front.bundleIdentifier != "com.apple.ScreenSharing"
        }
        func keys() async -> FocusedTyping.Attempt {
            guard !terminal, before != nil, startable() else { return .unavailable }
            guard let source else {
                refusal = "I couldn't send keystrokes to \(appName), so I didn't type into \(place)."
                return .unavailable
            }
            deadline = ContinuousClock.now + .seconds(15)
            methods.append("keys")
            return await FocusedTyping.sendKeys(text, canSend: { eligible() }, post: { key in
                guard let down = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: true),
                      let up = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: false) else { return false }
                let units = Array(key.utf16)
                units.withUnsafeBufferPointer { buffer in
                    down.keyboardSetUnicodeString(stringLength: buffer.count, unicodeString: buffer.baseAddress)
                    up.keyboardSetUnicodeString(stringLength: buffer.count, unicodeString: buffer.baseAddress)
                }
                down.flags = []; up.flags = []
                guard eligible() else { return false }
                down.postToPid(pid)
                up.postToPid(pid)
                return true
            }, confirmPrefix: { await confirmsAX($0, until: deadline) })
        }

        let result = await FocusedTyping.deliver(tryAX: directSelection || directValue, ax: {
            guard unchanged(), Self.typingValue(field) == before,
                  NSWorkspace.shared.frontmostApplication?.processIdentifier == pid, inputUnchanged() else { return .unavailable }
            methods.append("ax")
            let attribute = directValue ? kAXValueAttribute : kAXSelectedTextAttribute
            let status = AXUIElementSetAttributeValue(field, attribute as CFString, text as CFTypeRef)
            if status == .success { return .sent }
            if [.attributeUnsupported, .notImplemented].contains(status), unchanged() { methods.removeLast(); return .refused }
            return .unknown
        }, fallback: {
            guard startable() else { return .unavailable }
            deadline = ContinuousClock.now + .seconds(15)
            let menu = Self.pasteItem(in: app, accessory: front.activationPolicy == .accessory)
            if terminal {
                guard case .item = menu, Self.idleTerminal(front.bundleIdentifier, pid: pid) else {
                    refusal = "I couldn't verify that the terminal was at an idle shell prompt, so I didn't paste."
                    return .unavailable
                }
            }
            if case .unavailable = menu {
                refusal = "I couldn't find a usable Paste in \(appName), so I didn't paste into \(place)."
                return .unavailable
            }
            guard let clipboard = FocusedTypingClipboard(.general) else {
                refusal = "The clipboard holds something I can't safely put back, such as a password, so I didn't paste into \(place)."
                return .unavailable
            }
            defer {
                if !clipboard.restore() {
                    clipboardRestorationFailed = true
                    Self.log.error("focused_typing_clipboard_restore_failed")
                }
            }
            guard eligible(), clipboard.install(text) else { return .unavailable }
            switch menu {
            case .item(let item):
                guard !terminal || Self.idleTerminal(front.bundleIdentifier, pid: pid) else { return .unavailable }
                guard Self.pasteEnabled(item), eligible(true), clipboard.ownsClipboard, inputUnchanged() else { return .unavailable }
                methods.append("edit_paste")
                _ = AXUIElementPerformAction(item, kAXPressAction as CFString)
            case .missing:
                guard !terminal, let source, let chord = Self.pasteChord(source), eligible(true), clipboard.ownsClipboard,
                      inputUnchanged() else { return .unavailable }
                methods.append("cmd_v")
                chord.forEach { $0.postToPid(pid) }
            case .unavailable: return .unavailable
            }
            let pasted = ContinuousClock.now
            if eligible(), await verifies(text), eligible() { return .verified }
            await Task.detached { try? await Task.sleep(until: pasted + .seconds(2), clock: .continuous) }.value
            return .unknown
        }, retry: { await keys() }, verify: { await verifies(text) }, untouched: { await untouched() })
        typingOutcome = result
        var reply: NodeResult
        switch result {
        case .verified:
            reply = NodeResult(text: verification == "ocr" ? "Typed in \(place) and saw the words there." : "Typed in \(place) and read it back.",
                               effect: "confirmed")
        case .notTyped: reply = .failed(refusal)
        case .notLanded:
            let tried = methods.map { $0 == "ax" ? "setting the text" : $0 == "keys" ? "typing the keys" : "pasting" }
            reply = .failed("Nothing showed up in \(place) after \(tried.joined(separator: " and then ")), so it's still as it was.")
        case .unconfirmed:
            var shown: FocusedTyping.Readback?
            if sameTarget() {
                if let before, let after = Self.typingValue(field) {
                    shown = FocusedTyping.readback(text, before: before, after: after, selection: selection)
                    if shown == .landed { verification = "ax" }
                }
                if shown == nil || shown == .unchanged, let old = await shownBefore(), let new = await shownNow() {
                    shown = FocusedTyping.readback(text, before: old, after: new)
                    if shown == .landed { verification = "ocr" }
                }
            }
            switch shown {
            case .landed where sameTarget():
                typingOutcome = .verified
                reply = NodeResult(text: verification == "ocr" ? "Typed in \(place) and saw the words there." : "Typed in \(place) and read it back.",
                                   effect: "confirmed")
            case .twice:
                reply = .unsure("Your words show up twice in \(place), so I stopped and didn't type again.")
                reply.resultCode = "typing_twice"
            case .altered, .landed:
                reply = .unsure("\(place) changed but doesn't show exactly your words, so I stopped and didn't type again.")
                reply.resultCode = "typing_altered"
            case .unchanged, nil:
                reply = .unsure("I couldn't confirm the words appeared in \(place), so I didn't type them again.")
            }
        }
        if let typingOutcome, FocusedTyping.closesField(typingOutcome, writes: methods.count) {
            unlanded.remember(field, said: reply.error ?? "")
        }
        if clipboardRestorationFailed {
            if reply.ok { reply.text = (reply.text ?? "") + " I couldn't restore the clipboard." }
            else { reply.error = (reply.error ?? "") + " I couldn't restore the clipboard." }
        }
        reply.typingMethod = methods.isEmpty ? nil : methods.joined(separator: "+")
        reply.typingVerification = verification
        return reply
    }

    private enum PasteItem { case item(AXUIElement), missing, unavailable }

    private static func pasteItem(in app: AXUIElement, accessory: Bool) -> PasteItem {
        var value: CFTypeRef?
        let result = AXUIElementCopyAttributeValue(app, kAXMenuBarAttribute as CFString, &value)
        if result == .noValue || (result == .success && value == nil) {
            var attributes: CFArray?
            guard AXUIElementCopyAttributeNames(app, &attributes) == .success, attributes != nil else { return .unavailable }
            return FocusedTyping.mayUsePasteChord(accessory: accessory, menuBarAbsent: true) ? .missing : .unavailable
        }
        guard result == .success, let value, CFGetTypeID(value) == AXUIElementGetTypeID() else { return .unavailable }
        let bar = value as! AXUIElement
        var children: CFTypeRef?
        guard AXUIElementCopyAttributeValue(bar, kAXChildrenAttribute as CFString, &children) == .success,
              let top = children as? [AXUIElement] else { return .unavailable }
        if FocusedTyping.mayUsePasteChord(accessory: accessory, menuBarAbsent: top.isEmpty) { return .missing }
        let editMenus = top.compactMap { node -> (AXUIElement, String)? in
            guard let title = attribute(node, kAXTitleAttribute), FocusedTyping.isEditMenu(title) else { return nil }
            return (node, title)
        }
        guard editMenus.count == 1, let (edit, editTitle) = editMenus.first else { return .unavailable }
        let deadline = ContinuousClock.now + .seconds(2)
        var queue = [edit]
        var paste: AXUIElement?
        var scanned = 0
        while let item = queue.popLast() {
            scanned += 1
            guard scanned <= 400, ContinuousClock.now < deadline,
                  let role = attribute(item, kAXRoleAttribute) else { return .unavailable }
            if role == kAXMenuItemRole {
                var shortcut: CFTypeRef?
                let status = AXUIElementCopyAttributeValue(item, kAXMenuItemCmdCharAttribute as CFString, &shortcut)
                if status == .success {
                    guard let key = shortcut as? String else { return .unavailable }
                    if key.lowercased() == "v" {
                        var raw: CFTypeRef?
                        guard AXUIElementCopyAttributeValue(item, kAXMenuItemCmdModifiersAttribute as CFString, &raw) == .success,
                              let modifiers = raw as? NSNumber else { return .unavailable }
                        if FocusedTyping.isPasteItem(edit: editTitle, title: attribute(item, kAXTitleAttribute),
                                                     identifier: attribute(item, kAXIdentifierAttribute), key: key,
                                                     modifiers: modifiers.intValue) {
                            guard paste == nil else { return .unavailable }
                            paste = item
                        }
                    }
                } else if status != .noValue && status != .attributeUnsupported { return .unavailable }
            }
            var children: CFTypeRef?
            let status = AXUIElementCopyAttributeValue(item, kAXChildrenAttribute as CFString, &children)
            if status == .success {
                guard let nodes = children as? [AXUIElement] else { return .unavailable }
                queue.append(contentsOf: nodes)
            } else if role != kAXMenuItemRole || (status != .noValue && status != .attributeUnsupported) {
                return .unavailable
            }
        }
        guard let paste else { return .unavailable }
        AXUIElementSetMessagingTimeout(paste, 0.3)
        return pasteEnabled(paste) ? .item(paste) : .unavailable
    }

    private static func pasteEnabled(_ item: AXUIElement) -> Bool {
        var enabled: CFTypeRef?
        return AXUIElementCopyAttributeValue(item, kAXEnabledAttribute as CFString, &enabled) == .success
            && (enabled as? Bool) == true
    }

    private static func pasteChord(_ source: CGEventSource) -> [CGEvent]? {
        let keys: [(CGKeyCode, Bool, CGEventFlags)] = [(55, true, .maskCommand), (9, true, .maskCommand),
                                                      (9, false, .maskCommand), (55, false, [])]
        let events = keys.compactMap { code, down, flags -> CGEvent? in
            guard let event = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: down) else { return nil }
            event.flags = flags
            return event
        }
        return events.count == keys.count ? events : nil
    }

    private static func idleTerminal(_ bundle: String?, pid: Int32) -> Bool {
        guard bundle == "com.apple.Terminal" else { return false }
        let target = NSAppleEventDescriptor(processIdentifier: pid)
        guard AEDeterminePermissionToAutomateTarget(target.aeDesc, AEEventClass(kAECoreSuite), AEEventID(kAEGetData), false) == noErr else { return false }
        func spec(_ type: OSType, _ form: OSType, _ key: NSAppleEventDescriptor, in parent: NSAppleEventDescriptor) -> NSAppleEventDescriptor? {
            let record = NSAppleEventDescriptor.record()
            record.setDescriptor(NSAppleEventDescriptor(typeCode: type), forKeyword: AEKeyword(keyAEDesiredClass))
            record.setDescriptor(NSAppleEventDescriptor(enumCode: form), forKeyword: AEKeyword(keyAEKeyForm))
            record.setDescriptor(key, forKeyword: AEKeyword(keyAEKeyData))
            record.setDescriptor(parent, forKeyword: AEKeyword(keyAEContainer))
            return record.coerce(toDescriptorType: DescType(typeObjectSpecifier))
        }
        guard let root = NSAppleEventDescriptor(descriptorType: DescType(typeNull), data: nil),
              let window = spec(OSType(cWindow), OSType(formAbsolutePosition), NSAppleEventDescriptor(int32: 1), in: root),
              let tab = spec(OSType(cProperty), OSType(formPropertyID), NSAppleEventDescriptor(typeCode: 0x74636E74), in: window),
              let busy = spec(OSType(cProperty), OSType(formPropertyID), NSAppleEventDescriptor(typeCode: 0x62757379), in: tab) else { return false }
        let event = NSAppleEventDescriptor(eventClass: AEEventClass(kAECoreSuite), eventID: AEEventID(kAEGetData), targetDescriptor: target,
                                           returnID: AEReturnID(kAutoGenerateReturnID), transactionID: AETransactionID(kAnyTransactionID))
        event.setParam(busy, forKeyword: AEKeyword(keyDirectObject))
        let options = NSAppleEventDescriptor.SendOptions(rawValue: UInt(kAEWaitReply | kAENeverInteract | kAEDoNotPromptForUserConsent))
        guard let reply = try? event.sendEvent(options: options, timeout: 1),
              (reply.paramDescriptor(forKeyword: AEKeyword(keyErrorNumber))?.int32Value ?? 0) == 0,
              let value = reply.paramDescriptor(forKeyword: AEKeyword(keyDirectObject)) else { return false }
        return value.descriptorType == DescType(typeFalse) || (value.descriptorType == DescType(typeBoolean) && !value.booleanValue)
    }

    private static func typingValue(_ field: AXUIElement) -> String? {
        if let value = attribute(field, kAXValueAttribute) { return value }
        var count: CFTypeRef?
        guard AXUIElementCopyAttributeValue(field, kAXNumberOfCharactersAttribute as CFString, &count) == .success,
              let length = (count as? NSNumber)?.intValue, (0...65_536).contains(length) else { return nil }
        if length == 0 { return "" }
        var range = CFRange(location: 0, length: length)
        var value: CFTypeRef?
        guard let parameter = AXValueCreate(.cfRange, &range),
              AXUIElementCopyParameterizedAttributeValue(field, kAXStringForRangeParameterizedAttribute as CFString, parameter, &value) == .success,
              let text = value as? String, text.utf16.count == length else { return nil }
        return text
    }

    private static func typingSelection(_ field: AXUIElement) -> NSRange? {
        var raw: CFTypeRef?
        guard AXUIElementCopyAttributeValue(field, kAXSelectedTextRangeAttribute as CFString, &raw) == .success,
              let raw else { return nil }
        return typingRange(raw)
    }

    private static func typingRange(_ raw: CFTypeRef) -> NSRange? {
        guard CFGetTypeID(raw) == AXValueGetTypeID() else { return nil }
        var range = CFRange()
        guard AXValueGetValue(raw as! AXValue, .cfRange, &range), range.location >= 0, range.location != NSNotFound,
              range.length >= 0, range.length <= Int.max - range.location else { return nil }
        return NSRange(location: range.location, length: range.length)
    }

    private struct TypingWindow { let id: Int; let frame: CGRect }

    private static func focusedTypingWindow(pid: Int32, frame: CGRect?) -> TypingWindow? {
        guard let frame, !frame.isEmpty else { return nil }
        let rows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[CFString: Any]] ?? []
        let matched = rows.compactMap { row -> TypingWindow? in
            guard row[kCGWindowOwnerPID] as? Int32 == pid, row[kCGWindowLayer] as? Int == 0,
                  let id = row[kCGWindowNumber] as? Int, let bounds = row[kCGWindowBounds] as? NSDictionary,
                  let rect = CGRect(dictionaryRepresentation: bounds),
                  abs(rect.minX - frame.minX) < 2, abs(rect.minY - frame.minY) < 2,
                  abs(rect.width - frame.width) < 2, abs(rect.height - frame.height) < 2 else { return nil }
            return TypingWindow(id: id, frame: rect)
        }
        return matched.count == 1 ? matched[0] : nil
    }

    private static func typingCapture(_ driver: CuaConnection, session: String, pid: Int32, window: TypingWindow, field: CGRect) async -> CGImage? {
        guard CGPreflightScreenCaptureAccess(), window.frame.contains(field), !field.isEmpty,
              let result = try? await driver.callResult("get_window_state", arguments: [
                "pid": .number(Double(pid)), "window_id": .number(Double(window.id)), "session": .string(session),
                "include_screenshot": .bool(true), "include_accessibility_tree": .bool(false), "display_only": .bool(true),
                "max_image_dimension": .number(1600)
              ], timeout: 1.5),
              let bounds = result.structured["window_bounds"], bounds["x"]?.double == window.frame.minX,
              bounds["y"]?.double == window.frame.minY, bounds["width"]?.double == window.frame.width,
              bounds["height"]?.double == window.frame.height,
              let encoded = result.content.first(where: { $0["type"]?.string == "image" })?["data"]?.string,
              let data = Data(base64Encoded: encoded), let source = CGImageSourceCreateWithData(data as CFData, nil),
              let image = CGImageSourceCreateImageAtIndex(source, 0, nil) else { return nil }
        let x = Double(image.width) / window.frame.width, y = Double(image.height) / window.frame.height
        return image.cropping(to: CGRect(x: (field.minX - window.frame.minX) * x, y: (field.minY - window.frame.minY) * y,
                                         width: field.width * x, height: field.height * y).integral)
    }

    private static func descendants(of element: AXUIElement, depth: Int) -> [AXUIElement] {
        var children: CFTypeRef?
        guard depth > 0, AXUIElementCopyAttributeValue(element, kAXChildrenAttribute as CFString, &children) == .success,
              let list = children as? [AXUIElement] else { return [] }
        return list + list.flatMap { descendants(of: $0, depth: depth - 1) }
    }

    private func focusedIsSecure(in pid: Int32?) -> Bool {
        guard let element = focused(in: pid) else { return false }
        let role = Self.attribute(element, kAXRoleAttribute) ?? ""
        let subrole = Self.attribute(element, kAXSubroleAttribute) ?? ""
        return DriveCandidates.isSecure(role: role + " " + subrole, label: Self.label(of: element) ?? "")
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

    func passthrough(_ tool: String, _ args: [String: JSONValue], approval: String?,
                     dispatch: @MainActor (String, [String: JSONValue]) async throws -> NodeResult) async throws -> NodeResult {
        var request = Self.inBackground(args)
        request["session"] = .string(session)
        guard let args = Self.windowForChecks(request) else {
            return .failed("Give one window target with a valid pid and window_id, not both a target and separate window fields.")
        }
        adoptGazeRead(args)
        let steps = tool == "run_steps" ? args["steps"]?.array ?? [] : []
        let actions = steps.compactMap(Self.batchStep)
        guard actions.count == steps.count else {
            return .failed("Remy can't check that step. Write each step as {tool, args} with one of: \(Self.batchable.sorted().joined(separator: ", ")).")
        }
        let stepTargets = zip(steps, actions).map { step, action in
            action.args.merging(["wait_for": step["wait_for"], "expect": step["expect"]].compactMapValues { $0 }) { $1 }
        }
        if let stop = try typedWindowRefusal(args, stepTargets: stepTargets, actions: actions) { return stop }
        if messagesRefusal(tool, args) { return .failed(MessagesVoiceLane.plannerRefusal) }
        if let system = await systemKeys(tool, args) { return system }
        if tool == "run_steps" {
            if let stop = batchPressRefusal(args) { return stop }
            var questions: [NodeResult] = []
            var acted = false
            let lines = (CodeSurfaces.typed, CodeSurfaces.unsure)
            var batchRuns = false
            defer { if !batchRuns { (CodeSurfaces.typed, CodeSurfaces.unsure) = lines } }
            for (targets, (name, stepArgs, _)) in zip(stepTargets, actions) {
                try claimTargets(targets)
                guard !name.isEmpty else { continue }
                if let stop = Self.takesThePointer(stepArgs) { return stop }
                if let foreign = foreignToken(stepArgs) { return foreign }
                if let stop = tokenMismatch(stepArgs) { return stop }
                let pid = target(stepArgs, args)
                if touchesRemy(targets) { return .failed(Self.ownWindowRefusal) }
                if let stop = Self.pixelFocusRefusal(name, stepArgs) { return stop }
                if Self.isPasswordManager([pid].compactMap { $0 } + Self.checks(targets).flatMap(apps(of:))) { return .failed(Self.passwordManagerRefusal) }
                let label = stepLabel(name, stepArgs, batch: args, pid: pid)
                if CuaPolicy.typingTools.contains(name), focusedIsSecure(in: pid) { return .failed("Refused: I never type passwords.") }
                let keys = CuaPolicy.keyNames(stepArgs)
                let sends = CuaPolicy.typingTools.contains(name) || !keys.isDisjoint(with: ["return", "enter", "kp_enter", "cmd"])
                if Self.focusTools.contains(name), sends, acted, stepArgs["element_token"] == nil {
                    return .failed("An earlier step may move focus, so I can't check where this lands. Give it the field's element_token, or run it in its own call.")
                }
                acted = true
                guard let stop = await check(name, stepArgs, label: label, pid: pid, approval: approval, batched: true) else { continue }
                guard stop.consent != nil else { return stop }
                questions.append(stop)
            }
            if questions.count > 1 {
                questions.forEach { consent.drop($0.consentToken) }
                return .failed("That batch has more than one press I'd ask about first. Run those steps one at a time.")
            }
            if let question = questions.first { return question }
            batchRuns = true
        }
        if let stop = Self.takesThePointer(args) { return stop }
        if let foreign = foreignToken(args) { return foreign }
        let ownWindowList = tool == "list_windows" && (Self.namesRemy(args["app"]?.string) || apps(of: args).contains(ProcessInfo.processInfo.processIdentifier))
        if ownWindowList || (!["list_apps", "list_windows", "clipboard_read", "clipboard_write"].contains(tool) && touchesRemy(args)) {
            return .failed(Self.ownWindowRefusal)
        }
        if let stop = Self.pixelFocusRefusal(tool, args) { return stop }
        if let stop = tokenMismatch(args) { return stop }
        let targets = apps(of: args)
        if !["list_apps", "list_windows", "clipboard_read", "clipboard_write"].contains(tool),
           Self.isPasswordManager((targets.isEmpty ? [workingPID].compactMap { $0 } : targets) + Self.checks(args).flatMap(apps(of:))) {
            return .failed(Self.passwordManagerRefusal)
        }
        if !CuaPolicy.observationTools.contains(tool) { try claimTargets(tool == "launch_app" ? ["app": args["bundle_id"] ?? args["name"] ?? .null] : args) }
        if tool == "launch_app", args.values.contains(where: { $0.string?.contains("/") == true }) { return .failed(Self.pathRefusal) }
        if tool == "launch_app", let why = CuaPolicy.neverReason(text: args.values.flatMap { $0.string.map { [$0] } ?? ($0.array ?? []).compactMap(\.string) }.joined(separator: " ")) {
            return .failed(why)
        }
        let pid = target(args)
        if CuaPolicy.typingTools.contains(tool), focusedIsSecure(in: pid) { return .failed("Refused: I never type passwords.") }
        if tool != "get_window_state" && !CuaPolicy.observationTools.contains(tool) {
            let token = args["element_token"]?.string
            let label = token.flatMap { labels[$0] } ?? (tool == "invoke_menu" ? args["path"]?.array?.last?.string : nil)
                ?? (Self.focusTools.contains(tool) ? focusedLabel(in: pid) : nil)
            if let stop = await check(tool, args, label: label, pid: pid, approval: approval) { return stop }
        }
        if let pid = args["pid"]?.integer { workingPID = Int32(pid) }
        if let control = approvedPress {
            approvedPress = nil
            guard !finished, !Task.isCancelled else { return .failed("This request was stopped.") }
            let status = AXUIElementPerformAction(control, kAXPressAction as CFString)
            let name = args["element_token"]?.string.flatMap { labels[$0] } ?? "it"
            if status == .success { return NodeResult(text: "Pressed \u{201C}\(name)\u{201D}.") }
            return Windows.refused(status) ? .failed("\u{201C}\(name)\u{201D} didn't take the press.")
                : .unsure("I pressed \u{201C}\(name)\u{201D}, but the app didn't say whether it took it, so I won't press it again.")
        }
        if tool == "get_window_state" && !CGPreflightScreenCaptureAccess() { request["include_screenshot"] = .bool(false) }
        return try await dispatch(tool, request)
    }

    private func callDriver(_ tool: String, _ args: [String: JSONValue]) async throws -> NodeResult {
        let result: CuaToolResult
        let driver = try await cua()
        do {
            result = try await boundedCall(driver, tool, args)
        } catch let error as DriverConnectionError {
            guard tool == "type_text", case .toolRefused("type_text", "background_unavailable", _) = error else { throw error }
            let typed = try await typeAtField(args, capture: { request in
                guard CGPreflightScreenCaptureAccess() else { return nil }
                return try await driver.callResult("get_window_state", arguments: request).structured
            }, secure: Self.secureField, call: cuaCall)
            guard let typed else { throw error }
            return typed
        }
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

    func batchPressRefusal(_ batch: [String: JSONValue]) -> NodeResult? {
        let stop = NodeResult(ok: false, error: "No steps ran. Read the intended window with get_window_state and press the exact element_token in a separate call. Read it again before another press.", resultCode: "batch_needs_target")
        let navigation: Set<String> = ["tab", "escape", "up", "down", "left", "right", "home", "end", "pageup", "pagedown"]
        for (index, step) in (batch["steps"]?.array ?? []).enumerated() {
            guard let (name, args, _) = Self.batchStep(step) else { continue }
            let click = CuaPolicy.pressTools.contains(name) || name == "right_click"
            let key = name == "press_key" || name == "hotkey"
            let typed = CuaPolicy.typingTools.contains(name)
            if click || key || typed, ["name", "label", "role", "nth", "element_index", "x", "y"].contains(where: { args[$0] != nil }) { return stop }
            if key {
                if let chord = args["keys"]?.string {
                    guard navigation.contains(Self.keyName(chord)) else { return stop }
                    continue
                }
                let keys = CuaPolicy.keyNames(args)
                if keys.count == 1, let only = keys.first, navigation.contains(Self.keyName(only)) { continue }
            }
            let newline = typed && (args["text"] ?? args["value"])?.string?.contains(where: \.isNewline) == true
            guard click || key || newline || name == "drag" else { continue }
            guard index == 0, step["wait_for"] == nil else { return stop }
            guard click else { continue }
            guard args["button"]?.string != "middle", let token = args["element_token"]?.string, let field = fields[token],
                  labels[token]?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false,
                  let snapshot = latestRead[field.window], token.hasPrefix(snapshot + ":") else { return stop }
            for scope in [batch, args] {
                guard scope["app"] == nil, scope["window"] == nil, scope["target"] == nil,
                      scope["pid"] == nil || scope["pid"]?.integer == field.pid,
                      scope["window_id"] == nil || scope["window_id"]?.integer == field.window else { return stop }
            }
        }
        return nil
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
        for key in ["delivery_mode", "dispatch"] where args[key]?.string?.lowercased() == "foreground" {
            args.removeValue(forKey: key)
        }
        args.removeValue(forKey: "foreground_fallback")
        if case .array(let steps)? = args["steps"] {
            args["steps"] = .array(steps.map { step in
                guard case .object(var object) = step else { return step }
                for (key, value) in object where key == "args" || !stepKeys.contains(key) {
                    if case .object(let inner) = value { object[key] = .object(inBackground(inner)) }
                }
                if object["delivery_mode"]?.string == "foreground" { object.removeValue(forKey: "delivery_mode") }
                return .object(object)
            })
        }
        return args
    }

    /// The system's own keys, which no app's pid receives: Escape while
    /// Mission Control is open closes it, and at desktop scope ⌃↑ opens
    /// Mission Control and ⌃← or ⌃→ moves a desktop. Nil for any other key.
    private func systemKeys(_ tool: String, _ args: [String: JSONValue]) async -> NodeResult? {
        guard tool == "press_key" || tool == "hotkey" else { return nil }
        let keys = Set(([args["key"]?.string].compactMap { $0 } + (args["keys"]?.array ?? []).compactMap(\.string)
            + (args["modifiers"]?.array ?? []).compactMap(\.string)).map { Self.keyName($0.lowercased()) })
        if keys == ["escape"], MissionControl.isOpen { return await MissionControl.closeReport() }
        guard args["scope"]?.string == "desktop" || args["target"]?["kind"]?.string == "desktop" else { return nil }
        switch keys {
        case ["ctrl", "up"]: return await MissionControl.open()
        case ["ctrl", "left"]: return await Desktops.go(to: "previous")
        case ["ctrl", "right"]: return await Desktops.go(to: "next")
        default: return nil
        }
    }

    /// The tools cua-driver 0.38.0 runs inside run_steps.
    private static let batchable: Set<String> = [
        "click", "double_click", "right_click", "set_value", "type_text", "press_key", "hotkey", "scroll", "drag", "move_cursor",
    ]
    private static let stepKeys: Set<String> = ["tool", "args", "wait_for", "expect", "timeout_ms"]
    private typealias BatchAction = (name: String, args: [String: JSONValue], typedWindow: Bool)

    private func typedWindowRefusal(_ batch: [String: JSONValue], stepTargets: [[String: JSONValue]], actions: [BatchAction]) throws -> NodeResult? {
        guard actions.contains(where: { $0.typedWindow }) else { return nil }
        for call in [batch] + stepTargets {
            for target in Self.claimInputs(call) {
                _ = try appsToClaim(target.filter { $0.value != .null })
            }
        }
        func present(_ field: JSONValue?) -> Bool { field != nil && field != .null }
        func namesWindow(_ fields: [String: JSONValue]) -> Bool {
            ["pid", "window_id", "app", "window"].contains { present(fields[$0]) }
        }
        let missing = NodeResult.failed("Give the check its own window. It can't inherit a typed window target.")
        var inherited = namesWindow(batch)
        var resolved = inherited
        for (step, action) in zip(stepTargets, actions) {
            let checks = Self.checks(step)
            if let wait = step["wait_for"]?.object {
                guard inherited || namesWindow(wait) else { return missing }
                inherited = true
            }
            if action.typedWindow {
                if let stop = foreignToken(action.args) ?? tokenMismatch(action.args) { return stop }
                guard !inherited, !present(action.args["app"]), !present(action.args["window"]) else {
                    return .failed("A window target can't inherit another window. Run this step separately.")
                }
            } else if namesWindow(action.args) { inherited = true }
            resolved = resolved || inherited
            guard resolved || checks.allSatisfy(namesWindow) else { return missing }
            if checks.contains(where: namesWindow) {
                resolved = true
                if action.name.isEmpty { inherited = true }
            }
        }
        if let observe = batch["observe"], observe != .null, observe != .bool(false) {
            guard observe["pid"] != .null, observe["window_id"] != .null,
                  resolved || (present(observe["pid"]) && present(observe["window_id"])) else {
                return .failed("Give observe its own pid and window_id. It can't inherit a typed window target.")
            }
        }
        return nil
    }

    /// One run_steps step as cua-driver 0.38.0 resolves it: {tool, args} or
    /// {<tool>: args}, its aliases ("type", "press", "key"), a key name as
    /// the tool ("return"), and "triple_click". Each step then gets the
    /// checks its direct call would. An empty name is a step that only
    /// waits or checks; nil is a step Remy can't read, which is refused.
    private static func batchStep(_ step: JSONValue) -> BatchAction? {
        guard let object = step.object else { return nil }
        let actions = object.filter { key, value in
            if stepKeys.contains(key) { return false }
            if case .null = value { return false }
            return true
        }
        var name: String, args: [String: JSONValue]
        switch (object["tool"], actions.count) {
        case (nil, 0): return ("", [:], false)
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
        guard batchable.contains(name), let checked = windowForChecks(args) else { return nil }
        return (name, checked, args["target"]?["kind"] == .string("window"))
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

    /// Types where a field sits when cua-driver won't type into it by element
    /// in the background, as in Electron apps and web pages: its pixel form
    /// clicks the field and types in one call, measured on a fresh capture of
    /// the window. Nil when the field's position isn't known.
    func typeAtField(_ args: [String: JSONValue], capture: @MainActor ([String: JSONValue]) async throws -> JSONValue?,
                     secure: @MainActor (Int, CGPoint) -> Bool,
                     call: @MainActor (String, [String: JSONValue]) async throws -> NodeResult) async throws -> NodeResult? {
        guard !finished, !Task.isCancelled else { throw RunEnded() }
        guard let token = args["element_token"]?.string, let field = fields[token] else { return nil }
        let window: [String: JSONValue] = ["pid": .number(Double(field.pid)), "window_id": .number(Double(field.window)), "session": .string(session)]
        let shot = try await capture(window.merging(["include_screenshot": .bool(true), "include_accessibility_tree": .bool(false)]) { $1 })
        guard !finished, !Task.isCancelled else { throw RunEnded() }
        guard let shot, let bounds = shot["window_bounds"], let left = bounds["x"]?.double, let top = bounds["y"]?.double,
              let width = bounds["width"]?.double, let height = bounds["height"]?.double, width > 0, height > 0,
              let pixelsWide = shot["screenshot_width"]?.double, let pixelsHigh = shot["screenshot_height"]?.double else { return nil }
        var center = CGPoint(x: field.rect.midX, y: field.rect.midY)
        if let origin = field.origin { center = CGPoint(x: left + center.x - origin.x, y: top + center.y - origin.y) }
        if field.secure || secure(field.pid, center) { return .failed("Refused: I never type passwords.") }
        let target = window.merging(["x": .number((center.x - left) * pixelsWide / width),
                                     "y": .number((center.y - top) * pixelsHigh / height),
                                     "text": .string(args["text"]?.string ?? "")]) { $1 }
        let unconfirmed = NodeResult.unsure("I couldn't confirm the background edit, so I stopped without pasting.")
        do {
            let result = try await call("type_text", target)
            return result.effect == "confirmed" ? result : unconfirmed
        } catch is DriverConnectionError {
            return unconfirmed
        }
    }

    /// Whether the element at a screen point in an app is a password field,
    /// by its role and subrole, which cua-driver's element rows leave out.
    private static func secureField(pid: Int, at point: CGPoint) -> Bool {
        var element: AXUIElement?
        guard AXUIElementCopyElementAtPosition(AXUIElementCreateApplication(Int32(pid)), Float(point.x), Float(point.y), &element) == .success,
              let element else { return false }
        let role = (attribute(element, kAXRoleAttribute) ?? "") + " " + (attribute(element, kAXSubroleAttribute) ?? "")
        return DriveCandidates.isSecure(role: role, label: label(of: element) ?? "")
    }

    /// The agent cursor is for agents: a request he hands to one shows it,
    /// and a request he makes of Remy directly does its work without it.
    /// A run's cursor stays on screen while the run waits on the model, rather than
    /// fading after cua-driver's 15 s idle default; it leaves when the run's session ends.
    private func showAgentCursor(_ shown: Bool) async {
        guard let connection = try? await cua() else { return }
        let id = ObjectIdentifier(connection)
        guard cursorShown?.session != session || cursorShown?.connection != id || cursorShown?.shown != shown else { return }
        cursorShown = (session, id, shown)
        await connection.setAgentCursorEnabled(shown, session: session)
        guard shown, run != nil else { return }
        var motion: [String: JSONValue] = ["session": .string(session), "idle_hide_ms": .number(0)]
        if liveWindow != nil { motion["glide_duration_ms"] = .number(120) }
        _ = try? await connection.callResult("set_agent_cursor_motion", arguments: motion, timeout: 5)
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
            guard await DoneCheck.settles(within: .seconds(1), { DoneCheck.front?.pid == running.processIdentifier }) else {
                return .unsure("I asked \(name) to come forward, but \(DoneCheck.front?.name ?? "another app") is still in front, so I can't confirm it did.")
            }
            return shown
        }
        let bundle = AppNames.bundleID(named: name)
        guard await open((background ? ["-g"] : []) + ["-a", name]) else { return .failed("There's no app called \(name) on this Mac.") }
        let isAsked = { (app: DoneCheck.App?) in DoneCheck.isAsked(app, bundle: bundle, name: name) }
        if background {
            guard await DoneCheck.settles(within: .seconds(3), { NSWorkspace.shared.runningApplications.contains { isAsked(DoneCheck.App($0)) } }),
                  let app = NSWorkspace.shared.runningApplications.first(where: { isAsked(DoneCheck.App($0)) }) else {
                return .unsure("I asked macOS to open \(name) in the background, but it isn't running yet, so I can't confirm it opened.")
            }
            workingPID = app.processIdentifier
            return NodeResult(text: "\(app.localizedName ?? name) is open in the background.")
        }
        let showing = await DoneCheck.settles(within: .seconds(3)) {
            guard let front = DoneCheck.front, isAsked(front) else { return false }
            return DoneCheck.showsWindow(front.pid)
        }
        guard let front = DoneCheck.front, isAsked(front) else {
            return .unsure("I asked macOS to open \(name), but \(DoneCheck.front?.name ?? "another app") is still in front, so I can't confirm \(name) came forward.")
        }
        workingPID = front.pid
        let shown = front.name.isEmpty ? name : front.name
        return NodeResult(text: showing ? "\(shown) is open and in front." : "\(shown) is in front, but it has no window showing.")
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
            let settings = "com.apple.systempreferences"
            guard await DoneCheck.settles(within: .seconds(3), { DoneCheck.front?.bundle == settings }), let front = DoneCheck.front else {
                return .unsure("I asked System Settings to open that page, but it didn't come forward, so I can't confirm it's showing.")
            }
            workingPID = front.pid
            return NodeResult(text: DoneCheck.windowTitle(front.pid).map { "System Settings is in front, showing \u{201C}\($0)\u{201D}." }
                ?? "System Settings is in front, but I couldn't read which page it shows.")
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
        let before = running.flatMap { browser -> URL? in
            Self.exposeWebContent(of: browser)
            return Self.frontTabURL(of: browser)
        }
        guard await open((background ? ["-g"] : []) + (app.map { ["-a", $0] } ?? []) + [url]) else { return .failed("The page didn't open.") }
        var browser = Self.browser(app, for: parsed)
        var shown: URL?
        let arrived = await DoneCheck.settles(within: .seconds(4)) {
            browser = browser ?? Self.browser(app, for: parsed)
            guard let found = browser, background || DoneCheck.front?.pid == found.processIdentifier else { return false }
            Self.exposeWebContent(of: found)
            shown = Self.frontTabURL(of: found)
            return DoneCheck.pageArrived(before: before, after: shown, asked: parsed)
        }
        if let browser { workingPID = browser.processIdentifier }
        let name = browser?.localizedName ?? app ?? "the browser"
        let note = refusal.map { " " + $0 } ?? ""
        guard arrived else {
            let seen: String
            if let browser, !background, let front = DoneCheck.front, front.pid != browser.processIdentifier {
                seen = "\(front.name) is in front"
            } else if browser == nil {
                seen = "I couldn't find the browser that took it"
            } else {
                seen = shown.map { "its front tab shows \($0.host() ?? $0.absoluteString)" } ?? "I couldn't read its address"
            }
            return .unsure("I asked \(name) to open \(url), but \(seen), so I can't confirm the page opened.\(note)")
        }
        if background { return NodeResult(text: "Opened \(url) in \(name) in the background.\(note)") }
        return NodeResult(text: "Opened \(url); \(name) is in front showing it.\(note)")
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
        return webArea(in: window as! AXUIElement, url(of:))
    }

    /// The first of a window's web areas, within ten levels, that `read` gets a value from.
    private static func webArea<T>(in element: AXUIElement, depth: Int = 0, _ read: (AXUIElement) -> T?) -> T? {
        if attribute(element, kAXRoleAttribute) == "AXWebArea" { return read(element) }
        guard depth < 10 else { return nil }
        for child in children(of: element) {
            if let value = webArea(in: child, depth: depth + 1, read) { return value }
        }
        return nil
    }

    private static func url(of webArea: AXUIElement) -> URL? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(webArea, kAXURLAttribute as CFString, &value) == .success else { return nil }
        return value as? URL ?? (value as? String).flatMap(URL.init(string:))
    }

    /// Asks a Chromium browser or an Electron app to build its accessibility
    /// tree for web content; true when the app took the request.
    @discardableResult
    private static func exposeWebContent(of app: NSRunningApplication) -> Bool {
        let chromium = app.bundleIdentifier.map {
            $0.hasPrefix("com.google.Chrome") || ["company.thebrowser.Browser", "com.brave.Browser", "com.microsoft.edgemac"].contains($0)
        } == true
        let element = AXUIElementCreateApplication(app.processIdentifier)
        AXUIElementSetMessagingTimeout(element, 0.12)
        return AXUIElementSetAttributeValue(element, (chromium ? "AXEnhancedUserInterface" : "AXManualAccessibility") as CFString, kCFBooleanTrue) == .success
    }

    /// The running browser a URL goes to: the asked app when he named one,
    /// otherwise the URL's handler.
    private static func browser(_ app: String?, for url: URL) -> NSRunningApplication? {
        if let app { return NSWorkspace.shared.runningApplications.first { $0.localizedName?.localizedCaseInsensitiveContains(app) == true } }
        return NSWorkspace.shared.urlForApplication(toOpen: url).flatMap { Bundle(url: $0)?.bundleIdentifier }
            .flatMap { NSRunningApplication.runningApplications(withBundleIdentifier: $0).first }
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
            .unicodeScalars.filter { CharacterSet.alphanumerics.contains($0) }
            .map(String.init).joined()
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
        guard !Task.isCancelled else { return .failed("The Spotify request was stopped.") }
        let element = AXUIElementCreateApplication(app.processIdentifier)
        AXUIElementSetAttributeValue(element, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)
        var results: [(name: String, element: AXUIElement)] = []
        for attempt in 0..<56 where results.isEmpty {
            results = Self.spotifyPlayButtons(element)
            guard results.isEmpty else { break }
            if attempt == 16 { _ = await open([uri]) }
            do { try await Task.sleep(for: .milliseconds(250)) } catch { return .failed("The Spotify request was stopped.") }
        }
        let shown = results.prefix(8).map(\.name).joined(separator: "; ")
        guard !results.isEmpty else { return .failed("Spotify searched for “\(query)” but showed no results.") }
        let title = Self.plain(track)
        guard let chosen = results.first(where: { Self.plain($0.name).hasPrefix(title) }) else {
            return .failed("No result is titled “\(track)”, so nothing played. Results: \(shown).")
        }
        let before: PlayerScript.State?
        do {
            before = try await Self.pressSpotifyResult(state: { await spotify.state(integrations) }) {
                _ = AXUIElementPerformAction(chosen.element, kAXPressAction as CFString)
            }
        } catch { return .failed("The Spotify request was stopped.") }
        for _ in 0..<24 {
            if let now = await spotify.state(integrations), now.playing, now.trackID != before?.trackID || before?.playing == false {
                return NodeResult(text: Self.verdict(now, track: track) + " Other results: \(shown).")
            }
            do { try await Task.sleep(for: .milliseconds(250)) } catch { return .failed("The Spotify request was stopped.") }
        }
        return .failed("I pressed Play on “\(chosen.name)”, but Spotify didn't start it.")
    }

    static func pressSpotifyResult(state: () async -> PlayerScript.State?, press: () -> Void) async throws -> PlayerScript.State? {
        let before = await state()
        try Task.checkCancellation()
        press()
        return before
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

    func media(_ key: String) async -> NodeResult {
        if ["volume_up", "volume_down"].contains(key) { return await SystemControls.run(["action": .string(key)]) { _ in nil } }
        if key == "mute" {
            guard let muted = SystemControls.muted() else { return .failed("This Mac has no sound output I can mute.") }
            return await SystemControls.run(["action": .string(muted ? "unmute" : "mute")]) { _ in nil }
        }
        let command: PlayerScript.Command? = ["play": .play, "pause": .pause, "next": .next, "previous": .previous][key]
        guard let command else { return .failed("Unknown media key \(key).") }
        for player in PlayerScript.all {
            guard !finished, !Task.isCancelled else { return .failed("This request was stopped.") }
            var earlier: PlayerScript.State?
            if command == .next || command == .previous { earlier = await player.state(integrations) }
            let before = earlier
            guard await player.send(command, integrations) else { continue }
            let landed = { (state: PlayerScript.State?) -> Bool in
                switch command {
                case .pause: return state?.playing == false
                case .play: return state?.playing == true
                default: return DoneCheck.skipped(before: before, after: state)
                }
            }
            var state = await player.state(integrations)
            for _ in 0..<8 where !landed(state) {
                try? await Task.sleep(for: .milliseconds(150))
                state = await player.state(integrations)
            }
            guard let state else { return .unsure("I asked \(player.name) to \(key), but it stopped answering, so I can't confirm it did.") }
            if command == .pause && state.playing { return .unsure("I asked \(player.name) to pause, but it's still playing \(PlayerScript.describe(state)).") }
            if command == .play && !state.playing { return .unsure("I asked \(player.name) to play, but it's still paused on \(PlayerScript.describe(state)).") }
            if before != nil, !DoneCheck.skipped(before: before, after: state) {
                let restarted = command == .previous ? ", so it may have gone back to its start" : ""
                return .unsure("I asked \(player.name) for the \(command == .next ? "next" : "previous") track, but it's still on \(PlayerScript.describe(state))\(restarted).")
            }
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
        guard await DoneCheck.settles(within: .seconds(2), { DoneCheck.front?.bundle == "com.apple.Notes" }) else {
            return NodeResult(text: "Made a note titled \(title), but Notes didn't come forward to show it.")
        }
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
