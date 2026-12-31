import Foundation

/// Code with the harness on: many tasks at once in the person's own
/// repositories, each in its own worktree on the helper (HARNESS.md).
/// The helper keeps the tasks and their conversations; this actor shows them,
/// sends the person's commands, and finds everything again after either side
/// restarts. `CodeSessions` stays as it was for when the switch is off.
public actor HarnessSessions: CodeServing {
    /// A message handed to a running task that hasn't begun its own turn yet.
    struct Message {
        let id: String
        var text: String
        let steer: Bool
        /// The number of the work it will be.
        let work: Int
        var turn: String?
        let at: String
        /// From before Remy closed, and sent again: the helper may show it already.
        var again = false
        var uncertain = false
    }

    /// A test run, its number, and the latest Stop of it.
    struct Run {
        let work: Int
        let start: Task<String, any Error>
        var stop = 0
    }

    /// What this Mac knows of a task beyond what the page sees.
    struct Live {
        /// The helper's id for the task.
        var thread: String?
        /// The helper's turn now running.
        var turn: String?
        /// The call that starts a turn, until it settles.
        var begin: Task<Void, Never>?
        /// His words in the turn it does now, or did last: the engine's conversation has them only once it began.
        var said: [HarnessStep] = []
        /// The agent did something in that turn, so the conversation has them.
        var begun = false
        /// When its last turn ended.
        var ended: String?
        /// What it does has no turn of the helper's yet: the next one named is it, and any other is work of its own.
        var unnamed = false
        var run: Run?
        var messages: [Message] = []
        var requests: [(approval: CodexApproval, questions: [HarnessQuestion])] = []
        var answering = false
        /// The conversation was read while a turn ran, so it is read once more at its end.
        var mixed = false
        /// The latest read of the pull request's comments, until it is answered.
        var comments: UUID?
        /// His latest choice about watching the pull request.
        var watch: UUID?
    }

    static let openLimit = 8
    static let earlyLimit = 2048

    var store: HarnessStore
    let link: HelperLink
    let github: (any GitHubTokens)?
    let pick: CodeSessions.PickFolder
    let open: @Sendable (URL) async -> Void
    let log: CodeLog

    var lives: [String: Live] = [:]
    /// Tasks by the helper's thread id and turn id.
    var byThread: [String: String] = [:]
    var byTurn: [String: String] = [:]
    /// Turns that ended lately: a late event never revives one.
    var ended: [String] = []
    /// Events that arrived before the reply that says whose they are.
    private var early: [String: [HarnessEvent]] = [:]
    /// A new helper's tasks are still being read: news of a turn waits until its task is known.
    var listing = false
    /// Tasks the Brain began meanwhile.
    var begun: [HarnessRecord] = []
    /// A helper said what its tasks are since launch. Until then one may have messages waiting that nothing here knows of.
    var listed = false
    var checks: [String: String] = [:]
    private var earlyChecks: [String: [HarnessEvent]] = [:]
    /// Conversations in memory, the one opened last at the end.
    var opened: [String] = []

    var current: CodeHelper?
    var attaching: Task<Void, Never>?
    /// The helper heard the latest Stop everything and said that something still runs, which may be in a task no list shows.
    var runsOn = false
    /// The helper before, while its end isn't confirmed.
    var loose: CodeHelper?
    /// What is over couldn't be written down, and is being tried again.
    var saving = false
    private var relist = false
    private var restarts = 0
    var closed = false
    /// A close couldn't confirm the helper's end: only refresh and Stop are left.
    var kept = false
    var picking = false
    /// Counts everything that begins and every Stop, to tell what was there when he pressed it.
    var counted = 1 << 20
    /// Numbers for what a new helper brings along: all of it began before anything he presses while it is being read,
    /// and what the first one brings before anything he presses at all.
    private var brought = 0
    /// When the helper of now was found: what it does itself, it began after that.
    private var attached: String?
    /// What he sent before Remy closed and the helper never answered, until there is a helper to send it to.
    var unsent: [HarnessStore.Start] = []
    var modelRead = 0
    var authChanging = false
    var signingIn = false
    let signedInSink: AsyncStream<Void>.Continuation
    public nonisolated let signedIn: AsyncStream<Void>
    /// Token hand-overs under way, and when each repository last got one.
    var handing: [String: Task<Bool, Never>] = [:]
    var handed: [String: ContinuousClock.Instant] = [:]
    /// Counts sign-outs of GitHub: a token asked for before one is worth nothing after it.
    var signOuts = 0
    /// Listens for news about GitHub until these sessions close.
    private var news: Task<Void, Never>?
    /// The Brain's coding work for this account.
    let brain: BrainRunner?
    private var work: Task<Void, Never>?
    /// The link to the Brain, while it is up.
    var brainLink: String?
    var told: Told?
    var telling: Task<Void, any Error>?
    /// Waits to start a helper again after one failed, and how often in a row that was.
    var returning: Task<Void, Never>?
    var falls = 0
    /// The longest wait before that is 64 times this.
    var firstWait: Duration = .seconds(1)
    private var attachedAt = ContinuousClock.now

    var terminalOutput: [String: String] = [:]
    var terminalExits: [String: Int?] = [:]
    private let terminalSink: AsyncStream<Void>.Continuation
    /// Says that `drainTerminals()` has something. Terminal output never enters a snapshot.
    public nonisolated let terminalSignals: AsyncStream<Void>

    private let changes: AsyncStream<HarnessSnapshot>.Continuation
    public nonisolated let updates: AsyncStream<HarnessSnapshot>
    public internal(set) var snapshot: HarnessSnapshot

    public init(
        directory: URL, account: UUID, link: HelperLink, github: (any GitHubTokens)? = nil, brain: BrainRunner? = nil,
        pick: @escaping CodeSessions.PickFolder,
        open: @escaping @Sendable (URL) async -> Void = { _ in }, log: @escaping CodeLog = systemCodeLog
    ) throws {
        store = try HarnessStore(directory: directory, account: account)
        let left = Self.left(&store)
        self.link = link
        self.github = github
        self.brain = brain
        self.pick = pick
        self.open = open
        self.log = log
        (updates, changes) = AsyncStream.makeStream(bufferingPolicy: .bufferingNewest(1))
        (signedIn, signedInSink) = AsyncStream.makeStream(bufferingPolicy: .bufferingNewest(1))
        (terminalSignals, terminalSink) = AsyncStream.makeStream(bufferingPolicy: .bufferingNewest(1))
        snapshot = HarnessSnapshot(github: GitHubAccount(state: .unavailable))
        snapshot.folders = store.folders.map(Self.view)
        snapshot.threads = store.old.history.compactMap { [store] task in
            guard let folder = store.folder(task.folderId), !folder.removed else { return nil }
            return Self.old(task, in: folder.id, resumable: store.old.session(task.id)?.providerId != nil)
        } + store.tasks.compactMap { [store] task in
            guard let folder = store.folder(task.folderId), !folder.removed else { return nil }
            var thread = HarnessThread(id: task.id, folderId: folder.id, title: "Task · \(task.id.prefix(8))",
                                       status: task.status.active ? .starting : task.status)
            thread.restored = task.status.active
            return thread
        }
        for task in store.tasks {
            lives[task.id] = Live(thread: task.threadId)
            byThread[task.threadId] = task.id
        }
        unsent = left.unsent
        for task in left.tasks {
            snapshot.threads.append(task)
            lives[task.id] = Live()
        }
        Task { [weak self, link] in
            for await auth in link.authUpdates { await self?.follow(auth) }
        }
        if let github {
            let updates = github.updates()
            Task { [weak self] in await self?.listen(updates) }
        }
        if let brain {
            Task { [weak self] in await self?.follow(await brain.listen(account)) }
        }
    }

    private func follow(_ news: AsyncStream<BrainRunner.News>) {
        guard !closed else { return }
        work = Task { [weak self] in
            for await one in news { await self?.hear(one) }
        }
    }

    private func listen(_ updates: AsyncStream<GitHubUpdate>) {
        guard !closed else { return }
        news = Task { [weak self] in
            for await update in updates { await self?.follow(update) }
        }
    }

    static func view(_ folder: HarnessStore.Folder) -> HarnessFolder {
        HarnessFolder(id: folder.id, name: URL(fileURLWithPath: folder.path).lastPathComponent, path: folder.path, mode: folder.mode)
    }

    /// A task from before the harness, in its private copy: it opens and compares, nothing more.
    private static func old(_ task: CodeThread, in folder: String, resumable: Bool) -> HarnessThread {
        var thread = HarnessThread(id: task.id, folderId: folder, title: task.title, branch: task.branch, turnId: task.turnId, status: task.status)
        for step in task.steps { thread.append(step.kind, step.text) }
        thread.error = task.error
        thread.readOnly = true
        thread.loaded = !resumable
        return thread
    }

    func publish() {
        snapshot.revision += 1
        changes.yield(snapshot)
        saveLater()
    }

    func position(_ id: String) -> Int? { snapshot.threads.firstIndex { $0.id == id } }

    func thread(_ id: String) -> HarnessThread? { position(id).map { snapshot.threads[$0] } }

    func edit(_ id: String, _ change: (inout HarnessThread) -> Void) {
        if let i = position(id) { change(&snapshot.threads[i]) }
    }

    // MARK: the helper

    /// The helper, with this account's projects open and its tasks listed.
    func engine() async throws -> CodeHelper {
        if kept, let current { return current }
        guard !closed else { throw CodeError.unavailable }
        let helper = try await link.helper()
        guard !closed else { throw CodeError.unavailable }
        if helper !== current {
            // This may be known before the old one's end is heard.
            if current != nil { part() }
            current = helper
            attaching = Task { await attach(helper) }
        }
        await attaching?.value
        guard await helper.harness else { throw CodeRefusal("This version of Code can’t work in your project’s own folder yet.") }
        return helper
    }

    /// Runs a request, once more on the next helper when this one ended or
    /// went quiet before replying. The command id makes that repeat safe. What has
    /// none names a task as it was when he asked: `wanted` looks at it before every
    /// send, once there is a helper to send to, and a request nobody wants any more is stale.
    func act<T: Sendable>(_ body: @Sendable (CodeHelper) async throws -> T, while wanted: () -> Bool = { true }) async throws -> T {
        for attempt in 0..<2 {
            let helper = try await engine()
            guard wanted() else { throw CodeError.stale }
            do { return try await body(helper) } catch let error as HelperError {
                guard attempt == 0, error.code == "unavailable", !(await helper.isOpen) else { throw error }
            } catch let error as HelperFailure {
                guard attempt == 0, error != .protocolError else { throw CodeError.unconfirmed }
            }
        }
        throw CodeError.unavailable
    }

    private func attach(_ helper: CodeHelper) async {
        loose = nil
        endStops()
        if attached != nil {
            brought = counted
            counted += 1 << 20
        }
        attached = Self.now()
        attachedAt = .now
        guard await helper.harness else { return }
        let events = await helper.harnessEvents()
        Task {
            for await event in events {
                if case .runner(let text, let link) = event { await brain?.send(text, link: link) } else { handle(event) }
            }
            await lost(helper)
        }
        if let auth = await helper.auth { follow(auth) }
        guard await revokeSaved(on: helper), await stopSaved(on: helper) else { return }
        beginUnsent()
        await openProjects(on: helper)
        await loadModels(on: helper)
        guard current === helper else { return }
        listing = true
        await list(on: helper, fresh: true)
        if current === helper {
            heard()
            sendUnsent()
        }
        publish()
        await followGitHub(on: helper)
        // Until it hears from the Brain, a new helper goes on with none of the Brain's work.
        do { try await tellLink(helper) } catch { comeBack() }
    }

    func openProjects(on helper: CodeHelper) async {
        await withTaskGroup(of: Void.self) { group in
            for folder in store.folders { group.addTask { await self.openProject(folder.id, on: helper) } }
        }
    }

    /// Opens a folder's repository and shows it, or why it can't be opened.
    func openProject(_ id: String, on helper: CodeHelper) async {
        guard let path = store.folder(id)?.path else { return }
        do {
            let project = try await helper.openProject(path)
            guard store.folder(id)?.path == path else { return }
            let kept = try store.bind(id, to: project)
            if kept != id {
                snapshot.folders.removeAll { $0.id == id }
                for i in snapshot.threads.indices where snapshot.threads[i].folderId == id { snapshot.threads[i].folderId = kept }
            }
            guard let saved = store.folder(kept), !saved.removed else { return }
            var folder = snapshot.folders.first { $0.id == kept } ?? Self.view(saved)
            folder.name = project.name
            folder.path = project.root
            folder.branch = project.branch ?? project.head.map { String($0.prefix(8)) } ?? ""
            folder.setup = project.setup
            folder.project = project
            folder.project?.setup = nil
            folder.problem = nil
            show(folder)
        } catch let error as HelperError where error.code == "invalid" {
            edit(folder: id) {
                $0.project = nil
                $0.problem = .init(reason: error.reason ?? "unreadableRepository",
                                   detail: error.detail ?? "Remy can’t open this folder as a project.", repositories: error.repositories)
            }
        } catch {
            edit(folder: id) { if $0.project == nil { $0.problem = .init(reason: "unavailable", detail: "Code couldn’t open this project. Try again.") } }
        }
    }

    func edit(folder id: String, _ change: (inout HarnessFolder) -> Void) {
        if let i = snapshot.folders.firstIndex(where: { $0.id == id }) { change(&snapshot.folders[i]) }
    }

    func show(_ folder: HarnessFolder) {
        if let i = snapshot.folders.firstIndex(where: { $0.id == folder.id }) {
            snapshot.folders[i] = folder
        } else {
            snapshot.folders.append(folder)
        }
    }

    /// Brings the tasks on screen in line with the helper's. On a fresh helper
    /// nothing this Mac thought was running still counts.
    func list(on helper: CodeHelper, fresh: Bool) async {
        guard let all = try? await helper.threads() else {
            if fresh { for id in unclaimed { settle(id, .crashed) } }
            return
        }
        var records = all.threads
        // One list holds only so many. Then each project is asked for its own, and one still cut off says nothing about what isn't in it.
        var whole: Set<String> = []
        if all.more {
            for project in store.folders.compactMap(\.projectId) {
                guard let own = try? await helper.threads(project: project) else { continue }
                if !own.more { whole.insert(project) }
                let known = Set(records.map(\.threadId))
                records += own.threads.filter { !known.contains($0.threadId) }
            }
        }
        let starting = lives.values.contains { $0.begin != nil && $0.thread == nil }
        // Parents first, so a child finds the folder and the task it belongs to.
        for record in records.sorted(by: { ($0.parentThreadId == nil ? 0 : 1, $0.createdAt) < ($1.parentThreadId == nil ? 0 : 1, $1.createdAt) }) {
            // One he started, whose answer never came.
            if let start = record.commandId.flatMap(store.start), start.begins, lives[start.taskId].map({ $0.thread == nil }) == true {
                bind(start.taskId, to: record.threadId)
            }
            if byThread[record.threadId] == nil, starting {
                // One of these may be the task whose start is still being repeated.
                relist = true
            } else {
                // A start whose reply was repeated says nothing more by itself: the record knows how it went.
                let quiet = byThread[record.threadId].flatMap(position).map { snapshot.threads[$0].status == .starting } == true
                adopt(record, fresh: fresh || quiet)
            }
        }
        guard fresh else { return }
        listed = true
        let there = Set(records.map(\.threadId))
        func gone(_ thread: String, in folder: String?) -> Bool {
            guard !there.contains(thread) else { return false }
            guard all.more else { return true }
            return folder.flatMap { store.folder($0)?.projectId }.map { whole.contains($0) } ?? false
        }
        for id in unclaimed {
            guard let thread = lives[id]?.thread else { settle(id, .crashed); continue }
            if gone(thread, in: position(id).map { snapshot.threads[$0].folderId }) {
                settle(id, .crashed)
            } else if !there.contains(thread) {
                // Nobody said what became of it. Its old turn means nothing to this helper, so Stop has to name the task.
                lives[id]?.turn = nil
                edit(id) { $0.restored = false }
            }
        }
        // A task that ended before its agent began is gone at the helper. One made since this start keeps its words on screen.
        for task in store.tasks where gone(task.threadId, in: task.folderId) {
            guard let i = position(task.id), snapshot.threads[i].createdAt == nil else { continue }
            // So does one with words that are only here, until he goes on or forgets it.
            if let words = store.starts.first(where: { $0.taskId == task.id && $0.ended != nil && !$0.begins }) {
                (snapshot.threads[i].title, snapshot.threads[i].createdAt) = (String(words.text.prefix(80)), words.at)
            } else {
                try? drop(task.id)
            }
        }
        snapshot.threads.sort { ($0.createdAt ?? "") < ($1.createdAt ?? "") }
    }

    /// Reads the tasks again on the same helper. News meanwhile counts after the list, which may be older.
    func relist(on helper: CodeHelper) async {
        listing = true
        await list(on: helper, fresh: false)
        if current === helper { heard() }
    }

    /// Tasks shown as running whose start isn't still being made.
    var unclaimed: [String] { snapshot.threads.filter { $0.status.active && lives[$0.id]?.begin == nil }.map(\.id) }

    func adopt(_ record: HarnessRecord, fresh: Bool) {
        let id = byThread[record.threadId] ?? record.threadId
        // The folder may be another project by now. A task known from before stays where it was.
        guard let folder = store.folder(project: record.projectId) ?? thread(id).flatMap({ store.folder($0.folderId) }), !folder.removed else { return }
        var thread = position(id).map { snapshot.threads[$0] }
            ?? HarnessThread(id: id, folderId: folder.id, title: record.title, status: record.status.page)
        guard thread.readOnly != true else { return }
        let wasActive = thread.status.active || store.task(id)?.status.active == true
        thread.folderId = folder.id
        thread.title = record.title
        thread.branch = record.branch ?? ""
        thread.base = record.base
        thread.path = record.path
        thread.parentId = record.parentThreadId.map { byThread[$0] ?? $0 }
        thread.model = record.model
        thread.effort = record.effort
        thread.mode = record.mode.map { $0 == "workspaceWrite" ? .edit : .ask }
        thread.createdAt = record.createdAt
        thread.updatedAt = record.updatedAt
        thread.workspaceMissing = record.workspaceMissing ? true : nil
        thread.core = record.core
        thread.watching = record.watching
        var live = lives[id] ?? Live()
        live.thread = record.threadId
        byThread[record.threadId] = id
        // The same turn keeps its number.
        let had = (turn: live.turn, work: thread.work, messages: live.messages)
        func work(_ turn: String?) -> Int {
            if turn != nil, turn == had.turn { return had.work }
            if let message = had.messages.first(where: { $0.turn != nil && $0.turn == turn }) { return message.work }
            brought += 1
            return brought
        }
        func since(_ turn: String) -> String { had.messages.first { $0.turn == turn }?.at ?? attached ?? Self.now() }
        if fresh, live.begin == nil {
            let queue = (record.queue ?? []).map { Message(id: $0.turnId, text: $0.text, steer: false, work: work($0.turnId), turn: $0.turnId, at: since($0.turnId), uncertain: $0.uncertain == true) }
            // Right after a restart a waiting task may come without its turn, which is the first in its queue.
            let turn = record.turnId ?? (record.status == .queued ? queue.first?.turn : nil)
            if record.status.page.active { thread.work = queue.first { $0.turn == turn }?.work ?? work(turn) }
            live.turn = nil
            live.unnamed = false
            live.requests = []
            // One still being sent stays: its request is repeated, or its reply is on the way.
            live.messages = queue + live.messages.filter { $0.turn == nil }
            for message in live.messages { if let turn = message.turn { byTurn[turn] = id } }
            // A turn that had no place yet when the helper ended was called stopped, and begins again under the same id.
            let known = Set(live.messages.compactMap(\.turn) + [turn].compactMap(\.self))
            ended.removeAll(where: known.contains)
            thread.approval = nil
            thread.questions = nil
            thread.queue = Self.waiting(live.messages, behind: thread.steps)
            thread.status = record.status.page
            thread.restored = false
            thread.error = nil
            if record.status.page.active {
                // A turn without its place yet shows as waiting, and begins like any other queued one.
                if let first = record.queue?.first, first.turnId == turn {
                    if let last = thread.steps.last, last.kind == .user, first.text.hasPrefix(last.text) { thread.steps.removeLast() }
                    live.said.removeAll { first.text.hasPrefix($0.text) }
                } else {
                    live.turn = turn
                    // It waited here until now.
                    if let message = had.messages.first(where: { $0.turn != nil && $0.turn == turn }) {
                        let words = HarnessStep(kind: .user, text: message.text, at: max(message.at, live.ended ?? ""))
                        live.said = [words]
                        if thread.loaded { thread.append(.user, words.text, at: words.at) }
                    }
                }
                live.mixed = thread.loaded
                thread.turnId = turn ?? ""
                if let turn { byTurn[turn] = id }
            } else if wasActive, record.status == .stopped {
                thread.finish(queue.contains(where: { $0.uncertain }) ? .stopped : .crashed)
            }
            if !record.status.page.active {
                if let start = store.starts.first(where: { $0.taskId == id && $0.begins && $0.ended == .interrupted }) {
                    live.said = [HarnessStep(kind: .user, text: start.text, at: start.at)]
                    keepShown(start)
                }
                store.drop { $0.taskId == id && $0.begins }
            }
            if wasActive, thread.loaded { Task { try? await read(id, quietly: true) } }
        }
        lives[id] = live
        if let i = position(id) { snapshot.threads[i] = thread } else { snapshot.threads.append(thread) }
        save(id)
        flushKnown()
    }

    /// The helper's end of the link closed: a clean idle exit leaves nothing
    /// to do; otherwise a new helper says what became of the tasks, and goes on
    /// with the Brain's.
    private func lost(_ helper: CodeHelper) async {
        guard current === helper else { return }
        let gone = await helper.ended()
        guard current === helper, !closed else { return }
        current = nil
        attaching = nil
        part()
        if gone { endStops() } else { loose = helper }
        if attachedAt.duration(to: .now) > Self.settledAfter { falls = 0 }
        let running = unclaimed, idled = await helper.idled
        publish()
        guard !running.isEmpty else { return idled ? () : comeBack() }
        restarts += 1
        if gone, restarts <= 3, (try? await engine()) != nil { return }
        for id in running where thread(id)?.status.active == true && !(gone && comesBack(id)) { settle(id, gone ? .crashed : .stopUnconfirmed) }
        publish()
        comeBack()
    }

    /// What only the old helper could still tell or do goes with it.
    private func part() {
        listing = false
        told = nil
        begun.removeAll()
        early.removeAll()
        earlyChecks.removeAll()
        handed.removeAll()
        for i in snapshot.threads.indices {
            snapshot.threads[i].terminals = nil
            if snapshot.threads[i].tests?.state == .running { snapshot.threads[i].tests?.state = .stopped }
        }
    }

    // MARK: events

    func handle(_ event: HarnessEvent) {
        if let turn = event.turn {
            route(event, turn: turn)
        } else {
            switch event {
            case .child(let child): follow(child)
            case .size(let thread, let size): on(thread) { $0.size = size.files == 0 ? nil : size }
            case .pullRequest(let thread, let pull): if let id = byThread[thread] { show(pull, on: id) }
            case .fixing(let thread, let turn, let reason): on(thread) { $0.fixing = HarnessFixing(turnId: turn, reason: reason) }
            case .checkOutput(let run, _): check(event, run: run)
            case .checkFinished(let check): self.check(event, run: check.runId)
            case .terminalHistory(let id, let history): terminal(id, history: history)
            case .terminalOutput(let id, let data): terminal(id, data: data)
            case .terminalExited(let id, let code): terminal(id, exited: code)
            case .tokenNeeded(let request): Task { await hand(request) }
            case .started(let record): began(record)
            default: break
            }
        }
        publish()
    }

    private func on(_ thread: String, _ change: (inout HarnessThread) -> Void) {
        if let id = byThread[thread] { edit(id, change) }
    }

    private func route(_ event: HarnessEvent, turn: String) {
        guard listing || !ended.contains(turn) else { return }
        if !listing, byTurn[turn] == nil, let thread = event.thread, let id = byThread[thread] { byTurn[turn] = id }
        guard !listing, let id = byTurn[turn] else {
            var held = early[turn] ?? []
            // Past the limit only what decides a turn is kept; its text can be read back.
            if held.count < Self.earlyLimit || !event.bulk { held.append(event) }
            early[turn] = held
            return
        }
        apply(event, turn: turn, to: id)
    }

    /// A reply said which task a turn belongs to: what already arrived for it follows.
    func link(turn: String, to id: String) {
        guard !ended.contains(turn) else { return }
        byTurn[turn] = id
        // One that was put back waits, and says so itself once it begins.
        let waits = early[turn]?.contains(where: \.waits) == true || lives[id]?.messages.contains { $0.turn == turn } == true
        if lives[id]?.turn == nil, lives[id]?.begin != nil, !waits {
            lives[id]?.turn = turn
            lives[id]?.unnamed = false
        }
        for event in early.removeValue(forKey: turn) ?? [] { apply(event, turn: turn, to: id) }
    }

    /// The list is in: what the helper said right after it counts now.
    private func heard() {
        listing = false
        let tasks = begun
        begun.removeAll()
        for task in tasks { began(task) }
        // The turn a message had comes before the one it has now.
        for (turn, events) in early.sorted(by: { !$0.value.contains(where: \.waits) && $1.value.contains(where: \.waits) }) {
            early[turn] = nil
            for event in events { route(event, turn: turn) }
        }
    }

    /// Turns the helper began by itself on tasks that are known by now.
    private func flushKnown() {
        guard !listing else { return }
        for (turn, events) in early {
            if let id = events.lazy.compactMap(\.thread).first.flatMap({ byThread[$0] }) { link(turn: turn, to: id) }
        }
    }

    /// Ties a task to the helper's thread, dropping a second entry for the same one.
    func bind(_ id: String, to thread: String) {
        guard lives[id]?.thread != thread else { return }
        if let other = byThread[thread], other != id {
            snapshot.threads.removeAll { $0.id == other }
            lives[other] = nil
            opened.removeAll { $0 == other }
            for (turn, owner) in byTurn where owner == other { byTurn[turn] = id }
        }
        byThread[thread] = id
        lives[id]?.thread = thread
        save(id)
        flushKnown()
    }

    func save(_ id: String) {
        guard let i = position(id), let thread = lives[id]?.thread, id != thread else { return }
        let task = HarnessStore.Task(id: id, threadId: thread, folderId: snapshot.threads[i].folderId, status: snapshot.threads[i].status)
        // Without this entry the task still comes back from the helper, under its own id.
        if store.task(id)?.status != task.status || store.task(id)?.folderId != task.folderId { try? store.save(task) }
    }

    /// Makes a turn the task's current one, with the message that asked for it.
    private func promote(_ turn: String, on id: String) {
        guard var live = lives[id] else { return }
        live.turn = turn
        live.requests = []
        // A start under way, or an agent the helper told of first.
        let begun = live.unnamed
        live.unnamed = false
        let message = !begun ? live.messages.firstIndex { $0.turn == turn } ?? live.messages.firstIndex { $0.turn == nil } : nil
        let next = message.map { live.messages.remove(at: $0) }
        // An earlier turn may have said the very same, so these count from its end.
        let words = next.map { HarnessStep(kind: .user, text: $0.text, at: max($0.at, live.ended ?? "")) }
        if !begun { live.said = words.map { [$0] } ?? [] }
        live.begun = false
        lives[id] = live
        edit(id) {
            $0.status = .starting
            $0.error = nil
            $0.approval = nil
            $0.questions = nil
            if live.begin == nil || !begun { $0.turnId = next?.id ?? turn }
            if !begun { $0.work = next?.work ?? count() }
            if let words, $0.loaded { $0.append(.user, words.text, at: words.at) }
        }
        if let thread = thread(id), thread.work > thread.stop.number { heard(id) }
        showQueue(id)
    }

    /// The agent never got this message, so it waits again and is no part of the conversation. The list may have it already.
    private func putBack(_ turn: String, _ text: String, model: String?, on id: String) {
        guard var live = lives[id], live.turn != turn else { return }
        if let model, thread(id)?.core != nil { edit(id) { $0.model = model } }
        if let current, live.turn == nil, thread(id)?.core != nil {
            Task { await loadModels(on: current, refresh: true) }
        }
        if let i = live.messages.firstIndex(where: { $0.turn == turn }) {
            guard thread(id)?.core != nil else { return }
            var waiting = live.messages.remove(at: i)
            waiting.text = text
            live.messages.insert(waiting, at: 0)
            lives[id] = live
            return showQueue(id)
        }
        let all = live.said.count
        // Others may have joined it while it waited for its place.
        let joined = (0...all).dropFirst().first { live.said.suffix($0).map(\.text).joined(separator: "\n\n") == text }
        let mine = joined.map { all - $0..<all } ?? live.said.lastIndex { $0.text == text }.map { $0..<$0 + 1 } ?? 0..<0
        let at = mine.first.flatMap { live.said[$0].at } ?? Self.now()
        edit(id) { task in
            // The conversation may have been read since, with them in it, and those that joined as one.
            for said in Array(live.said[mine]) + (mine.count > 1 ? [HarnessStep(kind: .user, text: text, at: at)] : []) {
                if let i = task.steps.lastIndex(where: { $0.kind == .user && $0.text == said.text && ($0.id == nil || ($0.at ?? "") >= (said.at ?? at)) }) { task.steps.remove(at: i) }
            }
        }
        // What was being started waits now, so the next turn isn't its first.
        if !mine.isEmpty { live.unnamed = false }
        live.said.removeSubrange(mine)
        live.messages.insert(Message(id: turn, text: text, steer: false, work: count(), turn: turn, at: at), at: 0)
        lives[id] = live
        showQueue(id)
    }

    func showQueue(_ id: String) {
        let messages = lives[id]?.messages ?? []
        edit(id) { $0.queue = Self.waiting(messages, behind: $0.steps) }
    }

    private static func waiting(_ messages: [Message], behind steps: [HarnessStep]) -> [HarnessQueued]? {
        let now = steps.last { $0.kind == .user }?.text
        let waiting = messages.filter { message in
            if message.steer { return false }
            // Until its answer says which one it is, the same words in the helper's queue or in its turn are taken for it.
            return !message.again || message.turn != nil || (now != message.text && !messages.contains { $0.turn != nil && $0.text == message.text })
        }.map { HarnessQueued(turnId: $0.id, text: $0.text, reviewTurn: $0.turn == $0.id ? nil : $0.turn, uncertain: $0.uncertain ? true : nil) }
        return waiting.isEmpty ? nil : waiting
    }

    private func apply(_ event: HarnessEvent, turn: String, to id: String) {
        guard let live = lives[id] else { return }
        if let thread = event.thread { bind(id, to: thread) }
        if case .waits(_, _, let text, let model, let uncertain) = event {
            guard uncertain else { return putBack(turn, text, model: model, on: id) }
            if let index = live.messages.firstIndex(where: { $0.turn == turn }) {
                lives[id]?.messages[index].uncertain = true
            } else {
                let held = Message(id: turn, text: text, steer: false, work: count(), turn: turn, at: Self.now(), uncertain: true)
                lives[id]?.messages.insert(held, at: 0)
            }
            return showQueue(id)
        }
        if live.turn != turn {
            if case .turn(_, .finished) = event {
                lives[id]?.messages.removeAll { $0.turn == turn }
                end(turn)
                // It never got its place, so nothing else says the task is over.
                if case .turn(_, .finished(let outcome)) = event, live.turn == nil, live.begin == nil,
                   position(id).map({ snapshot.threads[$0].status.active }) == true { settle(id, outcome) }
                return showQueue(id)
            }
            // A queued turn may announce itself while the one before it still runs.
            guard live.turn == nil || event.streams else { return }
            promote(turn, on: id)
        }
        if event.streams { lives[id]?.begun = true }
        guard let i = position(id) else { return }
        let stopping = snapshot.threads[i].status == .stopping
        if case .turn(_, .finished(let outcome)) = event {
            if outcome != .crashed { (restarts, falls) = (0, 0) }
            settle(id, outcome)
            return
        }
        guard !stopping else { return }
        func running() {
            snapshot.threads[i].status = .running
            snapshot.threads[i].waitingFor = nil
        }
        func add(_ change: (inout HarnessThread) -> Void) {
            if lives[id]?.requests.isEmpty != false { running() }
            if snapshot.threads[i].loaded { change(&snapshot.threads[i]) }
        }
        switch event {
        case .turn(_, .thread): if snapshot.threads[i].status == .starting { running() }
        case .turn(_, .delta(let text, let item)): add { $0.say(text, item: item) }
        case .turn(_, .correction(let item, let text)): add { $0.correct(item, text) }
        case .step(_, let item, let text): add { $0.append(step: text, item: item) }
        case .output(_, let item, let text): add { $0.append(output: text, id: item) }
        case .turn(_, .diff): refreshChanges(id)
        case .turn(_, .approval(let approval)): request(approval, [], on: id)
        case .question(_, let approval, let questions): request(approval, questions, on: id)
        case .turn(_, .resolved(let approval)): resolve(approval, on: id)
        case .queued(_, let wait):
            guard let wait else { return add { _ in } }
            snapshot.threads[i].status = .starting
            snapshot.threads[i].waitingFor = wait
        case .workspace(_, let place):
            snapshot.threads[i].path = place.path
            snapshot.threads[i].branch = place.branch
            snapshot.threads[i].base = place.base ?? snapshot.threads[i].base
            snapshot.threads[i].baseline = String(place.baseCommit.prefix(8))
            store.drop { $0.taskId == id && $0.begins }
        case .setup(_, let stage):
            var stages = snapshot.threads[i].setup ?? []
            if let known = stages.firstIndex(where: { $0.stage == stage.stage }) { stages[known] = stage } else { stages.append(stage) }
            snapshot.threads[i].setup = stages
        default: break
        }
    }

    private func request(_ approval: CodexApproval, _ questions: [HarnessQuestion], on id: String) {
        guard var live = lives[id], !live.requests.contains(where: { $0.approval.id == approval.id }) else { return }
        live.requests.append((approval, questions))
        lives[id] = live
        ask(id)
    }

    func resolve(_ approval: String, on id: String) {
        lives[id]?.requests.removeAll { $0.approval.id == approval }
        ask(id)
    }

    /// Shows the first open request, or that the task goes on.
    private func ask(_ id: String) {
        let next = lives[id]?.requests.first
        edit(id) {
            $0.approval = next.map { HarnessApproval($0.approval) }
            $0.questions = next.flatMap { $0.questions.isEmpty ? nil : $0.questions }
            $0.status = next == nil ? .running : .waiting
        }
    }

    private func end(_ turn: String) {
        byTurn[turn] = nil
        early[turn] = nil
        ended.append(turn)
        if ended.count > 500 { ended.removeFirst(250) }
    }

    /// The task's turn is over, however it ended.
    func settle(_ id: String, _ outcome: CodexOutcome) {
        guard let i = position(id) else { return }
        log(.taskEnded(outcome))
        if outcome != .stopUnconfirmed {
            if let turn = lives[id]?.turn { end(turn) }
            lives[id]?.turn = nil
            lives[id]?.unnamed = false
        }
        lives[id]?.requests = []
        lives[id]?.ended = Self.now()
        // Closing undoes what has no folder yet, and that is no end he asked for.
        if !closed { store.drop { $0.taskId == id && $0.begins } }
        snapshot.threads[i].restored = false
        let fixing = snapshot.threads[i].fixing
        snapshot.threads[i].finish(outcome)
        // The helper said no: that this turn is over doesn't say its agents are.
        if [.refused, .unsaved].contains(snapshot.threads[i].stop.state), snapshot.threads[i].stop.work == snapshot.threads[i].work { snapshot.threads[i].finish(.stopUnconfirmed) }
        if let fixing, byTurn[fixing.turnId] != nil || !ended.contains(fixing.turnId) { snapshot.threads[i].fixing = fixing }
        snapshot.threads[i].updatedAt = Self.now()
        if let current, snapshot.threads[i].queue?.isEmpty == false {
            Task { await loadModels(on: current, refresh: true) }
        }
        if outcome == .authenticationRequired { snapshot.codex = .signedOut }
        if outcome == .limitReached { snapshot.codex = .limit }
        if outcome == .completed, snapshot.codex == .limit { snapshot.codex = .ready }
        save(id)
        if snapshot.threads[i].changes != nil { refreshChanges(id) }
        if lives[id]?.mixed == true {
            lives[id]?.mixed = false
            Task { try? await read(id, quietly: true) }
        }
    }

    static func now(_ later: TimeInterval = 0) -> String { Date.ISO8601FormatStyle(includingFractionalSeconds: true).format(.now + later) }

    private func follow(_ child: HarnessChild) {
        let id = byThread[child.threadId] ?? child.threadId
        guard let parent = byThread[child.parentThreadId], let folder = position(parent).map({ snapshot.threads[$0].folderId }) else { return }
        if position(id) == nil {
            snapshot.threads.append(HarnessThread(id: id, folderId: folder, title: child.title, status: child.status.page, createdAt: Self.now()))
            lives[id] = Live(thread: child.threadId)
            byThread[child.threadId] = id
        }
        // While its own turn streams, that turn knows better.
        let streams = lives[id]?.turn != nil
        edit(id) {
            $0.parentId = parent
            $0.title = child.title
            guard !streams else { return }
            if child.status.page.active, $0.work == 0 || !$0.status.active || $0.status == .stopping {
                $0.work = count()
                lives[id]?.unnamed = true
            }
            if $0.status == .stopping { $0.error = nil }
            $0.status = child.status.page
        }
        flushKnown()
    }

    // MARK: tests

    /// Which task a test run belongs to is known from its reply.
    func link(run: String, to id: String) {
        checks[run] = id
        for event in earlyChecks.removeValue(forKey: run) ?? [] { check(event, run: run) }
    }

    private func check(_ event: HarnessEvent, run: String) {
        guard let id = checks[run] else {
            if (earlyChecks[run]?.count ?? 0) < Self.earlyLimit || !event.bulk { earlyChecks[run, default: []].append(event) }
            return
        }
        edit(id) {
            guard $0.tests?.runId == run else { return }
            switch event {
            case .checkOutput(_, let text):
                let output = ($0.tests?.output ?? "") + text
                $0.tests?.output = output.utf8.count > 65_536 ? "…" + String(decoding: output.utf8.suffix(49_152), as: UTF8.self) : output
            case .checkFinished(let check):
                $0.tests?.state = check.outcome
                $0.tests?.command = check.command
                $0.tests?.ms = check.ms
                $0.tests?.scopeUsed = check.scopeUsed
                $0.tests?.why = check.why
            default: break
            }
        }
        if case .checkFinished = event { checks[run] = nil }
    }

    // MARK: terminals

    private func terminal(_ id: String, data: String) {
        let text = (terminalOutput[id] ?? "") + data
        terminalOutput[id] = text.utf8.count > 1 << 20 ? String(decoding: text.utf8.suffix(1 << 19), as: UTF8.self) : text
        terminalSink.yield()
    }

    private func terminal(_ id: String, exited code: Int?) {
        terminalExits[id] = .some(code)
        for i in snapshot.threads.indices {
            if let t = snapshot.threads[i].terminals?.firstIndex(where: { $0.id == id }) { snapshot.threads[i].terminals?[t].running = false }
        }
        terminalSink.yield()
    }

    /// The history holds everything printed so far, so the page's terminal is reset and drawn from it.
    private func terminal(_ id: String, history: String) {
        terminalOutput[id] = "\u{1b}c" + history
        terminalSink.yield()
    }

    /// What terminals printed since the last call, for `remy:code-terminal`.
    public func drainTerminals() -> [CodeTerminalOutput] {
        defer {
            terminalOutput.removeAll()
            terminalExits.removeAll()
        }
        return Set(terminalOutput.keys).union(terminalExits.keys).sorted().map {
            CodeTerminalOutput(terminalId: $0, data: terminalOutput[$0], exited: terminalExits.keys.contains($0), exitCode: terminalExits[$0] ?? nil)
        }
    }

    // MARK: closing

    /// Confirmed only when the helper says every turn stopped and is seen to exit.
    public func close() async -> Bool {
        closed = true
        if store.behind { try? store.keep() }
        guard await link.shutdown() else {
            closed = false
            saving = false
            kept = true
            // It may have gone meanwhile, when nobody looked.
            if let current, !(await current.isOpen) { await lost(current) }
            return false
        }
        news?.cancel()
        work?.cancel()
        returning?.cancel()
        changes.finish()
        terminalSink.finish()
        signedInSink.finish()
        return true
    }

    /// A start settled: tasks that were held back while it was open can be listed now.
    func settled(_ id: String, again: Bool) async {
        lives[id]?.begin = nil
        if again { relist = true }
        guard relist, !lives.values.contains(where: { $0.begin != nil && $0.thread == nil }) else { return }
        relist = false
        if let current { await relist(on: current) }
        publish()
    }
}

/// `{terminalId, data?, exitCode?}`: `exitCode` is there, maybe null, only once the shell ended.
public struct CodeTerminalOutput: Encodable, Sendable, Equatable {
    let terminalId: String
    let data: String?
    let exited: Bool
    let exitCode: Int?

    private enum Keys: CodingKey { case terminalId, data, exitCode }

    public func encode(to encoder: Encoder) throws {
        var fields = encoder.container(keyedBy: Keys.self)
        try fields.encode(terminalId, forKey: .terminalId)
        try fields.encodeIfPresent(data, forKey: .data)
        if exited { try fields.encode(exitCode, forKey: .exitCode) }
    }
}

extension HarnessThread {
    /// Comments belong to the pull request they were read for.
    mutating func show(_ pull: HarnessPullRequest?) {
        if pull?.number != pullRequest?.number || pull?.url != pullRequest?.url { comments = nil }
        pullRequest = pull
        if pull?.state == .merged || pull?.state == .closed { watching = nil }
    }
}

extension HarnessEvent {
    /// The helper's thread a turn event names.
    var thread: String? {
        switch self {
        case .turn(_, .thread(let thread)): thread
        case .workspace(_, let place): place.threadId
        case .waits(_, let thread, _, _, _): thread
        default: nil
        }
    }

    var waits: Bool { if case .waits = self { true } else { false } }

    /// Running text, which can be read back later.
    var bulk: Bool {
        switch self {
        case .turn(_, .delta), .turn(_, .correction), .step, .output, .checkOutput: true
        default: false
        }
    }

    /// Comes only from a turn that is under way, not one still waiting for its place.
    var streams: Bool {
        switch self {
        case .turn(_, .approval), .question: true
        default: bulk
        }
    }
}
