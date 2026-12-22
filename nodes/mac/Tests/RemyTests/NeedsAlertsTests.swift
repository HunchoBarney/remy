import Foundation
import Testing
import UserNotifications
@testable import Remy

@MainActor
struct NeedsAlertsTests {
    private final class Harness {
        var posted: [(id: String, content: UNNotificationContent)] = []
        var cleared: [Set<String>] = []
        var texts: [String] { posted.map { $0.content.title } }
    }

    private func make(_ defaults: UserDefaults = UserDefaults(suiteName: "needs-alerts-\(UUID().uuidString)")!) -> (NeedsAlerts, Harness) {
        let alerts = NeedsAlerts(), harness = Harness()
        alerts.defaults = defaults
        alerts.allowed = { $0() }
        alerts.post = { id, content, added in harness.posted.append((id, content)); added() }
        alerts.clear = { harness.cleared.append($0()) }
        return (alerts, harness)
    }

    private func frame(_ ids: String..., thread: String? = nil) -> [String: Any] {
        ["type": "core.alerts", "open": ids.map { id in
            var entry: [String: Any] = ["id": id, "agent": "juno", "text": "Juno needs your OK (\(id))", "at": 1]
            if let thread { entry["thread"] = thread }
            return entry
        }]
    }

    private func settle() async { for _ in 0..<5 { await Task.yield() } }

    @Test func eachRequestIsToldOnceAlsoAfterARestart() async {
        let defaults = UserDefaults(suiteName: "needs-alerts-\(UUID().uuidString)")!
        let (alerts, harness) = make(defaults)
        #expect(alerts.fromBrain(frame("a")))
        await settle()
        alerts.fromBrain(frame("a", "b"))
        await settle()
        #expect(harness.texts == ["Juno needs your OK (a)", "Juno needs your OK (b)"])

        let (restarted, after) = make(defaults)
        restarted.fromBrain(frame("a", "b"))
        await settle()
        #expect(after.posted.isEmpty)
    }

    @Test func anAnswerAnywhereClearsItsNotificationOnly() {
        let one = NeedsAlerts.content("One", needs: ["a"], thread: nil, quiet: false)
        let several = NeedsAlerts.content("4 things need you", needs: ["a", "b"], thread: nil, quiet: false)
        #expect(!NeedsAlerts.settled(one, open: ["a"]))
        #expect(NeedsAlerts.settled(one, open: ["b"]))
        #expect(!NeedsAlerts.settled(several, open: ["b"]))
        #expect(NeedsAlerts.settled(several, open: []))
        let offer = UNMutableNotificationContent()
        offer.categoryIdentifier = OfferAlerts.category
        #expect(!NeedsAlerts.settled(offer, open: []))
        let (alerts, harness) = make()
        alerts.fromBrain(["type": "core.alerts", "open": [[String: Any]]()])
        #expect(harness.cleared == [[]])
    }

    @Test func answeredWhilePermissionIsAskedIsNotTold() async {
        let (alerts, harness) = make()
        alerts.allowed = { [unowned alerts] wanted in
            alerts.fromBrain(["type": "core.alerts", "open": [[String: Any]]()])
            return wanted()
        }
        alerts.fromBrain(frame("a"))
        await settle()
        #expect(harness.posted.isEmpty)
    }

    @Test func answeredWhileItIsBeingAddedIsClearedAfterwards() async {
        let (alerts, harness) = make()
        alerts.post = { [unowned alerts] _, _, added in
            alerts.fromBrain(["type": "core.alerts", "open": [[String: Any]]()])
            added()
        }
        alerts.fromBrain(frame("a"))
        await settle()
        #expect(harness.cleared == [["a"], [], []])
    }

    @Test func aSlowClearLeavesWhatCameSinceAlone() async {
        let (alerts, _) = make()
        var pending: [@MainActor @Sendable () -> Set<String>] = []
        alerts.clear = { pending.append($0) }
        alerts.fromBrain(frame("a"))
        alerts.fromBrain(frame("a", "b"))
        await settle()
        #expect(pending.map { $0() } == [["a", "b"], ["a", "b"]])
    }

    @Test func manyAtOnceAreOneNotification() async {
        let (alerts, harness) = make()
        alerts.fromBrain(frame("a", "b", "c", "d", thread: "t"))
        await settle()
        #expect(harness.texts == ["4 things need you"])
        #expect(harness.posted.first.flatMap { NeedsAlerts.target(UNNotificationDefaultActionIdentifier, $0.content) } == .all)
    }

    @Test func whatHeIsLookingAtIsNotToldNowOrLater() async {
        let (alerts, harness) = make()
        alerts.onScreen = { $0 == "t" }
        alerts.fromBrain(frame("a", thread: "t"))
        await settle()
        alerts.onScreen = { _ in false }
        alerts.fromBrain(frame("a", thread: "t"))
        await settle()
        #expect(harness.posted.isEmpty)
    }

    @Test func signedOutTellsNothingAndForgetsNothing() async {
        let (alerts, harness) = make()
        alerts.held = { true }
        #expect(alerts.fromBrain(frame("a")))
        await settle()
        #expect(harness.posted.isEmpty)
        alerts.held = { false }
        alerts.fromBrain(frame("a"))
        await settle()
        #expect(harness.texts == ["Juno needs your OK (a)"])
    }

    @Test func pressingItOpensTheConversationAndDismissingOpensNothing() {
        let content = NeedsAlerts.content("One", needs: ["a"], thread: "t", quiet: true)
        #expect(NeedsAlerts.target(UNNotificationDefaultActionIdentifier, content) == .thread("t"))
        #expect(NeedsAlerts.target(NeedsAlerts.openAction, content) == .thread("t"))
        #expect(NeedsAlerts.target(UNNotificationDismissActionIdentifier, content) == nil)
        #expect(OfferAlerts.offer(UNNotificationDefaultActionIdentifier, content) == nil)
        #expect(content.sound == nil)
        #expect(NeedsAlerts.notificationCategory.actions.map(\.title) == ["Open"])
        #expect(HomeWindow.needsRequest(.thread("t"), revision: 3)["thread"] as? String == "t")
        #expect(HomeWindow.needsRequest(.all, revision: 3)["thread"] == nil)
    }

    @Test func otherFramesAreLeftAlone() {
        let (alerts, _) = make()
        #expect(!alerts.fromBrain(["type": "core.changed"]))
        #expect(alerts.fromBrain(["type": "core.alerts", "open": "bogus"]), "a malformed list is still kept from Home")
    }
}
