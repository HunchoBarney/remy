import Foundation
import LocalAuthentication
import Observation
import RemyKit
import UIKit
import UserNotifications

/// The phone's side of Remy: its sign-in, its link to the brain, Home's feed
/// and drafts, the question the brain holds a step on, and the conversation.
@MainActor @Observable
final class Remy {
    static let shared = Remy()

    enum Phase: Equatable { case starting, signedOut, ready }

    struct Line: Identifiable, Equatable {
        enum Who { case you, remy }
        let id: String
        let who: Who
        let text: String
    }

    private(set) var phase: Phase = .starting
    private(set) var connection: NodeLink.State = .offline
    private(set) var account: Account?
    /// A code from the Mac's QR, waiting for his tap on Join.
    var code = ""
    private(set) var signInError: String?
    private(set) var signingIn = false
    /// A device link is claimed and waits for the Allow tap on the device that showed the code.
    private(set) var waitingForAllow = false
    /// This iPhone's device-key fingerprint, shown while it waits, for him to match on the Mac.
    private(set) var fingerprint: String?
    private(set) var feed: [FeedItem] = []
    private(set) var feedLoaded = false
    private(set) var confirm: Confirm?
    private(set) var answering = false
    private(set) var lines: [Line] = []
    /// A request still running: what Remy says it's doing, and where.
    struct Work: Equatable {
        var step: String
        var label: String?
        var slot: Int?
        var device: String?
        var stuck: String?
        var startedAt = Date.now
        /// A run another device started here, from `activity {item: {stop}}`.
        var remote = false
        /// Stop was sent; the run stays until the brain ends it or it ages out.
        var stopRequested = false
    }

    private(set) var working: [String: Work] = [:]
    private(set) var weather: Weather?
    /// Today's events, with each calendar's colour.
    private(set) var events: [CalEvent] = []
    private(set) var calendarColors: [String: String] = [:]
    private(set) var tasks: [TaskItem] = []
    private(set) var devices: [Device] = []
    private(set) var drafting: Set<String> = []
    private(set) var sending: Set<String> = []
    var notice: String?
    /// Set by the Action button or Control Center: open listening.
    var talkNow = false
    let voice = PhoneVoice()

    private let link: NodeLink
    private let relay: RequestRelay
    /// Stops for another device's run that waited for the link to come back. A stop is safe to send late.
    private var pendingStops: Set<String> = []
    private var waitingReplies: [String: CheckedContinuation<String, Never>] = [:]
    private var waitingNonces: [String: CheckedContinuation<String?, Never>] = [:]
    private var active = true
    private var background: UIBackgroundTaskIdentifier = .invalid
    private var pushToken: String?
    /// Counts sign-outs, so work that started before one never lands after it.
    private var generation = 0

    private init() {
        link = NodeLink(token: { try await Services.installToken() },
                        proof: { try await DeviceKey.headers(purpose: "node", token: $0) }, hello: Remy.hello)
        relay = RequestRelay(send: { [link] in link.send($0) })
        link.onState = { [weak self] in self?.linked($0) }
        link.onMessage = { [weak self] in self?.receive($0) }
        relay.onSettle = { [weak self] id, text, _ in
            self?.replied(id: id, text: text, quiet: false, spoken: true, interrupted: text == RequestRelay.disconnected)
        }
        voice.onRequest = { [weak self] id, text in self?.request(id: id, text: text, via: "voice") }
    }

    static func hello() -> [String: Any] {
        ["type": "hello", "device": ["kind": "ios", "name": UIDevice.current.name, "remote": true] as [String: Any], "tools": [] as [Any],
         "time_zone": TimeZone.current.identifier, "runs": false, "capabilities": [RequestRelay.capability]]
    }

    // MARK: sign-in

    private var launching: Task<Void, Never>?

    /// Once per launch, from the window or from Siri when iOS starts Remy
    /// without one; a second caller waits for the first.
    func start() async {
        if launching == nil { launching = Task { await launch() } }
        await launching?.value
    }

    private func launch() async {
        guard phase == .starting else { return }
        #if DEBUG
        if let scene = Self.previewScene { return preview(scene) }
        #endif
        let signedIn = UserDefaults.standard.bool(forKey: "signedIn")
        do {
            account = try await AccountAPI.current(token: try await Services.installToken())
            phase = account == nil ? .signedOut : .ready
        } catch {
            phase = signedIn ? .ready : .signedOut
        }
        UserDefaults.standard.set(phase == .ready, forKey: "signedIn")
        if phase == .ready { link.start() } else { talkNow = false }
    }

    func signIn() async {
        let code = code.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !code.isEmpty, !signingIn else { return }
        signingIn = true
        signInError = nil
        defer { signingIn = false; waitingForAllow = false; fingerprint = nil }
        do {
            let token = try await Services.installToken()
            let device = ["kind": "ios", "name": UIDevice.current.name]
            var staleProof = false
            while account == nil {
                let redeemed: AccountAPI.Redeemed
                do {
                    redeemed = try await AccountAPI.redeem(code: code, device: device, token: token,
                                                           proof: try await DeviceKey.headers(purpose: "redeem", token: token))
                } catch let failure as AccountAPI.Failure where failure.code == "device_proof_invalid" && !staleProof {
                    staleProof = true
                    continue
                }
                staleProof = false
                switch redeemed {
                case .signedIn(let signedIn):
                    account = signedIn
                case .waiting(let until):
                    guard until > .now else { throw AccountAPI.Failure(status: 410, code: "used_up") }
                    if fingerprint == nil { fingerprint = try DeviceKey.fingerprint() }
                    waitingForAllow = true
                    try await Task.sleep(for: .seconds(3))
                }
            }
            self.code = ""
            UserDefaults.standard.set(true, forKey: "signedIn")
            phase = .ready
            link.start()
            await Notifications.ask()
        } catch {
            signInError = error.localizedDescription
        }
    }

    /// A link opened Remy: the Mac's QR fills in the code, which he still
    /// joins with a tap, so no link can put this iPhone in a home by itself.
    func open(_ url: URL) {
        if url.scheme == "remy", url.host == "talk" { return talkFromShortcut() }
        guard let code = AccountAPI.code(in: url) else { return }
        guard phase != .ready else { notice = "This iPhone is already signed in."; return }
        self.code = code
    }

    /// Before launch has signed in, it waits for Home to open.
    func talkFromShortcut() {
        guard phase != .signedOut else { return }
        talkNow = true
    }

    // MARK: the app's life

    func scene(active: Bool) {
        self.active = active
        #if DEBUG
        if Self.previewScene != nil { return }
        #endif
        guard phase == .ready else { return }
        if active {
            endBackground()
            link.start()
            if connection == .online { load() }
        } else {
            holdBriefly()
        }
    }

    /// In the background the link stays up only while something is still
    /// on its way (a reply, a yes), at most the time iOS gives, then closes.
    private func holdBriefly() {
        guard background == .invalid else { return }
        background = UIApplication.shared.beginBackgroundTask(withName: "remy.link") { [weak self] in
            self?.link.stop()
            self?.endBackground()
        }
        Task { [weak self] in
            for _ in 0..<50 {
                try? await Task.sleep(for: .seconds(0.5))
                guard let self, !self.active else { return }
                if self.working.isEmpty, self.waitingReplies.isEmpty, !self.voice.isOpen { break }
            }
            guard let self, !self.active, !self.voice.isOpen else { return }
            self.link.stop()
            self.endBackground()
        }
    }

    private func endBackground() {
        guard background != .invalid else { return }
        UIApplication.shared.endBackgroundTask(background)
        background = .invalid
    }

    private func linked(_ state: NodeLink.State) {
        connection = state
        if state == .signedOut { relay.reset() } else if state != .online { relay.disconnected() }
        switch state {
        case .online:
            load()
            let stops = pendingStops
            pendingStops.removeAll()
            stops.forEach(sendStop)
            if let pushToken { link.send(["type": "push.register", "token": pushToken, "env": Notifications.pushEnvironment]) }
        case .signedOut:
            generation += 1
            PushContent.forget()
            Services.forgetInstall()
            voice.end()
            feed = []
            feedLoaded = false
            confirm = nil
            answering = false
            pendingStops = []
            lines = []
            working = [:]
            weather = nil
            events = []
            calendarColors = [:]
            tasks = []
            devices = []
            drafting = []
            sending = []
            talkNow = false
            waitingReplies.values.forEach { $0.resume(returning: "Remy signed out on this iPhone. Open Remy to sign in again.") }
            waitingReplies = [:]
            waitingNonces.values.forEach { $0.resume(returning: nil) }
            waitingNonces = [:]
            UNUserNotificationCenter.current().removeAllDeliveredNotifications()
            UNUserNotificationCenter.current().removeAllPendingNotificationRequests()
            phase = .signedOut
            account = nil
            UserDefaults.standard.set(false, forKey: "signedIn")
        case .offline, .connecting:
            break
        }
    }

    func registered(pushToken token: String) {
        pushToken = token
        link.send(["type": "push.register", "token": token, "env": Notifications.pushEnvironment])
    }

    // MARK: asking

    private var serial = 0
    private func nextID(_ kind: String) -> String {
        serial += 1
        return "ios-\(kind)-\(serial)-\(UUID().uuidString.prefix(8))"
    }

    /// Typed in the app.
    func type(_ text: String) {
        let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        request(id: nextID("r"), text: text, via: "typed")
    }

    /// Siri's "Ask Remy": waits for the reply, or says it's still going.
    func ask(_ text: String) async -> String {
        if phase == .starting { await start() }
        guard phase == .ready else { return "Open Remy and sign in first." }
        link.start()
        let id = nextID("siri")
        request(id: id, text: text, via: "typed")
        let late = Task { [weak self] in
            try? await Task.sleep(for: .seconds(25))
            self?.resolveReply(id, "I'm still working on that. Open Remy to see how it's going.")
        }
        defer { late.cancel() }
        return await withCheckedContinuation { waitingReplies[id] = $0 }
    }

    private func request(id: String, text: String, via: String) {
        lines.append(Line(id: id + ":you", who: .you, text: text))
        working[id] = Work(step: "Thinking")
        relay.submit(id, ["type": "request", "id": id, "text": text, "via": via])
    }

    func stop() {
        for id in relay.stoppable { relay.stop(id) }
        link.send(["type": "stop"])
        voice.end()
    }

    func complete(_ task: TaskItem, done: Bool) {
        tasks = tasks.map { $0.id == task.id ? TaskItem(id: task.id, title: task.title, due: task.due, dueAllDay: task.dueAllDay, done: done, list: task.list) : $0 }
        var sent: [String: Any] = ["id": task.id, "title": task.title]
        if let list = task.list { sent["list"] = list }
        link.send(["type": "tasks.complete", "id": nextID("task"), "task": sent, "done": done])
    }

    /// A run another device started, from its in-app activity or its
    /// notice: Working on shows it with Stop until he stops it or an hour passes.
    func remoteStarted(run: String, text: String?) {
        working = working.filter { !$0.value.remote || $0.value.startedAt > .now.addingTimeInterval(-3600) }
        if let text, !text.isEmpty { working[run, default: Work(step: text, remote: true)].step = text }
        else if working[run] == nil { working[run] = Work(step: "A remote step was approved.", remote: true) }
    }

    /// Stop one run, from any device.
    /// The run stays, marked Stop requested and still stoppable, until the
    /// brain ends it: the brain doesn't answer a stop.
    /// A Stop for this iPhone's own request goes by its receipt, and any Stop made while the link is down
    /// goes out once it's back: stopping a run twice is harmless.
    func stop(run id: String) {
        working[id]?.stopRequested = true
        if relay.stop(id) { return }
        sendStop(id)
    }

    private func sendStop(_ id: String) {
        let sent = link.send(["type": "stop", "run": id]) { [weak self] _ in self?.pendingStops.insert(id) }
        if !sent { pendingStops.insert(id) }
    }

    /// The device stays listed until the brain's new `devices` list drops it.
    @discardableResult
    func remove(_ device: Device) -> Bool {
        guard link.send(["type": "device.remove", "id": nextID("remove"), "device": device.id]) else {
            notice = "Remy isn't connected, so \(device.name) wasn't removed. Try again in a moment."
            return false
        }
        return true
    }

    // MARK: the yes

    /// His tap in the app is the yes. A question that carries an approval
    /// challenge (buying or paying) is signed with this iPhone's approval key,
    /// which asks for Face ID first.
    /// `shown` is the question on the card he tapped: a yes never reaches
    /// a question that replaced it.
    func answer(_ shown: Confirm, yes: Bool) {
        guard !answering else { return }
        guard confirm == shown else {
            notice = "That question changed. Check it and answer again."
            return
        }
        answering = true
        if yes, shown.approval != nil {
            Task { await approve(shown) }
            return
        }
        sendAnswer(Self.answer(shown, yes: yes))
    }

    /// `confirm.answer` for his tap: a remote step echoes its exact `action`.
    private static func answer(_ confirm: Confirm, yes: Bool) -> [String: Any] {
        var answer: [String: Any] = ["type": "confirm.answer", "id": confirm.id, "yes": yes]
        if let action = confirm.action { answer["action"] = action }
        if confirm.remote { answer["source"] = "tap" }
        return answer
    }

    private func sendAnswer(_ answer: [String: Any]) {
        guard link.send(answer) else {
            answering = false
            notice = "Remy isn't connected, so nothing was sent. Try again in a moment."
            return
        }
    }

    private func approve(_ confirm: Confirm) async {
        guard let approval = confirm.approval, let expires = Self.text(approval.expires) else {
            answering = false
            notice = "Remy couldn't read that question. Ask again."
            return
        }
        let generation = generation
        func stillSignedIn() throws {
            guard generation == self.generation else { throw RemyError("This iPhone signed out, so nothing was sent.") }
        }
        do {
            try stillSignedIn()
            let install = try await Services.installID()
            let context = try await ApprovalKey.authenticate(reason: confirm.remote ? "Approve this on your \(confirm.device.map(Self.deviceLabel) ?? "other device")" : "Approve this payment")
            try stillSignedIn()
            if !ApprovalKey.registered {
                guard let nonce = await registrationNonce() else { throw RemyError("Remy couldn't set up approvals. Try again.") }
                try stillSignedIn()
                let made = try ApprovalKey.registration(nonce: nonce, install: install, context: context)
                guard link.send(["type": "approval_key.register", "id": nextID("key"), "alg": "es256", "key": made.key, "signature": made.signature]) else {
                    throw RemyError("Remy isn't connected, so nothing was sent.")
                }
            }
            guard self.confirm == confirm else { throw RemyError("That question changed, so nothing was sent.") }
            let signature = try ApprovalKey.approve(confirm: confirm.id, nonce: approval.nonce, requester: install, target: approval.target,
                                                    expires: expires, action: approval.action, context: context)
            var answer = Self.answer(confirm, yes: true)
            answer["signature"] = signature
            sendAnswer(answer)
        } catch {
            answering = false
            if (error as? LAError)?.code != .userCancel { notice = error.localizedDescription }
        }
    }

    private func registrationNonce() async -> String? {
        let id = nextID("challenge")
        guard link.send(["type": "approval_key.challenge", "id": id]) else { return nil }
        let timeout = Task { [weak self] in
            try? await Task.sleep(for: .seconds(10))
            self?.waitingNonces.removeValue(forKey: id)?.resume(returning: nil)
        }
        defer { timeout.cancel() }
        return await withCheckedContinuation { waitingNonces[id] = $0 }
    }

    /// A number exactly as the brain wrote it into the text it verifies.
    private static func text(_ value: JSONValue) -> String? {
        if let integer = value.integer { return String(integer) }
        return value.string
    }

    static func deviceLabel(_ prefix: String) -> String {
        switch prefix.prefix(2) {
        case "pc": "PC"
        case "tv": "TV"
        case "ip": "iPhone"
        default: "Mac"
        }
    }

    // MARK: Home

    /// Home's reads, and the last few turns, so a reply that came while the
    /// phone was away still shows.
    func load() {
        link.send(["type": "feed.get", "id": nextID("feed")])
        link.send(["type": "history.get", "id": nextID("history"), "limit": 6])
        let today = Calendar.current.startOfDay(for: .now)
        let tomorrow = Calendar.current.date(byAdding: .day, value: 1, to: today) ?? today
        link.send(["type": "calendar.get", "id": nextID("calendar"),
                   "from": Int(today.timeIntervalSince1970 * 1000), "to": Int(tomorrow.timeIntervalSince1970 * 1000)])
        link.send(["type": "tasks.get", "id": nextID("tasks")])
        link.send(["type": "devices.list", "id": nextID("devices")])
    }

    func draft(_ item: FeedItem) {
        guard !drafting.contains(item.id) else { return }
        drafting.insert(item.id)
        if !link.send(["type": "feed.draft", "id": nextID("draft"), "items": [item.id]]) { drafting.remove(item.id) }
    }

    /// His Send in the reply sheet: the tap is the yes for this send.
    func send(_ item: FeedItem, text: String) {
        let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, !sending.contains(item.id) else { return }
        sending.insert(item.id)
        if !link.send(["type": "feed.send", "id": nextID("send"), "replies": [["item": item.id, "text": text]]]) {
            sending.remove(item.id)
            notice = "Remy isn't connected, so nothing was sent."
        }
    }

    func done(_ item: FeedItem) {
        feed.removeAll { $0.id == item.id }
        link.send(["type": "feed.act", "id": nextID("act"), "item": item.id, "action": "done"])
    }

    func snooze(_ item: FeedItem) {
        feed.removeAll { $0.id == item.id }
        let tomorrow = Calendar.current.date(byAdding: .hour, value: 20, to: .now) ?? .now
        link.send(["type": "feed.act", "id": nextID("act"), "item": item.id, "action": "snooze", "until": Int(tomorrow.timeIntervalSince1970 * 1000)])
    }

    #if DEBUG
    static func previewing(_ scene: String) -> Remy {
        let remy = Remy()
        remy.preview(scene)
        return remy
    }

    /// The voice state a still shows, since a preview never opens a session.
    var previewVoice: PhoneVoice.State?

    func showPreview(phase: Phase, connection: NodeLink.State = .online, feed: [FeedItem] = [], confirm: Confirm? = nil, lines: [Line] = [],
                     working: [String: Work] = [:], weather: Weather? = nil, events: [CalEvent] = [], colors: [String: String] = [:],
                     tasks: [TaskItem] = [], devices: [Device] = [], voice: PhoneVoice.State? = nil) {
        self.phase = phase
        self.feed = feed
        feedLoaded = true
        self.confirm = confirm
        self.lines = lines
        self.working = working
        self.weather = weather
        self.events = events
        calendarColors = colors
        self.tasks = tasks
        self.devices = devices
        previewVoice = voice
        self.connection = connection
    }
    #endif

    // MARK: from the brain

    private func receive(_ message: JSONValue) {
        guard let message = relay.handle(message) else { return }
        switch message["type"]?.string {
        case "reply":
            guard let id = message["id"]?.string else { return }
            let quiet = message["quiet"]?.bool == true
            let resumed = message["resumed"]?.bool == true
            replied(id: id, text: message["text"]?.string ?? "", quiet: quiet, spoken: !quiet && !resumed,
                    privately: message["private"]?.bool == true, resumed: resumed)
        case "ended":
            guard let id = message["id"]?.string else { return }
            working[id] = nil
            resolveReply(id, "")
        case "status":
            guard let id = message["id"]?.string, var work = working[id] else { return }
            if let step = message["step"]?.string, !step.isEmpty { work.step = step }
            work.label = message["label"]?.string ?? work.label
            work.slot = message["slot"]?.number.map(Int.init) ?? work.slot
            work.device = message["device"]?.string ?? work.device
            work.stuck = message["stuck"]?.string
            if let started = message["started_at"]?.number { work.startedAt = started.brainDate }
            working[id] = work
        case "activity":
            guard let item = message["item"], let run = item["stop"]?.string else { return }
            remoteStarted(run: run, text: item["text"]?.string)
        case "weather":
            if let forecast = try? message.decode(Weather.self) { weather = forecast }
        case "calendar":
            if let list = try? message["events"]?.decode([CalEvent].self) {
                events = list.filter { $0.allDay != true }.sorted { $0.start < $1.start }
            }
            for source in (try? message["calendars"]?.decode([CalendarSource].self)) ?? [] {
                calendarColors[source.id] = source.color
            }
        case "tasks":
            if let list = try? message["tasks"]?.decode([TaskItem].self) { tasks = list }
        case "devices":
            if let list = try? message["devices"]?.decode([Device].self) { devices = list }
        case "confirm":
            guard let confirm = try? message.decode(Confirm.self) else { return }
            self.confirm = confirm
            answering = false
            if !active { Notifications.post(confirm) }
        case "confirm.cleared":
            guard let id = message["id"]?.string else { return }
            Notifications.clear(confirm: id)
            if confirm?.id == id {
                if message["outcome"]?.string == "expired" { notice = "That question timed out, so nothing happened." }
                confirm = nil
                answering = false
            }
        case "feed":
            if let items = try? message["items"]?.decode([FeedItem].self) {
                feed = items.sorted { ($0.rank ?? .max, -$0.at) < ($1.rank ?? .max, -$1.at) }
                feedLoaded = true
                drafting.formIntersection(feed.filter { $0.draft == nil }.map(\.id))
                sending.removeAll()
            }
            if let failed = message["failed"]?.array?.first?["error"]?.string { notice = failed }
        case "error":
            if let id = message["id"]?.string {
                if id.contains("-send-") { sending.removeAll() }
                if id.contains("-draft-") { drafting.removeAll() }
                if id.contains("-remove-") {
                    notice = "Remy couldn't remove that device, so it's still in your home. Try again in a moment."
                    link.send(["type": "devices.list", "id": nextID("devices")])
                    return
                }
            }
            if ["approval_key_required", "approval_key_invalid"].contains(message["error"]?.string) {
                ApprovalKey.registered = false
            }
            notice = message["error"]?.string
        case "push.registered":
            guard let key = message["key"]?.string else { return }
            let generation = generation
            Task { [weak self] in
                guard self?.generation == generation, let install = try? await Services.installID(), self?.generation == generation else { return }
                PushContent.save(key: key, install: install)
            }
        case "approval_key.registered":
            ApprovalKey.registered = true
        case "approval_key.challenge":
            guard let id = message["id"]?.string else { return }
            waitingNonces.removeValue(forKey: id)?.resume(returning: message["nonce"]?.string)
        case "history":
            let turns = message["turns"]?.array ?? []
            let seen = Set(lines.map(\.id))
            let missed = turns.compactMap { turn -> Line? in
                guard let id = turn["id"]?.string, let text = turn["text"]?.string, !text.isEmpty, !seen.contains(id) else { return nil }
                return Line(id: id, who: turn["who"]?.string == "remy" ? .remy : .you, text: text)
            }
            if lines.isEmpty { lines = missed }
        case "call":
            guard let id = message["id"]?.string else { return }
            link.send(["type": "result", "id": id, "ok": false, "error": "This iPhone has no tool by that name."])
        default:
            break
        }
    }

    private func replied(id: String, text: String, quiet: Bool, spoken: Bool, privately: Bool = false,
                         interrupted: Bool = false, resumed: Bool = false) {
        working[id] = nil
        voice.reply(to: id, text: text, quiet: !spoken)
        let line = Line(id: id + (interrupted ? ":disconnected" : ":remy"), who: .remy, text: text)
        let visible = !text.isEmpty && !quiet
        if !interrupted, let warning = lines.firstIndex(where: { $0.id == id + ":disconnected" }) {
            if visible { lines[warning] = line } else { lines.remove(at: warning) }
        } else if visible {
            lines.append(line)
        }
        let waited = waitingReplies[id] != nil
        resolveReply(id, text)
        if !active, !waited, !quiet, !privately, !resumed, !text.isEmpty { Notifications.post(reply: id) }
    }

    private func resolveReply(_ id: String, _ text: String) {
        waitingReplies.removeValue(forKey: id)?.resume(returning: text.isEmpty ? "Done." : text)
    }

}
