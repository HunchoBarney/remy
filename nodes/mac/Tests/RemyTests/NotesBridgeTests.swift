import Foundation
import Testing
@testable import Remy

@MainActor
struct NotesBridgeTests {
    @Test func restoresOnlyTheSameSignedInAccountOffline() throws {
        let suite = "NotesBridgeTests-\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        func link() -> HomeLink {
            let home = HomeLink(brain: BrainLink(tools: NodeTools(consent: LocalConsent())), defaults: defaults)
            home.localSignIn = { "install-a" }
            home.window.forgetStoredPage = {}
            return home
        }
        let home = link()
        #expect(home.notesIdentity() == nil)
        home.savedHome(account: "person-a")
        let original = try #require(home.notesIdentity())
        let next = link()
        #expect(next.notesIdentity()?.account == original.account)
        #expect(next.notesIdentity()?.session != original.session)
        next.held = { true }
        #expect(next.notesIdentity() == nil)
        next.held = { false }
        next.localSignIn = { "install-b" }
        #expect(next.notesIdentity() == nil)
        next.savedHome(account: "person-b")
        #expect(next.notesIdentity()?.account != original.account)
        next.forgetSavedHome()
        #expect(next.notesIdentity() == nil)
    }

    @Test func onlyTheReviewedExcerptCanLeaveThePage() throws {
        let suite = "NotesBridgeTests-\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        var sent: [[String: Any]] = []
        let home = HomeLink(brain: BrainLink(tools: NodeTools(consent: LocalConsent())), forward: { message, _ in sent.append(message) }, defaults: defaults)
        home.localSignIn = { "install-a" }
        home.window.forgetStoredPage = {}
        home.savedHome(account: "person-a")
        let owner = try #require(home.notesIdentity())
        var request: [String: Any] = ["id": "write-a", "type": "memory.remember", "text": "Use blue", "session": owner.session, "body": "private"]
        home.window.onMessage?(request)
        #expect(sent.isEmpty)
        home.fromBrain(.object(["type": .string("features"), "types": .array([.string("memory.remember")])]))
        home.window.onMessage?(request)
        #expect(sent.count == 1)
        #expect(sent.first as? [String: String] == ["id": "write-a", "type": "memory.remember", "text": "Use blue"])
        request["session"] = "expired"
        home.window.onMessage?(request)
        #expect(sent.count == 1)
    }
}
