import Foundation

/// The page's commands. A command is stale only when the task or folder it
/// names changed, never because another task moved on.
extension HarnessSessions {
    @discardableResult
    public func perform(_ request: CodeRequest) async throws -> HarnessSnapshot {
        do { return try await answer(request) } catch {
            log(.refused(command: request.name, reason: (error as? HelperError)?.reason ?? CodeEvent.reason(error)))
            throw (error as? HelperError).map(Self.plain) ?? error
        }
    }

    private func answer(_ request: CodeRequest) async throws -> HarnessSnapshot {
        guard !closed else { throw CodeError.unavailable }
        if kept {
            switch request.command {
            case .refresh, .stop, .stopAll: break
            default: throw CodeError.unavailable
            }
        }
        do { try await run(request) } catch let error as HelperError {
            await noticeMissingFolder(error)
            throw error
        } catch is HelperFailure { throw CodeError.unavailable }
        return snapshot
    }

    /// A task's folder was deleted by hand: the list says whose, so the page can offer to put it back.
    private func noticeMissingFolder(_ error: any Error) async {
        guard (error as? HelperError)?.reason == "workspaceMissing", let current else { return }
        await relist(on: current)
        publish()
    }

    static func plain(_ error: HelperError) -> any Error {
        if let detail = error.detail { return CodeRefusal(detail) }
        return switch error.code {
        case "stale": CodeError.stale
        case "busy": CodeRefusal("This task is busy. Try again in a moment.")
        case "authRequired": CodeRefusal(error.reason == "github" ? "Connect GitHub first." : "Sign in to ChatGPT again.")
        case "limitReached": CodeRefusal("Usage limit reached.")
        case "unsupported": CodeRefusal("This version of Code can’t do that.")
        case "invalid": CodeError.invalid
        default: CodeError.unavailable
        }
    }

    private func run(_ request: CodeRequest) async throws {
        switch request.command {
        case .refresh: break
        case .wake: await wake()
        case .chooseFolder: try await chooseFolder()
        case .mode(let id, let mode):
            guard mode != .auto, let folder = store.folder(id), !folder.removed else { throw CodeError.unavailable }
            try store.update(folder.id) { $0.mode = mode }
            edit(folder: folder.id) { $0.mode = mode }
            publish()
        case .send(let folder, let id, let text, let context):
            try await send(folder, id, text, context, request.options, turnId: request.turnId)
        case .stop(let id): try await stop(id, turnId: request.turnId)
        case .stopAll: guard await stopAll() else { throw CodeError.unconfirmed }
        case .answer(let id, let approval, let allow): try await answer(id, turnId: request.turnId, approval: approval, allow: allow)
        case .review(let id): try await review(id)
        case .forget(let id): try await forget(id)
        case .openTerminal: throw CodeError.unavailable
        case .connect:
            guard !authChanging else { throw CodeError.stale }
            authChanging = true
            defer { authChanging = false }
            let page: URL
            do { page = try await act { try await $0.connect() } } catch {
                log(.signInFailed(reason: CodeEvent.reason(error)))
                throw error
            }
            guard !closed else { throw CodeError.stale }
            signingIn = true
            log(.signInOpened)
            await open(page)
        case .disconnect:
            guard !authChanging else { throw CodeError.stale }
            guard !snapshot.threads.contains(where: \.status.active) else { throw CodeRefusal("Stop the running tasks first.") }
            authChanging = true
            defer { authChanging = false }
            follow(try await act { try await $0.disconnect() })
        case .harness(let command): try await run(command)
        }
    }

    private func run(_ command: HarnessCommand) async throws {
        switch command {
        case .message(let id, let text, let steer): try await message(id, text, steer: steer)
        case .unqueue(let id, let turn): try await unqueue(id, turn)
        case .answerQuestion(let id, let approval, let answers): try await answer(id, approval: approval, answers: answers)
        case .open(let id): try await openThread(id)
        case .older(let id): try await older(id)
        case .changes(let id): try await loadChanges(id)
        case .diff(let id, let path, let offset): try await loadDiff(id, path: path, offset: offset)
        case .test(let id, let all): try await test(id, all ? .all : .affected)
        case .stopTest(let id):
            guard try task(id).tests?.state == .running else { throw CodeError.stale }
            guard await stopTests(id) else { throw CodeError.unconfirmed }
        case .commit(let id, let message, let paths):
            edit(id) { $0.kept = nil }
            let done = try await acting(id, "commit") { sessions, thread in
                try await sessions.once { try await $0.commit(thread: thread, message: message, paths: paths, commandId: $1) }
            }
            if !done.skippedHooks.isEmpty {
                edit(id) { $0.append(.notice, "Committed. These Git hooks didn’t run: \(done.skippedHooks.joined(separator: ", ")).") }
            }
            try? await loadChanges(id)
        case .push(let id):
            _ = try await acting(id, "push") { sessions, thread in
                try await sessions.withGitHub(id) { try await $0.push(thread: thread, commandId: $1) }
            }
            try? await loadChanges(id)
        case .openPullRequest(let id, let title, let body, let draft):
            let pull = try await acting(id, "openPullRequest") { sessions, thread in
                try await sessions.withGitHub(id) { try await $0.openPullRequest(thread: thread, title: title, body: body, draft: draft, commandId: $1) }
            }
            show(pull, on: id)
            publish()
            // The helper goes on watching the one the branch had before.
            if let watching = try task(id).watching { try? await watch(id, autoFix: watching.autoFix) }
        case .pullRequest(let id): try await look(id)
        case .comments(let id): try await loadComments(id)
        case .watch(let id, let autoFix): try await watch(id, autoFix: autoFix)
        case .merge(let id, let number, let url, let base, let head, let method):
            guard let shown = try task(id).pullRequest, (shown.number, shown.url, shown.base, shown.headCommit) == (number, url, base, head)
            else { throw CodeError.stale }
            do {
                let done = try await acting(id, "merge") { sessions, thread in
                    try await sessions.withGitHub(id) {
                        try await $0.merge(thread: thread, number: number, url: url, base: base, expectedHead: head, method: method, commandId: $1)
                    }
                }
                guard done.merged else { throw CodeError.unconfirmed }
            } catch let error as HelperError where ["stale", "invalid"].contains(error.code) {
                // It isn't the one he said yes to any more: he sees what it is now, and is asked again.
                try? await look(id)
                throw error
            }
            try? await look(id)
        case .removeWorkspace(let id, let discard):
            edit(id) { $0.kept = nil }
            // One that never started has no folder.
            if lives[id]?.thread == nil, try !task(id).status.active { return }
            let done: CodeHelper.Removal
            do {
                done = try await acting(id, "removeWorkspace") { sessions, thread in
                    try await sessions.takeAway(thread, { try await $0.removeWorkspace(thread: thread, discard: discard) },
                                                done: .init(removed: true, branchDeleted: false, kept: nil)) { $0?.workspaceMissing != false }
                }
            } catch let error as HelperError where error.code == "stale" && error.reason == nil {
                // Nor has one he stopped before it was made. Forgetting looks at the folder again.
                return
            }
            edit(id) {
                $0.kept = done.removed ? nil : done.kept
                if done.removed { $0.workspaceMissing = true }
            }
            publish()
            if !done.removed, done.kept == nil { throw CodeError.unconfirmed }
        case .restoreWorkspace(let id):
            let place = try await acting(id, "restoreWorkspace") { sessions, thread in
                try await sessions.act { try await $0.restoreWorkspace(thread: thread) }
            }
            edit(id) {
                ($0.path, $0.branch, $0.workspaceMissing) = (place.path, place.branch, nil)
                if let detail = place.detail { $0.append(.notice, detail) }
            }
            publish()
        case .saveSetup(let id, let install, let test):
            let (folder, project) = try await project(id)
            let setup = try await act { try await $0.saveSetup(project: project, install: install, test: test) }
            edit(folder: folder.id) { $0.setup = setup }
            publish()
        case .branches(let id, let query):
            let (folder, project) = try await project(id)
            let branches = try await act { try await $0.branches(project: project, query: query) }
            edit(folder: folder.id) { $0.branches = branches }
            publish()
        case .removeFolder(let id):
            guard let folder = store.folder(id), !folder.removed else { throw CodeError.stale }
            guard !snapshot.threads.contains(where: { $0.folderId == folder.id && ($0.working || $0.restored) })
            else { throw CodeRefusal("Stop this project’s tasks and tests first.") }
            // It would run where he sees nothing of it.
            guard !snapshot.threads.contains(where: { $0.folderId == folder.id && lives[$0.id]?.messages.contains { $0.turn == nil } == true })
            else { throw CodeRefusal("A message is still on its way to this project. Take it back, or try again once it has gone.") }
            try store.update(folder.id) { $0.removed = true }
            snapshot.folders.removeAll { $0.id == folder.id }
            snapshot.threads.removeAll { $0.folderId == folder.id }
            publish()
            await takeWork()
        case .openRepository(let id, let path):
            guard let folder = snapshot.folders.first(where: { $0.id == id }), folder.problem?.repositories?.contains(path) == true
            else { throw CodeError.stale }
            try store.update(id) { $0.removed = true }
            snapshot.folders.removeAll { $0.id == id }
            try await add(path)
        case .connectGitHub: try await connectGitHub()
        case .gitHubRemoved(let warning): try await gitHubRemoved(warning)
        case .terminalOpen(let id, let cols, let rows, let terminal):
            let thread = try helperId(id)
            if let terminal, try task(id).terminals?.contains(where: { $0.id == terminal }) != true { throw CodeError.stale }
            let shell = try await act { try await $0.openTerminal(thread: thread, cols: cols, rows: rows, terminal: terminal) }
            edit(id) {
                let others = ($0.terminals ?? []).filter { $0.id != shell.terminalId }
                $0.terminals = others + [HarnessTerminal(id: shell.terminalId, running: shell.running)]
            }
            publish()
        case .terminalWrite(let terminal, let data):
            try await live(terminal: terminal).writeTerminal(terminal, data)
        case .terminalResize(let terminal, let cols, let rows):
            try await live(terminal: terminal).resizeTerminal(terminal, cols: cols, rows: rows)
        case .terminalClose(let terminal):
            try await live(terminal: terminal).closeTerminal(terminal)
            for i in snapshot.threads.indices where snapshot.threads[i].terminals?.contains(where: { $0.id == terminal }) == true {
                snapshot.threads[i].terminals?.removeAll { $0.id == terminal }
            }
            publish()
        }
    }

    // MARK: looking things up

    private func task(_ id: String) throws -> HarnessThread {
        guard let i = position(id) else { throw CodeError.stale }
        guard snapshot.threads[i].readOnly != true else {
            throw CodeRefusal("This task is from before Code worked in your project’s folder. You can read and compare it. Start a new task to continue.")
        }
        return snapshot.threads[i]
    }

    /// An agent another task started ends with that task and takes no messages of its own.
    func own(_ id: String) throws -> HarnessThread {
        let thread = try task(id)
        guard thread.parentId == nil else { throw CodeRefusal("Another task started this agent. Stop or message that task instead.") }
        if thread.queue?.contains(where: { $0.uncertain == true }) == true {
            throw CodeRefusal("Check this task and remove its held messages before sending new work.")
        }
        return thread
    }

    private func helperId(_ id: String) throws -> String {
        let active = try task(id).status.active
        guard let thread = lives[id]?.thread else { throw CodeRefusal(active ? "This task is still starting." : "This task never started. Start a new one.") }
        return thread
    }

    /// What is typed goes only to a shell that is open now, never to a later one.
    private func live(terminal: String) throws -> CodeHelper {
        guard let current, snapshot.threads.contains(where: { $0.terminals?.contains { $0.id == terminal } == true }) else { throw CodeError.stale }
        return current
    }

    func project(_ id: String) async throws -> (HarnessFolder, String) {
        _ = try await engine()
        guard let saved = store.folder(id), !saved.removed, let folder = snapshot.folders.first(where: { $0.id == saved.id }) else { throw CodeError.stale }
        guard let project = folder.project else { throw CodeRefusal(folder.problem?.detail ?? "Code couldn’t open this project. Try again.") }
        return (folder, project.projectId)
    }

    /// Sends a request that deletes something, and never a second time: it could take what was made since. When its
    /// answer is lost, the helper's own record of the task, or that there is none, says whether it was done. All tasks
    /// are asked for: the folder may belong to another project by now than the task does.
    private func takeAway<T: Sendable>(_ thread: String, _ ask: @Sendable (CodeHelper) async throws -> T,
                                       done: T, if gone: (HarnessRecord?) -> Bool) async throws -> T {
        let helper = try await engine()
        do { return try await ask(helper) } catch let error as HelperError {
            guard error.code == "unavailable", !(await helper.isOpen) else { throw error }
        } catch is HelperFailure {}
        guard let all = try? await act({ try await $0.threads() }) else { throw CodeError.unconfirmed }
        let record = all.threads.first { $0.threadId == thread }
        guard record != nil || !all.more, gone(record) else { throw CodeError.unconfirmed }
        return done
    }

    /// Only his latest choice counts, and only that one is sent again.
    private func watch(_ id: String, autoFix: Bool) async throws {
        let thread = try helperId(id), choice = UUID()
        lives[id]?.watch = choice
        func latest() -> Bool { lives[id]?.watch == choice }
        let watching: Bool
        do {
            watching = try await withGitHub(id, { helper, _ in try await helper.watch(thread: thread, autoFix: autoFix) }, while: latest)
        } catch { if latest() { throw error } else { return } }
        guard latest() else { return }
        edit(id) { $0.watching = watching ? HarnessWatch(autoFix: autoFix) : nil }
        publish()
    }

    /// Reads a task's pull request again.
    private func look(_ id: String) async throws {
        let thread = try helperId(id)
        let pull = try await withGitHub(id) { helper, _ in try await helper.pullRequest(thread: thread) }
        show(pull, on: id)
        publish()
    }

    /// Shows a pull request. Comments he has open are read again when it is another one, or something new came.
    func show(_ pull: HarnessPullRequest?, on id: String) {
        guard let task = position(id).map({ snapshot.threads[$0] }) else { return }
        let had = task.pullRequest, reading = lives[id]?.comments != nil
        edit(id) { $0.show(pull) }
        guard (had?.number, had?.url, had?.updatedAt) != (pull?.number, pull?.url, pull?.updatedAt) else { return }
        // What is on its way was asked for before this.
        lives[id]?.comments = nil
        if pull != nil, reading || task.comments != nil { Task { try? await loadComments(id) } }
    }

    private func loadComments(_ id: String) async throws {
        let thread = try helperId(id), number = try task(id).pullRequest?.number, read = UUID()
        lives[id]?.comments = read
        defer { if lives[id]?.comments == read { lives[id]?.comments = nil } }
        let comments = try await withGitHub(id) { helper, _ in try await helper.comments(thread: thread, number: number) }
        guard lives[id]?.comments == read else { return }
        edit(id) { $0.comments = Array(comments.prefix(500)) }
        publish()
    }

    /// One action at a time on a task; other tasks go on.
    private func acting<T: Sendable>(_ id: String, _ label: String,
                                     _ body: (isolated HarnessSessions, String) async throws -> T) async throws -> T {
        let thread = try helperId(id)
        guard try task(id).busy == nil else { throw CodeRefusal("This task is still busy with the last step.") }
        edit(id) { $0.busy = label }
        publish()
        defer {
            edit(id) { $0.busy = nil }
            publish()
        }
        return try await body(self, thread)
    }

    // MARK: the account

    func follow(_ auth: HelperAuth) {
        let account = auth.state == .connected ? auth.account : nil
        let next: EngineState = auth.disconnectRequired ? .signedOut : auth.engine
        guard !closed else { return }
        let unavailable: Bool? = next == .ready && auth.planUnavailable ? true : nil
        let changed = snapshot.planUnavailable != unavailable
        snapshot.planUnavailable = unavailable
        if snapshot.codex == next, snapshot.codexAccount == account, (snapshot.disconnectRequired == true) == auth.disconnectRequired {
            if changed { publish() }
            return
        }
        if snapshot.codex != next { log(.signIn(auth.state)) }
        snapshot.codex = next
        snapshot.disconnectRequired = auth.disconnectRequired ? true : nil
        snapshot.codexAccount = account
        modelRead += 1
        snapshot.models = nil
        snapshot.defaultModel = nil
        publish()
        if auth.disconnectRequired { return }
        if auth.state == .connected, signingIn {
            signingIn = false
            signedInSink.yield()
        }
        if auth.state == .connected, let current { Task { await loadModels(on: current) } }
    }

    /// ChatGPT's list can be late or fail; an empty one is asked for again.
    func loadModels(on helper: CodeHelper, refresh: Bool = false) async {
        guard !closed, helper === current, snapshot.codex == .ready || snapshot.codex == .limit,
              refresh || snapshot.models?.isEmpty != false else { return }
        modelRead += 1
        let read = modelRead
        guard let models = try? await helper.models(), !closed, helper === current, read == modelRead,
              snapshot.codex == .ready || snapshot.codex == .limit else { return }
        snapshot.models = models.models
        snapshot.defaultModel = models.defaultModel
        publish()
    }

    private func wake() async {
        if snapshot.codex == .unavailable {
            snapshot.codex = .starting
            publish()
        }
        let already = current
        var helper = try? await engine()
        if let open = helper, open === already {
            await openProjects(on: open)
            await loadModels(on: open)
            // It may have been on its way out, idle.
            if !(await open.isOpen) { helper = try? await engine() }
            publish()
            await takeWork()
        }
        if snapshot.codex == .starting { follow(await helper?.auth ?? HelperAuth(state: .unavailable)) }
    }

    // MARK: folders

    private func chooseFolder() async throws {
        guard !picking else { throw CodeError.stale }
        picking = true
        defer { picking = false }
        guard let url = await pick(), !closed else { throw CodeError.cancelled }
        guard let path = try? CanonicalPath.resolve(url).path else { throw CodeError.folder }
        try await add(path)
    }

    /// Adds a folder. One that can't be opened stays on the list and says why.
    private func add(_ path: String) async throws {
        let folder = try store.add(path)
        let known = snapshot.folders.contains { $0.id == folder.id }
        show(snapshot.folders.first { $0.id == folder.id } ?? Self.view(folder))
        publish()
        let already = current
        let helper = try await engine()
        // A helper that just started has opened it with the rest.
        if helper === already { await openProject(folder.id, on: helper) }
        if !known { await relist(on: helper) }
        publish()
        await takeWork()
    }

    // MARK: turns

    private func send(_ folderId: String, _ id: String?, _ text: String, _ context: String?, _ options: SendOptions?, turnId: String?) async throws {
        guard options?.mode != .auto, !authChanging else { throw CodeError.unavailable }
        let prompt = text + (context.map { "\n\nSelected context:\n" + $0 } ?? "")
        if let id {
            let thread = try own(id)
            guard thread.turnId == turnId ?? "" else { throw CodeError.stale }
            if thread.status.active { return try await message(id, prompt, steer: false) }
        }
        var request = HarnessStart(prompt: prompt, mode: options?.mode ?? .ask, model: options?.model, effort: options?.effort)
        if let id {
            request.threadId = try helperId(id)
            request.mode = options?.mode ?? thread(id)?.mode ?? .ask
        } else {
            guard let folder = store.folder(folderId), !folder.removed else { throw CodeError.stale }
            request.mode = options?.mode ?? folder.mode
            request.title = String(text.trimmingCharacters(in: .whitespacesAndNewlines).split(separator: "\n").first.map(String.init)?.prefix(80) ?? "Task")
            request.projectId = folder.projectId
            (request.base, request.startFromOrigin, request.includeUncommitted) = (options?.base, options?.startFromOrigin, options?.includeUncommitted)
        }
        try await sending(HarnessStore.Start(taskId: id ?? UUID().uuidString, folderId: folderId, text: text, context: context, request: request)) {
            try await start($0, request)
        }
    }

    private func start(_ start: HarnessStore.Start, _ request: HarnessStart) async throws {
        var start = start
        let id = start.taskId
        _ = try await engine()
        guard !stopped(start) else { throw CodeError.cancelled }
        guard snapshot.codex == .ready || snapshot.codex == .limit else {
            throw snapshot.codex == .signedOut ? CodeRefusal("Connect ChatGPT first.") : CodeError.unavailable
        }
        if request.threadId != nil {
            guard try !task(id).status.active else { throw CodeError.stale }
            edit(id) {
                $0.mode = request.mode
                $0.model = request.model ?? $0.model
                $0.effort = request.effort ?? $0.effort
            }
        } else {
            let (folder, project) = try await project(start.folderId)
            guard !stopped(start) else { throw CodeError.cancelled }
            // Never opened before, it had no project yet.
            if request.projectId == nil {
                start.request?.projectId = project
                try store.put(start)
            }
            guard !moved(start) else { throw Self.moved }
            snapshot.threads.append(Self.made(by: start, in: folder.id))
            lives[id] = Live()
            keep(id)
        }
        begin(start)
    }

    private static let moved = CodeRefusal("This folder is another project now. Start this task again.")

    /// Shows the turn at once and starts it, under an id the page can stop it by. One from before Remy closed may
    /// have run already, so the helper is asked how its task stands.
    func begin(_ start: HarnessStore.Start, again: Bool = false) {
        let id = start.taskId, helper = current
        let before = store.starts.filter { $0.taskId == id && $0.ended != nil }
        // He went on, so what never got anywhere before is over.
        func wentOn() { store.drop { start in before.contains { $0.commandId == start.commandId } } }
        edit(id) {
            $0.restored = false
            $0.turnId = UUID().uuidString
            $0.work = count()
            $0.status = .starting
            $0.error = nil
            $0.kept = nil
            $0.setup = nil
            $0.context = start.context
            if $0.loaded { $0.append(.user, start.text, at: start.at) }
        }
        lives[id]?.said = [HarnessStep(kind: .user, text: start.text, at: start.at)]
        lives[id]?.begun = false
        lives[id]?.unnamed = true
        lives[id]?.begin = Task {
            func wanted() -> Bool { stopped(start) ? false : !moved(start) }
            do {
                // A new task that nobody answers for ends as not confirmed: its card stays, and the list says if there is one.
                let started = start.begins ? try await once(try await call(start), commandId: start.commandId, while: wanted)
                    : try await insist(start, while: wanted) { try await call(start) }
                if again || current !== helper, start.begins, let thread = started.threadId, await lacks(thread) {
                    // Only the answer is left of it. It may be over because he stopped it, so it isn't started anew by itself.
                    throw CodeRefusal("This task ended before it began. Start it again if you still want it.")
                }
                if let thread = started.threadId { bind(id, to: thread) }
                link(turn: started.turnId, to: id)
                wentOn()
                if !start.begins { answered(start) }
            } catch {
                // A turn may have begun and said so before its reply was lost.
                if stopped(start), thread(id)?.status == .stopping {
                    // The Stop says how this ends, once the helper confirmed it.
                } else if lives[id]?.turn == nil {
                    var error = error
                    if moved(start) {
                        // The list may have been cut off, so the helper is told: he is to start it again, and it must not run twice.
                        store.revoke { $0.commandId == start.commandId }
                        error = await revoke([start.commandId]) && saved(id) ? Self.moved : CodeError.unconfirmed
                    }
                    settle(id, Self.outcome(error))
                    lives[id]?.said.insert(contentsOf: before.map { HarnessStep(kind: .user, text: $0.text, at: $0.at) }, at: 0)
                    let gone = (error as? HelperError)?.code == "stale" ? "This task can’t go on. Start a new one." : nil
                    let detail = (error as? HelperError)?.detail ?? gone ?? (error as? CodeRefusal)?.message
                        ?? (error as? CodeError == .unconfirmed ? CodeError.unconfirmed.localizedDescription : nil)
                    if let detail { edit(id) { if $0.status == .failed { $0.error = detail } } }
                    // He may not have been looking when this failed, so it stays until he goes on or forgets it.
                    // The next list says what became of a task that can’t go on.
                    if !closed, again || (!stopped(start) && gone == nil), let thread = thread(id) { end(start, thread.status, thread.error) } else if !closed { answered(start) }
                    await noticeMissingFolder(error)
                } else {
                    wentOn()
                    if !start.begins { answered(start) }
                }
            }
            // It may be a turn that another helper took and that is over.
            await settled(id, again: again || current !== helper)
            publish()
        }
        publish()
    }

    private static func outcome(_ error: any Error) -> CodexOutcome {
        if error as? CodeError == .stale { return .stopped }
        return switch (error as? HelperError)?.code {
        case "authRequired": .authenticationRequired
        case "limitReached": .limitReached
        case "unsupported": .unsupported
        default: .failed
        }
    }

    private func message(_ id: String, _ text: String, steer: Bool) async throws {
        let folder = try own(id).folderId
        try await sending(HarnessStore.Start(taskId: id, folderId: folder, text: text, steer: steer)) { try await deliver($0) }
    }

    func deliver(_ start: HarnessStore.Start, again: Bool = false) async throws {
        let id = start.taskId, text = start.text, steer = start.steer == true
        await lives[id]?.begin?.value
        guard !stopped(start) else { throw CodeError.cancelled }
        guard !authChanging else { throw CodeRefusal("Wait until ChatGPT has finished connecting or disconnecting.") }
        let thread = try helperId(id)
        edit(id) { $0.kept = nil }
        // With messages held after a Stop, one more joins them, and they go on.
        lives[id]?.messages.removeAll { $0.id == start.commandId }
        showQueue(id)
        if again, lives[id]?.messages.contains(where: { $0.uncertain }) == true {
            _ = try await insist(start, while: { !stopped(start) }) {
                { try await $0.message(thread: thread, text: text, steer: steer, commandId: $1, receiptOnly: true) }
            }
            answered(start)
            return
        }
        let held = !steer && lives[id]?.messages.contains { !$0.again || $0.turn != nil } == true
        guard try task(id).status.active || held else {
            return begin(start, again: again)
        }
        guard try task(id).status != .stopping else { throw CodeError.stale }
        let message = Message(id: start.commandId, text: text, steer: steer, work: count(), at: start.at, again: again)
        lives[id]?.messages.append(message)
        showQueue(id)
        publish()
        func waiting() -> Int? { lives[id]?.messages.firstIndex { $0.id == message.id } }
        do {
            let reply = try await insist(start, while: { !stopped(start) }) {
                { try await $0.message(thread: thread, text: text, steer: steer, commandId: $1) }
            }
            // Stopped or taken back meanwhile, it doesn't wait any more. A steer may have been read.
            guard steer || !stopped(start) else { throw CodeError.cancelled }
            answered(start)
            if lives[id]?.messages.contains(where: { $0.uncertain }) == true {
                lives[id]?.messages.removeAll { $0.id == message.id }
                showQueue(id)
                return publish()
            }
            // He went on.
            store.drop { $0.taskId == id && $0.ended != nil }
            // It joined one that still waits.
            if steer, let i = lives[id]?.messages.firstIndex(where: { $0.id != message.id && $0.turn == reply.turnId }), let words = lives[id]?.messages[i].text {
                if !words.contains(text) { lives[id]?.messages[i].text = words + "\n\n" + text }
                lives[id]?.messages.removeAll { $0.id == message.id }
                showQueue(id)
                return publish()
            }
            // Gone means its turn already began.
            // Listed by a new helper before its reply was repeated: it is the same message.
            lives[id]?.messages.removeAll { $0.id != message.id && $0.turn == reply.turnId }
            guard let i = waiting() else { return showQueue(id) }
            if reply.turnId == lives[id]?.turn {
                lives[id]?.messages.remove(at: i)
                lives[id]?.said.append(HarnessStep(kind: .user, text: text, at: start.at))
                // Read back meanwhile, the conversation has it already.
                edit(id) { if $0.loaded, !again || $0.steps.last(where: { $0.kind == .user })?.text != text { $0.append(.user, text, at: start.at) } }
            } else {
                lives[id]?.messages[i].turn = reply.turnId
                link(turn: reply.turnId, to: id)
            }
            showQueue(id)
            publish()
        } catch {
            if let i = waiting() { lives[id]?.messages.remove(at: i) }
            showQueue(id)
            publish()
            throw error
        }
    }

    private func unqueue(_ id: String, _ turn: String) async throws {
        _ = try task(id)
        guard let message = lives[id]?.messages.first(where: { $0.id == turn }) else { throw CodeError.stale }
        func gone() {
            lives[id]?.messages.removeAll { $0.id == message.id }
            showQueue(id)
            publish()
        }
        guard let turn = message.turn else {
            // Not answered yet, only its command names it.
            store.revoke { $0.commandId == message.id }
            guard await revoke([message.id]) else { throw CodeError.unconfirmed }
            gone()
            guard saved(id) else { throw CodeError.unconfirmed }
            return
        }
        var sent = 0
        if try await act({ try await $0.unqueue(turn: turn) }, while: { sent += 1; return true }) {
            gone()
            guard saved(id) else { throw CodeError.unconfirmed }
            return
        }
        // Asked again, a no may only mean that the first one took it back. It may also have run meanwhile.
        guard sent > 1, await waitsNoMore(turn, on: id) else { throw CodeError.stale }
        gone()
        if thread(id)?.loaded == true { try? await read(id, quietly: true) }
        throw CodeError.unconfirmed
    }

    /// Whether the helper has a message neither waiting nor running, as far as it can say, and it isn't known to have run.
    private func waitsNoMore(_ turn: String, on id: String) async -> Bool {
        guard let thread = lives[id]?.thread, let all = try? await current?.threads() else { return false }
        let record = all.threads.first { $0.threadId == thread }
        guard record != nil || !all.more else { return false }
        return record?.turnId != turn && record?.queue?.contains { $0.turnId == turn } != true && !ended.contains(turn)
    }

    private func answer(_ id: String, turnId: String?, approval: String, allow: Bool) async throws {
        let thread = try task(id)
        guard thread.turnId == turnId ?? "", let live = lives[id], !live.answering, let turn = live.turn,
              let request = live.requests.first, request.approval.id == approval, let current else { throw CodeError.stale }
        if allow, !request.approval.allowable { throw CodeError.invalid }
        lives[id]?.answering = true
        defer { lives[id]?.answering = false }
        let accepted = await current.answer(turn: turn, approval: approval, allow: allow)
        guard accepted else { throw CodeError.unconfirmed }
        resolved(approval, turn: turn, on: id)
    }

    private func answer(_ id: String, approval: String, answers: [String: [String]]) async throws {
        _ = try task(id)
        guard let live = lives[id], !live.answering, let turn = live.turn, let request = live.requests.first,
              request.approval.id == approval, let current else { throw CodeError.stale }
        guard !request.questions.isEmpty, answers.count == request.questions.count,
              request.questions.allSatisfy({ $0.accepts(answers[$0.id] ?? []) }) else { throw CodeRefusal("Answer every question first.") }
        lives[id]?.answering = true
        defer { lives[id]?.answering = false }
        let accepted = try await current.answer(turn: turn, approval: approval, answers: answers)
        guard accepted else { throw CodeError.stale }
        resolved(approval, turn: turn, on: id)
    }

    private func resolved(_ approval: String, turn: String, on id: String) {
        guard lives[id]?.turn == turn, lives[id]?.requests.contains(where: { $0.approval.id == approval }) == true else { return }
        resolve(approval, on: id)
        publish()
    }

    private func forget(_ id: String) async throws {
        guard !(try task(id).working) else { throw CodeError.stale }
        if try !task(id).status.active {
            // Something he sent it may still be with the helper, or on its way there.
            withdraw(id)
            store.revoke { $0.taskId == id }
            guard await revoke(revoked(of: id)), saved(id) else { throw CodeError.unconfirmed }
        }
        if lives[id]?.thread == nil, try !task(id).status.active {
            // One he stopped before the first list may still be with the helper, for what waits behind it.
            if !listed, store.starts.contains(where: { $0.taskId == id && $0.ended == .interrupted }) { _ = try await engine() }
            if lives[id]?.thread == nil {
                try drop(id)
                return publish()
            }
        }
        let thread = try helperId(id)
        guard try await takeAway(thread, { try await $0.forget(threadId: thread) }, done: true, if: { $0 == nil }) else { throw CodeError.unavailable }
        try drop(id)
        publish()
    }

    func drop(_ id: String) throws {
        try store.forget(id)
        snapshot.threads.removeAll { $0.id == id }
        if let thread = lives.removeValue(forKey: id)?.thread { byThread[thread] = nil }
        opened.removeAll { $0 == id }
    }

    // MARK: conversations

    /// Keeps a conversation in memory, letting go of idle ones opened longest ago.
    private func keep(_ id: String) {
        opened.removeAll { $0 == id }
        opened.append(id)
        for old in opened.dropLast(Self.openLimit) {
            guard let i = position(old), !snapshot.threads[i].status.active, snapshot.threads[i].busy == nil else { continue }
            snapshot.threads[i].steps = []
            snapshot.threads[i].loaded = false
            snapshot.threads[i].more = false
            (snapshot.threads[i].diffs, snapshot.threads[i].comments) = (nil, nil)
            opened.removeAll { $0 == old }
        }
    }

    private func openThread(_ id: String) async throws {
        guard let i = position(id) else { throw CodeError.stale }
        if snapshot.threads[i].readOnly == true {
            guard !snapshot.threads[i].loaded, let thread = store.old.session(id)?.providerId else { return }
            let page = try? await act { try await $0.read(thread: thread, before: nil, limit: 100) }
            edit(id) {
                if let page, !page.items.isEmpty { ($0.steps, $0.more) = (HarnessThread.steps(page.items), page.more) }
                $0.loaded = true
            }
            return publish()
        }
        keep(id)
        // Still starting: everything there is to read is on screen.
        guard lives[id]?.thread != nil else { return }
        try await read(id)
    }

    /// Reads the latest of a conversation from the helper. What this Mac
    /// watched stream in stays as it is while its turn runs.
    func read(_ id: String, quietly: Bool = false) async throws {
        guard let thread = lives[id]?.thread else { return }
        // What waits is no part of it, and that may change while it is read.
        func turn() -> (String, Bool, [String])? { position(id).map { (snapshot.threads[$0].turnId, snapshot.threads[$0].status.active, lives[id]?.messages.compactMap(\.turn) ?? []) } }
        let before = turn()
        let page: CodeHelper.Items
        do { page = try await look(quietly) { try await $0.read(thread: thread, before: nil, limit: 100) } } catch let error as HelperError
            where error.code == "stale" && lives[id]?.said.isEmpty == false {
            // Stopped before its agent began, so the helper has nothing of it. His words are still his.
            page = .init(items: [], more: false)
        }
        guard let i = position(id), let before, let now = turn() else { throw CodeError.stale }
        // A turn ended or began meanwhile, so this may stop short of what it said.
        guard before == now else { return try await read(id, quietly: quietly) }
        var steps = HarnessThread.steps(page.items)
        if snapshot.threads[i].status.active {
            let live = Array(snapshot.threads[i].steps.drop { $0.id != nil })
            if live.isEmpty {
                lives[id]?.mixed = true
                steps += unread(id, in: steps, more: page.more)
            } else if let since = live[0].at {
                steps.removeSubrange((steps.firstIndex { $0.kind == .user && ($0.at ?? "") >= since } ?? steps.count)...)
                steps += live
            } else if snapshot.threads[i].steps[0].id != nil {
                // This turn was read before, and the rest was watched since.
                return
            } else {
                let turns = live.count { $0.kind == .user } + (live[0].kind == .user ? 0 : 1)
                let users = steps.indices.filter { steps[$0].kind == .user }
                if users.count >= turns, turns > 0 { steps.removeSubrange(users[users.count - turns]...) } else { steps = [] }
                steps += live
            }
        } else {
            steps += unread(id, in: steps, more: page.more)
        }
        snapshot.threads[i].steps = steps
        snapshot.threads[i].more = page.more
        snapshot.threads[i].room = max(400, steps.count + 200)
        snapshot.threads[i].loaded = true
        showQueue(id)
        publish()
    }

    private func older(_ id: String) async throws {
        guard let i = position(id) else { throw CodeError.stale }
        let old = snapshot.threads[i].readOnly == true
        if !old, snapshot.threads[i].steps.first?.id == nil { try await read(id) }
        // Reading takes a while, and other tasks may have come or gone meanwhile.
        guard let i = position(id), let first = snapshot.threads[i].steps.first?.id, snapshot.threads[i].more,
              let thread = old ? store.old.session(id)?.providerId : lives[id]?.thread else { return }
        let page = try await act { try await $0.read(thread: thread, before: first, limit: 100) }
        guard let i = position(id), snapshot.threads[i].steps.first?.id == first else { throw CodeError.stale }
        snapshot.threads[i].room += page.items.count
        snapshot.threads[i].steps.insert(contentsOf: HarnessThread.steps(page.items), at: 0)
        snapshot.threads[i].more = page.more
        publish()
    }

    // MARK: changes and tests

    /// Looks something up for the person, or quietly to stay current: that
    /// never starts a helper, or one that dies each time would be started forever.
    private func look<T: Sendable>(_ quietly: Bool, _ body: @Sendable (CodeHelper) async throws -> T) async throws -> T {
        guard quietly else { return try await act(body) }
        guard let current, await current.isOpen else { throw CodeError.unavailable }
        return try await body(current)
    }

    private func loadChanges(_ id: String, quietly: Bool = false) async throws {
        let thread = try helperId(id)
        let changes = try await look(quietly) { try await $0.changes(thread: thread) }
        edit(id) {
            if $0.changes != changes { $0.diffs = nil }
            $0.changes = changes
        }
        publish()
    }

    func refreshChanges(_ id: String) {
        Task { try? await loadChanges(id, quietly: true) }
    }

    private func loadDiff(_ id: String, path: String?, offset: Int?) async throws {
        let thread = try helperId(id)
        let part = try await act { try await $0.diff(thread: thread, path: path, offset: offset) }
        edit(id) { $0.read(part, path: path ?? "", offset: offset) }
        publish()
    }

    private func review(_ id: String) async throws {
        guard let i = position(id) else { throw CodeError.stale }
        guard snapshot.threads[i].readOnly == true else {
            try await loadChanges(id)
            return try await loadDiff(id, path: nil, offset: nil)
        }
        guard let session = store.old.session(id), !session.status.active,
              session.workspace.root.deletingLastPathComponent().standardizedFileURL.path == store.old.copies.standardizedFileURL.path
        else { throw CodeError.folder }
        guard let patch = try? await Task.detached(operation: { try session.workspace.patch() }).value else { throw CodeError.folder }
        edit(id) { ($0.diff, $0.baseline) = (patch, String(session.workspace.baseline.prefix(8))) }
        publish()
    }

    private func test(_ id: String, _ scope: HarnessScope) async throws {
        let thread = try helperId(id)
        guard try task(id).tests?.state != .running else { throw CodeRefusal("Tests are already running.") }
        edit(id) { $0.tests = HarnessTests(runId: "") }
        publish()
        let start = Task {
            defer { publish() }
            do {
                let run = try await once { try await $0.runChecks(thread: thread, scope: scope, commandId: $1) }
                edit(id) { $0.tests = HarnessTests(runId: run) }
                link(run: run, to: id)
                return run
            } catch {
                edit(id) { $0.tests = nil }
                throw error
            }
        }
        lives[id]?.run = Run(work: count(), start: start)
        _ = try await start.value
    }
}
