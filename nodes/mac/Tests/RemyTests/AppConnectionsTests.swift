import Foundation
import Testing
@testable import Remy

@MainActor
struct AppConnectionsTests {
    /// A brain that records what it was sent and answers on demand.
    private final class Brain {
        var sent: [[String: Any]] = []
        var opened: [URL] = []
        var reachable = true

        func id(_ slug: String) -> String {
            sent.last { $0["slug"] as? String == slug }?["id"] as! String
        }
    }

    private func make(patience: Duration = .seconds(60), grace: Duration = .seconds(60)) -> (AppConnections, Brain) {
        let apps = AppConnections(patience: patience, grace: grace)
        let brain = Brain()
        apps.send = { message, failed in
            brain.sent.append(message)
            if !brain.reachable { failed() }
        }
        apps.open = { brain.opened.append($0) }
        return (apps, brain)
    }

    @Test func aSignInOpensTheBrowserAndLandsAsConnected() {
        let (apps, brain) = make()
        apps.connect("gmail")
        #expect(apps.state("gmail") == .opening)
        #expect(brain.sent.last?["type"] as? String == "apps.connect")
        let owned = apps.fromBrain(["type": "apps.connect", "id": brain.id("gmail"), "url": "https://connect.composio.dev/x"])
        #expect(owned)
        #expect(apps.state("gmail") == .signingIn)
        #expect(brain.opened == [URL(string: "https://connect.composio.dev/x")!])
        let shared = apps.fromBrain(["type": "apps", "apps": [["slug": "gmail", "name": "Gmail", "status": "connected"]]])
        #expect(!shared)
        #expect(apps.state("gmail") == .connected)
        #expect(apps.anyConnected)
        apps.connect("gmail")
        #expect(brain.sent.count == 1)
    }

    @Test func aRefusalReturnsTheTileWithANote() {
        let (apps, brain) = make()
        apps.connect("todoist")
        apps.fromBrain(["type": "apps.connect", "id": brain.id("todoist"), "error": "no_auth"])
        #expect(apps.state("todoist") == .idle)
        #expect(apps.note == "Todoist can't connect from here yet.")
        #expect(brain.opened.isEmpty)
    }

    @Test func anUnreachableBrainNeverLeavesASpinner() {
        let (apps, brain) = make()
        brain.reachable = false
        apps.connect("slack")
        #expect(apps.state("slack") == .idle)
        #expect(apps.note == "Remy can't reach its home. Try again.")
    }

    @Test func aSignInThatNeverLandsLetsGoAfterComingBack() async throws {
        let (apps, brain) = make(grace: .milliseconds(50))
        apps.connect("notion")
        apps.fromBrain(["type": "apps.connect", "id": brain.id("notion"), "url": "https://connect.composio.dev/n"])
        apps.cameBack()
        try await Task.sleep(for: .milliseconds(300))
        #expect(apps.state("notion") == .idle)
        #expect(apps.note == "Notion didn't finish connecting. Try again any time.")
        apps.fromBrain(["type": "apps", "apps": [["slug": "notion", "status": "connected"]]])
        #expect(apps.state("notion") == .connected)
    }

    @Test func otherRepliesAreLeftForHome() {
        let (apps, _) = make()
        #expect(!apps.fromBrain(["type": "apps.connect", "id": "connect-gmail", "url": "https://x"]))
        #expect(apps.fromBrain(["type": "apps", "id": AppConnections.prefix + "-list", "apps": []]))
    }

    @Test func theAppsStepSitsBetweenPermissionsAndHello() {
        #expect(Onboarding.plan(account: .signedOut, missing: [.microphone], resuming: false) == [.signIn, .permission(.microphone), .apps, .hello])
        #expect(Onboarding.plan(account: .signedIn, missing: [], resuming: true) == [.apps, .hello])
        #expect(Onboarding.plan(account: .signedIn, missing: [], resuming: false).isEmpty)
    }
}
