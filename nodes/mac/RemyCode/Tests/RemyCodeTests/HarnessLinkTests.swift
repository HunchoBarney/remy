import Foundation
import Testing
@testable import RemyCode

/// The page's side of `remy:code-update` (HARNESS.md).
private func apply(_ update: Fields, to page: Fields) -> Fields {
    var page = page
    var threads = page["threads"] as! [Fields]
    for change in update["threads"] as? [Fields] ?? [] {
        let id = change["id"] as! String
        let i = threads.firstIndex { $0["id"] as? String == id } ?? threads.count
        if i == threads.count { threads.append([:]) }
        for (key, value) in change where key != "stepsFrom" && key != "steps" { threads[i][key] = value is NSNull ? nil : value }
        if let steps = change["steps"] as? [Fields] {
            threads[i]["steps"] = Array((threads[i]["steps"] as? [Fields] ?? []).prefix(change["stepsFrom"] as? Int ?? 0)) + steps
        }
    }
    let removed = update["removed"] as? [String] ?? []
    threads.removeAll { removed.contains($0["id"] as! String) }
    for (key, value) in update where !["since", "threads", "removed"].contains(key) { page[key] = value is NSNull ? nil : value }
    page["threads"] = threads
    return page
}

private func object(_ data: Data) throws -> Fields { try #require(try JSONSerialization.jsonObject(with: data) as? Fields) }

private func same(_ a: Fields, _ b: Fields) -> Bool {
    // Threads that appear later may stand elsewhere on the page.
    func sorted(_ page: Fields) -> NSDictionary {
        var page = page
        page["threads"] = (page["threads"] as! [Fields]).sorted { ($0["id"] as! String) < ($1["id"] as! String) }
        return page as NSDictionary
    }
    return sorted(a) == sorted(b)
}

private func busyPage(_ tasks: Int, steps: Int) -> HarnessSnapshot {
    var snapshot = HarnessSnapshot(github: GitHubAccount(state: .connected))
    snapshot.revision = 1
    for t in 0..<tasks {
        var thread = HarnessThread(id: "t\(t)", folderId: "f", title: "Task \(t)", status: .running, loaded: true)
        for n in 0..<steps { thread.append(n % 4 == 0 ? .assistant : .tool, String(repeating: "word \(n) ", count: 120)) }
        snapshot.threads.append(thread)
    }
    return snapshot
}

@Test func updatesLeaveThePageWithExactlyTheFullSnapshot() throws {
    var state = busyPage(3, steps: 5)
    var page = try object(state.payload(since: nil))
    #expect(page["harness"] as? Bool == true && page["since"] == nil)
    let changes: [(inout HarnessSnapshot) -> Void] = [
        { $0.threads[0].append(.tool, "npm test", continuing: false) },
        { $0.threads[0].append(.tool, " ok", continuing: true) },
        { $0.threads[1].error = "No"; $0.threads[1].status = .failed },
        { $0.threads[1].error = nil; $0.codexAccount = "Plus"; $0.codex = .ready },
        { $0.codexAccount = nil; $0.threads.remove(at: 2) },
        { $0.threads.append(HarnessThread(id: "new", folderId: "f", title: "New", status: .starting)) },
        { $0.threads[0].room = 6; $0.threads[0].append(.assistant, "over the limit") },
        { $0.threads[0].steps.insert(HarnessStep(id: "i0", kind: .user, text: "older"), at: 0) },
        { $0.threads[0].diffs = ["a": HarnessDiff(diff: "x", next: 1)]; $0.threads[0].kept = HarnessKept(reason: .running, detail: "Busy") },
        { $0.threads[0].steps = []; $0.threads[0].diffs = nil; $0.threads[0].kept = nil },
        { _ in },
    ]
    for change in changes {
        let old = state
        change(&state)
        state.revision += 1
        let update = try object(state.payload(since: old))
        #expect(update["since"] as? Int == old.revision && update["revision"] as? Int == state.revision)
        page = apply(update, to: page)
        #expect(same(page, try object(state.payload(since: nil))))
    }
    let quiet = try object(state.payload(since: state))
    #expect(Set(quiet.keys) == ["since", "revision"])
}

@Test func sixStreamingTasksOfAHundredStepsSendOnlyWhatIsNew() throws {
    var state = busyPage(6, steps: 100)
    let full = try state.payload(since: nil).count
    var sent = 0
    let ticks = 25
    let clock = ContinuousClock()
    let spent = try clock.measure {
        for tick in 0..<ticks {
            let old = state
            for i in 0..<6 {
                // Each task writes a sentence a tick and starts something new now and then.
                if tick % 5 == 0 { state.threads[i].append(.tool, "npm test") }
                state.threads[i].append(.assistant, "Another few words of the answer. ", continuing: true)
            }
            state.revision += 1
            sent += try state.payload(since: old).count
        }
    }
    print("six tasks of 100 steps: full \(full) bytes, \(ticks) updates \(sent) bytes in \(spent)")
    #expect(full > 500_000)
    #expect(sent / ticks < 6_000, "a second of streaming is under 150 kB, where full snapshots were over 12 MB")
}

@Test func malformedHarnessCommandsFailClosed() throws {
    for command: Fields in [
        ["type": "message", "threadId": "t", "text": "x", "delivery": "now"], ["type": "message", "threadId": "t", "text": " ", "delivery": "queue"],
        ["type": "message", "threadId": "t", "text": String(repeating: "a", count: 32_769), "delivery": "queue"],
        ["type": "answerQuestion", "threadId": "t", "approvalId": "a", "answers": ["q": "yes"]],
        ["type": "answerQuestion", "threadId": "t", "approvalId": "a", "answers": Fields()],
        ["type": "diff", "threadId": "t", "offset": -1], ["type": "test", "threadId": "t", "scope": "some"],
        ["type": "commit", "threadId": "t"], ["type": "commit", "threadId": "t", "message": "m", "paths": [String]()],
        ["type": "merge", "threadId": "t"], ["type": "merge", "threadId": "t", "expectedHead": "a"],
        ["type": "merge", "threadId": "t", "number": 7, "url": "u", "base": "main", "expectedHead": "a", "method": "force"],
        ["type": "merge", "threadId": "t", "number": 7, "base": "main", "expectedHead": "a"],
        ["type": "watch", "threadId": "t", "autoFix": "yes"], ["type": "openRepository", "folderId": "f"],
        ["type": "terminalOpen", "threadId": "t", "cols": 0, "rows": 24], ["type": "terminalWrite", "terminalId": "t", "data": ""],
        ["type": "send", "folderId": "f", "text": "x", "mode": "root"], ["type": "send", "folderId": "f", "text": "x", "includeUncommitted": "yes"],
    ] {
        #expect(throws: (any Error).self) { _ = try request(command, revision: 1) }
    }
    guard case .harness(.saveSetup(_, let install, let test)) = try request(["type": "saveSetup", "folderId": "f", "install": " ", "test": "make"], revision: 1).command
    else {
        Issue.record("not decoded")
        return
    }
    #expect(install == nil && test == "make")
}

@Test func malformedRepliesFailThatRequestAndMalformedNewsIsDropped() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let sessions = try trial.sessions()
    let folder = try await trial.ready(sessions)
    let task = try await trial.start(sessions, folder, "Task")
    let helper = trial.world.helper
    helper.on("changes.status") { helper, id, _ in helper.reply(id, ["branch": "b", "files": "none"]) }
    await #expect(throws: CodeError.unconfirmed) { try await sessions.run(["type": "changes", "threadId": task.id]) }
    helper.on("changes.push") { helper, id, _ in helper.reply(id, ["ok": true]) }
    await #expect(throws: CodeError.unconfirmed) { try await sessions.run(["type": "push", "threadId": task.id]) }
    #expect(trial.world.calls("changes.push").count == 1, "a reply that can't be read isn't a reason to try again")
    helper.event("changes.updated", ["threadId": task.thread, "files": "many"])
    helper.event("turn.queued", ["turnId": trial.world.list[0]["turnId"]!, "position": 1, "why": "mood"])
    helper.event("pr.updated", ["threadId": task.thread, "pullRequest": ["number": 1]])
    helper.event("something.new", ["x": 1])
    helper.event("changes.updated", ["threadId": task.thread, "files": 2, "additions": 5, "deletions": 1, "extra": true])
    try await sessions.until { $0.thread(task.id)?.size == HarnessSize(files: 2, additions: 5, deletions: 1) }
    let thread = try #require(await sessions.snapshot.thread(task.id))
    #expect(thread.status == .running && thread.pullRequest == nil && thread.waitingFor == nil)
    #expect(await sessions.close())
}

@Test func aWaitingTaskSaysWhyAndItsSetupStagesShow() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let sessions = try trial.sessions()
    let folder = try await trial.ready(sessions)
    let task = try await trial.start(sessions, folder, "Task")
    let helper = trial.world.helper
    let turn = trial.world.list[0]["turnId"]!
    helper.event("turn.queued", ["turnId": turn, "position": 2, "why": "memory"])
    try await sessions.until { $0.thread(task.id)?.waitingFor == HarnessWait(position: 2, why: .memory) && $0.thread(task.id)?.status == .starting }
    helper.event("turn.workspace", ["turnId": turn, "threadId": task.thread, "path": "/w/cart", "branch": "remy/cart-abcd", "base": "main", "baseCommit": "0123456789"])
    helper.event("turn.setup", ["turnId": turn, "stage": "install", "status": "running"])
    helper.event("turn.setup", ["turnId": turn, "stage": "install", "status": "failed", "detail": "npm ci failed"])
    helper.event("turn.step", ["turnId": turn, "text": "Reading"])
    try await sessions.until { $0.thread(task.id)?.status == .running && $0.thread(task.id)?.waitingFor == nil }
    let thread = try #require(await sessions.snapshot.thread(task.id))
    #expect(thread.branch == "remy/cart-abcd" && thread.path == "/w/cart" && thread.baseline == "01234567")
    #expect(thread.setup == [HarnessStage(stage: .install, status: .failed, detail: "npm ci failed")])
    #expect(await sessions.close())
}

@Test func theHarnessRunsOverARealChildProcess() async throws {
    let base = try CanonicalPath.resolve(FileManager.default.temporaryDirectory).appendingPathComponent(UUID().uuidString)
    let copies = base.appendingPathComponent("copies"), project = base.appendingPathComponent("shop"), home = base.appendingPathComponent("home")
    for url in [copies, project, home] { try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true) }
    defer { try? FileManager.default.removeItem(at: base) }
    let project1 = #"{"projectId":"p1","root":"\#(project.path)","name":"shop","branch":"main","head":"abc","linkedWorktree":false,"dirty":{"staged":0,"unstaged":0,"untracked":0},"submodules":0,"lfs":"none","hooks":[],"setup":{},"warnings":[]}"#
    let script = #"""
    printf '%s\n' "$@" > "$2/launch"
    say() { printf '%s\n' "$1"; }
    while read -r line; do
      id=${line#*\"id\":}; id=${id%%[,\}]*}
      case "$line" in
        *'"hello"'*) say "{\"id\":$id,\"result\":{\"protocol\":1,\"version\":\"1\",\"upstream\":\"t3\",\"auth\":{\"state\":\"connected\"},\"features\":[\"harness\"]}}";;
        *'"project.open"'*) say "{\"id\":$id,\"result\":$PROJECT}";;
        *'"models.list"'*) say "{\"id\":$id,\"result\":{\"models\":[]}}";;
        *'"thread.list"'*) say "{\"id\":$id,\"result\":{\"threads\":[],\"more\":false}}";;
        *'"turn.start"'*) sleep 0.2
          say '{"event":"turn.thread","params":{"turnId":"u1","threadId":"t1"}}'
          say "{\"id\":$id,\"result\":{\"turnId\":\"u1\",\"threadId\":\"t1\"}}"
          say "{\"event\":\"turn.delta\",\"params\":{\"turnId\":\"u1\",\"text\":\"got ${#line} bytes\"}}"
          say '{"event":"turn.finished","params":{"turnId":"u1","outcome":"completed"}}';;
        *'"shutdown"'*) say "{\"id\":$id,\"result\":{\"stopped\":true}}"; exit 0;;
        *) say "{\"id\":$id,\"error\":{\"code\":\"unsupported\",\"message\":\"no\"}}";;
      esac
    done
    """#
    // `sh` runs the text itself, so no file that was just written has to be executed.
    let place = HarnessPlace(worktrees: base.appendingPathComponent("worktrees"), userHome: home)
    let link = HelperLink {
        CodeHelper(channel: try HelperProcess(
            executable: URL(fileURLWithPath: "/bin/sh"),
            arguments: ["-c", script, "remy-code-server"] + CodeHelper.arguments(base: base, roots: [copies], harness: place),
            environment: ["PATH": "/usr/bin:/bin", "PROJECT": project1], directory: base))
    }
    let sessions = try HarnessSessions(directory: base, account: UUID(), link: link, pick: { project })
    let folder = try #require(try await sessions.run(["type": "chooseFolder"]).folders.first?.id)
    // Longer than a socket takes at once, to a helper that is slow to read.
    try await sessions.run(["type": "send", "folderId": folder, "text": String(repeating: "word ", count: 6_500)])
    try await sessions.until { $0.threads.first?.status == .completed }
    #expect(await sessions.snapshot.threads.first?.steps.last?.text.hasPrefix("got 32") == true)
    #expect(await sessions.close())
    let launch = try String(contentsOf: base.appendingPathComponent("launch"), encoding: .utf8)
    #expect(launch == ["--base-dir", base.path, "--allowed-root", copies.path, "--worktrees", place.worktrees.path, "--user-home", home.path, ""].joined(separator: "\n"))
    #expect(try CodeHelper.arguments(base: base, roots: [copies], harness: nil) == ["--base-dir", base.path, "--allowed-root", copies.path])
}

@Test func aLongLineReachesAHelperThatReadsSlowly() async throws {
    let process = try HelperProcess(executable: URL(fileURLWithPath: "/bin/sh"), arguments: ["-c", "sleep 0.3; head -n 1 | wc -c"],
                                    environment: ["PATH": "/usr/bin:/bin"], directory: FileManager.default.temporaryDirectory)
    try process.send(Data(repeating: 97, count: 900_000))
    var lines = process.lines.makeAsyncIterator()
    let count = try #require(try await lines.next())
    #expect(String(decoding: count, as: UTF8.self).trimmingCharacters(in: .whitespaces) == "900001")
    #expect(await process.terminate())
}
