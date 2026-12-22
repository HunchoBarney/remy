import Foundation

public actor CodeSessions {
    public typealias Confirm = @Sendable (String) async -> Bool
    public typealias PickFolder = @Sendable () async -> URL?
    public typealias MakeRunner = @Sendable () throws -> any CodexRunning
    public typealias Present = @Sendable (URL) async throws -> Void
    /// The Claude terminal now: its state, and the copy it has open.
    public typealias Terminal = @Sendable () async -> (state: EngineState, workspace: URL?)

    private struct Turn {
        let id: String
        var preparation: Task<Workspace, Error>?
        var pendingAdoption: SessionStore.Session?
        var runner: (any CodexRunning)?
        var requests: [CodexApproval] = []
        var answering = false
    }

    private var store: SessionStore
    private var turns: [String: Turn] = [:]
    private var reviews: [String: Task<String, Error>] = [:]
    private var inspecting: Task<ProjectFolder, Error>?
    private var closed = false
    private let makeRunner: MakeRunner
    private let createWorkspace: @Sendable (ProjectFolder, URL) async throws -> Workspace
    private let compare: @Sendable (Workspace) async throws -> String
    private let present: Present
    private let terminal: Terminal?
    /// Open in Claude is offered: off until signed native attribution evidence lands (JARA-368).
    private let openInClaude: Bool
    private let forgetThread: @Sendable (String) async throws -> Bool
    private let finish: @Sendable () async -> Bool
    private let signIn: @Sendable () async throws -> URL
    private let signOut: @Sendable () async throws -> HelperAuth
    private let open: @Sendable (URL) async -> Void
    /// Starts the helper if one can run: the sign-in it reports, nil when none came up.
    private let wake: @Sendable () async -> HelperAuth?
    /// Codex waits on a helper that starts on demand.
    private let startsOnDemand: Bool
    /// A sign-in or sign-out is with the helper: no turn starts and no other auth change begins meanwhile.
    private var authChanging = false
    /// Threads whose helper copy is being forgotten: no terminal opens on them meanwhile.
    private var forgetting: Set<String> = []
    /// Threads whose copy is being verified and presented in the terminal: not forgotten or resumed meanwhile.
    private var opening: Set<String> = []
    /// The sign-in page is open in the browser, from this Code surface.
    private var signingIn = false
    private let signedInSink: AsyncStream<Void>.Continuation
    /// Yields when a sign-in started here connects.
    public nonisolated let signedIn: AsyncStream<Void>
    private let log: CodeLog
    private let confirm: Confirm
    private let pick: PickFolder
    private let changes: AsyncStream<CodeSnapshot>.Continuation
    public nonisolated let updates: AsyncStream<CodeSnapshot>
    public private(set) var snapshot: CodeSnapshot

    public init(
        directory: URL, account: UUID, codex: EngineState, claude: EngineState = .unavailable,
        editingEnabled: Bool = false, openInClaude: Bool = false, pick: @escaping PickFolder,
        confirm: @escaping Confirm, makeRunner: @escaping MakeRunner,
        present: @escaping Present = { _ in throw CodeError.unavailable }, terminal: Terminal? = nil
    ) throws {
        try self.init(directory: directory, account: account, codex: codex, claude: claude,
                      editingEnabled: editingEnabled, openInClaude: openInClaude, pick: pick, confirm: confirm, makeRunner: makeRunner,
                      createWorkspace: { try Workspace.create(for: $0, in: $1) }, present: present, terminal: terminal)
    }

    /// Sessions on the account's Code server helper, after its hello: turns
    /// run there, Forget also deletes the helper's stored thread, and a close
    /// is confirmed only once the helper confirms its own shutdown.
    public init(
        directory: URL, account: UUID, helper: CodeHelper, hello: HelperHello, claude: EngineState = .unavailable,
        editingEnabled: Bool = false, openInClaude: Bool = false, pick: @escaping PickFolder, confirm: @escaping Confirm,
        present: @escaping Present = { _ in throw CodeError.unavailable }, terminal: Terminal? = nil,
        open: @escaping @Sendable (URL) async -> Void = { _ in }
    ) throws {
        try self.init(directory: directory, account: account, codex: hello.auth.engine, claude: claude,
                      editingEnabled: editingEnabled, openInClaude: openInClaude, pick: pick, confirm: confirm, makeRunner: { helper.runner() },
                      createWorkspace: { try Workspace.create(for: $0, in: $1) }, present: present, terminal: terminal,
                      forgetThread: { try await helper.forget(threadId: $0) }, finish: { await helper.shutdown() },
                      signIn: { try await helper.connect() }, signOut: { try await helper.disconnect() }, open: open,
                      auth: helper.authUpdates, codexAccount: hello.auth.state == .connected ? hello.auth.account : nil)
    }

    /// Sessions on the account's helper link: no helper runs until the Code
    /// surface wakes it or work needs it, and one that exits idle is
    /// replaced on the next need. Codex reads unavailable until then, and
    /// starting while a wake starts one.
    public init(
        directory: URL, account: UUID, link: HelperLink, claude: EngineState = .unavailable,
        editingEnabled: Bool = false, openInClaude: Bool = false, pick: @escaping PickFolder, confirm: @escaping Confirm,
        present: @escaping Present = { _ in throw CodeError.unavailable }, terminal: Terminal? = nil,
        open: @escaping @Sendable (URL) async -> Void = { _ in }
    ) throws {
        try self.init(directory: directory, account: account, codex: .unavailable, claude: claude,
                      editingEnabled: editingEnabled, openInClaude: openInClaude, pick: pick, confirm: confirm,
                      makeRunner: { HelperTurn { try await link.helper() } },
                      createWorkspace: { try Workspace.create(for: $0, in: $1) }, present: present, terminal: terminal,
                      forgetThread: { try await link.helper().forget(threadId: $0) }, finish: { await link.shutdown() },
                      signIn: { try await link.helper().connect() }, signOut: { try await link.helper().disconnect() },
                      open: open, auth: link.authUpdates, wake: {
                          guard let helper = try? await link.helper() else { return nil }
                          return await helper.auth
                      })
    }

    /// The working copies directory for an account, the helper's only allowed root.
    public static func copies(in directory: URL, account: UUID) throws -> URL {
        try SessionStore(directory: directory, account: account).copies
    }

    init(
        directory: URL, account: UUID, codex: EngineState, claude: EngineState = .unavailable,
        editingEnabled: Bool = false, openInClaude: Bool = false, pick: @escaping PickFolder,
        confirm: @escaping Confirm, makeRunner: @escaping MakeRunner,
        createWorkspace: @escaping @Sendable (ProjectFolder, URL) async throws -> Workspace,
        compare: @escaping @Sendable (Workspace) async throws -> String = { try $0.patch() },
        present: @escaping Present = { _ in throw CodeError.unavailable }, terminal: Terminal? = nil,
        forgetThread: @escaping @Sendable (String) async throws -> Bool = { _ in true },
        finish: @escaping @Sendable () async -> Bool = { true },
        signIn: @escaping @Sendable () async throws -> URL = { throw CodeError.unavailable },
        signOut: @escaping @Sendable () async throws -> HelperAuth = { throw CodeError.unavailable },
        open: @escaping @Sendable (URL) async -> Void = { _ in },
        auth: AsyncStream<HelperAuth>? = nil, codexAccount: String? = nil,
        wake: (@Sendable () async -> HelperAuth?)? = nil, log: @escaping CodeLog = systemCodeLog
    ) throws {
        let store = try SessionStore(directory: directory, account: account)
        self.store = store
        self.makeRunner = makeRunner
        self.createWorkspace = createWorkspace
        self.compare = compare
        self.present = present
        self.terminal = terminal
        self.openInClaude = openInClaude
        self.forgetThread = forgetThread
        self.finish = finish
        self.signIn = signIn
        self.signOut = signOut
        self.open = open
        self.wake = wake ?? { nil }
        startsOnDemand = wake != nil
        self.pick = pick
        self.confirm = confirm
        self.log = log
        (signedIn, signedInSink) = AsyncStream.makeStream(bufferingPolicy: .bufferingNewest(1))
        (updates, changes) = AsyncStream.makeStream(bufferingPolicy: .bufferingNewest(1))
        let modes: [Permission] = editingEnabled ? [.ask, .edit] : [.ask]
        snapshot = CodeSnapshot(
            folders: store.folders.map {
                var folder = $0
                if !modes.contains(folder.mode) { folder.mode = .ask }
                return folder
            },
            threads: store.history, codex: codex, codexAccount: codexAccount, claude: claude, modes: modes
        )
        if let auth {
            Task { [weak self] in
                for await state in auth { await self?.follow(state) }
            }
        }
    }

    private func follow(_ auth: HelperAuth) {
        let account = auth.state == .connected ? auth.account : nil
        guard !closed, snapshot.codex != auth.engine || snapshot.codexAccount != account else { return }
        if snapshot.codex != auth.engine { log(.signIn(auth.state)) }
        snapshot.codex = auth.engine
        snapshot.codexAccount = account
        publish()
        if auth.state == .connected, signingIn {
            signingIn = false
            signedInSink.yield()
        }
    }

    private func publish() {
        snapshot.revision += 1
        changes.yield(snapshot)
    }

    private func position(_ id: String) -> Int? { snapshot.threads.firstIndex { $0.id == id } }

    @discardableResult
    public func perform(_ request: CodeRequest) async throws -> CodeSnapshot {
        do { return try await run(request) } catch {
            log(.refused(command: request.command.name, reason: CodeEvent.reason(error)))
            throw error
        }
    }

    /// Why a folder or a copy was refused, or that a stop or close interrupted the check.
    private static func folderError(_ error: Error) -> Error {
        if error is CancellationError { return CodeError.cancelled }
        return error is FolderRefusal ? error : CodeError.folder
    }

    private func run(_ request: CodeRequest) async throws -> CodeSnapshot {
        guard !closed else { throw CodeError.unavailable }
        if kept {
            switch request.command {
            case .refresh, .stop, .stopAll: break
            default: throw CodeError.unavailable
            }
        }
        switch request.command {
        case .refresh:
            if let terminal {
                let claude = await terminal().state
                if !closed, snapshot.claude != claude {
                    snapshot.claude = claude
                    publish()
                }
            }
            return snapshot
        case .wake:
            if startsOnDemand, snapshot.codex == .unavailable {
                snapshot.codex = .starting
                publish()
            }
            let auth = await wake()
            if snapshot.codex == .starting { follow(auth ?? HelperAuth(state: .unavailable)) }
            return snapshot
        case .stop(let id):
            guard turns[id]?.id == request.turnId, request.turnId != nil else { throw CodeError.stale }
            guard await stop(id) else { throw CodeError.unconfirmed }
            return snapshot
        case .stopAll:
            guard await stopAll() else { throw CodeError.unconfirmed }
            return snapshot
        case .answer(let id, let approvalId, let allow):
            try await answer(id, turnId: request.turnId, approvalId: approvalId, allow: allow)
            return snapshot
        default:
            guard !snapshot.offline, request.revision == snapshot.revision else { throw CodeError.stale }
        }
        switch request.command {
        case .chooseFolder:
            guard let root = await pick(), !closed else { throw CodeError.cancelled }
            guard inspecting == nil else { throw CodeError.stale }
            let inspection = Task.detached { try ProjectFolder.pick(root) }
            inspecting = inspection
            defer { inspecting = nil }
            let folder: ProjectFolder
            do { folder = try await inspection.value }
            catch { throw Self.folderError(error) }
            guard !closed, !inspection.isCancelled else { throw CodeError.cancelled }
            try store.add(folder)
            snapshot.folders = store.folders
            for i in snapshot.folders.indices where !snapshot.modes.contains(snapshot.folders[i].mode) {
                snapshot.folders[i].mode = .ask
            }
        case .mode(let id, let mode):
            guard let project = store.project(id), snapshot.modes.contains(mode),
                  !snapshot.threads.contains(where: { $0.folderId == id && $0.status.active }) else {
                throw CodeError.unavailable
            }
            if mode == .edit {
                guard await confirm("Allow edits and local commands in working copies of \(project.folder.root.path)?"),
                      !closed, request.revision == snapshot.revision else { throw CodeError.cancelled }
            }
            do { try project.folder.verify() } catch { throw Self.folderError(error) }
            try store.setMode(mode, for: id)
            if let i = snapshot.folders.firstIndex(where: { $0.id == id }) { snapshot.folders[i].mode = mode }
        case .send(let folder, let id, let text, let context):
            if let id { try await refuseWhileOpen(id, revision: request.revision) }
            try begin(folderId: folder, id: id, text: text, context: context)
        case .review(let id):
            guard reviews[id] == nil, turns[id] == nil else { throw CodeError.stale }
            guard let session = store.session(id), !session.status.active,
                  session.workspace.root.deletingLastPathComponent().standardizedFileURL.path == store.copies.standardizedFileURL.path
            else { throw CodeError.folder }
            let review = Task.detached { [compare] in try await compare(session.workspace) }
            reviews[id] = review
            defer { reviews[id] = nil }
            let patch: String
            do { patch = try await review.value }
            catch { throw Self.folderError(error) }
            guard !closed, !review.isCancelled, let i = position(id), !snapshot.threads[i].status.active,
                  snapshot.threads[i].turnId == session.turnId else { throw CodeError.stale }
            snapshot.threads[i].diff = patch
            snapshot.threads[i].baseline = String(session.workspace.baseline.prefix(8))
        case .openTerminal(let id):
            guard openInClaude else { throw CodeError.unavailable }
            guard reviews[id] == nil, turns[id] == nil, !forgetting.contains(id), !opening.contains(id), let i = position(id),
                  !snapshot.threads[i].status.active
            else { throw CodeError.stale }
            opening.insert(id)
            defer { opening.remove(id) }
            guard let session = store.session(id), let project = store.project(session.folderId),
                  session.workspace.root.deletingLastPathComponent().standardizedFileURL.path == store.copies.standardizedFileURL.path
            else { throw CodeError.folder }
            if session.status.active { throw CodeError.unconfirmed }
            do { try await Task.detached { try session.workspace.verify(for: project.folder) }.value }
            catch { throw CodeError.folder }
            guard !closed, !kept, turns[id] == nil, !forgetting.contains(id), let current = store.session(id),
                  current.turnId == session.turnId
            else { throw CodeError.stale }
            if current.status.active { throw CodeError.unconfirmed }
            do { try await present(session.workspace.root) }
            catch let refusal as TerminalRefusal { throw refusal }
            catch { throw CodeError.unavailable }
            return snapshot
        case .connect:
            guard snapshot.codex == .signedOut, !authChanging else { throw CodeError.stale }
            authChanging = true
            defer { authChanging = false }
            let page: URL
            do { page = try await signIn() } catch {
                // He finished in the browser before pressing Connect again, so there is no page to open.
                if snapshot.codex != .signedOut || error as? HelperError == HelperError(code: "stale") { return snapshot }
                log(.signInFailed(reason: CodeEvent.reason(error)))
                throw CodeError.unavailable
            }
            guard !closed else { throw CodeError.stale }
            guard snapshot.codex == .signedOut else { return snapshot }
            signingIn = true
            log(.signInOpened)
            await open(page)
            return snapshot
        case .disconnect:
            guard snapshot.codex == .ready || snapshot.codex == .limit, turns.isEmpty, !authChanging else { throw CodeError.stale }
            authChanging = true
            defer { authChanging = false }
            let auth: HelperAuth
            do { auth = try await signOut() } catch { throw CodeError.unavailable }
            guard !closed else { throw CodeError.stale }
            follow(auth)
            return snapshot
        case .forget(let id):
            try await refuseWhileOpen(id, revision: request.revision)
            guard reviews[id] == nil, turns[id] == nil, !forgetting.contains(id), let i = position(id),
                  !snapshot.threads[i].status.active
            else { throw CodeError.stale }
            guard let provider = store.session(id)?.providerId else {
                try store.forget(id)
                snapshot.threads.remove(at: i)
                break
            }
            forgetting.insert(id)
            defer { forgetting.remove(id) }
            guard (try? await forgetThread(provider)) == true else { throw CodeError.unavailable }
            guard !closed, turns[id] == nil, let j = position(id) else { throw CodeError.stale }
            try store.forget(id)
            snapshot.threads.remove(at: j)
        default: throw CodeError.invalid
        }
        publish()
        return snapshot
    }

    /// A thread whose copy is open in the Claude terminal is neither resumed nor forgotten.
    private func refuseWhileOpen(_ id: String, revision: Int) async throws {
        guard !opening.contains(id) else { throw CodeError.stale }
        guard let terminal, let copy = store.session(id)?.workspace.root else { return }
        let open = await terminal().workspace
        guard !closed, !kept, !opening.contains(id), revision == snapshot.revision else { throw CodeError.stale }
        if open?.standardizedFileURL.path == copy.standardizedFileURL.path {
            throw TerminalRefusal("Quit Claude Code on this thread first.")
        }
    }

    private func begin(folderId: String, id: String?, text: String, context: String?) throws {
        guard snapshot.codex == .ready, !authChanging, let project = store.project(folderId),
              let folder = snapshot.folders.first(where: { $0.id == folderId }) else { throw CodeError.unavailable }
        let turnId = UUID().uuidString
        let sessionId = id ?? UUID().uuidString
        let session = store.session(sessionId)
        let i: Int
        if let id {
            if session?.status.active == true && turns[id] == nil { throw CodeError.unconfirmed }
            guard reviews[id] == nil, let index = position(id), snapshot.threads[index].folderId == folderId,
                  !snapshot.threads[index].status.active, session?.folderId == folderId,
                  session?.providerId != nil else { throw CodeError.stale }
            i = index
            snapshot.threads[i].status = .starting
            snapshot.threads[i].turnId = turnId
            snapshot.threads[i].error = nil
            snapshot.threads[i].diff = nil
            snapshot.threads[i].baseline = nil
        } else {
            i = snapshot.threads.count
            snapshot.threads.append(.init(
                id: sessionId, folderId: folderId, title: String(text.trimmingCharacters(in: .whitespacesAndNewlines).prefix(80)),
                branch: folder.branch, turnId: turnId, status: .starting
            ))
        }
        snapshot.threads[i].append(.user, text)
        snapshot.threads[i].context = context
        let copies = store.copies
        let preparation = Task.detached { [createWorkspace] in
            try Task.checkCancellation()
            guard let copy = session?.workspace else {
                return try await createWorkspace(project.folder, copies)
            }
            guard copy.root.deletingLastPathComponent().standardizedFileURL.path == copies.standardizedFileURL.path
            else { throw CodeError.folder }
            try copy.verify(for: project.folder)
            return copy
        }
        turns[sessionId] = Turn(id: turnId, preparation: preparation)
        Task {
            do {
                let workspace = try await preparation.value
                guard !closed, turns[sessionId]?.id == turnId, let index = position(sessionId),
                      snapshot.threads[index].status == .starting else { return }
                snapshot.threads[index].branch = workspace.branch
                let record = SessionStore.Session(id: sessionId, folderId: folderId, workspace: workspace,
                                                  providerId: session?.providerId, status: .starting, turnId: turnId)
                do { try store.save(record) }
                catch {
                    turns[sessionId]?.pendingAdoption = record
                    snapshot.threads[index].status = .stopping
                    snapshot.threads[index].context = nil
                    snapshot.threads[index].error = CodeError.storage.localizedDescription
                    snapshot.offline = true
                    publish()
                    return
                }
                turns[sessionId]?.preparation = nil
                guard !snapshot.offline, snapshot.codex == .ready else { throw CodeError.unavailable }
                let runner = try makeRunner()
                turns[sessionId]?.runner = runner
                let prompt = text + (context.map { "\n\nSelected context:\n" + $0 } ?? "")
                let events = await runner.start(CodexRequest(
                    cwd: workspace.root, prompt: prompt, threadID: session?.providerId,
                    mode: folder.mode == .edit ? .workspaceWrite : .readOnly
                ))
                for await event in events {
                    guard turns[sessionId]?.id == turnId else { return }
                    handle(event, for: sessionId)
                    if case .finished = event { return }
                }
                guard turns[sessionId]?.id == turnId, let i = position(sessionId),
                      snapshot.threads[i].status != .stopping else { return }
                let exited = await runner.stop()
                if turns[sessionId]?.id == turnId {
                    handle(.finished(exited ? .crashed : .stopUnconfirmed), for: sessionId)
                }
            } catch {
                guard !closed, turns[sessionId]?.id == turnId, let index = position(sessionId),
                      snapshot.threads[index].status != .stopping else { return }
                handle(.finished(.failed), for: sessionId)
                let reason = error is CodeError ? error : Self.folderError(error)
                log(.refused(command: "send", reason: CodeEvent.reason(reason)))
                snapshot.threads[index].error = reason.localizedDescription
                publish()
            }
        }
    }

    private func handle(_ event: CodexEvent, for id: String) {
        guard let i = position(id), let turn = turns[id] else { return }
        var save = false
        var session = store.session(id)
        switch event {
        case .approval(let request):
            guard snapshot.threads[i].status != .stopping, !turn.requests.contains(where: { $0.id == request.id }) else { return }
            turns[id]?.requests.append(request)
            if !turn.requests.isEmpty { return }
        case .resolved(let key):
            turns[id]?.requests.removeAll { $0.id == key }
        case .thread(let key):
            session?.providerId = key
            save = true
        case .finished(let outcome):
            log(.taskEnded(outcome))
            if outcome == .authenticationRequired { snapshot.codex = .signedOut }
            if outcome == .limitReached { snapshot.codex = .limit }
            if outcome == .unsupported { snapshot.codex = .unavailable }
            if outcome != .stopUnconfirmed { turns.removeValue(forKey: id) }
            save = true
        default: break
        }
        snapshot.threads[i].ingest(event)
        if case .resolved = event, let next = turns[id]?.requests.first {
            snapshot.threads[i].ingest(.approval(next))
        }
        if save, var session {
            session.status = snapshot.threads[i].status
            session.turnId = turn.id
            do { try store.save(session) }
            catch {
                snapshot.threads[i].error = CodeError.storage.localizedDescription
                snapshot.offline = true
                Task { _ = await stopAll() }
            }
        }
        publish()
    }

    private func answer(_ id: String, turnId: String?, approvalId: String, allow: Bool) async throws {
        guard !snapshot.offline, !allow || snapshot.codex == .ready,
              let turn = turns[id], !turn.answering, turn.id == turnId,
              let runner = turn.runner, let i = position(id), let approval = snapshot.threads[i].approval,
              approval.id == approvalId, turn.requests.first?.id == approvalId else { throw CodeError.stale }
        turns[id]?.answering = true
        defer { if turns[id]?.id == turn.id { turns[id]?.answering = false } }
        if allow, turn.requests.first?.allowable != true { throw CodeError.invalid }
        if allow, !(await confirm(approval.detail)) { throw CodeError.cancelled }
        guard !closed, !snapshot.offline, !allow || snapshot.codex == .ready,
              turns[id]?.id == turn.id, turns[id]?.requests.first?.id == approvalId else {
            throw CodeError.stale
        }
        handle(.resolved(approvalId), for: id)
        guard await runner.answer(id: approvalId, allow: allow) else {
            if turns[id]?.id == turn.id { _ = await stop(id) }
            throw CodeError.unconfirmed
        }
    }

    private func stop(_ id: String) async -> Bool {
        guard let turn = turns[id], let i = position(id) else { return true }
        turns[id]?.requests.removeAll()
        snapshot.threads[i].approval = nil
        snapshot.threads[i].context = nil
        snapshot.threads[i].status = .stopping
        publish()
        let verified: Bool
        if var record = turn.pendingAdoption {
            record.status = .interrupted
            do { try store.save(record) }
            catch { return false }
            turns[id] = nil
            snapshot.threads[i].ingest(.finished(.stopped))
            publish()
            return true
        } else if let preparation = turn.preparation {
            preparation.cancel()
            let result = await preparation.result
            guard turns[id]?.id == turn.id else { return true }
            switch result {
            case .success(let copy) where store.session(id) == nil:
                do {
                    try copy.discardUnadopted(in: store.copies)
                    verified = true
                } catch { verified = false }
            case .failure(CodeError.unconfirmed): verified = false
            default: verified = true
            }
        } else {
            verified = await turn.runner?.stop() ?? false
        }
        if turns[id]?.id == turn.id {
            handle(.finished(verified ? .stopped : .stopUnconfirmed), for: id)
        }
        return verified
    }

    public func stopAll() async -> Bool {
        let ids = Array(turns.keys)
        let pending = Array(reviews.values)
        let inspection = inspecting
        inspection?.cancel()
        for review in pending { review.cancel() }
        await withTaskGroup(of: Bool.self) { group in
            for id in ids { group.addTask { await self.stop(id) } }
        }
        _ = await inspection?.result
        for review in pending { _ = await review.result }
        return turns.isEmpty && reviews.values.allSatisfy(\.isCancelled) && inspecting?.isCancelled != false
    }

    /// A close that couldn't confirm every Stop leaves the sessions able to refresh and Stop, nothing else.
    private var kept = false

    public func close() async -> Bool {
        closed = true
        guard await stopAll(), await finish() else {
            closed = false
            kept = true
            return false
        }
        changes.finish()
        signedInSink.finish()
        return true
    }
}
