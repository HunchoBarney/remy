import Foundation

/// What he sent that the helper doesn't surely have yet. It is saved before it is sent and dropped with the answer, or
/// once a new task has its folder, so it outlives Remy: the next launch shows it at once and sends it again under the
/// same command, which does nothing twice.
extension HarnessSessions {
    /// The helper surely knows a command again for a week. After that it might do the same twice.
    static let sureFor: TimeInterval = 6 * 24 * 60 * 60

    /// Does what sends this, with it saved meanwhile. What the page is told failed it gets back there.
    func sending(_ start: HarnessStore.Start, _ body: (HarnessStore.Start) async throws -> Void) async throws {
        do { try store.put(start) } catch { throw CodeRefusal("Remy couldn’t save this on your Mac, so it wasn’t sent. Try again.") }
        do { try await body(start) } catch {
            if !closed { if stopped(start) { answered(start) } else { store.refuse(start) } }
            throw error
        }
    }

    /// Asks for it until there is a clear answer. Without one a helper may have it, so he isn't told that it failed:
    /// it goes on showing as starting or waiting, where he can stop it or take it back.
    func insist(_ start: HarnessStore.Start, while wanted: () -> Bool,
                _ call: () async throws -> @Sendable (CodeHelper, String) async throws -> CodeHelper.Started) async throws -> CodeHelper.Started {
        var asked = false, wait = 1
        while true {
            let turn = lives[start.taskId]?.turn
            do {
                return try await once(try await call(), commandId: start.commandId) {
                    guard wanted() else { return false }
                    asked = true
                    return true
                }
            } catch {
                var no = error is CodeRefusal || error as? CodeError == .stale
                if let error = error as? HelperError {
                    let open = await current?.isOpen == true
                    no = error.reason != "unsettled" && (error.code != "unavailable" || open)
                }
                // Nobody waits for what he stopped, so his Stop isn't kept waiting for it either.
                guard asked, wanted(), !no, !closed, !Task.isCancelled else { throw error }
            }
            let helper = current
            for _ in 0..<wait {
                try? await Task.sleep(for: .seconds(1))
                // Its turn began, or there is a new helper to ask.
                if !wanted() || closed || lives[start.taskId]?.turn != turn || (current != nil && current !== helper) { break }
            }
            wait = min(wait * 2, 60)
        }
    }

    func answered(_ start: HarnessStore.Start) { store.drop { $0.commandId == start.commandId } }

    /// It is over without having begun: shown from now on, never sent.
    func end(_ start: HarnessStore.Start, _ status: CodeThread.Status, _ error: String? = nil) {
        var saved = start
        (saved.ended, saved.error) = (status, error)
        store.end(saved)
    }

    /// He stopped it before the agent had it, in a task that stays. No conversation has his words, so they are shown from
    /// here until he goes on.
    func keepShown(_ start: HarnessStore.Start) {
        var words = start
        words.request = nil
        end(words, .interrupted)
    }

    /// The same for a turn he just stopped. Its message may still have been waiting then.
    func keepShown(_ id: String, _ waited: Message?) {
        guard let thread = thread(id), !thread.status.active || thread.stop.state == .unsaved, let live = lives[id], !live.begun else { return }
        if let waited, !live.messages.contains(where: { $0.id == waited.id }), !live.said.contains(where: { $0.text == waited.text }) {
            let words = HarnessStep(kind: .user, text: waited.text, at: waited.at)
            lives[id]?.said = [words]
            edit(id) { if $0.loaded { $0.append(.user, words.text, at: words.at) } }
            publish()
        }
        // The helper keeps a task that never began only for what waits behind.
        guard !live.messages.isEmpty else { return }
        for words in lives[id]?.said ?? [] where !store.starts.contains(where: { $0.taskId == id && $0.ended != nil && $0.text == words.text }) {
            end(HarnessStore.Start(taskId: id, folderId: thread.folderId, at: words.at ?? Self.now(), text: words.text), .interrupted)
        }
    }

    /// A task as he sent it, before the helper has it.
    static func made(by start: HarnessStore.Start, in folder: String) -> HarnessThread {
        let request = start.request
        var thread = HarnessThread(id: start.taskId, folderId: folder, title: request?.title ?? String(start.text.prefix(80)), status: .starting, createdAt: start.at)
        (thread.mode, thread.model, thread.effort, thread.base, thread.loaded) = (request?.mode, request?.model, request?.effort, request?.base, true)
        return thread
    }

    /// He stopped it, so it is not sent, or not again.
    func stopped(_ start: HarnessStore.Start) -> Bool { store.start(start.commandId)?.ended == .interrupted }

    /// Its folder is another project than when he sent this, and the helper has no such task from then.
    func moved(_ start: HarnessStore.Start) -> Bool {
        start.begins && lives[start.taskId]?.thread == nil && store.folder(start.folderId)?.projectId != start.request?.projectId
    }

    /// The task he started, for the helper. One from before Remy closed needs its project, which may be gone by now.
    func call(_ start: HarnessStore.Start) async throws -> @Sendable (CodeHelper, String) async throws -> CodeHelper.Started {
        guard let request = start.request else {
            guard let thread = lives[start.taskId]?.thread else { throw CodeRefusal("This task can’t go on. Start a new one.") }
            return { try await $0.message(thread: thread, text: start.text, steer: start.steer == true, commandId: $1) }
        }
        _ = try await engine()
        if start.begins, lives[start.taskId]?.thread == nil {
            do { _ = try await project(start.folderId) } catch CodeError.stale {
                throw CodeRefusal("This project isn’t in Remy any more. Add it again to start this task.")
            }
        }
        return { try await $0.begin(request, commandId: $1) }
    }

    /// Whether the helper surely has no such task: what was still being made when it ended is undone.
    func lacks(_ thread: String) async -> Bool {
        guard let all = try? await current?.threads() else { return false }
        return !all.more && !all.threads.contains { $0.threadId == thread }
    }

    // MARK: after a restart

    /// What was still unanswered when Remy closed: tasks to show already, and what to send once there is a helper.
    static func left(_ store: inout HarnessStore) -> (tasks: [HarnessThread], unsent: [HarnessStore.Start]) {
        for start in store.starts where start.begins && store.task(start.taskId) != nil {
            // Stopped, it is the helper's to tell of. Otherwise it had no folder yet, and may be gone.
            if start.ended != nil { store.drop { $0.commandId == start.commandId } } else { try? store.release(start.taskId) }
        }
        let shown = store.starts.compactMap { start in
            start.begins ? store.folder(start.folderId).flatMap { $0.removed ? nil : card(start, in: $0.id) } : nil
        }
        let ids = Set(shown.map(\.id))
        return (shown, store.starts.filter { start in start.begins ? start.ended == nil && ids.contains(start.taskId) : true })
    }

    private static func card(_ start: HarnessStore.Start, in folder: String) -> HarnessThread {
        var thread = made(by: start, in: folder)
        (thread.status, thread.error, thread.restored) = (start.ended ?? .starting, start.error, start.ended == nil)
        thread.append(.user, start.text, at: start.at)
        return thread
    }

    /// New tasks go first, while the helper's list is read: one it has already is told from the others by its answer.
    func beginUnsent() {
        let new = unsent.filter(\.begins)
        unsent.removeAll(where: \.begins)
        for start in new {
            if let reason = tooOld(start) {
                end(start, .failed, reason)
                edit(start.taskId) { ($0.status, $0.error, $0.restored) = (.failed, reason, false) }
                continue
            }
            edit(start.taskId) { $0.steps = [] }
            begin(start, again: true)
        }
    }

    private func tooOld(_ start: HarnessStore.Start) -> String? {
        start.at < Self.now(-Self.sureFor) ? "You sent this more than 6 days ago, so Remy didn’t send it again by itself. Send it again if you still want it." : nil
    }

    /// Messages go once it is known what their tasks do.
    func sendUnsent() {
        let messages = unsent
        unsent = []
        for start in messages where start.ended != nil { tell(start) }
        for (id, mine) in Dictionary(grouping: messages.filter { $0.ended == nil }, by: \.taskId) {
            // He sees each at once, also while one before it has no answer yet.
            for start in mine where start.request == nil {
                lives[id]?.messages.append(Message(id: start.commandId, text: start.text, steer: start.steer == true, work: count(), at: start.at, again: true))
            }
            showQueue(id)
            send(mine)
        }
    }

    /// One task's, in the order he sent them.
    private func send(_ messages: [HarnessStore.Start]) {
        Task {
            for start in messages {
                func unlist() {
                    lives[start.taskId]?.messages.removeAll { $0.id == start.commandId }
                    showQueue(start.taskId)
                }
                // He may have stopped or forgotten it while the ones before it went.
                guard let saved = store.start(start.commandId), saved.ended == nil else {
                    unlist()
                    if let ended = store.start(start.commandId) { tell(ended) }
                    publish()
                    continue
                }
                do {
                    if let reason = tooOld(start) { throw CodeRefusal(reason) }
                    guard position(start.taskId) != nil else { throw CodeRefusal("This task can’t go on. Start a new one.") }
                    if start.request == nil { try await deliver(start, again: true) } else { begin(start, again: true) }
                } catch {
                    guard !closed else { return }
                    unlist()
                    let error = (error as? HelperError).map(Self.plain) ?? error
                    if !stopped(start) { end(start, .failed, (error as? CodeRefusal)?.message ?? "Your message wasn’t sent. Send it again.") }
                    if let ended = store.start(start.commandId) { tell(ended) }
                }
                publish()
            }
        }
    }

    /// A message that came to nothing goes back to him, in its task and with the reason.
    private func tell(_ start: HarnessStore.Start) {
        let words = HarnessStep(kind: .user, text: start.text, at: start.at)
        guard position(start.taskId) != nil else {
            guard let folder = store.folder(start.folderId), !folder.removed else { return }
            lives[start.taskId] = Live()
            return snapshot.threads.append(Self.card(start, in: folder.id))
        }
        lives[start.taskId]?.said.append(words)
        edit(start.taskId) {
            if $0.loaded { $0.append(.user, words.text, at: words.at) }
            if !$0.status.active { $0.status = start.ended ?? .failed }
            $0.error = start.error
        }
    }

    /// Takes back what wasn't sent again yet, for one task or for all. These are the tasks of which that was all there was.
    @discardableResult
    func withdraw(_ id: String? = nil) -> Set<String> {
        let mine = unsent.filter { $0.ended == nil && (id == nil || $0.taskId == id) }
        store.revoke { start in mine.contains { $0.commandId == start.commandId } }
        for start in mine where start.begins { edit(start.taskId) { ($0.status, $0.restored) = (.interrupted, false) } }
        unsent = unsent.compactMap { store.start($0.commandId) }.filter { !$0.begins || $0.ended == nil }
        if !mine.isEmpty { publish() }
        return Set(mine.filter(\.begins).map(\.taskId))
    }

    // MARK: what he stopped before it was answered

    func revoked(of id: String) -> Set<String> { Set(store.revoked.filter { $0.value == id }.keys) }

    /// Has the helper stop what these commands began, or refuse them should they still come. True once it said so. With
    /// no helper left it is enough that they are saved: the next one hears of them before it begins anything.
    func revoke(_ commands: Set<String>) async -> Bool {
        func left() -> Bool { !commands.isDisjoint(with: store.revoked.keys) }
        guard left() else { return true }
        if !(await alone()), (try? await act({ try await $0.revoke(commands) }, while: left)) == true { store.settled(commands) }
        if !left() { return true }
        return await alone()
    }

    /// Whether the file has it too that this is over, for one task or for all. Until then a yes would be undone by the
    /// next launch, which sends again what the file has.
    func saved(_ id: String? = nil) -> Bool {
        if store.wouldRepeat(id) { try? store.keep() }
        return !store.wouldRepeat(id)
    }

    /// Goes on trying to write down what is over, and settles each Stop that waited only for that.
    func saveLater() {
        guard store.behind, !saving, !closed else { return }
        saving = true
        Task { [weak self] in
            repeat { try? await Task.sleep(for: .seconds(2)) } while await self?.trySaving() == false
        }
    }

    /// False while it has to be tried again.
    private func trySaving() -> Bool {
        if closed { return true }
        guard (try? store.keep()) != nil else { return false }
        saving = false
        for thread in snapshot.threads where thread.stop.state == .unsaved {
            edit(thread.id) { $0.stop.state = .settled }
            if thread.stop.work == thread.work, thread.status == .stopping { settle(thread.id, .stopped) }
        }
        publish()
        return true
    }

    /// No helper runs, so nothing of his does.
    func alone() async -> Bool {
        guard let helper = current ?? loose else { return true }
        if await helper.isOpen { return false }
        return await helper.ended()
    }

    /// A new helper hears of them first. One that doesn't answer is ended, as asking it for anything else would let them begin.
    func revokeSaved(on helper: CodeHelper) async -> Bool {
        while !store.revoked.isEmpty {
            let commands = Set(store.revoked.keys)
            do {
                // It has them all noted by now, and only can't say yet that what ran is over. He is told so when he asks,
                // and the next Stop or the next helper asks again. Code isn't kept closed for it.
                guard try await helper.revoke(commands) else { return true }
                store.settled(commands)
            } catch {
                _ = await helper.ended()
                return false
            }
        }
        return true
    }

    /// The Brain's tasks go on by themselves, so a new helper hears that he stopped them before it hears from the Brain.
    /// Whether all of it is over, or nil when the helper didn't answer.
    func stopSaved(on helper: CodeHelper) async -> Bool? {
        var done = true
        while store.stoppedAll || !store.stopped.isEmpty {
            let all = store.stoppedAll, threads = all ? store.stopped : Array(store.stopped.prefix(1))
            let over: Bool
            do { over = try await helper.stopWork(thread: all ? nil : threads[0]) } catch {
                _ = await helper.ended()
                return nil
            }
            done = done && over
            // Also without a yes it is on the helper's disk, and nothing of it goes on.
            if all { store.heardAll() }
            for thread in threads {
                store.heard(thread)
                if over, let id = byThread[thread], self.thread(id)?.status.active == true { settle(id, .stopped) }
            }
        }
        return done
    }

    // MARK: his words

    /// What he said in the turn at hand that a conversation just read doesn't have: the engine gets it only when the turn begins.
    func unread(_ id: String, in steps: [HarnessStep], more: Bool) -> [HarnessStep] {
        guard let said = lives[id]?.said, let since = said.compactMap(\.at).min() else { return [] }
        // Read only this far back, nothing says it isn't there.
        if more, let first = steps.first?.at, first >= since { return [] }
        let there = steps.filter { $0.kind == .user && ($0.at ?? "") >= since }.map(\.text)
        return said.filter { words in
            let start = words.text.trimmingCharacters(in: .whitespacesAndNewlines).prefix(200)
            return !there.contains { $0.contains(start) }
        }
    }
}
