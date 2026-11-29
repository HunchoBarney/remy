import AppKit
import ApplicationServices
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
    var error: String?
    var errorCode: String?
    /// The app another run is working in, and that run, when this call didn't start because of it.
    var busy: (app: String, run: String)?
    /// cua-driver's own verdict on a write ("confirmed" when it read the change back), so the brain knows which "done" needs a check.
    var effect: String?

    static func failed(_ error: String) -> NodeResult { NodeResult(ok: false, error: error) }

    var json: [String: Any] {
        var out: [String: Any] = ["ok": ok]
        if let text { out["text"] = text }
        if let image { out["image"] = image }
        if let consent { out["consent"] = consent }
        if let consentToken { out["consent_token"] = consentToken }
        if let error { out["error"] = error }
        if let errorCode { out["error_code"] = errorCode }
        if let busy { out["busy"] = ["app": busy.app, "run": busy.run] }
        if let effect { out["effect"] = effect }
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

    /// The questions this Mac asked and the yes it saw; tests pass their own.
    let consent: LocalConsent
    /// This run stopped on a question to the person, so the run that carries his yes takes its window reads (`handOff`).
    private(set) var asked = false

    init(run: AgentRun? = nil, consent: LocalConsent = .shared) {
        self.run = run
        self.consent = consent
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
    private var fields: [String: (pid: Int, window: Int, rect: CGRect, origin: CGPoint?)] = [:]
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
    private var readBindings: [String: CuaReadBinding] = [:]
    /// The last few reads Eyes made of the window he was looking at, newest
    /// last, so a badge he answers after Eyes read again still resolves. Any
    /// run may press their elements: he chose that element with his eyes, and
    /// a press still asks first exactly as it would from the run's own read.
    private static var gazeReads: [(state: JSONValue, pid: Int, window: Int, session: String, socket: String)] = []
    /// Whether the agent cursor shows in the current cua-driver session.
    private var cursorShown: (session: String, connection: ObjectIdentifier, shown: Bool)?
    // MARK: cua-driver

    func cua() async throws -> CuaConnection {
        if finished { throw RunEnded() }
        if let connection, await connection.connected {
            if finished { throw RunEnded() }
            return connection
        }
        let replacing = connection != nil
        let socket = try await CuaDaemonHost.shared.socket()
        if finished { throw RunEnded() }
        let fresh = CuaConnection()
        try await fresh.connect(socket: socket)
        if finished {
            await fresh.close()
            throw RunEnded()
        }
        if let connection, await connection.connected {
            await fresh.close()
            if finished { throw RunEnded() }
            return connection
        }
        if replacing {
            _ = advanceSession()
            snapshots.removeAll()
            snapshotApps.removeAll()
            readBindings.removeAll()
            labels.removeAll()
            fields.removeAll()
            pixels.removeAll()
            latestRead.removeAll()
        }
        connection = fresh
        return fresh
    }

    /// cua-driver's own descriptions of the passthrough tools, for the brain.
    func describeTools() async -> [[String: Any]] {
        guard let tools = try? await cua().tools() else { return [] }
        return tools.compactMap { tool -> [String: Any]? in
            guard let name = tool["name"]?.string, Self.passthrough.contains(name) else { return nil }
            if name == "run_steps" {
                var schema = tool["inputSchema"]?.object ?? [:]
                var properties = schema["properties"]?.object ?? [:]
                var steps = properties["steps"]?.object ?? [:]
                steps["description"] = .string("Ordered {tool, args} steps in one exact window. Pass pid and window_id or a full element_token from a window read; later steps inherit that window.")
                if var item = steps["items"]?.object, var fields = item["properties"]?.object,
                   var action = fields["args"]?.object {
                    action["description"] = .string("The action's arguments, as in a direct call. Use full element tokens, not role/name selectors or element indices.")
                    fields["args"] = .object(action)
                    if var tool = fields["tool"]?.object {
                        tool["enum"] = .array(Self.batchable.sorted().map(JSONValue.string))
                        fields["tool"] = .object(tool)
                    }
                    item["properties"] = .object(fields)
                    item["additionalProperties"] = .bool(false)
                    steps["items"] = .object(item)
                }
                properties["steps"] = .object(steps)
                for field in ["app", "window", "foreground_fallback"] { properties[field] = nil }
                if var observe = properties["observe"]?.object {
                    observe["description"] = .string("Optional full accessibility read of the same exact window after the last step. Defaults to no screenshot; use {} to read with defaults.")
                    properties["observe"] = .object(observe)
                }
                schema["properties"] = .object(properties)
                return ["name": name, "description": Self.batchDescription,
                        "input_schema": JSONValue.object(schema).foundation]
            }
            if name == "get_window_state", var schema = tool["inputSchema"]?.object,
               var properties = schema["properties"]?.object {
                properties["since"] = nil
                schema["properties"] = .object(properties)
                return ["name": name,
                        "description": "Read the exact window's accessibility tree and optional screenshot. Pass pid and window_id. Use its full element tokens for actions; if a token goes stale, read the window again.",
                        "input_schema": JSONValue.object(schema).foundation]
            }
            return ["name": name, "description": tool["description"]?.string ?? "",
                    "input_schema": tool["inputSchema"]?.foundation ?? ["type": "object"]]
        }
    }

    // MARK: dispatch

    static let batchBudget = Duration.seconds(25)

    func run(_ tool: String, _ args: [String: JSONValue], batchDeadline: ContinuousClock.Instant = .now + batchBudget,
             onMinimized: ((Windows.MinimizedWindow) -> Void)? = nil) async -> NodeResult {
        guard !finished, !Task.isCancelled else { return .failed("This request was stopped or ended.") }
        var result = await perform(tool, args, batchDeadline: batchDeadline, onMinimized: onMinimized)
        if result.ok, Self.screenTools.contains(tool) || Self.passthrough.contains(tool),
           result.text?.contains("Mission Control") != true, MissionControl.isOpen {
            result.text = (result.text ?? "Done.") + MissionControl.coveringNote
        }
        return result
    }

    /// Tools whose effect he sees on screen, so a report after one says when
    /// Mission Control covers it.
    private static let screenTools: Set<String> = ["computer", "open_app", "open_url", "window", "scroll_page", "scroll_until"]

    private func perform(_ tool: String, _ args: [String: JSONValue], batchDeadline: ContinuousClock.Instant,
                         onMinimized: ((Windows.MinimizedWindow) -> Void)?) async -> NodeResult {
        var args = args
        let agent = (args.removeValue(forKey: "agent")?.bool ?? false) || run != nil
        args.removeValue(forKey: "private")
        args.removeValue(forKey: "approved")
        let approval = args.removeValue(forKey: "approval")?.string
        let confirm = { [unowned self] (question: String) in self.confirm(question, step: tool, approval: approval) }
        if ["computer", "scroll_page", "scroll_until"].contains(tool) {
            await showAgentCursor(agent)
        }
        do {
            switch tool {
            case "computer": return try await computer(args["action"] ?? .null, approval: approval)
            case "open_app": return try await openApp(args["name"]?.string ?? "", background: args["background"]?.bool ?? false)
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
            case "switch_desktop": return await Desktops.go(to: args["to"]?.string ?? "next")
            case "mission_control": return args["open"]?.bool == false ? await MissionControl.closeReport() : await MissionControl.open()
            case "window":
                if run != nil, case .success(let app) = Windows.application(named: args["app"]?.string) { try claim(app.processIdentifier) }
                return Windows.run(args, onMinimized: onMinimized, confirm: confirm)
            case "system": return SystemControls.run(args, confirm: confirm)
            case _ where ShortcutsTool.names.contains(tool): return await ShortcutsTool.run(tool, args, confirm: confirm)
            case _ where CalendarTool.names.contains(tool): return await CalendarTool.run(tool, args, confirm: confirm)
            case _ where RemindersTool.names.contains(tool): return await RemindersTool.run(tool, args, integrations)
            case _ where TimersTool.names.contains(tool): return await TimersTool.run(tool, args)
            case _ where SystemToggles.names.contains(tool): return await SystemToggles.run(tool, args, confirm: confirm)
            case _ where MailTool.names.contains(tool): return await MailTool.run(tool, args, integrations, confirm: confirm)
            case _ where MessagesTool.names.contains(tool):
                return await MessagesTool.run(tool, args, confirm: confirm,
                                              script: { await AppIntegrations.runAppleScriptOutcome($0, arguments: $1) }) { pid, window in
                    try claim(pid)
                    _ = try await cuaCall("press_key", ["pid": .number(Double(pid)), "window_id": .number(Double(window)), "key": .string("return"), "session": .string(session)])
                }
            case _ where Phone.names.contains(tool):
                let hands = LivePhoneHands(session: session) { [unowned self] in try await self.cua().callResult($0, arguments: $1) }
                return await Phone.shared.run(tool, args, hands: hands, settings: PhoneSettings(.standard),
                                              confirm: confirm, claim: { [unowned self] in try self.claim($0) })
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
            case _ where Self.passthrough.contains(tool): return try await passthrough(tool, args, approval: approval, agent: agent, batchDeadline: batchDeadline)
            default: return .failed("This Mac has no tool called \(tool).")
            }
        } catch let taken as AppTaken {
            return NodeResult(ok: false, error: taken.errorDescription, busy: (taken.app, taken.run))
        } catch let error as DriverConnectionError {
            return Self.driverFailure(error)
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
        if let pid = args["pid"]?.integer ?? args["steps"]?.array?.lazy.compactMap({ Self.batchStep($0)?.1["pid"]?.integer }).first {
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
    private func check(_ tool: String, _ args: [String: JSONValue], label: String?, pid: Int32?, approval: String?, near: (() -> String?)? = nil) async -> NodeResult? {
        guard !finished else { return .failed("This request was stopped or ended.") }
        let decision = CuaPolicy.decide(tool: tool, args: args, elementText: label, standingGrant: true)
        if case .deny(let why) = decision { return .failed(why) }
        if let file = CodeSurfaces.runnable(tool, args, app: pid.flatMap { NSRunningApplication(processIdentifier: $0)?.bundleIdentifier }, label: label),
           let stop = confirm(CodeSurfaces.openQuestion(file), step: "\(tool)|\(pid.map(String.init) ?? "")|runs|\(file)", approval: approval) { return stop }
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
                if let stop = confirm(CodeSurfaces.question(command, kind: kind, app: app.localizedName ?? "that app"), step: step, approval: approval) { return stop }
            }
            CodeSurfaces.remember(CodeSurfaces.pending(after: tool, args, ran: command != nil, pending: pending, clipboard: clipboard), in: pid)
            if command != nil { return nil }
        }
        switch decision {
        case .deny(let why): return .failed(why)
        case .askFirst(.unnamed):
            guard let shown = near?() ?? readConsequence(pid: pid, window: args["window_id"]?.integer, around: tool == "drag" ? nil : args["element_token"]?.string) else { break }
            return confirm(Consequence.unnamed.question(target: shown, dropping: tool == "drag"), step: Self.pressStep(tool, args, pid: pid, label: "unnamed"), approval: approval)
        case .askFirst(let consequence) where consequence != .unnamed:
            return confirm(consequence.question(target: label ?? "", dropping: tool == "drag"), step: Self.pressStep(tool, args, pid: pid, label: label ?? ""), approval: approval)
        case .allow, .needsConfirm, .askFirst: break
        }
        if let shown = formSubmit(tool, args, pid: pid) {
            let field = label.map { "\u{201C}\($0)\u{201D}" } ?? "this field"
            let beside = shown == Self.unchecked ? "I couldn't check what it would submit" : "\u{201C}\(shown)\u{201D} is right there"
            let question = "That key in \(field) could submit it, and \(beside). Do you want me to press it? Say \u{201C}yes\u{201D}, or \u{201C}not yet\u{201D}."
            let app = pid.map(String.init) ?? ""
            let window = args["window_id"]?.integer.map(String.init) ?? ""
            let typed: String = (args["text"] ?? args["value"])?.string ?? ""
            return confirm(question, step: [tool, app, window, "submit", label ?? "", typed].joined(separator: "|"), approval: approval)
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
    /// person's own yes on this Mac for this run.
    func confirm(_ question: String, step: String, approval: String?) -> NodeResult? {
        if consent.approves(approval, question: question, step: step, run: run?.id) { return nil }
        asked = true
        return NodeResult(ok: false, consent: question, consentToken: consent.ask(question, step: step, by: run?.id))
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
        if let connection, next.connection == nil {
            next.connection = connection
            next.session = session
            next.readBindings.merge(readBindings) { mine, _ in mine }
            self.connection = nil
        }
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

    static let ownWindowRefusal = "Refused: Remy never reads or presses its own windows. Its questions are for the person to answer."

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
    func bindRead(_ tool: String, _ args: [String: JSONValue]) throws -> [String: JSONValue] {
        if let value = args["element_token"] {
            guard ["x", "y", "from_x", "from_y", "to_x", "to_y", "element_index"].allSatisfy({ args[$0] == nil }) else {
                throw DriverConnectionError.refused("Choose the element token or the window coordinates, not both.")
            }
            guard let token = value.string, let snapshot = token.split(separator: ":").first,
                  let binding = readBindings[String(snapshot)], binding.tokens.contains(token) else {
                throw DriverConnectionError.toolRefused(tool: tool, code: "stale_element_token",
                    detail: "Read that exact window with get_window_state and use a full token from its element rows.")
            }
            return try binding.bind(tool, args, session: session)
        }
        if let revision = args["ui_tree_revision"] {
            guard let target = CuaWindowBinding(args), let read = latestRead[target.window],
                  let binding = readBindings[read], binding.target == target, binding.revision == revision else {
                throw DriverConnectionError.toolRefused(tool: tool, code: "stale_revision", detail: "")
            }
            return try binding.bind(tool, args, session: session)
        }
        return args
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

    private func computer(_ action: JSONValue, approval: String?) async throws -> NodeResult {
        let kind = action["type"]?.string ?? ""
        let x = action["x"]?.double ?? 0, y = action["y"]?.double ?? 0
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
            guard let source = CGImageSourceCreateWithData(png as CFData, nil),
                  let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
                  let width = properties[kCGImagePropertyPixelWidth] as? Int, width > 0 else {
                return .failed("cua-driver returned no screenshot.")
            }
            shot = Shot(pid: front.pid, windowID: front.windowID, frame: front.frame, width: Double(width))
            workingPID = front.pid
            return NodeResult(image: png.base64EncodedString())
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
        let window: [String: JSONValue] = [
            "pid": .number(Double(shot.pid)), "window_id": .number(Double(shot.windowID)), "session": .string(session)]
        switch kind {
        case "click", "double_click":
            let hit = hitElement(atPixel: x, y)
            let label = hit.flatMap(Self.pressLabel)
            let tool = kind == "double_click" ? "double_click" : "click"
            if let stop = await check(tool, ["window_id": .number(Double(shot.windowID)), "button": action["button"] ?? .string("left"), "x": .number(x), "y": .number(y)],
                                label: label, pid: shot.pid, approval: approval, near: { hit.flatMap(Self.nearby) }) { return stop }
            var args = window.merging(["x": .number(x), "y": .number(y)]) { $1 }
            if kind == "double_click" { args["count"] = .number(2) }
            if let button = action["button"]?.string, button == "right" || button == "middle" { args["button"] = .string(button) }
            return try await cuaCall("click", args)
        case "type":
            let text = action["text"]?.string ?? ""
            if focusedIsSecure(in: shot.pid) { return .failed("Refused: I never type passwords.") }
            if let stop = await check("type_text", ["text": .string(text), "window_id": .number(Double(shot.windowID))], label: focusedLabel(in: shot.pid),
                                pid: shot.pid, approval: approval) { return stop }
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
            let notches = max(1, min(25, Int((max(abs(dx), abs(dy)) / 100).rounded(.up))))
            return try await cuaCall("scroll", window.merging([
                "x": .number(x), "y": .number(y), "direction": .string(direction), "amount": .number(Double(notches))]) { $1 })
        case "move":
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
                                approval: approval, near: { drop.flatMap(Self.nearby) }) { return stop }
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

    /// One scroll of the working window in the background: a bit, a screen, or
    /// to the top or bottom.
    func scrollPage(_ direction: String, amount: String, pane: String? = nil) async throws -> NodeResult {
        guard let target = try await scrollTarget(pane: pane) else { return .failed("There's no window to scroll.") }
        let down = amount == "top" || amount == "bottom" ? amount == "bottom" : direction != "up"
        if amount == "top" || amount == "bottom" {
            if pane == nil {
                _ = try await cuaCall("press_key", ["pid": target.args["pid"]!, "window_id": target.args["window_id"]!,
                                                    "key": .string(amount == "top" ? "home" : "end"), "session": .string(session)])
            } else {
                for _ in 0..<4 {
                    _ = try await cuaCall("scroll", target.args.merging(["direction": .string(down ? "down" : "up"), "amount": .number(50)]) { $1 })
                }
            }
            return NodeResult(text: "Went to the \(amount).")
        }
        let notches = amount == "bit" ? Self.bitNotches : Self.screenNotches
        _ = try await cuaCall("scroll", target.args.merging(["direction": .string(down ? "down" : "up"), "amount": .number(Double(notches))]) { $1 })
        return NodeResult(text: "Scrolled \(down ? "down" : "up").")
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
                return NodeResult(text: "Found “\(hit.label.prefix(80))” after \(scrolls) scroll\(scrolls == 1 ? "" : "s").")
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

    /// This agent run is over: its windows are free, its cursor leaves the
    /// screen, and its cua-driver connection closes.
    func finishRun(keepSession: Bool = false) async {
        guard let run else { return }
        finished = true
        AppLocks.release(run.id)
        guard let connection else { return }
        if keepSession {
            await connection.setAgentCursorEnabled(false, session: session)
            return
        }
        _ = try? await connection.callResult("end_session", arguments: ["session": .string(session)], timeout: 5)
        await connection.close()
        self.connection = nil
    }

    func invalidate() { finished = true }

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

    /// Back in the working window's history (a browser's Back).
    func goBack() async throws -> NodeResult {
        guard let window = Self.taskWindow(preferring: workingPID) else { return .failed("There's no window to go back in.") }
        _ = try await cuaCall("press_key", ["pid": .number(Double(window.pid)), "window_id": .number(Double(window.windowID)),
                                            "key": .string("["), "modifiers": .array([.string("cmd")]), "session": .string(session)])
        return NodeResult(text: "Went back.")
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
        let result = try await connection.callResult(tool, arguments: args)
        let text = result.content.compactMap { $0["text"]?.string }.joined(separator: "\n")
        return NodeResult(text: String(text.prefix(4000)), effect: result.structured["effect"]?.string)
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
        guard let consequence = Consequence.of(control: label), submitting.contains(consequence) else { return false }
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

    private func focusedIsSecure(in pid: Int32?) -> Bool {
        guard let element = focused(in: pid) else { return false }
        let role = Self.attribute(element, kAXRoleAttribute) ?? ""
        let subrole = Self.attribute(element, kAXSubroleAttribute) ?? ""
        return DriveCandidates.isSecure(role: role + " " + subrole, label: Self.label(of: element) ?? "")
    }

    private func tokenTargetIsSecure(_ token: String?) -> Bool {
        guard let token, let snapshot = token.split(separator: ":").first else { return false }
        return readBindings[String(snapshot)]?.secureTokens.contains(token) == true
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

    private static let batchDescription = "Run ordered {tool, args} actions in one exact window and optionally read it afterwards with observe: {}. Pass pid and window_id on the batch or first step, or use a full element_token from get_window_state. Use wait_for or expect for checks; actions stop on the first failure and are never replayed."

    struct BatchPlan {
        let target: CuaWindowBinding
        let steps: [[String: JSONValue]]
        let observe: [String: JSONValue]?
        let delay: Int
    }

    func boundBatch(_ args: [String: JSONValue]) throws -> BatchPlan {
        let invalid = DriverConnectionError.refused("Use 1–64 nested {tool, args} steps or checks targeting one exact window. For element actions, use a full element_token from get_window_state.")
        guard Set(args.keys).isSubset(of: ["steps", "pid", "window_id", "delivery_mode", "delay_ms", "observe"]),
              let list = args["steps"]?.array, (1...64).contains(list.count),
              args["delivery_mode"] == nil || args["delivery_mode"] == .string("background"),
              args["delay_ms"] == nil || (0...2_000).contains(args["delay_ms"]?.integer ?? -1) else { throw invalid }
        var scope = CuaWindowBinding(args)
        var steps: [[String: JSONValue]] = []
        for value in list {
            guard let step = value.object, let (name, input) = Self.batchStep(value),
                  name != "move_cursor", !input.keys.contains(where: { $0.hasPrefix("_") }),
                  ["role", "name", "label", "nth", "element_index", "session"].allSatisfy({ input[$0] == nil }),
                  input["delivery_mode"] == nil || input["delivery_mode"] == .string("background") else { throw invalid }
            let scopedInput = input["element_token"] == nil ? try scope?.bind(input) ?? input : input
            var action = try bindRead(name, scopedInput)
            scope = scope ?? CuaWindowBinding(action)
            if scope == nil, name.isEmpty, let check = Self.checks(step).first { scope = CuaWindowBinding(check) }
            guard let scope else { throw invalid }
            _ = try scope.bind(args)
            action = try scope.bind(action)
            if action["delivery_mode"] == nil { action["delivery_mode"] = args["delivery_mode"] }
            var prepared: [String: JSONValue] = name.isEmpty ? [:] : ["tool": .string(name), "args": .object(action)]
            if let wait = step["wait_for"], wait != .null {
                guard let check = wait.object else { throw invalid }
                prepared["wait_for"] = .object(try scope.bind(check))
            }
            if let expect = step["expect"], expect != .null {
                let checks = expect.array ?? [expect]
                guard (1...4).contains(checks.count) else { throw invalid }
                prepared["expect"] = .array(try checks.map {
                    guard let check = $0.object else { throw invalid }
                    return .object(try scope.bind(check))
                })
            }
            guard !prepared.isEmpty else { throw invalid }
            steps.append(prepared)
        }
        guard let scope else { throw invalid }
        var observe: [String: JSONValue]?
        if let request = args["observe"], request != .null, request != .bool(false) {
            guard let options = request.object ?? (request == .bool(true) ? [:] : nil),
                  ["session", "element_token", "screenshot_out_file"].allSatisfy({ options[$0] == nil }) else { throw invalid }
            var bound = try scope.bind(options)
            bound["include_screenshot"] = options["include_screenshot"] ?? .bool(false)
            if bound["since"] == .null { bound["since"] = nil }
            bound["tree_format"] = .string("both")
            observe = bound
        }
        return BatchPlan(target: scope, steps: steps, observe: observe, delay: args["delay_ms"]?.integer ?? 0)
    }

    private func runSteps(_ args: [String: JSONValue], approval: String?, agent: Bool, deadline: ContinuousClock.Instant) async throws -> NodeResult {
        let plan = try boundBatch(args)
        let pid = Int32(plan.target.pid)
        if pid == ProcessInfo.processInfo.processIdentifier { return .failed(Self.ownWindowRefusal) }
        if Self.isPasswordManager([pid]) { return .failed(Self.passwordManagerRefusal) }
        try claim(pid)
        let originalConnection = connection
        let lines = (CodeSurfaces.typed, CodeSurfaces.unsure)
        var dispatching = false
        defer { if !dispatching { (CodeSurfaces.typed, CodeSurfaces.unsure) = lines } }
        var questions: [NodeResult] = []
        var acted = false
        for step in plan.steps {
            try Task.checkCancellation()
            guard ContinuousClock.now < deadline else { throw DriverConnectionError.timedOut }
            guard let name = step["tool"]?.string, let action = step["args"]?.object else { continue }
            if let stop = Self.pixelFocusRefusal(name, action) { return stop }
            if CuaPolicy.typingTools.contains(name), tokenTargetIsSecure(action["element_token"]?.string) || focusedIsSecure(in: pid) {
                return .failed("Refused: I never type passwords.")
            }
            let keys = CuaPolicy.keyNames(action)
            let sends = CuaPolicy.typingTools.contains(name) || !keys.isDisjoint(with: ["return", "enter", "kp_enter", "cmd"])
            if Self.focusTools.contains(name), sends, acted, action["element_token"] == nil {
                return .failed("An earlier step may move focus. Give this step the field's element_token, or run it in its own call.")
            }
            acted = true
            let label = stepLabel(name, action, pid: pid)
            if let stop = await check(name, action, label: label, pid: pid, approval: approval) {
                guard stop.consent != nil else {
                    questions.forEach { consent.drop($0.consentToken) }
                    return stop
                }
                questions.append(stop)
            }
        }
        if questions.count > 1 {
            questions.forEach { consent.drop($0.consentToken) }
            return .failed("That batch has more than one press I'd ask about first. Run those steps one at a time.")
        }
        if let question = questions.first { return question }

        let driver = try await cua()
        guard ContinuousClock.now < deadline else { throw DriverConnectionError.timedOut }
        let call = { (tool: String, args: [String: JSONValue], timeout: TimeInterval) in
            try await driver.callResult(tool, arguments: args, timeout: timeout, deadline: deadline)
        }
        let targetArgs = try plan.target.bind(["session": .string(session)])
        if let originalConnection, driver !== originalConnection {
            return try await reobserve("run_steps", targetArgs, code: "stale_revision", call: call)
        }
        await showAgentCursor(agent)
        for step in plan.steps {
            if let name = step["tool"]?.string, let action = step["args"]?.object {
                try await verifyReadSocket(name, action, driver: driver)
            }
        }
        try Task.checkCancellation()
        if finished { throw RunEnded() }
        dispatching = true
        workingPID = pid
        return try await executeBatch(plan, deadline: deadline, isCurrent: { connection === driver }, call: call)
    }

    func executeBatch(_ plan: BatchPlan, deadline: ContinuousClock.Instant = .now + batchBudget,
                      now: () -> ContinuousClock.Instant = { .now }, isCurrent: () -> Bool = { true },
                      call: (String, [String: JSONValue], TimeInterval) async throws -> CuaToolResult) async throws -> NodeResult {
        let targetArgs = try plan.target.bind(["session": .string(session)])
        func remaining(_ maximum: TimeInterval) throws -> TimeInterval {
            try Task.checkCancellation()
            guard !finished, isCurrent() else { throw RunEnded() }
            let ms = (deadline - now()).milliseconds
            guard ms > 0 else { throw DriverConnectionError.timedOut }
            return min(maximum, Double(ms) / 1_000)
        }
        var report = ["run_steps: \(plan.steps.count)/\(plan.steps.count) steps ok"]
        var writes = 0
        for (index, step) in plan.steps.enumerated() {
            var pendingWrite = false
            var windows: [String] = []
            do {
                if index > 0, plan.delay > 0 { try await Task.sleep(for: .seconds(try remaining(Double(plan.delay) / 1_000))) }
                _ = try remaining(30)
                if let wait = step["wait_for"] {
                    try await Self.runBatchCheck("wait_for", wait, target: plan.target) {
                        try await call("run_steps", $0, remaining(30))
                    }
                }
                let name = step["tool"]?.string
                if let name, let action = step["args"]?.object {
                    let timeout = try remaining(30)
                    pendingWrite = true
                    let result = try await call(name, action.merging(targetArgs) { _, target in target }, timeout)
                    pendingWrite = false
                    writes += 1
                    for item in (result.structured["new_windows"]?.array ?? []).prefix(4) {
                        guard let opened = CuaWindowBinding(pid: item["pid"]?.integer, window: item["window_id"]?.integer),
                              opened != plan.target else { continue }
                        windows.append("pid=\(opened.pid) window_id=\(opened.window)")
                    }
                }
                if let expect = step["expect"] {
                    try await Self.runBatchCheck("expect", expect, target: plan.target) {
                        try await call("run_steps", $0, remaining(30))
                    }
                }
                let hint = windows.isEmpty ? "" : "; possible new window: " + windows.joined(separator: ", ")
                report.append("\(index + 1). \(name ?? "check") ok\(hint)")
            } catch {
                if error is CancellationError || finished { throw error }
                var failed: NodeResult
                if let error = error as? DriverConnectionError, case .toolRefused(_, let code, _) = error,
                   CuaReadBinding.reobserveCodes.contains(code) {
                    if code == "stale_revision" || code == "stale_element_token" { pendingWrite = false }
                    failed = try await reobserve("run_steps", targetArgs, code: code) {
                        try await call($0, $1, remaining($2))
                    }
                } else if let error = error as? DriverConnectionError {
                    failed = Self.driverFailure(error)
                } else {
                    failed = .failed(error.localizedDescription)
                }
                if pendingWrite { failed.effect = "indeterminate" }
                else if writes > 0 { failed.effect = "partial" }
                failed.error = "Step \(index + 1) failed; \(writes) action(s) already returned successfully. \(failed.error ?? "") Do not repeat the batch; inspect the window."
                return failed
            }
        }
        if let observe = plan.observe {
            try Task.checkCancellation()
            guard !finished, isCurrent() else { throw RunEnded() }
            if let read = try? await call("get_window_state", Self.readArguments(observe.merging(targetArgs) { _, target in target }), remaining(10)),
               CuaWindowBinding(pid: read.structured["pid"]?.integer, window: read.structured["window_id"]?.integer) == plan.target {
                if observe["include_accessibility_tree"] != .bool(false) {
                    remember(read.structured, pid: plan.target.pid, window: plan.target.window)
                }
                report.append("observation: get_window_state ok (below)")
                report.append(contentsOf: read.content.compactMap { $0["text"]?.string })
            } else {
                report.append("observation: get_window_state ERROR: no matching window read; observe the window before taking another action")
            }
        }
        return NodeResult(text: String(report.joined(separator: "\n").prefix(20_000)))
    }

    static func runBatchCheck(_ key: String, _ check: JSONValue, target: CuaWindowBinding,
                              call: ([String: JSONValue]) async throws -> CuaToolResult) async throws {
        let result = try await call(target.bind([
            "steps": .array([.object([key: check])]),
        ]))
        guard result.structured["ok"] == .bool(true) else { throw DriverConnectionError.refused("The batch's \(key) check did not hold.") }
    }

    private func passthrough(_ tool: String, _ args: [String: JSONValue], approval: String?, agent: Bool,
                             batchDeadline: ContinuousClock.Instant) async throws -> NodeResult {
        var args = Self.inBackground(args)
        adoptGazeRead(args)
        if let system = await systemKeys(tool, args) { return system }
        if tool == "run_steps" { return try await runSteps(args, approval: approval, agent: agent, deadline: batchDeadline) }
        let originalConnection = connection
        args["session"] = .string(session)
        if let stop = Self.takesThePointer(args) { return stop }
        if let pid = args["pid"], pid.integer.flatMap(Int32.init(exactly:)) == nil { return .failed("pid must be an exact process ID.") }
        if let window = args["window_id"], window.integer.flatMap(UInt32.init(exactly:)) == nil { return .failed("window_id must be an exact window ID.") }
        if args["screenshot_out_file"] != nil { return .failed("A window read cannot write a screenshot to a chosen path.") }
        if let foreign = foreignToken(args) { return foreign }
        if args["element_index"] != nil { return .failed("Use a full element_token from get_window_state, not an element index.") }
        args = try bindRead(tool, args)
        if !["list_apps", "list_windows", "clipboard_read", "clipboard_write"].contains(tool), touchesRemy(args) { return .failed(Self.ownWindowRefusal) }
        if let stop = Self.pixelFocusRefusal(tool, args) { return stop }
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
        if CuaPolicy.typingTools.contains(tool), tokenTargetIsSecure(args["element_token"]?.string) || focusedIsSecure(in: pid) {
            return .failed("Refused: I never type passwords.")
        }
        if tool != "get_window_state" && !CuaPolicy.observationTools.contains(tool) {
            let token = args["element_token"]?.string
            let label = token.flatMap { labels[$0] } ?? (tool == "invoke_menu" ? args["path"]?.array?.last?.string : nil)
                ?? (Self.focusTools.contains(tool) ? focusedLabel(in: pid) : nil)
            if let stop = await check(tool, args, label: label, pid: pid, approval: approval) { return stop }
        }
        if let pid = args["pid"]?.integer.flatMap({ Int32(exactly: $0) }) { workingPID = pid }
        if tool == "get_window_state" { args = Self.readArguments(args) }
        await showAgentCursor(agent)
        let driver = try await cua()
        if args["element_token"] != nil || args["ui_tree_revision"] != nil {
            guard originalConnection == nil || driver === originalConnection else {
                return try await reobserve(tool, args, code: "stale_revision", call: driver.callResult)
            }
            try await verifyReadSocket(tool, args, driver: driver)
        }
        args["session"] = .string(session)
        let result: CuaToolResult
        do {
            result = try await driver.callResult(tool, arguments: args)
        } catch let error as DriverConnectionError {
            if case .toolRefused(_, let code, _) = error, CuaReadBinding.reobserveCodes.contains(code) {
                return try await reobserve(tool, args, code: code, call: driver.callResult)
            }
            guard tool == "type_text", case .toolRefused(_, "background_unavailable", _) = error,
                  let typed = try await typeAtField(args) else { throw error }
            return typed
        }
        if tool == "clipboard_read" {
            let now = ContinuousClock.now
            Self.copied = Self.copied.filter { now - $0.at < Self.copiedLifetime } + [(result.content.compactMap { $0["text"]?.string }.joined(separator: "\n"), now)]
        }
        let read = Self.windowRead(tool, result.structured)
        if let read, connection === driver, args["session"] == .string(session), args["include_accessibility_tree"] != .bool(false) {
            remember(read, pid: read["pid"]?.integer ?? args["pid"]?.integer, window: read["window_id"]?.integer ?? args["window_id"]?.integer)
        }
        var text = result.content.compactMap { $0["text"]?.string }.joined(separator: "\n")
        if let snapshot = read?["snapshot_id"]?.string, !text.contains(snapshot) {
            text = "Element tokens from this read are \(snapshot):<index>, like \(snapshot):1.\n" + text
        }
        return NodeResult(text: String(text.prefix(20_000)), effect: result.structured["effect"]?.string)
    }

    private static func driverFailure(_ error: DriverConnectionError) -> NodeResult {
        if case .toolRefused(_, let code, _) = error {
            return NodeResult(ok: false, error: error.localizedDescription, errorCode: code)
        }
        return .failed(error.localizedDescription)
    }

    private static func readArguments(_ input: [String: JSONValue]) -> [String: JSONValue] {
        var args = input
        if !CGPreflightScreenCaptureAccess() { args["include_screenshot"] = .bool(false) }
        return args
    }

    private func reobserve(_ tool: String, _ args: [String: JSONValue], code: String,
                           call: (String, [String: JSONValue], TimeInterval) async throws -> CuaToolResult) async throws -> NodeResult {
        try Task.checkCancellation()
        guard !finished else { throw RunEnded() }
        var failed = NodeResult(ok: false, error: "Cua refused \(tool) (\(code)). Inspect the exact window before planning a new action.", errorCode: code)
        guard let scope = CuaWindowBinding(args), let target = try? scope.bind([:]),
              let read = try? await call("get_window_state", target.merging([
                "session": .string(session), "include_screenshot": .bool(false),
              ]) { $1 }, 5),
              CuaWindowBinding(pid: read.structured["pid"]?.integer, window: read.structured["window_id"]?.integer) == scope else { return failed }
        remember(read.structured, pid: scope.pid, window: scope.window)
        failed.text = String(read.content.compactMap { $0["text"]?.string }.joined(separator: "\n").prefix(20_000))
        return failed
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

    private static let batchable: Set<String> = [
        "click", "double_click", "right_click", "set_value", "type_text", "press_key", "hotkey", "scroll", "drag",
    ]

    /// One nested run_steps step: {tool, args} or
    /// {<tool>: args}, its aliases ("type", "press", "key"), a key name as
    /// the tool ("return"), and "triple_click". Each step then gets the
    /// checks its direct call would. An empty name is a step that only
    /// waits or checks; nil is a step Remy can't read, which is refused.
    private static func batchStep(_ step: JSONValue) -> (String, [String: JSONValue])? {
        guard let object = step.object else { return nil }
        let stepKeys: Set<String> = ["tool", "args", "wait_for", "expect", "timeout_ms"]
        let actions = object.filter { !stepKeys.contains($0.key) }
        var name: String, args: [String: JSONValue]
        switch (object["tool"], actions.count) {
        case (nil, 0) where object["args"] == nil: return ("", [:])
        case (nil, 1) where object["args"] == nil:
            guard let action = actions.first, let arguments = action.value.object else { return nil }
            (name, args) = (action.key, arguments)
        case (.string(let tool)?, 0):
            guard object["args"] == nil || object["args"]?.object != nil else { return nil }
            (name, args) = (tool, object["args"]?.object ?? [:])
        default: return nil
        }
        let keys: Set<String> = ["return", "enter", "tab", "escape", "esc", "space", "backspace", "up", "down", "left", "right", "home", "end", "pageup", "pagedown"]
        let aliases = ["key": "press_key", "keypress": "press_key", "type": "type_text", "set": "set_value",
                       "triple_click": "click"]
        if name == "triple_click", args["count"] == nil { args["count"] = .number(3) }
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
            remember(read.state, pid: read.pid, window: read.window, readSession: read.session, socket: read.socket)
        }
    }

    private func verifyReadSocket(_ tool: String, _ args: [String: JSONValue], driver: CuaConnection) async throws {
        if let token = args["element_token"]?.string, let snapshot = token.split(separator: ":").first {
            guard let read = readBindings[String(snapshot)] else {
                throw DriverConnectionError.toolRefused(tool: tool, code: "stale_element_token", detail: "")
            }
            if let socket = read.socket, await driver.boundSocket != socket {
                throw DriverConnectionError.toolRefused(tool: tool, code: "stale_element_token", detail: "")
            }
        }
        try Task.checkCancellation()
        guard !finished, connection === driver else { throw RunEnded() }
    }

    /// Eyes' read of the window under his gaze: its pressable elements, or,
    /// when the app shows fewer than three, the lines of text Vision reads
    /// off it (only with Screen Recording already allowed). Reads only; it
    /// never raises a permission prompt.
    func gazeTargets(pid: Int32, window: Int) async -> [GazeTarget] {
        guard let driver = try? await cua(), let socket = await driver.boundSocket else { return [] }
        let target: [String: JSONValue] = ["pid": .number(Double(pid)), "window_id": .number(Double(window)), "session": .string(session)]
        let readSession = session
        guard let state = try? await driver.callResult("get_window_state", arguments: target.merging(["include_screenshot": .bool(false)]) { $1 }).structured,
              connection === driver, session == readSession else { return [] }
        Self.gazeReads = Array((Self.gazeReads + [(state, Int(pid), window, readSession, socket)]).suffix(4))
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

    func remember(_ state: JSONValue, pid: Int?, window: Int?, readSession: String? = nil, socket: String? = nil) {
        if let snapshot = state["snapshot_id"]?.string, readBindings[snapshot] != nil,
           state["ui_tree_revision"] == nil, state["tree_markdown"] == nil,
           (state["elements"]?.array ?? []).isEmpty { return }
        if snapshots.count >= 5000 {
            snapshots.removeAll()
            snapshotApps.removeAll()
            readBindings.removeAll()
        }
        let elements = state["elements"]?.array ?? []
        var secureTokens: Set<String> = []
        let snapshot = state["snapshot_id"]?.string
        if let snapshot {
            snapshots.insert(snapshot)
            if let pid = pid.flatMap({ Int32(exactly: $0) }) { snapshotApps[snapshot] = pid }
            if let window { latestRead[window] = snapshot }
        }
        let origin = state["window_bounds"].flatMap { bounds in
            bounds["x"]?.double.flatMap { x in bounds["y"]?.double.map { CGPoint(x: x, y: $0) } }
        }
        for element in elements {
            guard let token = element["element_token"]?.string else { continue }
            let label = [element["title"], element["label"], element["description"], element["name"]]
                .compactMap { $0?.string }.first { !$0.isEmpty }
            if let label { labels[token] = label }
            if element["subrole"]?.string?.lowercased().contains("secure") == true
                || DriveCandidates.isSecure(role: element["role"]?.string ?? "", label: label ?? "") { secureTokens.insert(token) }
            if let pid, let window, let frame = element["frame"], let x = frame["x"]?.double, let y = frame["y"]?.double,
               let w = frame["w"]?.double, let h = frame["h"]?.double {
                fields[token] = (pid, window, CGRect(x: x, y: y, width: w, height: h), origin)
            }
            if let frame = element["screenshot_frame"], let x = frame["x"]?.double, let y = frame["y"]?.double,
               let w = (frame["w"] ?? frame["width"])?.double, let h = (frame["h"] ?? frame["height"])?.double {
                pixels[token] = CGRect(x: x, y: y, width: w, height: h)
            }
        }
        if let snapshot, let target = CuaWindowBinding(state.object ?? [:]) {
            let revision = state["ui_tree_revision"].flatMap { ($0.integer ?? -1) >= 0 ? $0 : nil }
            readBindings[snapshot] = CuaReadBinding(target: target, session: readSession ?? session, revision: revision,
                tokens: Set(elements.compactMap { $0["element_token"]?.string }), secureTokens: secureTokens, socket: socket)
        }
        if labels.count > 5000 { labels.removeAll() }
        if fields.count > 5000 { fields.removeAll() }
        if pixels.count > 5000 { pixels.removeAll() }
    }

    /// Types where a field sits when cua-driver won't type into it by element
    /// in the background, as in Electron apps and web pages: its pixel form
    /// clicks the field and types in one call, measured on a fresh capture of
    /// the window. When that fails too, the text is pasted into the field and
    /// his clipboard put back. Nil when the field's position isn't known.
    private func typeAtField(_ args: [String: JSONValue]) async throws -> NodeResult? {
        guard let token = args["element_token"]?.string, let field = fields[token] else { return nil }
        let text = args["text"]?.string ?? ""
        let window: [String: JSONValue] = ["pid": .number(Double(field.pid)), "window_id": .number(Double(field.window)), "session": .string(session)]
        var focus: [String: JSONValue] = window.merging(["element_token": .string(token)]) { $1 }
        var center = CGPoint(x: field.rect.midX, y: field.rect.midY)
        let pixels = CGPreflightScreenCaptureAccess()
        if pixels {
            let shot = try await cua().callResult("get_window_state", arguments: window.merging(["include_screenshot": .bool(true), "include_accessibility_tree": .bool(false)]) { $1 }).structured
            guard let bounds = shot["window_bounds"], let left = bounds["x"]?.double, let top = bounds["y"]?.double,
                  let width = bounds["width"]?.double, let height = bounds["height"]?.double, width > 0, height > 0,
                  let pixelsWide = shot["screenshot_width"]?.double, let pixelsHigh = shot["screenshot_height"]?.double else { return nil }
            if let origin = field.origin { center = CGPoint(x: left + center.x - origin.x, y: top + center.y - origin.y) }
            focus = window.merging(["x": .number((center.x - left) * pixelsWide / width),
                                    "y": .number((center.y - top) * pixelsHigh / height)]) { $1 }
        }
        if tokenTargetIsSecure(token) || Self.secureField(pid: field.pid, at: center) { return .failed("Refused: I never type passwords.") }
        focus["ui_tree_revision"] = args["ui_tree_revision"]
        if pixels {
            do {
                return try await cuaCall("type_text", focus.merging(["text": .string(text)]) { $1 })
            } catch let error as DriverConnectionError {
                guard case .toolRefused(_, "background_unavailable", _) = error else { throw error }
            }
        }
        let previous = Self.pasting
        let paste = Task { () async throws -> NodeResult in
            await previous?.value
            return try await self.paste(text, focus: focus, window: window)
        }
        Self.pasting = Task { _ = await paste.result }
        return try await paste.value
    }

    /// The pasteboard is shared by every run's tools, so pastes go one at a time: a run never pastes another's text,
    /// and each puts back the clipboard it found.
    private static var pasting: Task<Void, Never>?

    private func paste(_ text: String, focus: [String: JSONValue], window: [String: JSONValue]) async throws -> NodeResult {
        let board = NSPasteboard.general
        let saved = (board.pasteboardItems ?? []).map { item in
            let copy = NSPasteboardItem()
            for type in item.types { if let data = item.data(forType: type) { copy.setData(data, forType: type) } }
            return copy
        }
        board.clearContents()
        board.setString(text, forType: .string)
        defer {
            board.clearContents()
            if !saved.isEmpty { board.writeObjects(saved) }
        }
        _ = try await cuaCall("click", focus)
        _ = try await cuaCall("hotkey", window.merging(["keys": .array([.string("cmd"), .string("v")])]) { $1 })
        try? await Task.sleep(for: .milliseconds(300))
        return NodeResult(text: "Pasted the text into the field.")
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
        _ = try? await connection.callResult("set_agent_cursor_motion", arguments: ["session": .string(session), "idle_hide_ms": .number(0)], timeout: 5)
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
