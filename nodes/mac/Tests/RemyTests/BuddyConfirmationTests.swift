import Foundation
import Testing
@testable import Remy

@MainActor
struct BuddyConfirmationTests {
    private func ask(_ id: String, for seconds: TimeInterval = 60, remote: Bool = false) -> JSONValue {
        .object(["type": .string("confirm"), "id": .string(id), "prompt": .string("Continue?"),
                 "expires_at": .number(floor(Date.now.addingTimeInterval(seconds).timeIntervalSince1970 * 1000)), "remote": .bool(remote)])
    }

    @Test func onlyTheCurrentLocalQuestionCanBeAnsweredOrCleared() {
        let buddy = BuddyConfirmation()
        buddy.fromBrain(ask("first"))
        buddy.fromBrain(ask("current"))
        buddy.fromBrain(ask("signed-remote", remote: true))
        buddy.fromBrain(.object(["type": .string("confirm.cleared"), "id": .string("first"), "outcome": .string("yes")]))
        buddy.fromBrain(.object(["type": .string("confirm.cleared"), "id": .string("current"), "outcome": .string("unknown")]))
        #expect(!buddy.beginAnswer(id: "first"))
        #expect(buddy.beginAnswer(id: "current"))
        #expect(!buddy.beginAnswer(id: "current"))
        buddy.answerFailed(id: "first")
        #expect(!buddy.beginAnswer(id: "current"))
        buddy.answerFailed(id: "current")
        #expect(buddy.beginAnswer(id: "current"))
        buddy.fromBrain(.object(["type": .string("confirm.cleared"), "id": .string("current"), "outcome": .string("yes")]))
        #expect(buddy.current == nil)
        buddy.fromBrain(ask("fresh"))
        buddy.clear()
        #expect(buddy.current == nil)
    }

    @Test func expirationWithdrawsTheDisplayedQuestion() async throws {
        let buddy = BuddyConfirmation()
        var updates = 0
        buddy.onChange = { updates += 1 }
        buddy.fromBrain(ask("expired", for: -1))
        #expect(buddy.current == nil)
        buddy.fromBrain(ask("expiring", for: 0.15))
        #expect(buddy.current?.id == "expiring")
        for _ in 0..<50 where updates < 2 {
            try await Task.sleep(for: .milliseconds(20))
        }
        #expect(updates == 2)
        #expect(buddy.current == nil)
        #expect(!buddy.beginAnswer(id: "expiring"))
    }
}
