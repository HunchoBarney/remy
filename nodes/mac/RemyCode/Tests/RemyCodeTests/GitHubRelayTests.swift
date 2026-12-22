import Foundation
import Testing
@testable import RemyCode

@MainActor
private final class Brain {
    var sent: [Fields] = []
    /// How long a question waits. Short only where nobody answers, or a busy machine is taken for a slow Brain.
    private let limit: Duration
    private(set) lazy var relay = GitHubRelay(limit: limit) { [unowned self] in sent.append($0) }

    init(limit: Duration = .seconds(30)) { self.limit = limit }

    func say(_ frame: Fields) -> Bool { relay.receive(try! JSONSerialization.data(withJSONObject: frame)) }

    /// The next question of a type, once it is asked.
    func asked(_ type: String) async throws -> Fields {
        for _ in 0..<400 {
            if let i = sent.firstIndex(where: { $0["type"] as? String == type }) { return sent.remove(at: i) }
            try await Task.sleep(for: .milliseconds(5))
        }
        throw CodeError.unconfirmed
    }
}

private let request = GitHubTokenRequest(host: "github.com", repository: "acme/shop", reason: .refused, needs: [.workflows])

@Test @MainActor func gitHubQuestionsWaitForTheirOwnAnswers() async throws {
    let brain = Brain()
    await #expect(throws: GitHubTokenRefusal.self) { _ = try await brain.relay.token(for: request) }
    #expect(brain.sent.isEmpty, "nothing is asked of a Brain that doesn't offer GitHub")
    var updates = brain.relay.updates().makeAsyncIterator()
    brain.relay.connected(features: ["github.app"])
    let status = try await brain.asked("github.status")
    #expect(brain.say(["type": "github", "id": status["id"]!, "state": "needs_install", "login": "sam", "detail": "Choose repositories first."]))
    #expect(await updates.next() == .account(GitHubAccount(state: .signedOut, login: "sam", detail: "Choose repositories first.")))
    #expect(await updates.next() == .reconnected)

    let first = Task { try await brain.relay.token(for: request) }
    let asked = try await brain.asked("github.token")
    #expect(asked["repository"] as? String == "acme/shop" && asked["refused"] as? Bool == true && asked["needs"] as? [String] == ["workflows"])
    let second = Task { try await brain.relay.token(for: GitHubTokenRequest(host: "github.com", repository: "acme/site", reason: .missing, needs: nil)) }
    let other = try await brain.asked("github.token")
    #expect(other["refused"] == nil && other["needs"] == nil)
    #expect(brain.say(["type": "github.token", "id": other["id"]!, "host": "github.com", "repository": "acme/site", "error": "no_access", "detail": "Remy can’t reach acme/site."]))
    #expect(brain.say(["type": "github.token", "id": asked["id"]!, "host": "github.com", "repository": "acme/shop", "token": "fake", "expires_at": "2026-12-21T11:00:00Z", "login": "sam"]))
    #expect(try await first.value.token == "fake")
    await #expect(throws: GitHubTokenRefusal(error: "no_access", detail: "Remy can’t reach acme/site.")) { _ = try await second.value }

    let gone = Task { try await brain.relay.removed("w1") }
    let said = try await brain.asked("github.disconnect")
    #expect(said["removed"] as? Bool == true && said["unconfirmed_id"] as? String == "w1")
    #expect(brain.say(["type": "github", "id": said["id"]!, "state": "signed_out", "detail": "Sign in to GitHub to use your repositories."]))
    #expect(try await gone.value == GitHubAccount(state: .signedOut, detail: "Sign in to GitHub to use your repositories."))
    #expect(brain.say(["type": "github", "state": "signed_out", "detail": "Remove Remy there.", "unconfirmed": true, "unconfirmed_id": "w2"]))
    #expect(await updates.next() == .account(GitHubAccount(state: .signedOut, detail: "Remove Remy there.", unconfirmedId: "w2")))

    #expect(brain.say(["type": "github", "state": "connected", "login": "sam"]))
    #expect(await updates.next() == .account(GitHubAccount(state: .connected, login: "sam")))
    #expect(brain.say(["type": "github.changed", "repository": "acme/shop", "head": "abc", "kind": "checks", "at": "now"]))
    #expect(await updates.next() == .changed(repository: "acme/shop", number: nil, head: "abc"))
    #expect(!brain.say(["type": "reply", "id": "x"]) && !brain.say(["type": "error", "id": "x"]), "everything else is the app's")
}

@Test @MainActor func aBrainThatIsSlowGoneOrRefusesLeavesNoQuestionOpen() async throws {
    let slow = Brain(limit: .milliseconds(100)), brain = Brain()
    slow.relay.connected(features: ["github.app"])
    await #expect(throws: GitHubTokenRefusal(error: "unavailable", detail: "Remy couldn’t reach GitHub. Try again.")) { _ = try await slow.relay.connect() }
    brain.relay.connected(features: ["github.app"])
    _ = try await brain.asked("github.status")
    let cut = Task { try await brain.relay.token(for: request) }
    _ = try await brain.asked("github.token")
    brain.relay.disconnected()
    await #expect(throws: GitHubTokenRefusal.self) { _ = try await cut.value }
    brain.relay.connected(features: ["github.app"])
    let refused = Task { try await brain.relay.token(for: request) }
    let id = try await brain.asked("github.token")["id"]!
    #expect(brain.say(["type": "error", "id": id, "error": "device_key_required"]))
    await #expect(throws: GitHubTokenRefusal(error: "device_key_required", detail: "Sign in to Remy again on this Mac to use GitHub.")) { _ = try await refused.value }
    #expect(brain.say(["type": "github.token", "id": id, "token": "fake"]), "a late answer is still kept from the page")
}

@Test @MainActor func theNextAccountsSessionsHearEveryPieceOfNews() async throws {
    let trial = try HarnessTrial()
    defer { trial.remove() }
    let brain = Brain()
    func made() throws -> HarnessSessions {
        try HarnessSessions(directory: trial.directory, account: UUID(), link: HelperLink { CodeHelper(channel: trial.world.spawn()) },
                            github: brain.relay, pick: { nil })
    }
    let before = try made(), after = try made()
    #expect(brain.relay.news.count == 2)
    for login in ["a", "b", "c", "d"] {
        #expect(brain.say(["type": "github", "state": "connected", "login": login]))
        try await after.until { $0.github.login == login }
    }
    #expect(await before.close())
    let news = brain.relay.news
    for _ in 0..<400 where news.count != 1 { try await Task.sleep(for: .milliseconds(5)) }
    #expect(news.count == 1, "closed sessions stop listening")
    #expect(await after.close())
}

@Test @MainActor func aGeneralErrorFromTheBrainIsShownInItsOwnWords() async throws {
    let brain = Brain()
    brain.relay.connected(features: ["github.app"])
    _ = try await brain.asked("github.status")
    let asking = Task { try await brain.relay.token(for: request) }
    let asked = try await brain.asked("github.token")
    #expect(brain.say(["type": "error", "id": asked["id"]!, "error": "Reconnect this Mac to use GitHub."]))
    await #expect(throws: GitHubTokenRefusal(error: "unavailable", detail: "Reconnect this Mac to use GitHub.")) { _ = try await asking.value }
}
