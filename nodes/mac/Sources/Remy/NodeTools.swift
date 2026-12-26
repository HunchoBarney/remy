import AppKit
import ApplicationServices
import CoreServices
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
    static let log = Logger(subsystem: "com.karanvirkang.remy", category: "tools")
    /// The cua-driver tools the brain may call directly.
    static let passthrough: Set<String> = [
        "list_apps", "list_windows", "get_window_state", "click", "type_text", "set_value",
        "press_key", "hotkey", "scroll", "invoke_menu",
        "run_steps", "set_window_frame", "clipboard_read", "clipboard_write", "right_click", "double_click", "launch_app",
    ]
    /// cua-driver session label; a new one after each run, since an ended session rejects later calls.
    private(set) var session = "remy"
    /// The agent run these tools work for when the brain runs several at once; nil for the Mac's own tools.
    let run: AgentRun?
    /// The run is over: a call still in flight can't open a new session or claim a window for it.
    private(set) var finished = false

    /// The questions this Mac asked and the yes it saw; tests pass their own.
    let consent: LocalConsent
    /// This run stopped on a question to the person, so the run that carries his yes takes its window reads (`handOff`).
    private(set) var asked = false
    var showRemyView: ((HomeWindow.View, @escaping () -> Bool) async -> NodeResult)?

    private let driverHost: CuaDaemonHost

    init(run: AgentRun? = nil, consent: LocalConsent = .shared, driverHost: CuaDaemonHost = .shared) {
        self.run = run
        self.consent = consent
        self.driverHost = driverHost
        if let run { session = run.session }
    }

    private var connection: CuaConnection?
    let integrations = AppIntegrations.live
    /// Element labels from the last accessibility reads, by element token,
    /// so a press by token is checked against what it presses.
    private(set) var labels: [String: String] = [:]
    /// Where those elements sit (screen points), in which window of which
    /// app, so a type cua-driver won't deliver by element can go to the
    /// field's position instead.
    private(set) var fields: [String: (pid: Int, window: Int, rect: CGRect, origin: CGPoint?, secure: Bool)] = [:]
    /// Where those elements sit in their window's screenshot pixels, the space of a pixel drag, so a drag is judged by
    /// what it drops on.
    private(set) var pixels: [String: CGRect] = [:]
    /// The newest read of each window, by window id: a pixel drag is judged only by it, since positions go stale with
    /// every scroll or relayout.
    private(set) var latestRead: [Int: String] = [:]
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
        let socket = try await driverHost.socket()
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
    func messagesRefusal(_ tool: String, _ args: [String: JSONValue]) -> Bool {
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
            return titled && unnamed || hasLooseID(spec)
        }
    }

    private static func hasLooseID(_ spec: [String: JSONValue]) -> Bool {
        ["pid", "window_id"].contains { key in spec[key].map { $0 != .null && $0.integer == nil } ?? false }
    }

    /// The item a delete his yes released is for, so the result names it.
    var approvedDelete: String?
    /// The control an approved delete by element token presses: the one the check read at the token's place, never the
    /// driver's stored element, which can point at another row once the list changed after the read.
    var approvedPress: AXUIElement?

    func prepareDriver(_ tool: String, _ args: [String: JSONValue], agent: Bool) async -> NodeResult? {
        if Self.passthrough.contains(tool) {
            if Self.windowForChecks(args) == nil { return .failed(Self.targetRefusal) }
            if tool == "run_steps", !(args["steps"]?.array ?? []).allSatisfy({ Self.batchStep($0) != nil }) { return .failed(Self.stepRefusal) }
            if Self.windowSpecs(args).contains(where: Self.hasLooseID) { return .failed("Give pid and window_id as plain numbers.") }
            if tool == "launch_app", args.values.contains(where: { $0.string?.contains("/") == true }) { return .failed(Self.pathRefusal) }
        }
        if Self.passthrough.contains(tool) || ["computer", "scroll_page", "scroll_until"].contains(tool) { await showAgentCursor(agent) }
        return nil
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

    static func handler(for url: String) -> String? {
        URL(string: url).flatMap { NSWorkspace.shared.urlForApplication(toOpen: $0) }?.deletingPathExtension().lastPathComponent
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

    private static let targetRefusal = "Give one window target with a valid pid and window_id, not both a target and separate window fields."
    private static let stepRefusal = "Remy can't check that step. Write each step as {tool, args} with one of: \(batchable.sorted().joined(separator: ", "))."

    static func namesRemy(_ name: String?) -> Bool {
        guard var name = name?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() else { return false }
        if name.hasSuffix(".app") { name.removeLast(4) }
        return ["remy", "remy home", "remy settings", "remy chat", "remy activity", Bundle.main.bundleIdentifier?.lowercased()].compactMap { $0 }.contains(name)
    }

    /// Whether a call acts in or reads Remy's own windows (the Buddy's Approve, Home's composer), through its own target or
    /// its `wait_for`, `expect` and `observe` checks: a run that could press them could answer its own question.
    func touchesRemy(_ args: [String: JSONValue]) -> Bool {
        let own = ProcessInfo.processInfo.processIdentifier
        return Self.checks(args).contains { apps(of: $0).contains(own) } || apps(of: args).contains(own) || (args["pid"] == nil && args["element_token"] == nil && args["window_id"] == nil && args["app"] == nil && workingPID == own)
    }

    /// Whether a call, any step of its batch or any of their checks names Remy or one of its windows. It needs no
    /// cua-driver, so a call refused for this never connects to it.
    func namesOwnWindow(_ tool: String, _ args: [String: JSONValue]) -> Bool {
        if ["list_apps", "clipboard_read", "clipboard_write"].contains(tool) { return false }
        if tool == "launch_app" { return Self.namesRemy(args["bundle_id"]?.string ?? args["name"]?.string) }
        if tool != "list_windows", touchesRemy(args) { return true }
        let own = ProcessInfo.processInfo.processIdentifier
        return Self.windowSpecs(args).contains { spec in
            if Self.namesRemy(spec["app"]?.string) || apps(of: spec).contains(own) { return true }
            guard ["pid", "app", "window_id"].allSatisfy({ spec[$0] == nil || spec[$0] == .null }),
                  let title = (spec["window"] ?? spec["title"])?.string?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty else { return false }
            return NSApp?.windows.contains { $0.title.localizedCaseInsensitiveContains(title) } ?? false
        }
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
        guard let app = args["app"]?.string?.trimmingCharacters(in: .whitespacesAndNewlines), !app.isEmpty else { return [] }
        return NSWorkspace.shared.runningApplications.filter {
            $0.localizedName?.localizedCaseInsensitiveContains(app) == true || $0.bundleIdentifier?.caseInsensitiveCompare(app) == .orderedSame
        }.map(\.processIdentifier)
    }

    /// The window the last screenshot showed. Every computer action goes to
    /// this window through cua-driver's background route, in that
    /// screenshot's pixels, so only cua-driver's agent cursor moves: never
    /// the person's own pointer, which desktop-scope input would take.
    struct Shot { var pid: Int32; var windowID: Int; var frame: CGRect; var width: Double }
    var shot: Shot?
    /// The app Remy is working in, which may sit behind the person's own
    /// windows: screenshots and screen actions go to its top window.
    var workingPID: Int32?

    /// A run is over: end cua-driver's session so its agent cursor leaves
    /// the screen. A continuous scroll keeps it until it stops.
    func endRun() async {
        guard scroller == nil else { return }
        let ended = advanceSession()
        guard let connection, await connection.connected else { return }
        _ = try? await connection.callResult("end_session", arguments: ["session": .string(ended)])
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
        finished = true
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

    func invalidate() { finished = true }

    /// Calls of this run still going, and the stop waiting for them to end.
    private(set) var going = 0
    private var settled: [CheckedContinuation<Void, Never>] = []

    private func wakeSettled() {
        let waiting = settled
        settled = []
        waiting.forEach { $0.resume() }
    }

    var unlanded = FocusedTyping.Unlanded<AXUIElement>()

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

    func cuaCall(_ tool: String, _ args: [String: JSONValue]) async throws -> NodeResult {
        let connection = try await cua()
        try Task.checkCancellation()
        if finished { throw RunEnded() }
        let result = try await connection.callResult(tool, arguments: args)
        let text = result.content.compactMap { $0["text"]?.string }.joined(separator: "\n")
        return NodeResult(text: String(text.prefix(4000)), effect: result.structured["effect"]?.string)
    }

    // MARK: cua-driver passthrough

    func passthrough(_ tool: String, _ args: [String: JSONValue], approval: String?,
                     dispatch: @MainActor (String, [String: JSONValue]) async throws -> NodeResult) async throws -> NodeResult {
        var request = Self.inBackground(args)
        request["session"] = .string(session)
        guard let args = Self.windowForChecks(request) else {
            return .failed(Self.targetRefusal)
        }
        adoptGazeRead(args)
        let steps = tool == "run_steps" ? args["steps"]?.array ?? [] : []
        let actions = steps.compactMap(Self.batchStep)
        guard actions.count == steps.count else {
            return .failed(Self.stepRefusal)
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
                if touchesRemy(targets) { return .failed(Self.ownWindowRefusal) }
                try claimTargets(targets)
                guard !name.isEmpty else { continue }
                if let stop = Self.takesThePointer(stepArgs) { return stop }
                if let foreign = foreignToken(stepArgs) { return foreign }
                if let stop = tokenMismatch(stepArgs) { return stop }
                let pid = target(stepArgs, args)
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

    func callDriver(_ tool: String, _ args: [String: JSONValue]) async throws -> NodeResult {
        let result: CuaToolResult
        let driver = try await cua()
        let ends = Self.actingBound(tool, args).map { ContinuousClock.now + $0 }
        if let ends { batchEnds = max(batchEnds ?? ends, ends) }
        do {
            result = try await driver.callResult(tool, arguments: args)
            if batchEnds == ends { batchEnds = nil }
        } catch let error as DriverConnectionError {
            if batchEnds == ends, error != .timedOut, error != .closed { batchEnds = nil }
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

    /// Tools Remy checks inside run_steps. cua-driver 0.86.0 only batches
    /// click, set_value, type_text, press_key, scroll and drag.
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

    /// The cua-driver 0.86.0 run_steps forms Remy checks: {tool, args} or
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
        case (nil, 1):
            guard let action = actions.first else { return nil }
            (name, args) = (action.key, action.value.object ?? [:])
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
        _ = try? await connection.callResult("set_agent_cursor_motion", arguments: ["session": .string(session), "idle_hide_ms": .number(0)], timeout: 5)
    }
}
