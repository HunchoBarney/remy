import AppKit
import CoreFoundation
import WebKit

/// What the Home window says and hears. Brain messages pass through
/// BrainLink unchanged, on its one socket; the Mac answers its own (agenda,
/// settings, permissions, voice). Until the brain sends Home's chat turns and
/// questions itself, the Mac makes them from the brain's replies.
@MainActor
final class HomeLink {
    typealias Forward = (_ message: [String: Any], _ failed: @escaping () -> Void) -> Void

    /// Home's requests the brain answers. Anything else stays on the Mac.
    private static let toBrain: Set<String> = [
        "bots.get", "bots.change",
        "core.get", "core.change", "core.watch", "core.fetch",
        "history.get", "history.delete", "memory.list", "memory.update", "memory.forget", "memory.learning",
        "apps.list", "apps.connect", "apps.remove", "apps.catalog", "feed.get", "feed.act", "feed.draft", "feed.send",
        "feed.review", "feed.review.cancel", "feed.submit", "mail.review", "mail.review.cancel", "mail.submit",
        "did.get",
        "feed.mutes", "feed.unmute", "quick.pin", "quick.remove", "place.set", "suggestions.get", "suggestion.act",
        "suggestions.settings", "suggestion.feedback", "catchup.get", "task.errand", "task.errand.cancel", "task.help", "feed.detail", "feed.find", "calendar.find", "event.rsvp", "event.open", "event.save", "event.delete", "run.review", "usage.get",
        "devices.link", "devices.list", "device.remove", "device.nickname", "runners.invite", "runners.remove", "billing.open", "hosted.settings", "weather.get", "activity.undo", "scan.status", "scan.retry",
        "mail.accounts", "mail.list", "mail.thread", "mail.body", "mail.file", "mail.label", "mail.change", "mail.send", "mail.unsend",
        "mail.outbox", "mail.outbox.item", "mail.outbox.clear", "mail.draft.save", "mail.draft.discard", "mail.upload", "mail.help",
        "phone.get", "phone.set", "phone.ring", "phone.call.shown", "phone.call.get", "phone.call.answer", "phone.call.stop", "phone.call.delete",
        "phone.call.reply", "phone.request.answer",
        "whoop.status", "whoop.connect", "whoop.disconnect", "whoop.day",
    ]
    /// Reads Home makes on its own: while the brain is out of reach they just
    /// come back empty, since Home already shows it's connecting.
    private static let loads: Set<String> = ["history.get", "memory.list", "apps.list", "feed.get", "feed.mutes", "feed.detail", "feed.find", "calendar.find", "event.open", "suggestions.get", "calendar.get", "tasks.get", "usage.get", "devices.list", "weather.get", "phone.get",
                                              "mail.accounts", "mail.list", "mail.thread", "mail.body", "mail.outbox", "mail.file"]

    let window: HomeWindow
    /// `card`: the waiting card he was looking at as he typed.
    var ask: ((_ id: String, _ text: String, _ receipt: Bool, _ card: String?) -> Void)?
    /// Answers the brain's question under the given request id, which Home
    /// marks as its own so the reply is never spoken.
    var answer: ((_ id: String, _ yes: Bool) -> Void)?
    /// Stops one agent run by its id, or every run when nil.
    var stop: ((String?) -> Void)?
    var listen: (() -> String?)?
    /// The app window's talk button (`AppVoice`), nil unless this Mac offers it: whether it shows, and pressing it on or off.
    var talk: (available: () -> Bool, press: (_ on: Bool) async -> String?, wake: () -> (on: Bool, listening: Bool), setWake: (_ on: Bool) async -> String?)?
    private var talking = AppVoice.Shown()
    var permissionsChanged: (() -> Void)?
    var pause: ((Bool) -> Void)?
    /// Listen for "Hey Remy" on this Mac, and its switch.
    var wake: (() -> Bool)?
    var setWake: ((Bool) -> Void)?
    /// Eye tracking's settings, its one toggle and its calibration.
    var eyes: (() -> [String: Any]?)?
    var setEyes: ((Bool) -> Void)?
    var calibrateEyes: (() -> Void)?
    /// Labs' TV settings, nil when the brain doesn't offer TV control to this home.
    var tv: (() -> [String: Any]?)?
    /// Home's TV setup requests: tv.settings, tv.scan, tv.pair, tv.code, tv.cancel and tv.forget.
    var tvRequest: ((_ type: String, _ message: [String: Any]) -> Void)?
    /// Settings' native part (SettingsSnapshot), and its switches.
    var native: (() -> SettingsSnapshot)?
    var setNative: ((SettingsSnapshot.Key, Bool) throws -> Void)?
    /// Sparkle's Check for Updates; false when this build has no update feed.
    var checkUpdates: (() -> Bool)?
    var exportLogs: (() -> Void)?
    /// Signs this Mac out, deletes its token and shows sign-in.
    var signOut: (() async -> Account.SignOut)?
    /// Signed out or signing out: Home looks up no account.
    var held: (() -> Bool)?
    /// Who this Mac is signed in as: GET v1/account, which registers an install token when none is stored.
    var accountDetails: @MainActor () async -> [String: Any]? = { await Account.details() }
    var remove: (() -> Void)?

    let brain: BrainLink
    /// When the Mac next tries Remy's servers, while they're out of reach.
    private var retryAt: Date?
    private let forward: Forward
    /// Set by the first Home message from the brain: from then on it sends
    /// Home's turns and questions itself.
    private var brainSpeaks = false
    private enum TypedRequest { case home, mailOffer }
    private var typed: [String: TypedRequest] = [:]
    private var asked: [String: (text: String, at: Int, noHistory: Bool, aim: [String: Any]?)] = [:]
    private(set) var sessionChat: [(conversation: String, turns: [[String: Any]])] = []
    /// The brain's open question, and the run it holds up.
    private var question: (id: String, run: String, title: String)?
    private var confirmations: [String: [String: Any]] = [:]
    private var retiredConfirmations: [String: Int] = [:]
    /// Every card the brain has asked with and not cleared, on screen or not: when it expires and the run that asked.
    private var cards: [String: (expires: Int, run: String?)] = [:]
    /// The cards he answered whose answer the brain hasn't settled: `waiting` until the connection it went out on ends.
    private struct Answer {
        let card: [String: Any]
        let request = "home-" + UUID().uuidString
        var waiting = true
    }
    private var answers: [String: Answer] = [:]
    /// Shows the page a card, or what became of one. Tests replace it.
    lazy var showCard: ([String: Any]) -> Void = { [window] in window.send($0) }
    private static let alreadyAnswered = "Your answer to that was already sent. Check whether it went through before asking again."
    /// The brain's word for a message it dropped before looking at it (TOO_FAST in brain/src/index.ts).
    private static let tooFast = "Too many requests at once. Try again in a moment."
    private var voiceState = "standby"
    /// This talk's requests, by this Mac's ids and by the brain's.
    private var askedInTalk: Set<String> = []
    private(set) var said: [String] = []
    private var saidAim: String?
    /// The page that last said where his words go.
    private var aimed: Int?
    /// Where it said they go, which each request keeps from when he spoke (`asked`), and the last of these the brain was
    /// sent. What he says around a drop can leave before the page hears that the brain is back, so where it goes is sent
    /// ahead of it unless the brain was last sent the same. One it never answered may be lost with the connection.
    private var aim: [String: Any]?
    private var aimSent: (name: String?, id: String?, answered: Bool)?
    private(set) var features: [String]?
    lazy var showHandshake: ([String: Any]) -> Void = { [window] in window.send($0) }
    /// The brain sends its place once, as it connects; Home may open later.
    private var place: [String: Any]?
    /// What the Mac has made from the brain's replies, replayed when Home
    /// opens: a window that was shut, or reopened, would otherwise miss it.
    private(set) var made: [[String: Any]] = []
    private(set) var activity: [[String: Any]] = []
    private var paused = false
    /// Bumped when Home forgets a home, so an account lookup from before can't write its name back.
    private var homeSession = 0
    /// Which Home a card's yes was given in: new whenever the account
    /// changes, sent in settings, and checked before each card write.
    private(set) var homeEpoch = UUID().uuidString
    /// An opaque key for the signed-in account, so Home keeps a card
    /// preference per account and never carries it into another one.
    private(set) var accountKey: String?
    var onReminderAccount: ((String) -> Void)?
    /// Card write keys this Mac has started, so a repeat never starts a second add.
    private var claimed: Set<String> = []
    /// Who this Mac is signed in as, read from the brain when Home starts.
    private(set) var signedIn: SettingsSnapshot.SignedIn?
    /// The Mac's calendars and Reminders, and the range Home last showed.
    let eventKit: HomeEventKit
    /// Files on their way into a mail he's writing.
    private let mailFiles = HomeMailFiles()
    /// The drive to the next event's place, for Home's Leave by.
    var travelTime = TravelTime()
    private(set) var range: (from: Int, to: Int)?
    var eventKitObserver: NSObjectProtocol?
    var eventKitRevision = 0
    private var showingContacts = false
    /// Home's Working on: each request's run from the moment it's asked, with
    /// the brain's step, stage and changes and the Mac's latest screenshot of
    /// what Remy is driving. The newest 12 are kept for a window that opens later.
    private(set) var runs: [String: [String: Any]] = [:]
    private var runOrder: [String] = []
    private var lastFrame = ContinuousClock.now - .seconds(2)

    init(brain: BrainLink, forward: Forward? = nil, defaults: UserDefaults = .standard, eventKit: HomeEventKit? = nil) {
        self.brain = brain
        window = HomeWindow(appOnly: brain.appOnly)
        self.forward = forward ?? brain.forward
        self.defaults = defaults
        self.eventKit = eventKit ?? HomeEventKit(defaults: defaults)
        mailFiles.say = { [weak self] message in self?.window.send(message) }
        window.onMessage = { [weak self] message in self?.receive(message) }
        window.savedHomeKey = { [weak self] in self?.savedHomeKey() }
        window.notes.identity = { [weak self] in self?.notesIdentity() }
        window.codeAccount = { [weak self] in self?.codeAccount() }
    }

    // MARK: the saved Home

    let defaults: UserDefaults

    /// This Mac's own sign-in, read from its Keychain when a page loads. Tests replace it.
    var localSignIn: @MainActor () -> String? = { Services.storedInstallToken }

    /// Makes every saved Home unusable, durably and before anything else, then
    /// clears the open page and purges the stored copy. What the Mac keeps for
    /// a page that opens later (chats, runs and their screenshots, receipts,
    /// a pending question, the place) goes too, so none of it replays.
    func forgetSavedHome() {
        clearSavedIdentity()
        runs = [:]
        runOrder = []
        sessionChat = []
        made = []
        clearActivity()
        typed = [:]
        asked = [:]
        question = nil
        confirmations.removeAll()
        retiredConfirmations.removeAll()
        cards.removeAll()
        answers.removeAll()
        place = nil
        window.forgetSavedHome()
        brain.runner?.accountChanged()
        window.send(["type": "activity", "items": activity])
    }

    func isTyped(_ id: String) -> Bool { typed[id] != nil }

    func paused(_ on: Bool) {
        paused = on
        window.send(["type": "paused", "paused": on])
    }

    // MARK: from the Mac

    /// The connection ended: no card can be answered until the brain sends it again.
    private func hideConfirmations() {
        for id in Set(confirmations.keys).union(answers.filter { $0.value.waiting }.keys) {
            showCard(["type": "confirm.cleared", "id": id, "outcome": "expired"])
        }
        confirmations.removeAll()
        for id in answers.keys { answers[id]?.waiting = false }
    }

    /// He stopped `run`, or everything: its card never comes back, and a yes already given starts nothing here, even if the
    /// brain goes on before the Stop gets there. A card whose run isn't known yet may be this one's, so it goes too.
    private func retireConfirmations(of run: String?) {
        if run == nil { brain.chatTools?.consent.clear() }
        let going = run.flatMap { runs[$0] } != nil
        for (id, card) in cards where run == nil || card.run == run || answers[id]?.request == run || (going && card.run == nil) {
            brain.chatTools?.cleared(id)
            retire(id)
            showCard(["type": "confirm.cleared", "id": id, "outcome": "expired"])
        }
    }

    private func retire(_ id: String) {
        confirmations[id] = nil
        answers[id] = nil
        if let card = cards.removeValue(forKey: id) { retiredConfirmations[id] = card.expires }
    }

    /// Whether the brain takes this card down before its step runs, so a card it sends again was never answered. That is a
    /// connected app's send, delete or payment. A step on this Mac carries `question`; a Gmail cleanup, and anything else
    /// that can still be running, is `other`.
    private static func repeatable(_ card: [String: Any]) -> Bool {
        card["question"] == nil && card["breakdown"] == nil && ["send", "delete", "pay"].contains(card["kind"] as? String ?? "")
    }

    /// The answer to `id` that went out as `request` failed. Puts the card back when another tap is safe: the answer never
    /// left (`unsent`), or the card is `repeatable`. False when Home already says what became of it.
    private func takeBack(_ id: String, _ request: String, unsent: Bool) -> Bool {
        guard let answer = answers[id], answer.request == request, answer.waiting else { return false }
        guard unsent || Self.repeatable(answer.card) else {
            showCard(["type": "error", "id": id, "error": Self.alreadyAnswered])
            return false
        }
        guard let card = cards[id], card.expires > now else {
            retire(id)
            showCard(["type": "confirm.cleared", "id": id, "outcome": "expired"])
            return false
        }
        answers[id] = nil
        confirmations[id] = answer.card
        showCard(answer.card)
        return true
    }

    /// The reply that ends a run with a card says the card's question, or for a step on this Mac, to tap Approve for it.
    private func noteCard(from run: String, saying text: String) {
        for (id, card) in confirmations.merging(answers.mapValues(\.card), uniquingKeysWith: { $1 }) where card["run"] == nil {
            guard let prompt = card["prompt"] as? String, text == prompt || text.hasPrefix(prompt.prefix { $0 != "?" } + ". Tap Approve ") else { continue }
            cards[id]?.run = run
        }
    }

    func connected(_ up: Bool) {
        if !up {
            features = nil
            if aimSent?.answered == false { aimSent = nil }
            hideConfirmations()
            typed = typed.filter { $0.value != .mailOffer }
        }
        if up { retryAt = nil }
        showHandshake(connection(up))
    }

    private func connection(_ up: Bool) -> [String: Any] {
        let up = up && features != nil
        guard !up, let retryAt else { return ["type": "connection", "state": up ? "online" : "connecting"] }
        return ["type": "connection", "state": "connecting", "retry_at": Int((retryAt.timeIntervalSince1970 * 1000).rounded())]
    }

    /// While Remy's servers are out of reach: when the Mac tries again, for Home's "Retrying in 10 s".
    func retrying(at date: Date) {
        retryAt = date
        showHandshake(connection(false))
    }

    func show(_ state: RemyState) {
        let voice = switch state {
        case .listening: "listening"
        case .thinking, .acting: "thinking"
        default: "standby"
        }
        guard voice != voiceState else { return }
        voiceState = voice
        window.send(["type": "voice", "state": voice])
    }

    /// The talk button's conversation: its phase, what he's saying as he says it, and why it ended if it failed.
    func show(_ talk: AppVoice.Shown) {
        let opens = talking.phase == .standby && talk.phase != .standby
        talking = talk
        if opens { (askedInTalk, said) = ([], []) }
        sendTalk()
        // Until a page has said where his words go, the brain would still use the last one's conversation.
        guard opens, aimed != window.page else { return }
        let new: [String: Any] = ["type": "core.watch", "id": "core-talk-" + UUID().uuidString, "logs": [String](), "talk": NSNull(), "aim": UUID().uuidString]
        aim = new
        send(aim: new)
    }

    private func send(aim: [String: Any]) {
        guard features?.contains(BrainLink.coreCapability) == true else { return }
        sending(aim)
        forward(aim) {}
    }

    /// The name of his move, which every message about it carries (docs/core-protocol.md, "Talking").
    private func nameOf(_ aim: [String: Any]) -> String? { (aim["aim"] ?? aim["id"]) as? String }

    private func sending(_ aim: [String: Any]) {
        let name = nameOf(aim)
        aimSent = (name, aim["id"] as? String, aimSent?.answered == true && aimSent?.name == name)
    }

    /// A spoken request is leaving, maybe again after a drop. The name the brain knows it by also names the conversation it starts.
    func spoke(id: String, as request: String) {
        let aim = asked[id]?.aim, name = aim.flatMap(nameOf)
        if let aim, name != aimSent?.name { send(aim: aim) }
        // Only what he said where he still is, so that the page doesn't open a conversation he moved on from.
        guard askedInTalk.remove(id) != nil, aim?["talk"] as? NSObject == self.aim?["talk"] as? NSObject else { return }
        if name != saidAim { said = [] }
        saidAim = name
        said.append(request)
        sendTalk()
    }

    private func sendTalk() {
        var message: [String: Any] = ["type": "voice", "state": talking.phase.rawValue, "partial": talking.partial, "said": said]
        if let error = talking.error { message["error"] = error }
        window.send(message)
    }

    /// A request on its way to the brain or the Mac's own lane, spoken or typed.
    func requested(id: String, text: String) {
        if talking.phase != .standby { askedInTalk.insert(id) }
        let at = asked[id]?.at ?? now
        asked[id] = (text, at, false, aim)
        update(run: id, ["title": text, "state": "running", "started_at": at])
        guard !brainSpeaks, !isTyped(id) else { return }
        make(["type": "turn", "turn": turn(id: id, who: "you", text: text, at: at, via: "voice")])
    }

    /// A command the Mac heard and ran itself, with no session: shown only
    /// once it worked. A failed one shows nothing here: Live takes the same
    /// breath, and its delegation shows the request once.
    func ranOnMac(id: String, text: String, reply: String, ok: Bool) {
        guard ok else { return }
        requested(id: id, text: text)
        replied(id: id, text: reply, state: "done")
    }

    /// The brain's progress on a request. A status after the reply carries the
    /// run's changes, for Home's review card.
    func status(_ message: JSONValue) {
        guard let object = message.foundation as? [String: Any], let id = object["id"] as? String else { return }
        var patch: [String: Any] = ["stuck": object["stuck"] ?? NSNull()]
        for key in ["started_at", "stage", "changes", "label", "slot"] { if let value = object[key] { patch[key] = value } }
        if let step = object["step"] as? String, !step.isEmpty { patch["step"] = step }
        if runs[id] == nil {
            guard object["changes"] != nil else { return }
            patch["state"] = "done"
        }
        update(run: id, patch)
    }

    /// The page Remy is driving, as the running run's thumbnail: the Mac's own
    /// latest screenshot, scaled down, at most once a second and only while
    /// Home is open. It never leaves the Mac.
    /// With several runs going, each frame goes to the run that took it.
    func frame(_ png: String, run: String? = nil) {
        guard window.webView != nil, ContinuousClock.now - lastFrame >= .seconds(1),
              let id = run.flatMap({ runs[$0] != nil ? $0 : nil }) ?? runOrder.last(where: { runs[$0]?["state"] as? String == "running" }),
              let data = Data(base64Encoded: png), let image = NSImage(data: data), image.size.width > 0 else { return }
        lastFrame = .now
        let size = NSSize(width: 480, height: (480 * image.size.height / image.size.width).rounded())
        guard let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: Int(size.width), pixelsHigh: Int(size.height), bitsPerSample: 8,
                                            samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)
        else { return }
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: bitmap)
        image.draw(in: NSRect(origin: .zero, size: size))
        NSGraphicsContext.restoreGraphicsState()
        guard let jpeg = bitmap.representation(using: .jpeg, properties: [.compressionFactor: 0.6]) else { return }
        update(run: id, ["frame": "data:image/jpeg;base64," + jpeg.base64EncodedString()])
    }

    private func update(run id: String, _ patch: [String: Any]) {
        var run = runs[id] ?? ["id": id, "title": asked[id]?.text ?? "Working", "app": "", "device": "Mac", "state": "running"]
        for (key, value) in patch { run[key] = value is NSNull ? nil : value }
        runs[id] = run
        runOrder = runOrder.filter { $0 != id } + [id]
        if runOrder.count > 12 { runs[runOrder.removeFirst()] = nil }
        window.send(run.merging(["type": "run"]) { $1 })
    }

    /// A newer request replaced this run, so it ended without a reply: its card stops instead of running on.
    func replaced(id: String) {
        typed.removeValue(forKey: id)
        asked.removeValue(forKey: id)
        guard runs[id] != nil else { return }
        update(run: id, ["state": "stopped", "step": "Replaced", "stuck": NSNull()])
    }

    func replyWithoutHistory(id: String) {
        if isTyped(id) || brain.appOnly { asked[id]?.noHistory = true }
    }

    func replied(id: String, text: String, state: String, onMac: Bool = false) {
        if brain.appOnly, state == "confirm" { noteCard(from: id, saying: text) }
        let wasTyped = typed.removeValue(forKey: id) != nil
        let request = asked.removeValue(forKey: id)
        let ended = state == "error" ? "failed" : state == "confirm" ? "waiting" : "done"
        if runs[id] != nil { update(run: id, ["state": ended, "stuck": NSNull()]) }
        /// He may have stopped talking since, so what went wrong with something he said is in the chat too.
        if let request, wasTyped ? onMac || request.noHistory : request.noHistory && state == "error" {
            let conversation = "mac-local-" + id
            let turns = [
                turn(id: id, who: "you", text: request.text, at: request.at, via: wasTyped ? "typed" : "voice", conversation: conversation),
                turn(id: id + ".remy", who: "remy", text: text, at: now, conversation: conversation),
            ]
            if sessionChat.count == 100 {
                let evicted = sessionChat.removeFirst()
                window.send(["type": "history.deleted", "turns": evicted.turns.compactMap { $0["id"] as? String }])
            }
            sessionChat.append((conversation, turns))
            for turn in turns { window.send(["type": "turn", "turn": turn]) }
            return
        }
        guard !brainSpeaks else { return }
        if wasTyped, let request {
            make(["type": "turn", "turn": turn(id: id, who: "you", text: request.text, at: request.at, via: "typed")])
        }
        make(["type": "turn", "turn": turn(id: id + ".remy", who: "remy", text: text, at: now)])
        let run = request.map { (id, $0.text) } ?? question.map { ($0.run, $0.title) }
        if let run, run.0 != id { update(run: run.0, ["title": run.1, "state": ended]) }
        if let question { make(["type": "confirm.cleared", "id": question.id, "outcome": "expired"]) }
        question = nil
        guard state == "confirm", let run else { return }
        question = ("confirm-" + id, run.0, run.1)
        make(["type": "confirm", "id": "confirm-" + id, "prompt": text, "kind": "other", "expires_at": now + 300_000])
    }

    func fromBrain(_ message: JSONValue) {
        guard var object = message.foundation as? [String: Any], !mailFiles.answered(object) else { return }
        brainSpeaks = true
        made = []
        if let aimSent, let id = object["id"] as? String, id == aimSent.id { self.aimSent?.answered = true }
        switch object["type"] as? String {
        case "features":
            guard let types = object["types"] as? [String] else { return }
            let first = features == nil
            features = types
            showHandshake(object)
            if first, brain.connected { showHandshake(connection(true)) }
            return
        case "place": place = object
        case "calendar", "tasks": object["part"] = "brain"
        case "activity":
            if let item = object["item"] as? [String: Any] { rememberActivity(item) }
        case "error":
            if let id = object["id"] as? String {
                if typed[id] == .mailOffer { typed[id] = nil }
                if object["error"] as? String == Self.tooFast, let answer = answers[id] { _ = takeBack(id, answer.request, unsent: true) }
            }
        case "confirm" where brain.appOnly:
            retiredConfirmations = retiredConfirmations.filter { $0.value > now }
            guard let id = object["id"] as? String, retiredConfirmations[id] == nil, object["remote"] as? Bool != true,
                  let expires = object["expires_at"] as? NSNumber, expires.intValue > now else { return }
            cards = cards.filter { $0.value.expires > now }
            answers = answers.filter { cards[$0.key] != nil }
            cards[id] = (expires.intValue, (object["run"] as? String).map(brain.localID) ?? cards[id]?.run)
            if let answer = answers[id] {
                guard !answer.waiting else { return }
                guard Self.repeatable(object) else {
                    return showCard(["type": "error", "id": id, "error": Self.alreadyAnswered])
                }
                answers[id] = nil
            }
            confirmations[id] = object
            return showCard(object)
        case "confirm.cleared":
            if let id = object["id"] as? String { retire(id) }
            let outcome = object["outcome"] as? String == "yes" ? "done" : "stopped"
            for id in runOrder where runs[id]?["state"] as? String == "waiting" { update(run: id, ["state": outcome]) }
        default: break
        }
        window.send(object)
    }

    // MARK: from the page

    private func receive(_ message: [String: Any]) {
        guard let type = message["type"] as? String else { return }
        let id = message["id"] as? String ?? ""
        if type == "core.watch", message["talk"] != nil {
            aimed = window.page
            aim = message
            if features != nil { sending(message) }
        }
        /// The run a card's yes continues when the brain keeps the same one (docs/node-protocol.md, request receipts).
        var answering: String?
        if brain.appOnly {
            guard held?() != true else { return }
            let allowed: Bool
            switch type {
            case "confirm.answer":
                if answers[id] != nil {
                    return showCard(["type": "error", "id": id, "error": Self.alreadyAnswered])
                }
                guard !paused, brain.connected, Self.wakeSetting(message["yes"]) != nil,
                      let card = confirmations.removeValue(forKey: id),
                      let expiry = card["expires_at"] as? NSNumber, expiry.intValue > now else {
                    return window.send(["type": "confirm.cleared", "id": id, "outcome": "expired"])
                }
                answers[id] = Answer(card: card)
                answering = card["run"] as? String
                allowed = true
            case "voice.start", "voice.stop", "wake.settings":
                let on = type == "wake.settings" ? Self.wakeSetting(message["on"]) : type == "voice.start"
                guard let talk, let on, !on || talk.available() else {
                    allowed = false
                    break
                }
                let page = window.page
                Task {
                    guard !on || window.page == page else { return }
                    let reason = type == "wake.settings" ? await talk.setWake(on) : await talk.press(on)
                    if type == "wake.settings" { settingsChanged() }
                    if let reason {
                        window.send(["type": "error", "id": id, "error": reason])
                    } else {
                        ok(id)
                    }
                }
                return
            case "eyes.settings", "eyes.calibrate": allowed = false
            case "settings.set": allowed = ["login", "crash_reports"].contains(message["key"] as? String ?? "")
            case "permission.request": allowed = ["Calendar", "Reminders", "Notifications"].contains(message["app"] as? String ?? "")
            default: allowed = true
            }
            guard allowed else { return window.send(["type": "error", "id": id, "error": "That setting isn't available in this version of Remy."]) }
        }
        if type == "memory.remember" {
            guard let identity = notesIdentity(), identity.session == message["session"] as? String,
                  features?.contains(type) == true, let text = message["text"] as? String, (1...500).contains(text.utf16.count)
            else { return window.send(["type": "error", "id": id, "error": "Memory is unavailable."]) }
            return forward(["type": type, "id": id, "text": text]) { [weak self] in
                self?.window.send(["type": "error", "id": id, "error": "Remy couldn't confirm the save. Check Memory before trying again."])
            }
        }
        if type == "history.delete", let conversation = message["conversation"] as? String, conversation.hasPrefix("mac-local-") {
            let turns = sessionChat.first(where: { $0.conversation == conversation })?.turns ?? []
            sessionChat.removeAll { $0.conversation == conversation }
            window.send(["type": "history.deleted", "id": id, "turns": turns.compactMap { $0["id"] as? String }])
            return
        }
        if type == "mail.attach" {
            guard let request = mailFiles.take(message) else { return window.send(["type": "error", "id": id, "error": "That file can't be attached"]) }
            return forward(request) { [weak self] in
                self?.mailFiles.drop(id)
                self?.window.send(["type": "error", "id": id, "error": "Remy can't reach its home right now."])
            }
        }
        if Self.toBrain.contains(type) || (brainSpeaks && type == "confirm.answer") {
            return relayToBrain(type, id, message, answering: answering)
        }
        if handleEventKit(type, id, message) { return }
        receiveLocal(type, id, message)
    }

    private func relayToBrain(_ type: String, _ id: String, _ message: [String: Any], answering: String?) {
        if type == "task.errand.cancel" {
            guard features?.contains(type) == true, brain.connected, let task = message["task"] as? String else { return }
            forward(["type": type, "id": id, "task": task]) {}
            return
        }
        if paused, BrainLink.startsCoreWork(message) || (type == "bots.change" && (message["command"] as? [String: Any])?["op"] as? String != "stop") {
            return window.send(["type": "error", "id": id, "error": "Remy is paused."])
        }
        let mailOffer = type == "suggestion.act" && message["action"] as? String == "accept"
            && message["mail_action"] is String && !id.isEmpty
        if mailOffer { typed[id] = .mailOffer }
        else if type == "feed.act" || type == "confirm.answer" || type == "task.help" { typed[id] = .home }
        var message = message
        if type == "core.get" || type == "core.change" {
            guard let key = message.removeValue(forKey: "workHome") as? String,
                  acceptsWork(key) else {
                return window.send(["type": "error", "id": id, "error": "Remy can't reach its home right now."])
            }
        }
        if type == "confirm.answer" {
            message["action"] = nil
            message["signature"] = nil
            let request = answers[id]?.request ?? "home-" + UUID().uuidString
            message["request"] = request
            let yes = message["yes"] as? Bool == true
            if brain.appOnly {
                brain.chatTools?.answered(id, yes: yes, run: answering ?? request)
            } else if yes {
                LocalConsent.shared.tapped(run: request)
            } else {
                LocalConsent.shared.clear()
            }
        }
        let answer = type == "confirm.answer" ? answers[id]?.request : nil
        var handedOver = false
        forward(message) { [weak self] in
            if mailOffer, self?.typed[id] == .mailOffer { self?.typed[id] = nil }
            guard !Self.loads.contains(type) else { return }
            if let answer, self?.takeBack(id, answer, unsent: !handedOver) != true { return }
            self?.window.send(["type": "error", "id": id, "error": "Remy can't reach its home right now."])
        }
        handedOver = true
    }

    private func receiveLocal(_ type: String, _ id: String, _ message: [String: Any]) {
        switch type {
        case "apps.disconnect":
            window.send(["type": "error", "id": id, "error": "Choose one account in Settings to remove."])
        case "mail.attach.stop":
            mailFiles.drop(id)
        case "mail.save":
            guard let bytes = HomeMailFiles.bytes(message["data"]) else { return window.send(["type": "error", "id": id, "error": "Couldn't save that file."]) }
            window.save(bytes, name: message["name"] as? String ?? "File") { [weak self] saved in
                if saved { self?.ok(id) } else { self?.window.send(["type": "error", "id": id, "error": "Couldn't save that file."]) }
            }
        case "contacts.mac":
            readContacts(message, id: id)
        case "contacts.photo", "contacts.messages":
            readContactDetails(type, id, message)
        case "contacts.open":
            guard let link = ContactLink.url(message["how"] as? String ?? "", to: message["to"] as? String), NSWorkspace.shared.open(link) else {
                return window.send(["type": "error", "id": id, "error": "Couldn't open that on this Mac."])
            }
            ok(id)
        case "hello":
            showingContacts = false
            hello()
        case "reconnect":
            brain.reconnect(.asked)
            if brain.connected { showHandshake(connection(true)) }
        case "pause":
            pause?(message["on"] as? Bool ?? !paused)
            ok(id)
        case "eyes.settings":
            setEyes?(message["on"] as? Bool ?? false)
            settingsChanged()
            ok(id)
        case "wake.settings":
            guard let on = Self.wakeSetting(message["on"]) else { return }
            setWake?(on)
            settingsChanged()
            ok(id)
        case "settings.set":
            changeSetting(message, id: id)
        case "update.check":
            guard checkUpdates?() == true else { return window.send(["type": "error", "id": id, "error": "This copy of Remy can't check for updates."]) }
            ok(id)
        case "logs.export":
            exportLogs?()
            ok(id)
        case "account.sign_out":
            signOutFromHome(id)
        case "remy.remove":
            ok(id)
            remove?()
        case "eyes.calibrate":
            calibrateEyes?()
            ok(id)
        case "tv.scan":
            guard tv?()?["on"] as? Bool == true else {
                return window.send(["type": "error", "id": id, "error": "TV control is off on this Mac."])
            }
            tvRequest?(type, message)
            ok(id)
        case "tv.forget":
            guard let revision = message["revision"] as? String, !revision.isEmpty,
                  tv?()?["revision"] as? String == revision else {
                window.send(["type": "error", "id": id, "error": "The paired TV changed. Check it before trying again."])
                settingsChanged()
                return
            }
            tvRequest?(type, message)
        case "tv.settings", "tv.pair", "tv.code", "tv.cancel":
            tvRequest?(type, message)
            ok(id)
        case "request":
            guard let text = (message["text"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty else { return }
            guard !paused else {
                window.send(["type": "error", "id": id, "error": "Remy is paused. Resume Remy to ask again."])
                return
            }
            let receipt = message["receipt"] as? Bool == true
            typed[id] = .home
            ask?(id, text, receipt, message["card"] as? String)
            if !receipt { ok(id) }
        case "confirm.answer":
            let yes = message["yes"] as? Bool ?? false
            make(["type": "confirm.cleared", "id": id, "outcome": yes ? "yes" : "no"])
            let request = "home-" + UUID().uuidString
            typed[request] = .home
            answer?(request, yes)
        case "stop":
            if brain.appOnly { retireConfirmations(of: message["run"] as? String) }
            stop?(message["run"] as? String)
            ok(id)
        case "voice.start":
            if let listen {
                if let reason = listen() {
                    window.send(["type": "error", "id": id, "error": reason])
                } else {
                    ok(id)
                }
            } else {
                window.send(["type": "error", "id": id, "error": "Talk to Remy isn't ready yet."])
            }
        case "window.close":
            window.close()
        case "window.drag":
            window.drag()
        case "open":
            let target = message["target"] as? String ?? ""
            Task {
                if await open(target) {
                    ok(id)
                } else {
                    window.send(["type": "error", "id": id, "error": "Couldn't open that on this Mac."])
                }
            }
        case "permission.request":
            requestPermission(message["app"] as? String ?? "", id: id)
        case "feedback.send":
            sendFeedback(message["text"] as? String ?? "", id: id)
        case "reminder.complete":
            Task { await complete(reminder: message["reminder"] as? String ?? "", id: id) }
        case "travel.get":
            getTravelTime(message, id: id)
        case "undo":
            if let ids = message["activities"] as? [String] {
                undo(id, ids)
            } else if let one = message["activity"] as? String, undo(nil, [one]) == [one] {
                ok(id)
            } else {
                window.send(["type": "error", "id": id, "error": "Remy can't undo that yet."])
            }
        default:
            ok(id)
        }
    }

    private func sendFeedback(_ body: String, id: String) {
        let text = body.trimmingCharacters(in: .whitespacesAndNewlines)
        Task {
            do {
                guard !text.isEmpty else { throw Feedback.Failed() }
                try await Feedback.send(text)
                ok(id)
            } catch {
                window.send(["type": "error", "id": id, "error": "Couldn't send. Try again."])
            }
        }
    }

    private func getTravelTime(_ message: [String: Any], id: String) {
        let event = message["event"] as? String ?? "", place = message["place"] as? String ?? ""
        let start = Date(timeIntervalSince1970: ((message["start"] as? NSNumber)?.doubleValue ?? 0) / 1000)
        guard !paused else { return window.send(TravelTime.frame(.noLocation, id: id, event: event)) }
        Task {
            guard !paused else { return window.send(TravelTime.frame(.noLocation, id: id, event: event)) }
            let outcome = await travelTime.estimate(place: place, start: start)
            window.send(TravelTime.frame(outcome, id: id, event: event))
        }
    }

    private func signOutFromHome(_ id: String) {
        guard features?.contains("account.sign_out") == true else { return window.send(["type": "error", "id": id, "error": "Signing out isn't available yet."]) }
        Task {
            if let held = await window.prepareSignOut() {
                return window.send(["type": "error", "id": id, "error": held])
            }
            let result = await signOut?() ?? .failed
            window.signOutFinished()
            switch result {
            case .signedOut, .unconfirmed:
                if brain.appOnly { return }
                ok(id)
                forgetHome()
                window.closeForSignOut()
            case .ownerHome:
                window.send(["type": "error", "id": id, "error": "This is the owner's Mac. Remove it from the dashboard instead."])
            case .failed:
                window.send(["type": "error", "id": id, "error": "Couldn't sign out. Check your connection and try again."])
            }
        }
    }

    private func readContacts(_ message: [String: Any], id: String) {
        guard !id.isEmpty, let page = window.webView, held?() != true else {
            window.send(["type": "contacts.mac", "id": id, "status": "unavailable"])
            return
        }
        let session = homeSession
        let requestAccess = message["requestAccess"] as? Bool == true
        Task { [weak page] in
            let result = await HomeContacts.read(requestAccess: requestAccess)
            guard let page, page === window.webView, session == homeSession, held?() != true else { return }
            showingContacts = false
            switch result {
            case .ready(let entries) where HomeContacts.allowed:
                showingContacts = true
                window.send(["type": "contacts.mac", "id": id, "status": "ready", "entries": entries.map(\.fields)])
            case .ready, .denied:
                window.send(["type": "contacts.mac", "id": id, "status": "denied"])
            case .unavailable:
                window.send(["type": "contacts.mac", "id": id, "status": "unavailable"])
            }
        }
    }

    private func readContactDetails(_ type: String, _ id: String, _ message: [String: Any]) {
        guard !id.isEmpty, let page = window.webView, held?() != true else { return }
        let session = homeSession
        let contact = message["contact"] as? String, handle = message["handle"] as? String
        Task { [weak page] in
            let answer: [String: Any] = type == "contacts.photo" ? await HomeContacts.photo(contact ?? "").map { ["photo": $0] } ?? [:]
                : ["messages": await HomeContacts.messages(contact: contact, handle: handle)]
            guard let page, page === window.webView, session == homeSession, held?() != true else { return }
            window.send(answer.merging(["type": type, "id": id]) { $1 })
        }
    }

    func sendHandshake() {
        if let features { showHandshake(["type": "features", "types": features]) }
        showHandshake(connection(brain.connected))
    }

    /// Everything the Mac knows, sent whenever the page starts.
    private func hello() {
        sendHandshake()
        if talk == nil { window.send(["type": "voice", "state": voiceState]) }
        window.send(["type": "paused", "paused": paused])
        eventKitRevision += 1
        watchEventKit()
        window.send(["type": "settings", "settings": settings()])
        if talk != nil { sendTalk() }
        window.send(activityFrame())
        if let place { window.send(place) }
        made.forEach(window.send)
        confirmations = confirmations.filter { ($0.value["expires_at"] as? NSNumber)?.intValue ?? 0 > now }
        confirmations.values.forEach(window.send)
        for entry in sessionChat {
            for turn in entry.turns { window.send(["type": "turn", "turn": turn]) }
        }
        runOrder.compactMap { runs[$0] }.forEach { window.send($0.merging(["type": "run"]) { $1 }) }
        Task { await sendAgenda() }
        Task { await checkEventKit() }
        lookUpAccount()
    }

    /// The Mac signed out or back in: nothing from the old account shows, and a signed-in one is looked up again.
    func accountChanged() {
        forgetHome()
        settingsChanged()
        lookUpAccount()
    }

    func lookUpAccount() {
        guard held?() != true else { return }
        let session = homeSession
        Task {
            guard let account = await accountDetails(), session == homeSession, held?() != true else { return }
            let id = account["id"] as? String
            if let id { savedHome(account: id) }
            let key = id.map(Self.accountKey)
            if let key { onReminderAccount?(key) }
            guard let named = SettingsSnapshot.signedIn(account, fallback: NSFullUserName()), named != signedIn || key != accountKey else { return }
            signedIn = named
            accountKey = key
            settingsChanged()
        }
    }

    /// Signed out: nothing from the home it left (its chats, runs and their screenshots, its place) shows again.
    private func forgetHome() {
        showingContacts = false
        mailFiles.clear()
        forgetSavedHome()
        homeSession += 1
        homeEpoch = UUID().uuidString
        accountKey = nil
        defaults.removeObject(forKey: Self.undoKey)
        defaults.removeObject(forKey: Self.receiptKey)
        signedIn = nil
        features = nil
        (aim, aimSent) = (nil, nil)
    }

    private func make(_ message: [String: Any]) {
        made = made.suffix(199) + [message]
        window.send(message)
    }

    func ok(_ id: String) {
        window.send(["type": "ok", "id": id])
    }

    static func wakeSetting(_ value: Any?) -> Bool? {
        guard let number = value as? NSNumber, CFGetTypeID(number) == CFBooleanGetTypeID() else { return nil }
        return number.boolValue
    }

    var now: Int { Int(Date().timeIntervalSince1970 * 1000) }

    private func turn(id: String, who: String, text: String, at: Int, via: String? = nil, conversation: String = "mac") -> [String: Any] {
        var turn: [String: Any] = ["id": id, "conversation": conversation, "at": at, "who": who, "text": text]
        if let via { turn["via"] = via }
        return turn
    }

    private func open(_ target: String) async -> Bool {
        let target = target.trimmingCharacters(in: .whitespacesAndNewlines)
        let workspace = NSWorkspace.shared
        if let url = URL(string: target), let scheme = url.scheme?.lowercased() {
            guard scheme == "mailto" || (["http", "https"].contains(scheme) && url.host?.isEmpty == false) else { return false }
            return workspace.open(url)
        }
        guard !target.isEmpty, !target.contains("/"), !target.contains("\\"),
              CuaPolicy.neverReason(text: target) == nil else { return false }
        let app = target.lowercased()
        let bundleID = switch app {
        case "safari": "com.apple.Safari"
        case "finder": "com.apple.finder"
        case "calendar": "com.apple.iCal"
        case "mail": "com.apple.mail"
        case "messages": "com.apple.MobileSMS"
        case "reminders": "com.apple.reminders"
        case "slack": "com.tinyspeck.slackmacgap"
        default: ""
        }
        let files = FileManager.default
        let url = workspace.urlForApplication(withBundleIdentifier: bundleID)
            ?? AppNames.running.first { $0.localizedName?.caseInsensitiveCompare(target) == .orderedSame }?.bundleURL
            ?? files.urls(for: .applicationDirectory, in: [.systemDomainMask, .localDomainMask, .userDomainMask])
                .lazy.flatMap { [$0, $0.appendingPathComponent("Utilities", isDirectory: true)] }
                .map { $0.appendingPathComponent(target + ".app", isDirectory: true) }
                .first { Bundle(url: $0)?.bundleIdentifier != nil }
        if let url {
            let opened = try? await workspace.openApplication(at: url, configuration: .init())
            return opened?.isTerminated == false
        }
        let web = switch app {
        case "gmail": "https://mail.google.com/"
        case "googlecalendar", "google calendar": "https://calendar.google.com/"
        case "slack": "https://app.slack.com/"
        default: ""
        }
        return !web.isEmpty && URL(string: web).map { workspace.open($0) } == true
    }

    func refreshPermissions() {
        permissionsChanged?()
        guard window.webView != nil else { return }
        if showingContacts && !HomeContacts.allowed {
            showingContacts = false
            window.send(["type": "contacts.revoked"])
        }
        settingsChanged()
        Task { await checkEventKit() }
    }

    // MARK: calendar and tasks

    /// Home's Calendar and Tasks: the Mac answers its EventKit half and
    /// changes `mac:` items itself; reads also go to the brain for its half,
    /// and writes to anything else go to the brain alone.
    private func handleEventKit(_ type: String, _ id: String, _ message: [String: Any]) -> Bool {
        let event = message["event"] as? [String: Any]
        let task = message["task"] as? [String: Any]
        let card = (type == "calendar.create" || type == "tasks.create") && message["dedupe"] as? Bool == true
        let key = card ? (message["key"] as? String) : nil
        let epoch = homeEpoch
        if card {
            guard message["epoch"] as? String == epoch else {
                window.send(["type": "error", "id": id, "error": "Your Remy account changed, so Remy didn't add it."])
                return true
            }
            if let key, let prior = receipt(key) {
                window.send(["type": "ok", "id": id, "made": prior])
                return true
            }
            if let key, HomeEventKit.isMac((type == "calendar.create" ? event?["calendar"] : task?["list"]) as? String) {
                guard !claimed.contains(key) else {
                    window.send(["type": "error", "id": id, "error": "Remy is still waiting to hear whether this was added. Check before adding it again."])
                    return true
                }
                claimed.insert(key)
            }
        }
        switch type {
        case "calendar.get":
            let from = message["from"] as? Int ?? 0, to = message["to"] as? Int ?? 0
            range = (from, to)
            watchEventKit()
            forwardRead(message)
            sendCalendar(id: id)
        case "tasks.get":
            watchEventKit()
            forwardRead(message)
            Task { await sendTasks(id: id) }
        case "calendar.create" where HomeEventKit.isMac(event?["calendar"] as? String) && message["dedupe"] as? Bool == true:
            made(id, app: "Calendar", key: key) { try self.eventKit.add(event: event ?? [:]) }
        case "calendar.create" where HomeEventKit.isMac(event?["calendar"] as? String):
            write(id, app: "Calendar") { try self.eventKit.save(event: event ?? [:], id: nil) }
        case "calendar.update" where HomeEventKit.isMac(event?["id"] as? String):
            write(id, app: "Calendar") { try self.eventKit.save(event: event ?? [:], id: event?["id"] as? String) }
        case "calendar.delete" where HomeEventKit.isMac(message["event"] as? String):
            write(id, app: "Calendar") { try self.eventKit.delete(event: message["event"] as? String ?? "") }
        case "calendar.show" where HomeEventKit.isMac(message["calendar"] as? String):
            eventKit.show(calendar: message["calendar"] as? String ?? "", shown: message["shown"] as? Bool ?? true)
            sendCalendar(id: id)
            Task { await sendAgenda() }
        case "tasks.create" where HomeEventKit.isMac(task?["list"] as? String) && message["dedupe"] as? Bool == true:
            let owner = issuedHomeKey
            let add = { [eventKit] (open: [[String: Any]]) in
                try eventKit.addTaskMade(task ?? [:], open: open)
            }
            Task { await addReminder(id, epoch: epoch, key: key, owner: owner, load: eventKit.openReminders, add: add) }
        case "tasks.create" where HomeEventKit.isMac(task?["list"] as? String):
            write(id, app: "Reminders") { try self.eventKit.addTask(task ?? [:]) }
        case "tasks.update" where HomeEventKit.isMac(task?["id"] as? String):
            write(id, app: "Reminders") { try self.eventKit.updateTask(task ?? [:]) }
        case "tasks.complete" where HomeEventKit.isMac(message["task"] as? String):
            write(id, app: "Reminders") { try self.eventKit.completeTask(message["task"] as? String ?? "", done: message["done"] as? Bool ?? true) }
        case "calendar.create", "calendar.update", "calendar.delete", "calendar.show", "tasks.create", "tasks.update", "tasks.complete":
            forward(message) { [weak self] in
                self?.window.send(["type": "error", "id": id, "error": "Remy can't reach its home right now."])
            }
        default:
            return false
        }
        return true
    }

    /// Stops what Remy and his bots are doing in every conversation, whichever device started it.
    func stopSharedWork() {
        if brain.appOnly { retireConfirmations(of: nil) }
        guard features?.contains(BrainLink.coreCapability) == true else { return }
        let id = "core-menu-" + UUID().uuidString
        forward(["type": "core.change", "id": id, "key": id, "command": ["op": "run.stop", "all": true]]) {}
    }

    private func forwardRead(_ message: [String: Any]) {
        forward(message) {}
    }

    func clearActivity() {
        activity = []
    }

    func rememberActivity(_ item: [String: Any]) {
        guard let id = item["id"] as? String, let at = item["at"] as? NSNumber else { return }
        activity.removeAll { ($0["id"] as? String) == id }
        let index = activity.firstIndex { ($0["at"] as? NSNumber)?.compare(at) != .orderedDescending } ?? activity.endIndex
        activity.insert(item, at: index)
        if activity.count > 200 { activity.removeLast() }
    }
}
