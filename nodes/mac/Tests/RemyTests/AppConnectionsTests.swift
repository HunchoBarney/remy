import Foundation
import Testing
@testable import Remy

@MainActor
struct AppConnectionsTests {
    /// A brain that records what it was sent.
    private final class Brain {
        var sent: [[String: Any]] = []
        var opened: [URL] = []
        var reachable = true

        func id(_ type: String, slug: String? = nil) -> String {
            sent.last { $0["type"] as? String == type && (slug == nil || $0["slug"] as? String == slug) }?["id"] as! String
        }
    }

    private func make(patience: Duration = .seconds(60), grace: Duration = .seconds(60), loadPatience: Duration = .seconds(60)) -> (AppConnections, Brain) {
        let apps = AppConnections(patience: patience, grace: grace, loadPatience: loadPatience)
        let brain = Brain()
        apps.send = { message, failed in
            brain.sent.append(message)
            if !brain.reachable { failed() }
        }
        apps.open = { brain.opened.append($0) }
        return (apps, brain)
    }

    /// Waits for what the model reaches on its own timer by polling, not a fixed
    /// sleep, so a loaded Mac running every suite in parallel still sees it. It
    /// counts polls, not wall time: a main actor held by another suite must not
    /// use up the wait before the model's own timer gets its turn.
    private func eventually(polls: Int = 500, _ condition: () -> Bool) async throws {
        for _ in 0..<polls where !condition() { try await Task.sleep(for: .milliseconds(20)) }
    }

    private func page(_ apps: AppConnections, _ brain: Brain, _ entries: [[String: Any]], next: String? = nil) {
        var reply: [String: Any] = ["type": "apps.catalog", "id": brain.id("apps.catalog"), "apps": entries, "total": entries.count]
        if let next { reply["next"] = next }
        #expect(apps.fromBrain(reply))
    }

    private let catalog: [[String: Any]] = [
        ["slug": "gmail", "name": "Gmail", "auth": "managed", "status": "connected"],
        ["slug": "notion", "name": "Notion", "auth": "managed"],
        ["slug": "slack", "name": "Slack", "auth": "managed"],
        ["slug": "hackernews", "name": "Hacker News", "auth": "none"],
        ["slug": "salesforce", "name": "Salesforce", "auth": "unavailable"],
        ["slug": "googlecalendar", "name": "Google Calendar", "auth": "managed"],
    ]

    @Test func theTilesAreTheBrainsReadyCatalog() {
        let (apps, brain) = make()
        apps.refresh()
        let asked = brain.sent.last!
        #expect(asked["type"] as? String == "apps.catalog")
        #expect(asked["ready"] as? Bool == true)
        #expect(apps.catalog == .loading)
        page(apps, brain, catalog)
        #expect(apps.catalog == .loaded)
        #expect(apps.featured.map(\.slug) == ["gmail", "googlecalendar", "slack"])
        #expect(apps.rest.map(\.slug) == ["notion", "hackernews"])
        #expect(apps.state("gmail") == .connected)
        #expect(apps.apps.first { $0.slug == "hackernews" }?.ready == true)
    }

    @Test func searchAsksTheBrainAndPagesAppend() async throws {
        let (apps, brain) = make()
        apps.refresh()
        page(apps, brain, catalog, next: "60")
        apps.more()
        #expect(brain.sent.last?["cursor"] as? String == "60")
        page(apps, brain, [["slug": "zoom", "name": "Zoom", "auth": "managed"]])
        #expect(apps.rest.last?.slug == "zoom")
        apps.query = "gmail"
        #expect(apps.catalog == .loading)
        #expect(apps.apps.isEmpty)
        #expect(apps.featured.isEmpty)
        #expect(apps.total == 0)
        try await eventually { brain.sent.last?["query"] as? String == "gmail" }
        #expect(brain.sent.last?["query"] as? String == "gmail")
        #expect(brain.sent.last?["cursor"] == nil)
        page(apps, brain, Array(catalog.prefix(1)))
        #expect(apps.rest.map(\.slug) == ["gmail"])
        #expect(apps.featured.isEmpty)
        #expect(apps.total == 1)

        apps.query = ""
        #expect(apps.apps.isEmpty)
        apps.refresh()
        #expect(brain.sent.last?["query"] == nil)
        page(apps, brain, catalog)
        #expect(apps.featured.map(\.slug) == ["gmail", "googlecalendar", "slack"])
    }

    @Test func staleCatalogRepliesDoNotAffectTheNewQuery() {
        let (apps, brain) = make()
        apps.refresh()
        page(apps, brain, catalog, next: "60")
        apps.more()
        let old = brain.id("apps.catalog")
        let oldPage: [String: Any] = ["type": "apps.catalog", "id": old, "apps": [["slug": "gmail", "auth": "managed"]]]
        let oldError = ["type": "error", "id": old]

        let requestCount = brain.sent.count
        apps.query = "slack"
        apps.more()
        #expect(brain.sent.count == requestCount)
        #expect(apps.fromBrain(oldPage))
        #expect(apps.fromBrain(oldError))
        #expect(apps.catalog == .loading)
        #expect(apps.apps.isEmpty)
        #expect(apps.state("gmail") == .connected)

        apps.refresh()
        #expect(brain.id("apps.catalog") != old)
        #expect(apps.fromBrain(oldPage))
        #expect(apps.fromBrain(oldError))
        #expect(apps.catalog == .loading)
        page(apps, brain, [["slug": "slack", "name": "Slack", "auth": "managed"]])
        #expect(apps.catalog == .loaded)
        #expect(apps.rest.map(\.slug) == ["slack"])
    }

    @Test func aFailedSearchCanRetryTheSameQuery() {
        let (apps, brain) = make()
        apps.refresh()
        page(apps, brain, catalog)
        apps.query = "gmail"
        brain.reachable = false
        apps.refresh()
        #expect(apps.catalog == .failed)
        #expect(apps.apps.isEmpty)

        brain.reachable = true
        apps.refresh()
        #expect(apps.catalog == .loading)
        #expect(brain.sent.last?["query"] as? String == "gmail")
        #expect(apps.fromBrain(["type": "error", "id": brain.id("apps.catalog")]))
        #expect(apps.catalog == .failed)

        apps.refresh()
        #expect(brain.sent.last?["query"] as? String == "gmail")
        page(apps, brain, Array(catalog.prefix(1)))
        #expect(apps.catalog == .loaded)
        #expect(apps.rest.map(\.slug) == ["gmail"])
    }

    @Test func aCatalogThatNeverComesSaysSo() async throws {
        let (apps, _) = make(loadPatience: .milliseconds(50))
        apps.refresh()
        try await eventually { apps.catalog == .failed }
        #expect(apps.catalog == .failed)
    }

    @Test func aSignInOpensTheBrowserAndLandsAsConnected() {
        let (apps, brain) = make()
        apps.connect("notion")
        #expect(apps.state("notion") == .opening)
        #expect(apps.fromBrain(["type": "apps.connect", "id": brain.id("apps.connect", slug: "notion"), "url": "https://connect.composio.dev/x"]))
        #expect(apps.state("notion") == .signingIn)
        #expect(brain.opened == [URL(string: "https://connect.composio.dev/x")!])
        #expect(!apps.fromBrain(["type": "apps", "apps": [["slug": "notion", "name": "Notion", "status": "connected"]]]))
        #expect(apps.state("notion") == .connected)
        #expect(apps.anyConnected)
        apps.connect("notion")
        #expect(brain.sent.count == 1)
    }

    @Test func anAppThatNeedsNoSignInIsNeverConnected() {
        let (apps, brain) = make()
        apps.refresh()
        page(apps, brain, catalog)
        apps.connect("hackernews")
        #expect(brain.sent.count == 1)
    }

    @Test func aRefusalOrAnUnreachableBrainReturnsTheTileWithANote() {
        let (apps, brain) = make()
        apps.connect("todoist")
        apps.fromBrain(["type": "apps.connect", "id": brain.id("apps.connect", slug: "todoist"), "error": "unknown"])
        #expect(apps.state("todoist") == .idle)
        #expect(apps.note == "todoist didn't connect. Try again.")
        brain.reachable = false
        apps.connect("slack")
        #expect(apps.state("slack") == .idle)
        #expect(apps.note == "Remy can't reach its home. Try again.")
    }

    @Test func aSignInThatNeverLandsLetsGoAfterComingBack() async throws {
        let (apps, brain) = make(grace: .milliseconds(50))
        apps.connect("notion")
        apps.fromBrain(["type": "apps.connect", "id": brain.id("apps.connect", slug: "notion"), "url": "https://connect.composio.dev/n"])
        apps.cameBack()
        try await eventually { apps.state("notion") == .idle }
        #expect(apps.state("notion") == .idle)
        #expect(apps.note == "notion didn't finish connecting. Try again any time.")
        apps.fromBrain(["type": "apps", "apps": [["slug": "notion", "status": "connected"]]])
        #expect(apps.state("notion") == .connected)
    }

    @Test func anExpiredAttemptCannotOpenOrFailItsReplacement() async throws {
        let (apps, brain) = make(patience: .milliseconds(100))
        var failures: [() -> Void] = []
        apps.send = { message, failed in
            brain.sent.append(message)
            failures.append(failed)
        }
        apps.connect("gmail")
        let old = brain.id("apps.connect")
        try await eventually { apps.state("gmail") == .idle }
        #expect(apps.state("gmail") == .idle)
        apps.connect("gmail")
        let fresh = brain.id("apps.connect")
        #expect(old != fresh)
        failures[0]()
        apps.fromBrain(["type": "apps.connect", "id": old, "url": "https://example.com/old"])
        #expect(brain.opened.isEmpty)
        #expect(apps.state("gmail") == .opening)
        apps.fromBrain(["type": "apps.connect", "id": fresh, "url": "https://example.com/fresh"])
        #expect(brain.opened == [URL(string: "https://example.com/fresh")!])
    }

    @Test func comingBackBeforeTheSignInOpensFailsNothing() async throws {
        let (apps, brain) = make(grace: .milliseconds(20))
        apps.connect("gmail")
        apps.cameBack()
        try await Task.sleep(for: .milliseconds(200))
        #expect(apps.state("gmail") == .opening)
        #expect(apps.note == nil)
        apps.fromBrain(["type": "apps.connect", "id": brain.id("apps.connect", slug: "gmail"), "url": "https://connect.composio.dev/g"])
        #expect(apps.state("gmail") == .signingIn)
        #expect(apps.note == nil)
    }

    @Test func otherRepliesAreLeftForHome() {
        let (apps, _) = make()
        #expect(!apps.fromBrain(["type": "apps.connect", "id": "connect-gmail", "url": "https://x"]))
        #expect(!apps.fromBrain(["type": "apps.catalog", "id": "catalog-1", "apps": []]))
    }

    @Test func theAppsStepSitsBetweenPermissionsAndHello() {
        #expect(Onboarding.plan(account: .signedOut, missing: [.microphone], resuming: false) == [.signIn, .permission(.microphone), .email, .watch, .apps, .devices, .hello])
        #expect(Onboarding.plan(account: .signedIn, missing: [], resuming: true) == [.email, .watch, .apps, .devices, .hello])
        #expect(Onboarding.plan(account: .signedIn, missing: [], resuming: false).isEmpty)
    }

    @Test func aRelaunchedFirstRunComesBackToItsStep() async {
        #expect(Onboarding.plan(account: .signedIn, missing: [], resuming: true, at: .devices) == [.devices, .hello])
        #expect(Onboarding.plan(account: .signedIn, missing: [.automation], resuming: true, at: .hello) == [.permission(.automation), .hello])
        #expect(Onboarding.plan(account: .signedIn, missing: [.automation], resuming: true, at: .permission(.screenRecording)) == [.permission(.automation), .email, .watch, .apps, .devices, .hello])
        #expect(Onboarding.plan(account: .signedIn, missing: [.location], resuming: false).isEmpty, "Location alone never opens first run")
        #expect(Onboarding.plan(account: .signedIn, missing: [.microphone, .location], resuming: false) == [.permission(.microphone), .permission(.location), .email, .watch, .apps, .devices, .hello])
        let all: [Onboarding.Step] = [.signIn, .apps, .devices, .hello] + Permission.allCases.map(Onboarding.Step.permission)
        #expect(all.map { Onboarding.Step(key: $0.key) } == all)
        let defaults = UserDefaults(suiteName: "remy.onboarding.resume.\(UUID().uuidString)")!
        defaults.set(Onboarding.Step.devices.key, forKey: Onboarding.stepKey)
        let saved = defaults.string(forKey: Onboarding.stepKey).flatMap(Onboarding.Step.init(key:))
        #expect(saved == .devices)
    }
}
