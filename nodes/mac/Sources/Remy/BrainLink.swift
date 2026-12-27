import AppKit
import os
import RemyCode

/// The Mac's one outbound WebSocket to its home's brain. It says hello with
/// the tools this Mac offers, forwards each spoken request, runs the tool
/// calls the brain makes and reports the brain's status and replies.
@MainActor
final class BrainLink {
    private static let log = Logger(subsystem: "com.karanvirkang.remy", category: "brain")
    private static let disconnectedMessage = "Remy lost its connection before it could confirm the result. Check what happened before trying again."
    private static let notSentMessage = "Remy couldn’t connect, so that request wasn’t sent. Try again in a moment."
    private static let stoppedMessage = "Remy stopped anything more from happening, but a step may already have gone out. Check what happened."
    private static let stopOwedMessage = "Remy is offline, so it hasn’t stopped this yet. It will as soon as it reconnects. Check what happened then."
    static let receiptsCapability = "request.receipts.v1"
    /// Offered only by a link whose profile requires receipts; without its echo that link sends no request at all.
    static let requiredReceiptsCapability = "request.receipts.required.v1"
    /// With its echo, a spoken request reserves and goes out in one `request {reserve: true}` frame, saving the reserve round trip.
    static let pipelineCapability = "request.receipts.pipeline.v1"
    private static let untakenMessage = "Remy couldn’t take that request just now, so nothing changed. Try again in a moment."
    private static let unconfirmedMessage = "This Remy sends requests only to a brain that confirms them, so that request wasn’t sent."
    static let unconfirmedCallMessage = "This Remy acts only on a connection that confirms requests, so nothing was done."
    static let windowLayoutCapability = "window.layout.v1"
    static let remyViewsCapability = "remy.views.v1"
    static let mailActionsCapability = "mail.actions.v1"
    /// This Mac puts a consent_tier on every question, so the brain never falls back to its tierless legacy rules.
    static let consentTiersCapability = "consent.tiers.v1"
    static let typingVerifyCapability = "typing.verify.v1"
    /// This Mac shows the connection scan's progress, so the brain scans right after Gmail or Calendar connects (KAR-432).
    static let scanProgressCapability = "scan.progress"
    static let partialReplyCapability = "reply.partial.v1"
    /// It can say things on this Mac without Live (LocalSpeech), including an offer's items, and turns an important
    /// offer into a notification (OfferAlerts). See docs/node-protocol.md.
    static let localSpeechCapabilities = ["speech.local", "speech.items.v1"]
    static let offerAlertsCapability = "offers.alert"
    /// Shared threads, runs, issues and agents for the Home window; the brain offers them only when its `CORE` is on.
    static let coreCapability = "core.v1"
    /// This Mac tells him when a bot needs him (NeedsAlerts).
    static let coreAlertsCapability = "core.alerts.v1"
    static let coreRemindersCapability = "core.reminders.v1"

    /// A result as the brain reads it. A brain that doesn't hold unsure results gets exactly what main's Mac sent for that
    /// write: done for a minimize the window accepted, else a failure, so its own checks behave as they do today.
    static func wire(_ result: NodeResult, readsUnsure: Bool) -> [String: Any] {
        guard result.unsure, !readsUnsure else { return result.json }
        return (result.legacyDone.map { NodeResult(text: $0) } ?? .failed(result.error ?? "")).json
    }

    /// Whether a tool call stays out of the request log and the live
    /// thumbnail: every phone call (its screen can hold codes and messages),
    /// and any call the brain marks private because its run read the phone.
    static func isPrivate(_ tool: String, _ args: [String: JSONValue]) -> Bool {
        Phone.names.contains(tool) || tool == "tv_screen" || tool == "type_focused" || args["private"]?.bool == true
    }

    var onStatus: ((RemyState) -> Void)?
    var onActionCompleted: ((_ request: String?, _ action: String) -> Void)?
    /// `quiet`: a spoken stop already answered for this run, so its own reply isn't spoken.
    /// `brain`: the reply's per-call timing, token counts and reported service tier.
    var onReply: ((_ id: String, _ text: String, _ state: String, _ ms: Int, _ quiet: Bool, _ brain: [BrainCallTiming]) -> Void)?
    var onReplyWithoutHistory: ((String) -> Void)?
    /// A spoken request is leaving, also when it goes out again after a drop, and what the brain will know it by.
    var onSpoken: ((_ id: String, _ request: String) -> Void)?
    /// Voice timing (KAR-506), times only: a request's frame left for the brain; one of its tool calls ran here,
    /// on `ProcessInfo.systemUptime`; and the brain's own marks, which arrive just before its reply.
    var onRequestSent: ((_ id: String) -> Void)?
    var onToolTimed: ((_ id: String, _ started: TimeInterval, _ ended: TimeInterval) -> Void)?
    var onBrainMarks: ((_ id: String, _ marks: BrainMarks) -> Void)?
    /// The brain ended a run without a reply: a newer request replaced it.
    var onRunEnded: ((_ id: String) -> Void)?
    var onConnected: ((Bool) -> Void)?
    /// When the reconnect loop will next try Remy's servers, each time it waits.
    var onRetry: ((Date) -> Void)?
    /// Brain messages for the Home window: anything the Mac doesn't handle itself.
    var onHome: ((JSONValue) -> Void)?
    /// The extra features this brain turns on for this Mac, such as "eyes".
    var onFeatures: (([String]) -> Void)?
    /// GitHub for Code, once the coding harness wants it. Its frames stop here: one can hold a token.
    private(set) var github: GitHubRelay?
    /// The Brain's coding work for this Mac, once the coding harness wants it. Its frames stop here too.
    private(set) var runner: BrainRunner?
    /// The Brain sends all the work that waits for this Mac in one message. Cloudflare carries none longer.
    private static let workLimit = 32 << 20
    /// The brain's progress on a request, for Home's Working on.
    var onRunStatus: ((JSONValue) -> Void)?
    /// Each screenshot a tool call takes, base64 PNG, and the run that took it, for Home's live thumbnail.
    var onFrame: ((String, String?) -> Void)?
    /// A reply's items to say on this Mac, never through Live: (request id, items, the reply's own text). The reply itself arrives quiet.
    var onLocalSpeech: ((String, String, String) -> Void)?
    /// The brain refused the connection with 403: this install isn't
    /// signed in, or its account moved to another Mac.
    var onRefused: (() -> Void)?
    private(set) var connected = false
    /// The latest connection scan, for onboarding; Home gets the same frames through `onHome`.
    let scan = ScanProgress()
    /// The brain said it holds an unsure result as unconfirmed and never runs it again (KAR-353).
    private var readsUnsure = false
    /// The brain's answer to this socket's `device.relink`, while one is waiting.
    private var relinking: CheckedContinuation<Relink.Code, Never>?

    private let tools: NodeTools?
    /// App-only Chat's own Mac tools, and whether this connection's brain will use them.
    let chatTools: ChatTools?
    private var chatToolsOn = false
    var appOnly: Bool { tools == nil }
    private static let noControl = "Mac control isn't available in this version of Remy."
    private var socket: URLSessionWebSocketTask?
    private var connecting: Task<Void, Never>?
    private var calls: [String: (run: String?, task: Task<Void, Never>)] = [:]
    private var running = false
    private var generation = 0
    private(set) var backoff = 1.0
    /// The wait between connection attempts, which a held request cuts short.
    let retry = RetryWait()
    /// When the connection attempt now under way began; nil between attempts.
    private var attempt: ContinuousClock.Instant?
    /// The brain stopped answering pings, so the link closed the socket itself.
    private var unanswered = false
    let connections: ConnectionLog
    private var sentAt: [String: ContinuousClock.Instant] = [:]
    /// The brain's last "acting" status, shown once its call names the app.
    private var acting: (device: String, step: String)?
    /// The tools of each agent run the brain has going, by its request id: each has its own cua-driver session and cursor.
    var runs: [String: NodeTools] = [:]
    /// Every cua-driver session a run has used, so no later run reuses an ended one.
    private var sessions: Set<String> = []
    /// Runs that ended here, so a late status from one never ends the run that took its slot.
    private var ended: Set<String> = []
    /// Runs still ending: each waits for the step it was on, then frees its apps and ends its cua-driver session. No
    /// agent run waits for this: an app a stopped run may still be acting in stays claimed until then, so another run
    /// hears that app is busy (and the brain waits for it) while it works in any other app at once.
    private(set) var ending: Task<Void, Never>?
    /// Ended runs that stopped on a question to the person, by request id, until his yes starts the run that answers it.
    private var askers: [String: (tools: NodeTools, at: ContinuousClock.Instant)] = [:]
    /// Requests that never reached a socket, by id: they go out once the next connection has said what it supports,
    /// or settle as not sent after `holdFor`. A spoken approval must not outlive the question it answered.
    private var held: [String: [String: Any]] = [:]
    var holdFor: Duration = .seconds(20)
    /// Whether this connection's `features` arrived, and whether they echoed `receiptsCapability`.
    var offerClarification = false
    private var clarificationReplies = false
    private var voiceConfirmations = false
    private var spokenQuestions = SpokenConfirmations()
    var voiceNow: () -> TimeInterval = { ProcessInfo.processInfo.systemUptime }
    var onClarificationPrompt: ((ClarificationPrompt) -> Void)?
    var onClarificationRetired: ((ClarificationPrompt.Selection?) -> Void)?
    private var negotiated = false
    private var acknowledgedAppOnly = false
    /// Whether an app-only link offers speech (`AppVoice`), and whether the brain took the offer. The answer stands through a
    /// reconnect, so the talk button doesn't come and go with the connection.
    var offerVoice = false
    private(set) var appVoice = false
    private var canStartWork: Bool { !appOnly || (connected && acknowledgedAppOnly) }
    /// This connection, not an earlier one, takes speech.
    var takesVoice: Bool { connected && acknowledgedAppOnly && appVoice }
    /// Whether `request` may go out now. A held or resent one is asked again: the brain can have stopped taking speech since.
    private func canSend(_ request: [String: Any]?) -> Bool {
        canStartWork && (!appOnly || request?["via"] as? String != "voice" || takesVoice)
    }
    private var receipts = false
    /// Whether it also echoed `pipelineCapability`.
    private var pipelined = false
    /// Requests sent under a receipt (docs/node-protocol.md, "Reconnecting a request without replaying it"), by local id.
    private var receiptOf: [String: Receipt] = [:]
    /// Local request ids by the brain's run id for them.
    private var localOf: [String: String] = [:]
    /// Tests: makes each connection attempt instead of the socket.
    var dial: (() async throws -> Void)?
    /// Tests: takes each frame instead of the socket.
    var frames: (([String: Any]) -> Void)?
    /// Tests: takes each frame and what to call once it went out or failed, instead of the socket.
    var carry: ((_ frame: [String: Any], _ done: @escaping (_ sent: Bool) -> Void) -> Void)?
    /// How long a request waits on a live connection for `reserved` or `accepted` before asking for its status.
    var receiptFor: Duration = .seconds(15)
    /// The brain's run ids for finished receipt requests, newest last, so Home's Undo (`run.review`) still names the brain's run.
    private var reviewable: [(id: String, run: String)] = []
    /// How long a request the socket dropped under waits for the next connection to say what became of it.
    var reconcileFor: Duration = .seconds(60)
    /// How long after he said it a pipelined request may still go out again on a new connection; well inside the brain's 24-hour dedupe.
    var pipelineResendWindow: Duration = .seconds(600)
    typealias ReceiptTimeout = @MainActor @Sendable () -> Void
    typealias ReceiptTimer = @MainActor @Sendable (Duration, @escaping ReceiptTimeout) -> Void
    private let scheduleReceiptTimer: ReceiptTimer

    /// A request the brain knows by a client UUID. `frame` is the request itself, kept until the brain accepts it;
    /// `pending` while it waits for this connection's reservation; `lost` while a reconnect asks what became of it.
    private struct Receipt {
        let request: String
        var frame: [String: Any]?
        var confirmation: SpokenConfirmations.Capture?
        var run: String?
        var pending = true
        var lost = false
        var stopping = false
        /// Its text went out on some socket, so the brain may have acted on it.
        var sent = false
        /// Whether `lost` came from a dropped socket, rather than a live one that never answered.
        var dropped = false
        /// Its text went out with its reservation in one frame, so the brain either started it under this UUID or holds no record of it.
        var pipelined = false
    }

    /// The brain can say what became of a request that went out without a receipt.
    static let resumeCapability = "request.resume.v1"
    /// Requests that went out without a receipt and were still unanswered when the connection dropped, by id. The brain
    /// finishes them, so the next connection asks for each one's answer.
    private var missing: [String: Missing] = [:]
    private struct Missing {
        let since: ContinuousClock.Instant
        var stopping = false
        /// Nobody can say more about it, but its Stop is still on its way out, and what he's told depends on that.
        var ending = false
    }

    /// What he stopped that no connection has carried yet. The next one hears it before anything else, however late it
    /// comes and whatever he was told meanwhile, and each stays until it went out.
    private enum OwedStop: Hashable {
        /// A pause too.
        case everything
        case run(String)
        /// A request under a receipt, by its client UUID.
        case receipt(String)

        var frame: [String: Any] {
            switch self {
            case .everything: ["type": "stop"]
            case .run(let run): ["type": "stop", "run": run]
            case .receipt(let request): ["type": "request.stop", "request": request]
            }
        }
    }
    /// Each by the press it came from, so word that an earlier one went out never settles a later one.
    private var owed: [OwedStop: Int] = [:]
    private var presses = 0
    /// How many connections have ended, so what an earlier one's frame came to never speaks for this one.
    private var drops = 0

    private let requiresReceipts: Bool

    init(tools: NodeTools? = nil, chatTools: ChatTools? = nil, scheduleReceiptTimer: ReceiptTimer? = nil, requiresReceipts: Bool = Services.requiresReceipts,
         connections: ConnectionLog? = nil) {
        self.tools = tools
        self.chatTools = tools == nil ? chatTools : nil
        self.connections = connections ?? ConnectionLog()
        self.requiresReceipts = requiresReceipts
        self.scheduleReceiptTimer = scheduleReceiptTimer ?? { delay, fire in
            Task { @MainActor in
                try? await Task.sleep(for: delay)
                fire()
            }
        }
        scan.send = { [weak self] message in self?.send(message) }
    }

    /// What this link's hello offers; the required-receipt profile adds its own capability to the ordinary set.
    static func capabilities(requiresReceipts: Bool) -> [String] {
        [receiptsCapability, windowLayoutCapability, mailActionsCapability, consentTiersCapability, remyViewsCapability, typingVerifyCapability,
         scanProgressCapability, pipelineCapability]
            + (requiresReceipts ? [requiredReceiptsCapability] : [])
    }

    func start() {
        guard !running else { return }
        running = true
        backoff = 1
        generation += 1
        let generation = generation
        connecting = Task { await connect(generation) }
    }

    /// Connects now instead of waiting out the backoff, which starts over: he pressed Try again, the Mac woke, or the
    /// network came back. A connection that looks live is asked to prove it, since a socket can outlive a sleep on this side only.
    func reconnect(_ cause: ReconnectCause) {
        guard running else { return }
        connections.reconnecting(cause, connected: connected)
        backoff = 1
        if connected { return checkAnswers() }
        if retry.waiting { return retry.now() }
        if cause == .asked, attempt.map({ ContinuousClock.now - $0 < .seconds(10) }) ?? true { return }
        restart()
    }

    private func restart(afterFailure: Bool = false) {
        generation += 1
        connecting?.cancel()
        disconnect(message: Self.disconnectedMessage, wasActive: connected, reconnecting: true)
        if !afterFailure { onRetry?(Date()) }
        let generation = generation
        connecting = Task {
            guard isCurrent(generation) else { return }
            if afterFailure, !(await waitAfterFailure()) { return }
            await connect(generation)
        }
    }

    private func checkAnswers() {
        guard let socket else { return }
        Task { [weak self] in
            let answered = await Self.answers { done in socket.sendPing { done($0 == nil) } }
            guard let self, !answered, self.socket === socket else { return }
            connections.failed(LinkFailure(step: .live, unanswered: true))
            restart()
        }
    }

    /// Whether a ping is answered within `limit`.
    static func answers(within limit: Duration = .seconds(5), ping: (@escaping @Sendable (Bool) -> Void) -> Void) async -> Bool {
        let (replies, reply) = AsyncStream.makeStream(of: Bool.self)
        ping { reply.yield($0) }
        let deadline = Task {
            try? await Task.sleep(for: limit)
            reply.yield(false)
        }
        defer { deadline.cancel() }
        for await answered in replies { return answered }
        return false
    }

    func stop(pausing: Bool = false) {
        let wasActive = running || connected || socket != nil
        if !pausing { owed = [:] }
        let press = pausing && wasActive ? owe(.everything) : nil
        let socket = self.socket
        let connecting = self.connecting
        running = false
        generation += 1
        self.connecting = nil
        chatTools?.consent.clear()
        disconnect(
            message: pausing ? "Remy paused before this request finished." : Self.disconnectedMessage,
            wasActive: wasActive,
            closeSocket: !pausing
        )
        guard pausing, let socket else {
            connecting?.cancel()
            return
        }
        Self.closeAfterStop(send: { [weak self] frame, done in
            socket.send(.string(frame)) { error in
                if error == nil { Task { @MainActor in self?.wentOut(.everything, press) } }
                done(error)
            }
        }, close: {
            socket.cancel(with: .goingAway, reason: nil)
            connecting?.cancel()
        })
    }

    static func closeAfterStop(send: (String, @escaping @Sendable (Error?) -> Void) -> Void,
                               close: @escaping @Sendable () -> Void, grace: Duration = .seconds(1)) {
        let closing = OSAllocatedUnfairLock(initialState: false)
        let finish: @Sendable () -> Void = {
            let first = closing.withLock { closed in
                if closed { return false }
                closed = true
                return true
            }
            if first { close() }
        }
        let deadline = Task {
            do { try await Task.sleep(for: grace) } catch { return }
            finish()
        }
        send(#"{"type":"stop"}"#) { _ in
            deadline.cancel()
            finish()
        }
    }

    /// `reconnecting`: the link will try again by itself, so requests that never reached the brain stay held, and
    /// requests under a receipt wait for the next connection to say what became of them instead of settling now.
    func disconnect(message: String, wasActive: Bool = true, closeSocket: Bool = true, reconnecting: Bool = false) {
        if closeSocket { socket?.cancel(with: .goingAway, reason: nil) }
        socket = nil
        drops += 1
        attempt = nil
        unanswered = false
        connected = false
        github?.disconnected()
        runner?.disconnected()
        readsUnsure = false
        negotiated = false
        acknowledgedAppOnly = false
        chatToolsOn = false
        clarificationReplies = false
        voiceConfirmations = false
        spokenQuestions = SpokenConfirmations()
        onClarificationRetired?(nil)
        receipts = false
        pipelined = false
        for call in calls.values { call.task.cancel() }
        calls.removeAll()
        answerRelink(.retry)
        acting = nil
        for run in Array(runs.keys) { finish(run, keepQuestion: false) }
        askers.removeAll()
        ended.removeAll()
        for (id, receipt) in receiptOf where sentAt[id] == nil {
            guard reconnecting, receipt.run != nil else {
                forgetReceipt(id)
                continue
            }
            if receipt.stopping, !receipt.lost { lose(id) }
        }
        for id in Array(sentAt.keys) {
            if held[id] != nil {
                if !reconnecting { settle(id, message == Self.disconnectedMessage ? Self.notSentMessage : message) }
                continue
            }
            guard reconnecting, let receipt = receiptOf[id] else {
                if reconnecting, appOnly { miss(id) } else { settle(id, message) }
                continue
            }
            if !receipt.lost { lose(id) }
        }
        if wasActive { onConnected?(false) }
    }

    /// `lookingAt`: where he was looking as he spoke (Eyes), only on voice requests with eye tracking on.
    /// Every request is what he said or typed on this Mac, so a clear yes in one approves the question waiting for it.
    /// `aside`: what was said in the room just before, not to Remy: background for this request only, never acted on or remembered.
    func request(id: String, text: String, lookingAt: Any? = nil, aside: String = "", speech: SpeechTrust? = nil, receipt: Bool = false, card: String? = nil) {
        if appOnly {
            var frame: [String: Any] = ["type": "request", "id": id, "text": text, "via": "typed"]
            if receipt { frame["receipt"] = true }
            if speech == nil { frame["card"] = card ?? NSNull() }
            recordRequest(id)
            if speech != nil {
                guard appVoice else { return settle(id, "Talking to Remy isn't available yet.") }
                frame["via"] = "voice"
                frame["final"] = true
            }
            return submit(id, frame)
        }
        Self.log.notice("request id=\(id, privacy: .public)")
        RequestLog.shared.write("request", ["id": id, "text": text, "aside_chars": aside.count])
        recordRequest(id)
        var message: [String: Any] = ["apps": AppNames.running.compactMap(\.localizedName)]
        if receipt { message["receipt"] = true }
        if let lookingAt { message["looking_at"] = lookingAt }
        if !aside.isEmpty { message["aside"] = aside }
        let local = MacPlace.usesLocation(text)
        if local {
            message["place"] = MacPlace.shared.cached?.json as Any? ?? NSNull()
            message["time_zone"] = TimeZone.autoupdatingCurrent.identifier
        }
        switch speech {
        case .final(let quiet, let confirmation):
            submitVoice(id, text: text, quiet: quiet, confirmation: confirmation, fields: message)
            if !quiet { return }
        case nil:
            LocalConsent.shared.heard(text, run: id)
            submit(id, message.merging(["type": "request", "id": id, "text": text, "via": "typed"]) { $1 })
        }
        if local, connected { MacPlace.shared.requestPermission() }
    }

    /// What he and Live said with no request, for the chat this Mac's typed and spoken requests share.
    func keepSpoken(you: String, remy: String) {
        guard connected, acknowledgedAppOnly, appVoice else { return }
        send(["type": "voice.turns", "turns": [["who": "you", "text": you], ["who": "remy", "text": remy]]])
    }

    func captureConfirmation(began: TimeInterval?) -> SpokenConfirmations.Capture? {
        guard connected, negotiated, voiceConfirmations else { return nil }
        return spokenQuestions.capture(began: began, now: voiceNow())
    }

    func submitVoice(_ id: String, text: String, quiet: Bool, confirmation: SpokenConfirmations.Capture?, fields: [String: Any] = [:]) {
        var frame = fields.merging(["type": "request", "id": id, "text": text, "via": "voice", "quiet": quiet, "final": true]) { $1 }
        var answer: SpokenConfirmations.Capture?
        if Self.spokenApproval(frame) {
            guard connected, negotiated else { return settle(id, Self.notSentMessage) }
            guard voiceConfirmations else { return settle(id, Self.unconfirmedMessage) }
            guard let confirmation, captureConfirmation(began: confirmation.began) == confirmation else { return settle(id, Self.untakenMessage) }
            frame["voice_confirmation"] = confirmation.id
            answer = confirmation
        }
        tools?.consent.heard(text, run: id, spoken: true, quiet: quiet)
        submit(id, frame, confirmation: answer)
    }

    /// A one-time re-link code from the brain for this keyless install (`Relink`), bound to the key this socket proved;
    /// a missing answer after ten seconds is retryable, not a refusal.
    func relinkCode() async -> Relink.Code {
        guard connected, relinking == nil else { return .retry }
        let timeout = Task { [weak self] in
            try? await Task.sleep(for: .seconds(10))
            if !Task.isCancelled { self?.answerRelink(.retry) }
        }
        defer { timeout.cancel() }
        return await withCheckedContinuation { continuation in
            relinking = continuation
            send(["type": "device.relink"], failed: { [weak self] in self?.answerRelink(.retry) })
        }
    }

    private func answerRelink(_ code: Relink.Code) {
        relinking?.resume(returning: code)
        relinking = nil
    }

    func recordRequest(_ id: String) { sentAt[id] = .now }

    /// The local request id for a frame's id: a receipt's client UUID maps back to it.
    func localID(_ wire: String) -> String { localOf[wire] ?? wire }

    /// Sends a request once this connection has said what it supports, under a receipt when it echoed
    /// `receiptsCapability`: reserve a fresh client UUID, and send the request only once that's reserved.
    func answerClarification(id: String, selection: ClarificationPrompt.Selection, text: String, quiet: Bool) {
        recordRequest(id)
        guard connected, negotiated, receipts, clarificationReplies else {
            settle(id, "That clarification is no longer connected.")
            return
        }
        submit(id, ["type": "request", "text": text, "via": "voice", "quiet": quiet, "final": true,
                    "clarification": selection.frame])
    }

    func retireClarification(_ selection: ClarificationPrompt.Selection) {
        guard connected, negotiated, receipts, clarificationReplies else { return }
        send(["type": "clarification.retire", "clarification": selection.frame])
    }

    /// A spoken request on a connection that also echoed `pipelineCapability` reserves and goes out in one frame,
    /// except a clarification answer, which the brain accepts only under a reservation it already holds.
    func submit(_ id: String, _ message: [String: Any], confirmation: SpokenConfirmations.Capture? = nil) {
        guard connected, negotiated else {
            if Self.spokenApproval(message) { return settle(id, Self.notSentMessage) }
            return hold(id, message)
        }
        guard canSend(message) else { return settle(id, Self.notSentMessage) }
        let startedAt = sentAt[id], drops = drops
        guard receipts else {
            if requiresReceipts { return settle(id, Self.unconfirmedMessage) }
            if message["via"] as? String == "voice" { onSpoken?(id, id.lowercased()) }
            return send(message, failed: { [weak self] in
                guard let self, sentAt[id] == startedAt, self.drops == drops else { return }
                settle(id, "Remy can’t connect right now. Try again.")
            })
        }
        let request = UUID().uuidString.lowercased()
        let frame = message.merging(["id": request]) { $1 }
        localOf[request] = id
        if message["via"] as? String == "voice" { onSpoken?(id, request) }
        if pipelined, message["via"] as? String == "voice", message["clarification"] == nil {
            let reserving = frame.merging(["reserve": true]) { $1 }
            receiptOf[id] = Receipt(request: request, frame: reserving, sent: true, pipelined: true)
            send(reserving)
        } else {
            receiptOf[id] = Receipt(request: request, frame: frame, confirmation: confirmation)
            send(["type": "request.reserve", "request": request])
        }
        expectReceipt(id)
    }

    private static func spokenApproval(_ frame: [String: Any]) -> Bool {
        guard frame["via"] as? String == "voice", frame["clarification"] == nil,
              let text = frame["text"] as? String, !text.contains("?") else { return false }
        let lower = text.lowercased()
        let words = lower.replacingOccurrences(of: #"[^a-z' ]"#, with: " ", options: .regularExpression)
        if LocalConsent.isYes(words) { return true }
        let reply = lower.split { $0.isWhitespace || $0 == "\u{FEFF}" }.joined(separator: " ")
            .replacingOccurrences(of: #"[.!]+$"#, with: "", options: .regularExpression)
            .replacingOccurrences(of: #"(?:,? (?:please|thanks|thank you))+$"#, with: "", options: .regularExpression)
            .trimmingCharacters(in: .whitespaces)
        if LocalConsent.isYes(reply) { return true }
        guard let archive = reply.firstMatch(of: #/\barchive (?:them|it|(?:all )?(?:those|these)(?: [0-9][0-9,.]*)?(?: e-?mails?)?)(?: and mark (?:them|it) (?:as )?read)?$/#) else { return false }
        let lead = reply[..<archive.range.lowerBound].trimmingCharacters(in: CharacterSet(charactersIn: " ,"))
        return lead.isEmpty || lead == "and" || LocalConsent.isYes(lead)
    }

    /// A live connection can drop a receipt frame without answering (its rate limit, or admission it can't check),
    /// so a request that hears neither `reserved` nor `accepted` in time asks for its status, as after a reconnect.
    private func expectReceipt(_ id: String) {
        let startedAt = sentAt[id]
        scheduleReceiptTimer(receiptFor) { [weak self] in
            guard let self, sentAt[id] == startedAt, let receipt = receiptOf[id], receipt.run == nil, !receipt.lost, !receipt.stopping,
                  connected, receipts else { return }
            send(["type": "request.status", "request": receipt.request])
            lose(id, dropped: false)
        }
    }

    /// What he's told when a receipt can't say how a request ended: once its text went out, check before trying again.
    private func uncertain(_ receipt: Receipt) -> String {
        guard receipt.sent else { return receipt.dropped ? Self.notSentMessage : "Remy couldn’t take that request just now, so it wasn’t sent. Try again in a moment." }
        return receipt.dropped ? Self.disconnectedMessage : "Remy couldn’t confirm whether that request ran. Check what happened before trying again."
    }

    private func holdLimit(_ message: [String: Any]) -> Duration {
        message["receipt"] as? Bool == true ? min(holdFor, .seconds(10)) : holdFor
    }

    private func hold(_ id: String, _ message: [String: Any]) {
        held[id] = message
        if !connected {
            backoff = 1
            retry.now()
        }
        let startedAt = sentAt[id]
        scheduleReceiptTimer(holdLimit(message)) { [weak self] in
            guard let self, held[id] != nil, sentAt[id] == startedAt else { return }
            settle(id, Self.notSentMessage)
        }
    }

    /// Marks a receipt for the next connection to ask about, or to send its Stop on, and gives it today's warning
    /// if that connection hasn't said what became of it in time. A held approval keeps its receipt for that Stop.
    private func lose(_ id: String, dropped: Bool = true) {
        guard var receipt = receiptOf[id] else { return }
        receipt.lost = true
        receipt.dropped = dropped
        receipt.pending = false
        if let frame = receipt.frame, Self.spokenApproval(frame) {
            guard receipt.sent else { return close(id, uncertain(receipt)) }
            receipt.frame = nil
        }
        receiptOf[id] = receipt
        let startedAt = sentAt[id]
        scheduleReceiptTimer(reconcileFor) { [weak self] in
            guard let self, sentAt[id] == startedAt, let receipt = receiptOf[id], receipt.lost else { return }
            let stop = OwedStop.receipt(receipt.request)
            guard receipt.stopping, !(connected && receipts) || owed[stop] != nil else { return close(id, uncertain(receipt)) }
            if owed[stop] == nil { owe(stop) }
            close(id, Self.stopOwedMessage)
        }
    }

    /// Waits for the next connection to say what became of a request without a receipt, and gives it today's warning if it hasn't in time.
    private func miss(_ id: String) {
        if let missed = missing[id] {
            if missed.ending { giveUp(id, missed) }
            return
        }
        let since = ContinuousClock.now
        missing[id] = Missing(since: since)
        scheduleReceiptTimer(reconcileFor) { [weak self] in
            guard let self, let missed = missing[id], missed.since == since else { return }
            giveUp(id, missed)
        }
    }

    private func giveUp(_ id: String, _ missed: Missing) {
        guard missed.stopping else { return settle(id, Self.disconnectedMessage) }
        guard owed[.everything] != nil || owed[.run(id)] != nil else { return settle(id, Self.stoppedMessage) }
        if connected { missing[id]?.ending = true } else { settle(id, Self.stopOwedMessage) }
    }

    /// Settles a receipt's request, or, when its reply already came (a held approval), only forgets the receipt.
    private func close(_ id: String, _ message: String, state: String = "error") {
        if sentAt[id] == nil { forgetReceipt(id) } else { settle(id, message, state: state) }
    }

    /// The new connection's features are in: ask what became of each request the old one dropped,
    /// and send the requests that never reached a socket. A pipelined request the brain hadn't accepted goes out again
    /// under the same UUID, which the brain runs at most once. They go in the order he said them, each behind where he was.
    private func resume(asking: Bool) {
        var stopped: Set<String> = []
        for case .receipt(let request) in owed.keys where receipts {
            sendStop(.receipt(request))
            stopped.insert(request)
        }
        for (id, missed) in missing {
            guard asking else {
                giveUp(id, missed)
                continue
            }
            send(["type": "request.resume", "id": id])
        }
        let now = ContinuousClock.now
        func order(_ id: String, _ stopping: Bool) -> (Int, ContinuousClock.Instant) { (stopping ? 0 : 1, sentAt[id] ?? now) }
        for (id, var receipt) in receiptOf.sorted(by: { order($0.key, $0.value.stopping) < order($1.key, $1.value.stopping) }) where receipt.lost {
            guard receipts else {
                if receipt.stopping { owe(.receipt(receipt.request)) }
                close(id, Self.disconnectedMessage)
                continue
            }
            if receipt.stopping {
                if !stopped.contains(receipt.request) { sendStop(.receipt(receipt.request)) }
                continue
            }
            if canSend(receipt.frame), pipelined, receipt.pipelined, receipt.run == nil, let frame = receipt.frame,
               let said = sentAt[id], ContinuousClock.now - said < pipelineResendWindow {
                receipt.lost = false
                receiptOf[id] = receipt
                onSpoken?(id, receipt.request)
                send(frame)
                expectReceipt(id)
                continue
            }
            send(["type": "request.status", "request": receipt.request])
        }
        for (id, message) in held.sorted(by: { (sentAt[$0.key] ?? now) < (sentAt[$1.key] ?? now) }) {
            held[id] = nil
            guard let started = sentAt[id], ContinuousClock.now - started < holdLimit(message) else {
                settle(id, Self.notSentMessage)
                continue
            }
            submit(id, message)
        }
    }

    /// The brain's receipt for a request. Only `unsent` sends it again. Any other outcome is reported as it is, and
    /// `unknown` after its text went out keeps the check-first warning, since a step may already have gone out.
    /// A Stop is answered by its receipt too: `completed` stopped means nothing was dispatched; `unknown` means
    /// later steps are fenced off but one already sent may have happened. A first pipelined send the brain answers
    /// `unknown` without a run was never started, since the brain reserves and starts it in one step.
    private func received(_ message: JSONValue) {
        guard let request = message["request"]?.string, let entry = receiptOf.first(where: { $0.value.request == request }) else { return }
        let id = entry.key
        var receipt = entry.value
        let state = message["state"]?.string
        switch state {
        case "reserved":
            guard receipt.pending || receipt.lost, !receipt.sent, !receipt.stopping, let frame = receipt.frame else { return }
            guard canSend(receipt.frame) else { return close(id, Self.notSentMessage) }
            if receipt.lost, frame["clarification"] != nil { return settle(id, "That clarification is no longer connected.") }
            if let confirmation = receipt.confirmation, captureConfirmation(began: confirmation.began) != confirmation {
                return settle(id, Self.untakenMessage)
            }
            receipt.pending = false
            receipt.lost = false
            receipt.sent = true
            receiptOf[id] = receipt
            send(frame)
            expectReceipt(id)
        case "accepted":
            guard let run = message["run"]?.string, receipt.run == nil || receipt.run == run else { return }
            if !receipt.stopping { receipt.lost = false }
            guard receipt.run == nil else {
                receiptOf[id] = receipt
                return
            }
            if !receipt.stopping, receipt.frame?["receipt"] as? Bool == true { onHome?(.object(["type": .string("ok"), "id": .string(id)])) }
            receipt.pending = false
            receipt.run = run
            receipt.frame = nil
            receiptOf[id] = receipt
            localOf[run] = id
        case "unsent":
            guard receipt.lost, !receipt.stopping, receipt.run == nil else { return }
            guard canSend(receipt.frame) else { return close(id, Self.notSentMessage) }
            guard let frame = receipt.frame else { return settle(id, Self.untakenMessage) }
            if frame["clarification"] != nil {
                return settle(id, "That clarification is no longer connected.")
            }
            receipt.lost = false
            receipt.pending = true
            receipt.sent = false
            receiptOf[id] = receipt
            send(["type": "request.reserve", "request": request])
            expectReceipt(id)
        case "completed":
            guard receipt.lost || receipt.stopping || receipt.run == nil else { return }
            if let run = message["run"]?.string { send(["type": "request.result_ack", "request": request, "run": run]) }
            switch message["outcome"]?.string {
            case "done": close(id, "Remy finished that, but its reply was lost when the connection dropped.", state: "done")
            case "stopped" where receipt.stopping: close(id, "Okay, I stopped.", state: "done")
            case "stopped": close(id, "Remy lost its connection before it did anything, so nothing changed. Ask again when you’re ready.")
            default: close(id, "Remy couldn’t finish that, and the connection dropped before it could say why.")
            }
        case "unknown":
            guard receipt.lost || receipt.stopping || receipt.run == nil else { return }
            if receipt.pipelined, receipt.pending, receipt.run == nil, message["run"] == nil {
                close(id, receipt.stopping ? "Okay, I stopped." : Self.untakenMessage, state: receipt.stopping ? "done" : "error")
            } else if receipt.stopping, receipt.sent {
                close(id, Self.stoppedMessage)
            } else if receipt.stopping {
                close(id, "Okay, I stopped.", state: "done")
            } else {
                close(id, uncertain(receipt))
            }
        default: break
        }
    }

    private func forgetReceipt(_ id: String) {
        guard let receipt = receiptOf.removeValue(forKey: id) else { return }
        localOf[receipt.request] = nil
        guard let run = receipt.run else { return }
        localOf[run] = nil
        reviewable = Array((reviewable + [(id, run)]).suffix(50))
    }

    /// Settles a request here, without the brain's reply: it never reached the brain, the connection dropped, or a receipt said how it ended.
    private func settle(_ id: String, _ message: String, state: String = "error") {
        guard let started = sentAt.removeValue(forKey: id) else { return }
        held[id] = nil
        missing[id] = nil
        forgetReceipt(id)
        if runs[id] != nil { finish(id, keepQuestion: false) }
        onReplyWithoutHistory?(id)
        onReply?(id, message, state, (ContinuousClock.now - started).milliseconds, false, [])
    }

    private var activeRunIDs: Set<String> {
        Set(sentAt.keys).union(runs.keys).union(receiptOf.keys).union(calls.values.compactMap(\.run))
    }

    /// Stops one agent run, or all of them, including requests whose first tool call hasn't arrived yet.
    /// A request under a receipt stops by its client UUID, which works from a newer connection too: while the link is
    /// down, the Stop waits for the next connection, and the Stop's own receipt says how the request ended.
    /// A request that never reached a socket settles here as stopped, as the brain's own reply would.
    func stopRun(_ run: String? = nil) {
        let stopping = run.map { Set([$0]) } ?? activeRunIDs
        for id in stopping { finish(id, keepQuestion: false) }
        var local: [String] = []
        for id in stopping {
            if held.removeValue(forKey: id) != nil {
                local.append(id)
                continue
            }
            guard var receipt = receiptOf[id] else {
                missing[id]?.stopping = true
                continue
            }
            receipt.stopping = true
            receipt.frame = nil
            receiptOf[id] = receipt
            if connected, receipts { sendStop(.receipt(receipt.request)) } else if !receipt.lost { lose(id) }
        }
        if !local.isEmpty {
            Task { [weak self] in for id in local { self?.settle(id, "Okay, I stopped.", state: "done") } }
        }
        if let run, receiptOf[run] != nil || local.contains(run) { return }
        sendStop(run.map(OwedStop.run) ?? .everything)
    }

    /// Sends a Stop, which stays owed until it went out: the connection can end under it.
    private func sendStop(_ stop: OwedStop) {
        let press = owe(stop)
        guard connected else { return }
        send(stop.frame, sent: { [weak self] in self?.wentOut(stop, press) })
    }

    @discardableResult
    private func owe(_ stop: OwedStop) -> Int {
        presses += 1
        owed[stop] = presses
        return presses
    }

    private func wentOut(_ stop: OwedStop, _ press: Int?) {
        guard owed[stop] == press else { return }
        owed[stop] = nil
        for (id, missed) in missing where missed.ending { giveUp(id, missed) }
    }

    /// Stops under a receipt wait for `features`, which says this connection takes them.
    private func sendOwedStops() {
        if owed[.everything] != nil { owed = owed.filter { if case .run = $0.key { false } else { true } } }
        for stop in owed.keys { if case .receipt = stop { continue } else { sendStop(stop) } }
    }

    /// Whether a change to the shared core (docs/core-protocol.md) sets an agent going. Stop, a no and edits never do.
    static func startsCoreWork(_ message: [String: Any]) -> Bool {
        guard message["type"] as? String == "core.change", let command = message["command"] as? [String: Any] else { return false }
        switch command["op"] as? String {
        case "thread.create": return command["text"] != nil
        case "thread.send": return true
        case "request.answer": return command["yes"] as? Bool != false
        default: return false
        }
    }

    /// A Home window request for the brain, on this same socket. A run Home names goes by the brain's id for it.
    func forward(_ message: [String: Any], failed: @escaping () -> Void) {
        if !canStartWork {
            switch message["type"] as? String {
            case "request", "request.reserve", "resume.run", "task.help": return failed()
            case "feed.act" where !["done", "snooze", "mute", "teach"].contains(message["action"] as? String ?? ""): return failed()
            case "suggestion.act" where message["action"] as? String == "accept": return failed()
            case "confirm.answer" where message["yes"] as? Bool != false: return failed()
            case "core.change" where Self.startsCoreWork(message): return failed()
            default: break
            }
        }
        var message = message
        if let run = message["run"] as? String, let server = receiptOf[run]?.run ?? reviewable.last(where: { $0.id == run })?.run { message["run"] = server }
        connections.sending(message)
        send(message, failed: { [connections] in
            connections.notSent(message)
            failed()
        })
    }

    func hello() async -> [String: Any] {
        var frame: [String: Any] = [
            "type": "hello", "device": "mac", "appOnly": appOnly, "runs": true,
            "time_zone": TimeZone.current.identifier, "remote_requester": !appOnly,
            "screen": false, "tools": [], "phone": false, "tv": false, "tv_paired": false,
        ]
        if UserDefaults.standard.bool(forKey: Onboarding.doneKey) { frame["onboarded"] = true }
        if let tools {
            let tv = TVSettings(.standard)
            frame["tools"] = await tools.describeTools()
            frame["screen"] = CGPreflightScreenCaptureAccess()
            frame["phone"] = PhoneSettings(.standard).enabled
            frame["tv"] = tv.enabled
            frame["tv_paired"] = tv.host != nil || tv.service != nil
            frame["capabilities"] = Self.capabilities(requiresReceipts: requiresReceipts)
                + (offerClarification ? [ClarificationPrompt.capability] : [])
                + ["bots.v1", Self.coreCapability, Self.coreAlertsCapability, Self.coreRemindersCapability, Self.offerAlertsCapability, SpokenConfirmations.capability] + (LocalSpeech.available ? Self.localSpeechCapabilities : [])
        } else {
            frame["capabilities"] = ["bots.v1", Self.coreCapability, Self.coreAlertsCapability, Self.coreRemindersCapability, Self.receiptsCapability, Self.mailActionsCapability, Self.consentTiersCapability, Self.scanProgressCapability, Self.partialReplyCapability]
                + (requiresReceipts ? [Self.requiredReceiptsCapability] : [])
                + (offerVoice ? [AppVoice.capability, Self.pipelineCapability] : [])
                + (chatTools == nil ? [] : [ChatTools.capability])
            if chatTools != nil { frame["tools"] = ChatTools.offer }
        }
        if github != nil { frame["capabilities"] = (frame["capabilities"] as? [String] ?? []) + [GitHubRelay.capability] }
        if runner != nil { frame["capabilities"] = (frame["capabilities"] as? [String] ?? []) + [BrainRunner.capability] }
        return frame
    }

    /// Offers this link to GitHub, from its next connection on.
    func offerGitHub() -> GitHubRelay {
        let relay = github ?? GitHubRelay { [weak self] in self?.send($0) }
        github = relay
        return relay
    }

    /// Offers this Mac for the Brain's coding work, from its next connection on.
    func offerWork(terms: @escaping @MainActor () -> BrainRunner.Terms) -> BrainRunner {
        let relay = runner ?? BrainRunner(terms: terms) { [weak self] in self?.send($0) }
        runner = relay
        return relay
    }

    private func connect(_ generation: Int) async {
        while isCurrent(generation) {
            var signedIn = false
            attempt = .now
            connections.began()
            do {
                if let dial {
                    signedIn = true
                    try await dial()
                    throw URLError(.networkConnectionLost)
                }
                let token = try await Services.installToken()
                guard isCurrent(generation) else { return }
                signedIn = true
                var request = URLRequest(url: Services.brain.appending(path: "v1/node"))
                request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
                if let node = Services.pairedNodeToken { request.setValue(node, forHTTPHeaderField: "X-Remy-Node") }
                do {
                    for (name, value) in try await DeviceKey.connectHeaders(token: token) { request.setValue(value, forHTTPHeaderField: name) }
                } catch {
                    guard isCurrent(generation) else { return }
                    connections.failed(LinkFailure(step: .deviceKey, error: error))
                }
                guard isCurrent(generation) else { return }
                let socket = Services.session.webSocketTask(with: request)
                if runner != nil { socket.maximumMessageSize = Self.workLimit }
                self.socket = socket
                socket.resume()
                let hello = await hello()
                guard isCurrent(generation), self.socket === socket else { return }
                send(hello)
                let ponged = OSAllocatedUnfairLock(initialState: true)
                let pinger = Task { [weak self, weak socket] in
                    while !Task.isCancelled {
                        try? await Task.sleep(for: .seconds(20))
                        guard !Task.isCancelled, let socket else { return }
                        guard ponged.withLock({ $0 }) else {
                            Self.log.notice("brain_ping_unanswered")
                            self?.unanswered = true
                            socket.cancel(with: .goingAway, reason: nil)
                            return
                        }
                        ponged.withLock { $0 = false }
                        socket.sendPing { [weak socket] error in
                            guard let error else { return ponged.withLock { $0 = true } }
                            Self.log.notice("brain_ping_failed \(error.localizedDescription, privacy: .public)")
                            socket?.cancel(with: .goingAway, reason: nil)
                        }
                    }
                }
                defer { pinger.cancel() }
                try await receive(on: socket)
            } catch {
                guard isCurrent(generation) else { return }
                let response = socket?.response as? HTTPURLResponse
                let failure = LinkFailure(step: signedIn ? LinkFailure.step(connected: connected, status: response?.statusCode) : .signIn, error: error,
                                          response: response, close: socket?.closeCode.rawValue, unanswered: unanswered)
                connections.failed(failure)
                Self.log.error("brain_link step=\(failure.step.rawValue, privacy: .public) why=\(failure.why, privacy: .public) \(error.localizedDescription, privacy: .public)")
                if [401, 403].contains((socket?.response as? HTTPURLResponse)?.statusCode) || socket?.closeCode.rawValue == 4401 || socket?.response == nil {
                    onRefused?()
                }
            }
            guard isCurrent(generation) else { return }
            disconnect(message: Self.disconnectedMessage, reconnecting: true)
            guard await waitAfterFailure() else { return }
        }
    }

    private func waitAfterFailure() async -> Bool {
        let wait = backoff
        backoff = min(backoff * 2, 30)
        return await waitToRetry(seconds: wait)
    }

    /// Waits out the reconnect backoff, telling Home when the next try is, and again when a held request cuts the wait short.
    func waitToRetry(seconds: Double) async -> Bool {
        let cut = retry.cut
        onRetry?(Date().addingTimeInterval(seconds))
        guard await retry.wait(.seconds(seconds)) else { return false }
        if retry.cut != cut { onRetry?(Date()) }
        return true
    }

    private func isCurrent(_ generation: Int) -> Bool {
        running && generation == self.generation && !Task.isCancelled
    }

    private func receive(on socket: URLSessionWebSocketTask) async throws {
        while running {
            let message = try await socket.receive()
            guard running, self.socket === socket else { return }
            let data: Data
            switch message {
            case .string(let text): data = Data(text.utf8)
            case .data(let bytes): data = bytes
            @unknown default: continue
            }
            guard let value = try? JSONDecoder().decode(JSONValue.self, from: data) else { continue }
            handle(value)
        }
    }

    func handle(_ message: JSONValue) {
        if let github, message["type"]?.string.map({ $0 == "error" || $0.hasPrefix("github") }) == true, let frame = try? JSONEncoder().encode(message), github.receive(frame) { return }
        if let runner, let type = message["type"]?.string, type.hasPrefix("runner."), let frame = try? JSONEncoder().encode(message), runner.receive(type, frame) { return }
        var message = message
        if case .object(var fields) = message, !localOf.isEmpty || !reviewable.isEmpty, fields["type"]?.string != "request.receipt" {
            for key in ["id", "run"] {
                guard let run = fields[key]?.string, let id = localOf[run] ?? (key == "run" ? reviewable.last(where: { $0.run == run })?.id : nil) else { continue }
                fields[key] = .string(id)
            }
            message = .object(fields)
        }
        connections.heard(message)
        switch message["type"]?.string {
        case "ready":
            guard !connected else { return }
            connected = true
            scheduleReceiptTimer(.seconds(min(8 * backoff, 60))) { [weak self, drops] in
                guard let self, running, self.drops == drops, connected, !negotiated else { return }
                restart(afterFailure: true)
            }
            sendOwedStops()
            connections.connected()
            readsUnsure = message["reads_unsure"]?.bool == true
            onConnected?(true)
            Self.log.notice("brain_ready")
        case "call":
            guard let id = message["id"]?.string, let tool = message["tool"]?.string, calls[id] == nil else { return }
            if appOnly { return chatCall(id, tool, message) }
            guard !requiresReceipts || receipts else {
                return send(["type": "result", "id": id].merging(Self.wire(.failed(Self.unconfirmedCallMessage), readsUnsure: readsUnsure)) { $1 })
            }
            let args = message["args"]?.object ?? [:]
            let run = message["run"]?.string
            let localRequest = run.map { localOf[$0] ?? $0 }
                ?? (message["from"] == nil && sentAt.count == 1 ? sentAt.keys.first : nil)
            let callSocket = socket
            let task = Task {
                defer { if self.socket === callSocket, !Task.isCancelled { self.calls[id] = nil } }
                guard self.socket === callSocket, !Task.isCancelled else { return }
                let started = ContinuousClock.now
                let startedUptime = ProcessInfo.processInfo.systemUptime
                let result: NodeResult
                if tool == "type_focused", message["from"] != nil {
                    result = .failed("Typing into the focused field is only available for requests on this Mac.")
                } else {
                    result = await dispatchCall(tool, args, run: run, slot: message["slot"]?.integer ?? 0,
                                                label: message["label"]?.string ?? "Agent", localRequest: localRequest)
                }
                guard self.socket === callSocket, !Task.isCancelled else { return }
                if let localRequest { self.onToolTimed?(localRequest, startedUptime, ProcessInfo.processInfo.systemUptime) }
                let quiet = Self.isPrivate(tool, args)
                let personal = MessagesTool.names.contains(tool) || MailTool.names.contains(tool)
                if let image = result.image, !quiet { self.onFrame?(image, run) }
                let ms = (ContinuousClock.now - started).milliseconds
                Self.log.notice("tool \(tool, privacy: .public) ok=\(result.ok, privacy: .public) ms=\(ms, privacy: .public)")
                let argsText = (try? JSONSerialization.data(withJSONObject: JSONValue.object(args).foundation ?? [:]))
                    .flatMap { String(data: $0, encoding: .utf8) } ?? ""
                var logged: [String: Any] = ["tool": tool, "args": quiet || personal ? "private" : String(argsText.prefix(400)), "ok": result.ok, "ms": ms,
                                             "result": quiet || personal ? "private" : String((result.text ?? result.error ?? result.consent ?? (result.image == nil ? "" : "screenshot")).prefix(300))]
                if tool == "type_focused" {
                    logged["typing_method"] = result.typingMethod
                    logged["typing_verification"] = result.typingVerification ?? "none"
                    logged["result_code"] = result.resultCode
                }
                RequestLog.shared.write("tool", logged)
                send(["type": "result", "id": id].merging(Self.wire(result, readsUnsure: self.readsUnsure)) { $1 })
            }
            calls[id] = (run, task)
        case "status":
            if let id = message["id"]?.string { takeSlot(message["slot"]?.integer, for: id) }
            onRunStatus?(message)
            switch message["state"]?.string {
            case "thinking":
                acting = nil
                onStatus?(.thinking)
            case "acting": acting = (message["device"]?.string ?? "mac", message["step"]?.string ?? "")
            default: break
            }
        case "reply":
            guard let id = message["id"]?.string, !id.hasPrefix("rr_") else { return }
            acting = nil
            missing[id] = nil
            if message["state"]?.string != "confirm", let receipt = receiptOf[id] {
                if let run = receipt.run { send(["type": "request.result_ack", "request": receipt.request, "run": run]) }
                forgetReceipt(id)
            }
            let total = sentAt.removeValue(forKey: id).map { (ContinuousClock.now - $0).milliseconds } ?? 0
            Self.log.notice("reply id=\(id, privacy: .public) state=\(message["state"]?.string ?? "", privacy: .public) brain_ms=\(message["ms"]?.integer ?? 0, privacy: .public) round_trip_ms=\(total, privacy: .public)")
            let quiet = message["private"]?.bool == true || message["location_context"]?.bool == true
            RequestLog.shared.write("reply", ["id": id, "text": quiet ? "private" : message["text"]?.string ?? "", "state": message["state"]?.string ?? "",
                                              "brain_ms": message["ms"]?.integer ?? 0, "round_trip_ms": total,
                                              "actions": quiet ? [] : (message["actions"]?.array ?? []).compactMap(\.string)])
            // Under a receipt the tap's yes goes on in this same run, so app-only Chat keeps it open for that step.
            if !(appOnly && message["state"]?.string == "confirm") { finish(id) }
            let brain = (message["model"]?.array ?? []).compactMap(BrainCallTiming.init(wire:))
            if let marks = BrainMarks(reply: message) { onBrainMarks?(id, marks) }
            if message["history"]?.bool == false { onReplyWithoutHistory?(id) }
            let items = appOnly ? nil : LocalSpeech.items(message["speak"])
            onReply?(id, message["text"]?.string ?? "", message["state"]?.string ?? "done", total, message["quiet"]?.bool ?? false || items != nil, brain)
            if let items { onLocalSpeech?(id, items, message["text"]?.string ?? "") }
        case "run.stopped":
            guard let id = message["id"]?.string, activeRunIDs.contains(id) else { return }
            finish(id, keepQuestion: false)
        case "ended":
            guard let id = message["id"]?.string else { return }
            sentAt[id] = nil
            missing[id] = nil
            forgetReceipt(id)
            finish(id)
            onRunEnded?(id)
        case "device.relink":
            if let code = message["code"]?.string, !code.isEmpty {
                answerRelink(.code(code))
            } else {
                switch message["error"]?.string {
                case "already_relinked", "no_account": answerRelink(.refused)
                default: answerRelink(.retry)
                }
            }
        case "features":
            guard connected, let types = message["types"]?.foundation as? [String] else { return }
            backoff = 1
            negotiated = true
            acknowledgedAppOnly = connected && types.contains("app-only.v1")
            appVoice = offerVoice && acknowledgedAppOnly && types.contains(AppVoice.capability)
            chatToolsOn = acknowledgedAppOnly && chatTools != nil && types.contains(ChatTools.capability)
            receipts = types.contains(Self.receiptsCapability) && (!requiresReceipts || types.contains(Self.requiredReceiptsCapability))
            pipelined = receipts && types.contains(Self.pipelineCapability)
            voiceConfirmations = !appOnly && types.contains(SpokenConfirmations.capability)
            clarificationReplies = offerClarification && receipts && types.contains(ClarificationPrompt.capability)
            if !clarificationReplies { onClarificationRetired?(nil) }
            github?.connected(features: types)
            runner?.connected(features: types)
            onFeatures?(types)
            onHome?(message)
            resume(asking: types.contains(Self.resumeCapability))
            if types.contains("scan.connect") { scan.status() }
        case "scan":
            scan.fromBrain(message)
            onHome?(message)
        case "clarification.prompt":
            if clarificationReplies, let prompt = ClarificationPrompt(message) { onClarificationPrompt?(prompt) }
        case "clarification.retired":
            if clarificationReplies, let selection = ClarificationPrompt.Selection(message) { onClarificationRetired?(selection) }
        case "clarification.rejected":
            if clarificationReplies, let request = message["request"]?.string, let id = localOf[request],
               receiptOf[id]?.frame?["clarification"] != nil {
                settle(id, "That clarification is no longer current.")
            }
        case "request.receipt":
            received(message)
        case "request.resumed":
            guard let id = message["id"]?.string, let missed = missing[id] else { return }
            if message["state"]?.string != "running" { giveUp(id, missed) } else if !missed.stopping { missing[id] = nil }
        case "confirm", "confirm.cleared":
            if voiceConfirmations { spokenQuestions.receive(message, at: voiceNow()) }
            if message["type"]?.string == "confirm" {
                chatTools?.shown(message["id"]?.string, question: message["question"]?.string)
            } else if message["outcome"]?.string != "yes" {
                tools?.consent.clear()
                chatTools?.cleared(message["id"]?.string)
            }
            onHome?(message)
        default:
            onHome?(message)
        }
    }

    /// A call for app-only Chat's own tools (ChatTools), refused unless this connection agreed to them. It answers even
    /// when Stop cut it short, so the brain knows how the step ended; nothing about it goes in the request log.
    private func chatCall(_ id: String, _ tool: String, _ message: JSONValue) {
        let run = message["run"]?.string
        let refusal = !chatToolsOn || message["from"] != nil ? Self.noControl
            : requiresReceipts && !receipts ? Self.unconfirmedCallMessage
            : run.map(ended.contains) == true ? "This request was stopped or ended." : nil
        guard let chatTools, refusal == nil else {
            return send(["type": "result", "id": id, "ok": false, "error": refusal ?? Self.noControl])
        }
        let callSocket = socket
        let task = Task {
            let started = ContinuousClock.now
            // Stop can land between this call arriving and its task starting.
            let result = run.map(self.ended.contains) == true ? .failed("This request was stopped or ended.")
                : await chatTools.run(tool, message["args"]?.object ?? [:], run: run)
            guard self.socket === callSocket, !Task.isCancelled else { return }
            self.calls[id] = nil
            Self.log.notice("chat_tool \(tool, privacy: .public) ok=\(result.ok, privacy: .public) ms=\((ContinuousClock.now - started).milliseconds, privacy: .public)")
            send(["type": "result", "id": id].merging(Self.wire(result, readsUnsure: self.readsUnsure)) { $1 })
        }
        calls[id] = (run, task)
    }

    func dispatchCall(_ tool: String, _ args: [String: JSONValue], run: String?, slot: Int, label: String, localRequest: String? = nil,
                      execute: (NodeTools, String, [String: JSONValue]) async -> NodeResult = { await $0.run($1, $2) }) async -> NodeResult {
        guard let tools else { return .failed(Self.noControl) }
        if let run, ended.contains(run) { return .failed("This request was stopped or ended.") }
        let callSocket = socket
        let target = run.map { runs[$0] ?? start($0, slot: slot, label: label) } ?? tools
        if let acting { onStatus?(.acting(device: acting.device, app: target.targetApp(tool, args) ?? "", step: acting.step)) }
        if run == nil { await ending?.value }
        guard socket === callSocket, !Task.isCancelled else { return .failed("The brain disconnected.") }
        if let run, runs[run] !== target { return .failed("This request was stopped or ended.") }
        let result = await target.counting { await execute(target, tool, args) }
        if socket === callSocket, !Task.isCancelled,
           let action = HandsFreeTouchWindow.completedTool(tool, computerKind: args["action"]?["type"]?.string,
                                                           systemKind: args["action"]?.string, result: result) {
            onActionCompleted?(localRequest, action)
        }
        return result
    }

    /// A new agent run's tools. A run that carries the person's yes to an ended run's question takes that run's window
    /// reads, so it can press the element the question was about.
    func start(_ run: String, slot: Int, label: String) -> NodeTools {
        takeSlot(slot, for: run)
        let made = NodeTools(run: AgentRun(id: run, label: label, slot: slot, taken: sessions))
        made.showRemyView = tools?.showRemyView
        sessions.insert(made.run!.session)
        runs[run] = made
        if let asker = made.consent.asker(ofYes: run), let asked = askers.removeValue(forKey: asker) { asked.tools.handOff(to: made) }
        return made
    }

    /// One run is over: its windows are free and its cursor leaves the screen.
    private func finish(_ run: String, keepQuestion: Bool = true) {
        ended.insert(run)
        chatTools?.stop(run)
        if !keepQuestion { askers[run] = nil }
        guard let tools = runs.removeValue(forKey: run) else { return }
        tools.invalidate()
        let now = ContinuousClock.now
        askers = askers.filter { now - $0.value.at < LocalConsent.questionLifetime }
        if keepQuestion, tools.asked { askers[run] = (tools, now) }
        let previous = ending
        let teardown = Task { await tools.finishRun() }
        ending = Task {
            await previous?.value
            await teardown.value
        }
    }

    /// The brain gives each running run its own slot, so a run on a slot another run holds means that one is over,
    /// though it never got a reply: a newer request replaced it, and usually carries on its label and slot.
    func takeSlot(_ slot: Int?, for run: String) {
        guard let slot, !ended.contains(run) else { return }
        for (other, tools) in runs where other != run && tools.run?.slot == slot { finish(other) }
    }

    private func send(_ object: [String: Any], sent: (() -> Void)? = nil, failed: (() -> Void)? = nil) {
        if let carry { return carry(object) { $0 ? sent?() : failed?() } }
        if let frames {
            sentRequest(object)
            frames(object)
            sent?()
            return
        }
        guard let socket, let data = try? JSONSerialization.data(withJSONObject: object),
              let text = String(data: data, encoding: .utf8) else {
            failed?()
            return
        }
        sentRequest(object)
        socket.send(.string(text)) { error in
            guard let error else {
                if let sent { Task { @MainActor in sent() } }
                return
            }
            Self.log.error("send_failed \(error.localizedDescription, privacy: .public)")
            if let failed { Task { @MainActor in failed() } }
        }
    }
}

extension BrainLink {
    /// A request frame is going out: its local id, under a receipt too.
    fileprivate func sentRequest(_ object: [String: Any]) {
        guard object["type"] as? String == "request", let wire = object["id"] as? String else { return }
        onRequestSent?(localID(wire))
    }
}

extension Duration {
    var milliseconds: Int { Int(components.seconds * 1000 + components.attoseconds / 1_000_000_000_000_000) }
}
