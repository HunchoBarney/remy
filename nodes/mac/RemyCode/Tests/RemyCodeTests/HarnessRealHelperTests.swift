import Foundation
import Testing
@testable import RemyCode

/// The real helper, real T3 and a stand-in for Codex, as `Tests/real-helper.mjs`
/// prepares them. Without `REMY_REAL_HELPER` there is none to run.
private struct RealHelper: Decodable {
    let root, base, home, copies, repo, executable: String
    let arguments: [String]
    let environment: [String: String]

    static var prepared: String? { ProcessInfo.processInfo.environment["REMY_REAL_HELPER"] }

    func sessions(_ account: UUID) throws -> HarnessSessions {
        let place = HarnessPlace(worktrees: URL(fileURLWithPath: root + "/worktrees"), userHome: URL(fileURLWithPath: home))
        let link = HelperLink {
            CodeHelper(channel: try HelperProcess(
                executable: URL(fileURLWithPath: executable),
                arguments: arguments + CodeHelper.arguments(base: URL(fileURLWithPath: base), roots: [URL(fileURLWithPath: copies)], harness: place),
                environment: environment, directory: URL(fileURLWithPath: root)))
        }
        return try HarnessSessions(directory: URL(fileURLWithPath: root), account: account, link: link,
                                   pick: { URL(fileURLWithPath: repo) }, confirm: { _ in true })
    }
}

private let write = "[replay:tool_call_read_only_on_request] Create .codex-probe-write-action.txt."

@Test(.enabled(if: RealHelper.prepared != nil))
func tasksOnTheRealHelperRunAndComeBackAfterARestart() async throws {
    let real = try JSONDecoder().decode(RealHelper.self, from: Data(try #require(RealHelper.prepared).utf8))
    let account = UUID()
    let sessions = try real.sessions(account)
    let state = try await sessions.run(["type": "chooseFolder"])
    let folder = try #require(state.folders.first)
    #expect(folder.problem == nil && folder.branch == "main" && state.codex == .ready && state.models != nil)
    for text in [write, write] { try await sessions.run(["type": "send", "folderId": folder.id, "text": text]) }
    try await sessions.until(seconds: 60) { $0.threads.count == 2 && $0.threads.allSatisfy { $0.status == .waiting } }
    let waiting = await sessions.snapshot.threads
    #expect(Set(waiting.compactMap(\.path)).count == 2 && waiting.allSatisfy { $0.branch.hasPrefix("remy/") })
    for task in waiting {
        try await sessions.run(["type": "answer", "threadId": task.id, "approvalId": try #require(task.approval?.id), "allow": true], turnId: task.turnId)
    }
    try await sessions.until(seconds: 60) { $0.threads.allSatisfy { $0.status == .completed } }
    #expect(await sessions.close())

    let again = try real.sessions(account)
    try await again.run(["type": "wake"])
    let back = await again.snapshot
    #expect(back.folders.map(\.id) == [folder.id])
    #expect(Set(back.threads.map(\.id)) == Set(waiting.map(\.id)) && back.threads.allSatisfy { $0.status == .completed && $0.workspaceMissing == nil })
    let task = try #require(back.threads.first)
    #expect(!task.title.hasPrefix("Task · "))
    try await again.run(["type": "open", "threadId": task.id])
    let kinds = await again.snapshot.thread(task.id)?.steps.map(\.kind)
    #expect(kinds == [.user, .assistant, .tool, .assistant])
    #expect(await again.snapshot.thread(task.id)?.steps.first?.text == write)

    try await again.run(["type": "changes", "threadId": task.id])
    let file = try #require(await again.snapshot.thread(task.id)?.changes?.files.first?.path)
    try await again.run(["type": "diff", "threadId": task.id, "path": file])
    #expect(await again.snapshot.thread(task.id)?.diffs?[file]?.diff.contains("+") == true)
    try await again.run(["type": "removeWorkspace", "threadId": task.id])
    #expect(await again.snapshot.thread(task.id)?.kept?.reason == .uncommitted)
    try await again.run(["type": "commit", "threadId": task.id, "message": "Add the probe"])
    #expect(await again.snapshot.thread(task.id)?.changes.map { $0.uncommitted == 0 && $0.ahead == 1 && !$0.pushed } == true)
    try await again.run(["type": "push", "threadId": task.id])
    #expect(await again.snapshot.thread(task.id)?.changes?.pushed == true)
    try FileManager.default.removeItem(atPath: try #require(task.path))
    await #expect(throws: CodeRefusal.self) { try await again.run(["type": "changes", "threadId": task.id]) }
    #expect(await again.snapshot.thread(task.id)?.workspaceMissing == true)
    try await again.run(["type": "restoreWorkspace", "threadId": task.id])
    try await again.run(["type": "changes", "threadId": task.id])
    #expect(await again.snapshot.thread(task.id)?.changes?.files.map(\.path) == [file])
    try await again.run(["type": "removeWorkspace", "threadId": task.id])
    #expect(await again.snapshot.thread(task.id)?.workspaceMissing == true && FileManager.default.fileExists(atPath: task.path ?? "") == false)
    #expect(await again.close())
}

@Test(.enabled(if: RealHelper.prepared != nil))
func aKilledRealHelperLeavesOneTaskThatSaysWhatHappened() async throws {
    let real = try JSONDecoder().decode(RealHelper.self, from: Data(try #require(RealHelper.prepared).utf8))
    let sessions = try real.sessions(UUID())
    let folder = try #require(try await sessions.run(["type": "chooseFolder"]).folders.first?.id)
    let known = Set(await sessions.snapshot.threads.map(\.id))
    let id = try #require(try await sessions.run(["type": "send", "folderId": folder, "text": write]).threads.first { !known.contains($0.id) }?.id)
    try await sessions.until(seconds: 60) { $0.thread(id)?.status == .waiting }
    _ = await sessions.current?.ended()
    try await sessions.until(seconds: 60) { $0.thread(id)?.status == .interrupted }
    let after = await sessions.snapshot.threads.filter { !known.contains($0.id) }
    #expect(after.map(\.id) == [id])
    #expect(await sessions.close())
}

@Test(.enabled(if: RealHelper.prepared != nil))
func stopOnTheRealHelperEndsATaskThatWaitsForAnAnswer() async throws {
    let real = try JSONDecoder().decode(RealHelper.self, from: Data(try #require(RealHelper.prepared).utf8))
    let sessions = try real.sessions(UUID())
    let folder = try #require(try await sessions.run(["type": "chooseFolder"]).folders.first?.id)
    let known = Set(await sessions.snapshot.threads.map(\.id))
    let id = try #require(try await sessions.run(["type": "send", "folderId": folder, "text": write]).threads.first { !known.contains($0.id) }?.id)
    try await sessions.until(seconds: 60) { $0.thread(id)?.status == .waiting }
    try await sessions.run(["type": "stop", "threadId": id], turnId: await sessions.snapshot.thread(id)?.turnId)
    #expect(await sessions.snapshot.thread(id)?.status == .interrupted)
    #expect(await sessions.snapshot.working.isEmpty)
    #expect(await sessions.close())
}
