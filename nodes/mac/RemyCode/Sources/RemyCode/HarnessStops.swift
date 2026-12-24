import Foundation

/// The latest Stop of a task. Its number only ever grows, so an earlier one's late answer is told from it.
struct HarnessStop: Sendable {
    /// `unsaved`: the helper said yes, but the file would still have it sent again.
    enum State { case settled, asked, refused, unsaved }

    var number = 0
    /// The work it was for, and the helper's turn for it: trying again names the same one.
    var work = -1
    var turn: String?
    /// Until the helper says yes, the task counts as at work, whatever its turn does: agents that turn started may go on.
    var state = State.settled
}

/// One Stop, written down when he pressed it.
///
/// Everything that begins on a task (a turn, a waiting message, an agent's run, a test run) takes the next number of one
/// count, and so does every Stop. A Stop is for what is written here and nothing else. Before each time it asks, a repeat
/// included, and before it believes an answer, it looks whether that is still what the task does and whether a later Stop
/// has taken over. When it doesn't ask, the helper's list says what is left.
private struct Pressed: Sendable {
    let id: String
    let number: Int
    /// Stop everything: also what waits behind the turn.
    let everything: Bool
    let work: Int
    let waiting: Set<Int>
    /// What he sent that the helper hadn't answered then, or was told to stop and didn't confirm.
    let commands: Set<String>
    /// One of these began the turn.
    let begins: Bool
    /// Agents that ran then, by task.
    let agents: [String: Int]
    let before: HarnessStop

    func covers(_ work: Int) -> Bool { work == self.work || (everything && waiting.contains(work)) }
}

extension HarnessSessions {
    /// Stops what a task is doing, and the helper the agents that turn started. Messages waiting behind it are held until
    /// the person sends something or takes them back.
    func stop(_ id: String, turnId: String?) async throws {
        let thread = try own(id), number = count()
        guard thread.status.active, thread.turnId == turnId ?? "" else { throw CodeError.stale }
        // On disk before anything is asked: should Remy or the helper end before this is done, none of it runs after all.
        store.revoke { $0.ended == nil && $0.taskId == id }
        if thread.restored {
            if withdraw(id).contains(id) {
                if await takenBack(id) { return }
                throw CodeError.unconfirmed
            }
            // The helper knows what it does.
            _ = try await engine()
            guard try own(id).status.active else { return }
        }
        guard let pressed = press(id, number, everything: false) else { throw CodeError.stale }
        let waited = lives[id]?.messages.first { $0.work == pressed.work && !$0.steer }
        let over = await carryOut(pressed)
        keepShown(id, waited)
        guard over else { throw CodeError.unconfirmed }
    }

    /// Stops every task, what waits behind it, its agents and its tests: true once nothing is left at work,
    /// so what began after he pressed it makes it false.
    public func stopAll() async -> Bool {
        let number = count()
        let back = withdraw()
        // One he sent just now may not even show as a task yet.
        store.revoke { $0.ended == nil }
        for id in unclaimed { owe(id) }
        // A run of the Brain's that was cut off shows as over, or isn't listed yet, and would go on all the same.
        store.stopAll()
        // Before the first list only the helper knows what waits behind his tasks, and it would go on with it.
        let known = listed || !snapshot.threads.contains { $0.readOnly != true }
        if !known { _ = try? await engine() }
        if current != nil { await attaching?.value }
        let tasks = Set(snapshot.threads.filter(busy).map { root($0.id) })
        let pressed = tasks.compactMap { press($0, number, everything: true) }
        let tests = snapshot.threads.map(\.id).filter { runningTests($0).map { $0 < number } == true }
        let stopped = await withTaskGroup(of: Bool.self) { group in
            for one in pressed { group.addTask { await self.carryOut(one) } }
            for id in tests { group.addTask { await self.stopTests(id, number) } }
            group.addTask { await self.handOver() }
            var all = true
            for await one in group { all = one && all }
            return all
        }
        let over = await revoke(Set(store.revoked.keys))
        for id in back { _ = await takenBack(id) }
        let rest = await handOver()
        publish()
        if store.behind { try? store.keep() }
        return stopped && rest && over && store.stopped.isEmpty && (!store.stoppedAll || (current == nil && !store.behind)) && (known || listed) && saved() && !snapshot.threads.contains { busy($0) || $0.restored }
    }

    /// Whether a task that was only waiting to be sent again surely never is. If not, he sees that.
    private func takenBack(_ id: String) async -> Bool {
        let over = await revoke(revoked(of: id))
        if over, saved(id) { return true }
        edit(id) {
            if over { ($0.stop.state, $0.stop.work) = (.unsaved, $0.work) }
            $0.finish(.stopUnconfirmed)
        }
        publish()
        return false
    }

    /// Stops the test run a task has now. True once it is over.
    func stopTests(_ id: String, _ number: Int? = nil) async -> Bool {
        let number = number ?? count()
        guard let run = lives[id]?.run, run.work < number, run.stop < number else { return true }
        lives[id]?.run?.stop = number
        func still() -> Bool { runningTests(id) == run.work && lives[id]?.run?.stop == number }
        // Its start may not be answered yet.
        guard let runId = try? await run.start.value, still() else { return true }
        let stopped = (try? await act({ try await $0.stopChecks(run: runId) }, while: still)) == true
        guard still() else { return true }
        if stopped { edit(id) { $0.tests?.state = .stopped } }
        publish()
        return stopped
    }

    /// The next number, for something that begins or for a Stop.
    func count() -> Int {
        counted += 1
        return counted
    }

    /// A helper is gone, and everything it ran with it. A new one starts only after that.
    func endStops() {
        for i in snapshot.threads.indices where snapshot.threads[i].stop.state != .unsaved { snapshot.threads[i].stop.state = .settled }
    }

    private func busy(_ thread: HarnessThread) -> Bool { thread.working || lives[thread.id]?.messages.isEmpty == false }

    private func runningTests(_ id: String) -> Int? {
        position(id).flatMap { snapshot.threads[$0].tests }?.state == .running ? lives[id]?.run?.work : nil
    }

    /// Writes down what a Stop is for. Nil when a later Stop or later work is there already, or nothing is.
    private func press(_ id: String, _ number: Int, everything: Bool) -> Pressed? {
        guard let i = position(id) else { return nil }
        let task = snapshot.threads[i]
        guard task.work < number, task.stop.number < number else { return nil }
        let waiting = Set((lives[id]?.messages ?? []).map(\.work).filter { $0 < number })
        let agents = snapshot.threads.filter { $0.status.active && $0.work < number && descends($0.id, from: id) }
        guard task.status.active || task.stop.state != .settled || !waiting.isEmpty || !agents.isEmpty else { return nil }
        let commands = revoked(of: id)
        let pressed = Pressed(id: id, number: number, everything: everything, work: task.work, waiting: waiting,
                              commands: commands, begins: commands.contains { command in store.start(command) != nil && lives[id]?.messages.contains { $0.id == command } != true },
                              agents: Dictionary(agents.map { ($0.id, $0.work) }, uniquingKeysWith: { $1 }), before: task.stop)
        snapshot.threads[i].stop = HarnessStop(number: number, work: task.work, turn: task.stop.work == task.work ? task.stop.turn : nil, state: .asked)
        owe(id)
        if task.status.active {
            lives[id]?.requests = []
            edit(id) { ($0.status, $0.approval, $0.questions, $0.context, $0.waitingFor, $0.error) = (.stopping, nil, nil, nil, nil, nil) }
        }
        publish()
        return pressed
    }

    /// The task, when this is still its latest Stop.
    private func latest(_ pressed: Pressed) -> Int? {
        position(pressed.id).flatMap { snapshot.threads[$0].stop.number == pressed.number ? $0 : nil }
    }

    /// Sends a Stop once a start under way has settled, and takes its answer. False when it couldn't be confirmed.
    private func carryOut(_ pressed: Pressed) async -> Bool {
        let id = pressed.id
        defer { publish() }
        await lives[id]?.begin?.value
        guard let i = latest(pressed) else { return true }
        guard remains(pressed) else {
            // Nothing to ask, so what an earlier Stop left open stays open.
            snapshot.threads[i].stop = pressed.before
            snapshot.threads[i].stop.number = pressed.number
            if pressed.before.state == .asked { snapshot.threads[i].stop.state = .refused }
            await handOver()
            return await revoke(pressed.commands) && saved(id)
        }
        let turn = lives[id]?.turn ?? snapshot.threads[i].stop.turn
            ?? lives[id]?.messages.first { !$0.steer && $0.work == pressed.work }?.turn
        snapshot.threads[i].stop.turn = turn
        func wanted() -> Bool { latest(pressed) != nil && remains(pressed) }
        // A turn that neither an answer nor its command names ends only with its task.
        let whole = pressed.everything || (turn == nil && !pressed.begins)
        var reply: CodeHelper.Stopped?
        do {
            if pressed.before.state == .unsaved, pressed.before.work == pressed.work, pressed.waiting.isEmpty, pressed.agents.isEmpty {
                // The helper said yes before.
                reply = .init(stopped: true, unconfirmed: [])
            } else if !whole, let turn {
                reply = .init(stopped: try await act({ try await $0.halt(turn: turn) }, while: wanted), unconfirmed: [])
            } else if whole, let key = lives[id]?.thread {
                reply = try await act({ try await $0.stop(thread: key) }, while: wanted)
            } else if !pressed.commands.isEmpty {
                reply = .init(stopped: true, unconfirmed: [])
            }
        } catch CodeError.stale {
            await handOver()
            let over = await revoke(pressed.commands)
            return await look(pressed, whole: whole) && over && saved(id)
        } catch {
            // No helper runs, so nothing of his does, and the next one hears of this Stop first.
            if pressed.everything, !owed(id), await alone() { reply = .init(stopped: true, unconfirmed: []) }
        }
        // What was still on its way goes with it.
        if !(await revoke(pressed.commands)), let said = reply { reply = .init(stopped: false, unconfirmed: said.unconfirmed) }
        return answered(pressed, reply, whole: whole)
    }

    /// Whether there is still something it was for, and nothing newer that asking would end with it.
    private func remains(_ pressed: Pressed) -> Bool {
        guard let i = position(pressed.id), pressed.covers(snapshot.threads[i].work) else { return false }
        let active = snapshot.threads[i].status.active
        if !pressed.everything { return active }
        let messages = lives[pressed.id]?.messages ?? []
        guard !messages.contains(where: { $0.work > pressed.number }) else { return false }
        // What a turn of its own starts goes with that turn. After it, an agent is work of its own.
        guard active || !snapshot.threads.contains(where: { $0.status.active && $0.work > pressed.number && descends($0.id, from: pressed.id) })
        else { return false }
        return active || !messages.isEmpty || pressed.before.state != .settled
            || snapshot.threads.contains { $0.status.active && pressed.agents[$0.id] == $0.work }
    }

    private func answered(_ pressed: Pressed, _ reply: CodeHelper.Stopped?, whole: Bool) -> Bool {
        let id = pressed.id, yes = reply?.stopped == true
        if reply != nil { heard(id) }
        if yes {
            // These went with it, whatever came later.
            lives[id]?.messages.removeAll { pressed.commands.contains($0.id) || (whole ? pressed.waiting.contains($0.work) : $0.work == pressed.work) }
            showQueue(id)
        }
        guard let i = latest(pressed) else { return true }
        let task = snapshot.threads[i], covers = pressed.covers(task.work)
        let agents = snapshot.threads.filter { pressed.agents[$0.id] == $0.work }
        if yes {
            let saved = saved(id)
            snapshot.threads[i].stop.state = saved ? .settled : .unsaved
            if covers, !saved {
                snapshot.threads[i].stop.work = task.work
                snapshot.threads[i].finish(.stopUnconfirmed)
            } else if covers, task.status.active { settle(id, .stopped) }
            for agent in agents where agent.status == .stopping || (whole && agent.status.active) { settle(agent.id, .stopped) }
            return saved
        }
        // The helper it was sent to is gone, and everything it ran with it. The next one goes on with the Brain's.
        if reply == nil, !owed(id), task.stop.state == .settled, !(covers && task.status.active) { return true }
        snapshot.threads[i].stop.state = .refused
        if covers {
            snapshot.threads[i].stop.work = task.work
            snapshot.threads[i].finish(.stopUnconfirmed)
        }
        for agent in agents where whole && (reply?.unconfirmed.contains(lives[agent.id]?.thread ?? agent.id) ?? agent.status.active) {
            edit(agent.id) { $0.finish(.stopUnconfirmed) }
        }
        return false
    }

    /// It wasn't sent, or not again, so nobody answers for it: what is left of what he pressed it for is what the helper lists.
    private func look(_ pressed: Pressed, whole: Bool) async -> Bool {
        let id = pressed.id
        guard let helper = current, let key = lives[id]?.thread, let all = try? await helper.threads() else { return answered(pressed, nil, whole: whole) }
        func record(_ thread: String) -> HarnessRecord? { all.threads.first { $0.threadId == thread } }
        guard let own = record(key) else { return answered(pressed, all.more ? nil : .init(stopped: true, unconfirmed: []), whole: whole) }
        let running = own.status.page.active ? own.turnId : nil
        let there = Set((own.queue ?? []).map(\.turnId) + [running].compactMap(\.self))
        lives[id]?.messages.removeAll { pressed.waiting.contains($0.work) && $0.turn.map(there.contains) == false }
        showQueue(id)
        guard let i = latest(pressed) else { return true }
        let task = snapshot.threads[i], covers = pressed.covers(task.work)
        var left = covers && task.status.active && running != nil && running == lives[id]?.turn ?? task.stop.turn
        if covers, task.status.active, !left { settle(id, .stopped) }
        for agent in snapshot.threads where agent.status.active && pressed.agents[agent.id] == agent.work {
            if record(lives[agent.id]?.thread ?? agent.id)?.status.page.active ?? all.more {
                left = true
                if whole { edit(agent.id) { $0.finish(.stopUnconfirmed) } }
            } else {
                settle(agent.id, .stopped)
            }
        }
        snapshot.threads[i].stop.state = left ? .refused : .settled
        if left, covers {
            snapshot.threads[i].stop.work = task.work
            snapshot.threads[i].finish(.stopUnconfirmed)
        }
        return !left && !(pressed.everything && lives[id]?.messages.contains { pressed.waiting.contains($0.work) } == true)
    }

    /// Until a helper answers, he still wants this task of the Brain's stopped.
    private func owe(_ id: String) {
        guard let thread = thread(id), thread.status.active, thread.core != nil, let key = lives[id]?.thread else { return }
        store.stop(key)
    }

    /// No helper has heard yet that he stopped this task of the Brain's.
    private func owed(_ id: String) -> Bool { lives[id]?.thread.map(store.stopped.contains) == true }

    /// The list calls it over, but its helper would still go on with it for the Brain.
    /// False when the helper said that something still runs, which may be in a task no list shows.
    @discardableResult
    private func handOver() async -> Bool {
        guard let current else { return true }
        return await stopSaved(on: current) ?? true
    }

    func heard(_ id: String) { if let thread = lives[id]?.thread { store.heard(thread) } }

    /// The task that started this one, or itself.
    private func root(_ id: String) -> String { snapshot.threads.first { $0.parentId == nil && descends(id, from: $0.id) }?.id ?? id }

    private func descends(_ id: String, from parent: String) -> Bool {
        var seen: Set<String> = []
        var next = position(id).flatMap { snapshot.threads[$0].parentId }
        while let up = next, seen.insert(up).inserted {
            if up == parent { return true }
            next = position(up).flatMap { snapshot.threads[$0].parentId }
        }
        return false
    }
}
