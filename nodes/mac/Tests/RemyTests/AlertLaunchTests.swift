import AppKit
import Testing
import UserNotifications
@testable import Remy

/// The start that really runs hands the brain's `core.alerts` to the notifications: what each part does with them is tested beside it.
@MainActor
struct AlertLaunchTests {
    private final class Told {
        var needs: [String] = []
        var reminders: [String] = []
        var removed: [String] = []
        var registered = 0
    }

    private func until(_ ready: () -> Bool) async {
        for _ in 0..<200 where !ready() { try? await Task.sleep(for: .milliseconds(10)) }
    }

    @Test func theWindowsStartTellsHimOfRemindersAndOfABotThatNeedsHim() async throws {
        _ = NSApplication.shared
        let defaults = UserDefaults(suiteName: "alert-launch-\(UUID().uuidString)")!
        let app = RemyApp(), told = Told()
        app.registerAlerts = { told.registered += 1 }
        app.offerAlerts.settings.defaults = defaults
        app.offerAlerts.settings.notify = false
        app.offerAlerts.authorizationStatus = { .authorized }
        app.needsAlerts.defaults = defaults
        app.needsAlerts.clear = { _ in }
        app.needsAlerts.post = { _, content, added in
            told.needs.append(content.title)
            added()
        }
        app.reminderAlerts.defaults = defaults
        app.reminderAlerts.add = { _, content, _, added in
            told.reminders.append(content.title)
            added(true)
        }
        app.reminderAlerts.remove = { told.removed += $0 }
        app.wireWindow()
        #expect(told.registered == 1)

        let mom = Reminder(issue: "TODO-1", text: "Call mom", at: 1000)
        let hear = try #require(app.brain.onHome)
        hear(.object([
            "type": .string("core.alerts"),
            "open": .array([.object(["id": .string("req_1"), "text": .string("Morning list needs your OK"), "at": .number(1)])]),
            "reminders": .array([.object(["id": .string(mom.id), "issue": .string(mom.issue), "text": .string(mom.text), "at": .number(1000)])]),
        ]))
        await until { !told.needs.isEmpty && !told.reminders.isEmpty }
        #expect(told.needs == ["Morning list needs your OK"])
        #expect(told.reminders == ["Call mom"])

        #expect(NotificationRouter.shared.onOpenNeeds != nil)
        NotificationRouter.shared.onReminder?(mom, .done)
        #expect(told.removed == ["remy-reminder-" + mom.id])

        #expect(app.home.settings()["notifications_off"] == nil)
        app.offerAlerts.authorizationStatus = { .denied }
        await app.offerAlerts.refreshPermission()
        #expect(app.home.settings()["notifications_off"] as? Bool == true)
    }
}
