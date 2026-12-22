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

@Test func finishedAnswerReplacesWhatWasStreamed() {
    #expect(CodeHelper.event("turn.correction", .object(["drop": .number(2), "text": .string("😁42")])) == .correction(drop: 2, text: "😁42"))
    var thread = task()
    thread.ingest(.delta("The value is 😀2"))
    thread.ingest(.step("Checking"))
    thread.ingest(.correction(drop: 2, text: "😁42"))
    #expect(thread.steps.map(\.text) == ["The value is 😁42", "Checking"])
    thread.ingest(.correction(drop: 900, text: ""))
    #expect(thread.steps.first?.text == "")
}
