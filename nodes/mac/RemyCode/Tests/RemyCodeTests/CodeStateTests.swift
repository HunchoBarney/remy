import Foundation
import Testing
@testable import RemyCode

private func task() -> CodeThread {
    .init(id: "a", folderId: "f", title: "Cart", branch: "cart", turnId: "first", status: .starting)
}

@Test func crashRevokesConsentAndNeverClaimsSuccess() {
    var thread = task()
    thread.ingest(.thread("remote"))
    thread.ingest(.delta("Review "))
    thread.ingest(.delta("this"))
    #expect(thread.steps.last?.text == "Review this")
    thread.ingest(.approval(.init(id: "1", command: "npm test", changes: nil, cwd: "/copy", reason: nil)))
    #expect(thread.status == .waiting)
    #expect(thread.approval?.detail.contains("npm test") == true)
    thread.ingest(.finished(.crashed))
    #expect(thread.status == .interrupted)
    #expect(thread.approval == nil)
    thread.ingest(.finished(.completed))
    #expect(thread.status == .interrupted)
}

@Test func stopDoesNotBecomeSuccessOrAcceptLateGrants() {
    var thread = task()
    thread.status = .stopping
    thread.ingest(.approval(.init(id: "1", command: "test", changes: nil, cwd: "/copy", reason: nil)))
    #expect(thread.approval == nil)
    thread.ingest(.finished(.stopUnconfirmed))
    #expect(thread.status == .stopping)
    #expect(thread.error != nil)
    thread.ingest(.finished(.completed))
    #expect(thread.status == .interrupted)
}

@Test func anApprovalSaysPlainlyThatItLeavesTheSandbox() {
    var thread = task()
    thread.ingest(.approval(.init(id: "1", command: "npm install", changes: nil, cwd: "/copy", reason: nil)))
    #expect(thread.approval?.detail.hasPrefix("Allow this command once. It will run outside the sandbox, with your files and network access.") == true)
    thread.ingest(.resolved("1"))
    thread.ingest(.approval(.init(id: "2", command: nil, changes: "+++ ../outside", cwd: "/copy", reason: nil)))
    #expect(thread.approval?.detail.hasPrefix("Allow this patch once. It will write outside the sandbox.") == true)
}

@Test func eachMessageKeepsItsOwnWordsWhateverComesBetween() {
    #expect(CodeHelper.event("turn.delta", .object(["id": .string("a"), "text": .string("Hi")])) == .delta("Hi", item: "a"))
    #expect(CodeHelper.event("turn.correction", .object(["id": .string("a"), "text": .string("")])) == .correction(item: "a", text: ""))
    var thread = task()
    thread.ingest(.delta("The value", item: "draft"))
    thread.ingest(.step("Checking"))
    thread.ingest(.delta("The value is 42", item: "answer"))
    thread.ingest(.delta(" is 4", item: "draft"))
    #expect(thread.steps.map(\.text) == ["The value is 4", "Checking", "The value is 42"])
    thread.ingest(.correction(item: "draft", text: "The value was 4"))
    thread.ingest(.correction(item: "unknown", text: "lost"))
    #expect(thread.steps.map(\.text) == ["The value was 4", "Checking", "The value is 42"])
    thread.ingest(.correction(item: "draft", text: ""))
    #expect(thread.steps.map(\.text) == ["Checking", "The value is 42"])
}
