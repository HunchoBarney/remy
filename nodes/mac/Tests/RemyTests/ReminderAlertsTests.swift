import Foundation
import Testing
import UserNotifications
@testable import Remy

@MainActor
struct ReminderAlertsTests {
    private final class Harness {
        var added: [(id: String, text: String, date: Date?)] = []
        var removed: [String] = []
        var sent: [[String: Any]] = []
        var date = Date(timeIntervalSince1970: 4_000_000_000)
        var waits: [(seconds: TimeInterval, wake: CheckedContinuation<Void, Never>)] = []
        /// The time goes on to when it looks again.
        func wake() {
            guard let last = waits.last else { return }
            date += last.seconds
            let woken = waits
            waits = []
            for one in woken { one.wake.resume() }
        }
        var commands: [[String: Any]] { sent.compactMap { $0["command"] as? [String: Any] } }
        var ids: [String] { added.map(\.id) }
        var at: Int { Int(date.timeIntervalSince1970 * 1000) }
        func clear() { added = []; removed = []; sent = [] }
    }

    private static let hour = 3_600_000
    private func defaults() -> UserDefaults { UserDefaults(suiteName: "reminders-\(UUID().uuidString)")! }

    private func make(_ defaults: UserDefaults, _ harness: Harness = Harness()) -> (ReminderAlerts, Harness) {
        let alerts = ReminderAlerts()
        alerts.defaults = defaults
        alerts.now = { harness.date }
        alerts.allowed = { $0() }
        alerts.add = { id, content, trigger, added in
            harness.added.append((id, content.title, (trigger as? UNCalendarNotificationTrigger)?.dateComponents.date))
            added(true)
        }
        alerts.remove = { harness.removed += $0 }
        alerts.send = { harness.sent.append($0) }
        alerts.wait = { seconds in await withCheckedContinuation { harness.waits.append((seconds, $0)) } }
        return (alerts, harness)
    }

    private func frame(_ reminders: Reminder...) -> [String: Any] {
        ["type": "core.alerts", "open": [[String: Any]](), "reminders": reminders.map { ["id": $0.id, "issue": $0.issue, "text": $0.text, "at": Double($0.at)] as [String: Any] }]
    }

    private func settle() async { for _ in 0..<20 { await Task.yield() } }

    @Test func macOSKeepsWhatIsToComeAndIsToldOnceWhatIsDue() async {
        let saved = defaults()
        let (alerts, harness) = make(saved)
        let mom = Reminder(issue: "TODO-1", text: "Call mom", at: harness.at + Self.hour), rent = Reminder(issue: "TODO-2", text: "Pay rent", at: harness.at)
        #expect(!alerts.fromBrain(frame(rent, mom)), "the requests in it are for someone else")
        await settle()
        #expect(harness.ids == ["remy-reminder-" + rent.id, "remy-reminder-" + mom.id])
        #expect(harness.added.map(\.date) == [nil, mom.date])

        harness.clear()
        harness.date += 3600
        let (restarted, _) = make(saved, harness)
        restarted.fromBrain(frame(rent, mom))
        await settle()
        #expect(harness.added.isEmpty, "macOS rang the second one while Remy was closed")
        #expect(harness.removed.isEmpty)
    }

    @Test func oneThatIsDoneMovedOrRenamedElsewhereFollows() async {
        let (alerts, harness) = make(defaults())
        let mom = Reminder(issue: "TODO-1", text: "Call mom", at: harness.at + Self.hour)
        alerts.fromBrain(frame(mom))
        await settle()
        harness.clear()
        alerts.fromBrain(frame(Reminder(issue: "TODO-1", text: "Call mum", at: mom.at)))
        await settle()
        #expect(harness.added.map(\.text) == ["Call mum"] && harness.ids == ["remy-reminder-" + mom.id])
        let later = Reminder(issue: "TODO-1", text: "Call mum", at: mom.at + Self.hour)
        alerts.fromBrain(frame(later))
        await settle()
        #expect(harness.removed == ["remy-reminder-" + mom.id])
        alerts.fromBrain(frame())
        await settle()
        #expect(harness.removed.last == "remy-reminder-" + later.id)
    }

    @Test func aSnoozeOfflineRingsAgainAndIsSentUntilTheBrainHasIt() async throws {
        let saved = defaults()
        let (alerts, harness) = make(saved)
        let mom = Reminder(issue: "TODO-1", text: "Call mom", at: harness.at)
        alerts.fromBrain(frame(mom))
        await settle()
        harness.clear()
        alerts.send = { _ in }
        alerts.answer(mom, .snooze(minutes: 10))
        let later = Reminder(issue: "TODO-1", text: "Call mom", at: mom.at + 600_000)
        #expect(harness.removed == ["remy-reminder-" + mom.id])
        #expect(harness.ids == ["remy-reminder-" + later.id])

        harness.clear()
        harness.date += 60
        let (restarted, _) = make(saved, harness)
        restarted.fromBrain(frame(mom))
        await settle()
        let command = try #require(harness.commands.first)
        #expect(command["op"] as? String == "issue.remind" && command["at"] as? Int == later.at && command["was"] as? Int == mom.at)
        #expect(harness.ids == ["remy-reminder-" + later.id], "the old time isn't told again")
        let id = try #require(harness.sent.first?["id"] as? String)
        #expect(restarted.fromBrain(["type": "core", "id": id, "revision": 2]))
        await settle()
        harness.clear()
        restarted.fromBrain(frame(later))
        await settle()
        #expect(harness.sent.isEmpty && harness.removed.isEmpty)
    }

    @Test func doneIsTakenOffTheListAtOnceAndAnAnswerThatCameTooLateIsLetGo() async throws {
        let (alerts, harness) = make(defaults())
        let mom = Reminder(issue: "TODO-1", text: "Call mom", at: harness.at)
        alerts.fromBrain(frame(mom))
        await settle()
        harness.clear()
        alerts.answer(mom, .done)
        let command = try #require(harness.commands.first)
        #expect(command["op"] as? String == "issue.update" && (command["set"] as? [String: String]) == ["state": "done"])
        alerts.fromBrain(frame(mom))
        await settle()
        #expect(harness.added.isEmpty)
        #expect(harness.sent.count == 2 && harness.sent[0]["key"] as? String == harness.sent[1]["key"] as? String, "the same press, so it happens once")
        let id = try #require(harness.sent.first?["id"] as? String)
        #expect(alerts.fromBrain(["type": "error", "id": id, "error": "device_key_required", "code": "refused"]))
        await settle()
        #expect(harness.added.isEmpty, "he answered it, though the brain couldn't take that yet")
        alerts.fromBrain(frame(mom))
        #expect(harness.sent.count == 3)
        #expect(alerts.fromBrain(["type": "error", "id": id, "error": "It's gone.", "code": "not_found"]))
        alerts.fromBrain(frame())
        await settle()
        #expect(harness.sent.count == 3)
    }

    @Test func doneAfterSleepKeepsItsTimeEvenIfTheReplyIsLostAndTheReminderMoves() async throws {
        let saved = defaults()
        let (alerts, harness) = make(saved)
        let task = Reminder(issue: "TODO-1", text: "Water the fern 🌿", at: harness.at + Self.hour)
        alerts.fromBrain(frame(task))
        await settle()
        #expect(harness.added.map(\.text) == [task.text])
        #expect(harness.added.first?.date == task.date)

        harness.clear()
        harness.date += 3700
        let (awake, _) = make(saved, harness)
        let (delivered, press) = try #require(ReminderAlerts.press(ReminderAlerts.doneAction, ReminderAlerts.content(task)))
        awake.send = { _ in }
        awake.answer(delivered, press)
        awake.answer(delivered, .snooze(minutes: 10))
        awake.send = { harness.sent.append($0) }
        awake.fromBrain(frame(task))
        await settle()
        #expect(harness.added.isEmpty)
        #expect(harness.sent.count == 1)
        let command = try #require(harness.commands.first)
        #expect(command["was"] as? Int == task.at)
        let id = try #require(harness.sent.first?["id"] as? String)
        let key = try #require(harness.sent.first?["key"] as? String)

        harness.clear()
        let (restarted, _) = make(saved, harness)
        let next = Reminder(issue: task.issue, text: "Water both ferns", at: harness.at + Self.hour)
        restarted.fromBrain(frame(next))
        await settle()
        #expect(harness.sent.count == 1)
        #expect(harness.sent.first?["key"] as? String == key)
        #expect(harness.commands.first?["was"] as? Int == task.at)
        #expect(harness.ids == ["remy-reminder-" + next.id])
        #expect(harness.added.first?.text == next.text)

        harness.clear()
        harness.date += 3700
        #expect(restarted.fromBrain(["type": "core", "id": id, "revision": 4]))
        await settle()
        restarted.fromBrain(frame(next))
        await settle()
        #expect(harness.added.isEmpty && harness.removed.isEmpty && harness.sent.isEmpty)
    }

    @Test func aLateSnoozeCannotBringBackAReplacedReminder() async {
        let (alerts, harness) = make(defaults())
        let task = Reminder(issue: "TODO-1", text: "Water the fern", at: harness.at)
        alerts.fromBrain(frame(task))
        await settle()
        harness.clear()
        let next = Reminder(issue: task.issue, text: task.text, at: task.at + Self.hour)
        alerts.fromBrain(frame(next))
        alerts.answer(task, .snooze(minutes: 10))
        await settle()
        #expect(harness.sent.isEmpty)
        #expect(harness.ids == ["remy-reminder-" + next.id])
    }

    @Test func doneWaitsForTheSnoozeThatMadeItsTimeAcrossARestart() async throws {
        let saved = defaults()
        let (alerts, harness) = make(saved)
        let task = Reminder(issue: "TODO-1", text: "Water the fern", at: harness.at)
        let other = Reminder(issue: "TODO-2", text: "Feed the fish", at: harness.at)
        alerts.fromBrain(frame(task, other))
        await settle()
        alerts.answer(task, .snooze(minutes: 10))
        let first = try #require(harness.sent.first?["id"] as? String)
        #expect(alerts.fromBrain(["type": "error", "id": first, "code": "limit"]))
        harness.clear()
        harness.date += 600
        let later = Reminder(issue: task.issue, text: task.text, at: harness.at)
        alerts.answer(later, .done)
        alerts.answer(other, .done)
        #expect(harness.sent.first?["id"] as? String == first)
        #expect(harness.commands.compactMap { $0["was"] as? Int } == [task.at, other.at])
        #expect(harness.commands.last?["issue"] as? String == other.issue)
        let unrelated = try #require(harness.sent.last?["id"] as? String)
        #expect(alerts.fromBrain(["type": "core", "id": unrelated]))
        await settle()

        harness.clear()
        let (restarted, _) = make(saved, harness)
        restarted.fromBrain(frame(task))
        #expect(harness.sent.count == 1 && harness.sent.first?["id"] as? String == first)
        #expect(restarted.fromBrain(["type": "core", "id": first]))
        #expect(harness.commands.compactMap { $0["was"] as? Int } == [task.at, later.at])
        #expect(harness.commands.last?["op"] as? String == "issue.update")
        let done = try #require(harness.sent.last?["id"] as? String)
        #expect(restarted.fromBrain(["type": "core", "id": first]))
        #expect(harness.sent.count == 2)
        restarted.fromBrain(frame(later))
        #expect(harness.sent.count == 3 && harness.sent.last?["id"] as? String == done)
        #expect(restarted.fromBrain(["type": "core", "id": done]))
        restarted.fromBrain(frame())
        await settle()
        #expect(harness.added.isEmpty && harness.sent.count == 3)
    }

    @Test func aRejectedSnoozeCannotCompleteAReplacement() async throws {
        let (alerts, harness) = make(defaults())
        let task = Reminder(issue: "TODO-1", text: "Water the fern", at: harness.at)
        alerts.fromBrain(frame(task))
        await settle()
        alerts.answer(task, .snooze(minutes: 10))
        let first = try #require(harness.sent.first?["id"] as? String)
        harness.date += 600
        alerts.answer(Reminder(issue: task.issue, text: task.text, at: harness.at), .snooze(minutes: 10))
        harness.date += 600
        alerts.answer(Reminder(issue: task.issue, text: task.text, at: harness.at), .done)
        #expect(harness.sent.allSatisfy { $0["id"] as? String == first })
        harness.clear()
        #expect(alerts.fromBrain(["type": "error", "id": first, "code": "conflict"]))
        let next = Reminder(issue: task.issue, text: task.text, at: harness.at + Self.hour)
        alerts.fromBrain(frame(next))
        await settle()
        #expect(harness.sent.isEmpty && harness.ids.last == "remy-reminder-" + next.id)
    }

    @Test func notAllowedTellsNothingUntilHeAllowsIt() async {
        let (alerts, harness) = make(defaults())
        let mom = Reminder(issue: "TODO-1", text: "Call mom", at: harness.at)
        alerts.allowed = { _ in false }
        alerts.fromBrain(frame(mom))
        await settle()
        #expect(harness.added.isEmpty)
        alerts.allowed = { $0() }
        alerts.fromBrain(frame(mom))
        await settle()
        #expect(harness.ids == ["remy-reminder-" + mom.id])
    }

    @Test func aSnoozeOfOneThatIsDoneByNowIsLetGo() async throws {
        let (alerts, harness) = make(defaults())
        let mom = Reminder(issue: "TODO-1", text: "Call mom", at: harness.at)
        alerts.fromBrain(frame(mom))
        await settle()
        alerts.answer(mom, .snooze(minutes: 10))
        alerts.fromBrain(frame())
        await settle()
        let id = try #require(harness.sent.first?["id"] as? String)
        #expect(alerts.fromBrain(["type": "error", "id": id, "error": "TODO-1 is already done.", "code": "refused"]))
        harness.clear()
        alerts.fromBrain(frame())
        #expect(harness.sent.isEmpty)
    }

    @Test func itLooksAgainWhenOneIsDueSoALateYesStillRingsAndTheNextTakesItsPlace() async {
        let (alerts, harness) = make(defaults())
        let mom = Reminder(issue: "TODO-1", text: "Call mom", at: harness.at + 300_000)
        alerts.allowed = { _ in false }
        alerts.fromBrain(frame(mom))
        await settle()
        #expect(harness.added.isEmpty && harness.waits.last?.seconds == 300)
        alerts.allowed = { $0() }
        harness.wake()
        await settle()
        #expect(harness.ids == ["remy-reminder-" + mom.id] && harness.added.first?.date == nil)

        let (many, full) = make(defaults())
        let all = (1...ReminderAlerts.most + 1).map { Reminder(issue: "TODO-\($0)", text: "One", at: full.at + $0 * 60_000) }
        many.fromBrain(["type": "core.alerts", "open": [[String: Any]](), "reminders": all.map { ["id": $0.id, "issue": $0.issue, "text": $0.text, "at": $0.at] as [String: Any] }])
        await settle()
        #expect(full.added.count == ReminderAlerts.most)
        full.wake()
        await settle()
        #expect(full.ids.last == "remy-reminder-" + all[ReminderAlerts.most].id)
        #expect(full.ids.filter { $0 == "remy-reminder-" + all[0].id }.count == 1)
    }

    @Test func theSameOccurrenceInAnotherAccountStillRings() async {
        let saved = defaults()
        let (alerts, harness) = make(saved)
        let first = Reminder(issue: "TODO-1", text: "Water the fern", at: harness.at)
        let second = Reminder(issue: first.issue, text: "Feed the fish", at: first.at)
        alerts.identify("one")
        alerts.fromBrain(frame(first))
        await settle()
        alerts.forget()
        harness.clear()

        let (restarted, _) = make(saved, harness)
        restarted.fromBrain(frame(second))
        await settle()
        #expect(harness.added.isEmpty)
        restarted.identify("two")
        await settle()
        #expect(harness.added.map(\.text) == [second.text])
        restarted.forget()
        harness.clear()
        restarted.identify("one")
        restarted.fromBrain(frame(first))
        await settle()
        #expect(harness.added.isEmpty && harness.sent.isEmpty)
        #expect(saved.stringArray(forKey: ReminderAlerts.toldKey)?.count == 2)
    }

    @Test func oneThatWasToldIsNotToldAgainWhenDoneIsTakenBackOrHeSignsInAgain() async {
        let (alerts, harness) = make(defaults())
        alerts.identify("same")
        let mom = Reminder(issue: "TODO-1", text: "Call mom", at: harness.at)
        alerts.fromBrain(frame(mom))
        await settle()
        alerts.fromBrain(frame())
        await settle()
        harness.clear()
        alerts.fromBrain(frame(mom))
        await settle()
        #expect(harness.added.isEmpty)
        alerts.forget()
        alerts.identify("same")
        alerts.fromBrain(frame(mom))
        await settle()
        #expect(harness.added.isEmpty)
    }

    @Test func signingOutTakesBackEverything() async {
        let (alerts, harness) = make(defaults())
        let mom = Reminder(issue: "TODO-1", text: "Call mom", at: harness.at), rent = Reminder(issue: "TODO-2", text: "Pay rent", at: harness.at + Self.hour)
        alerts.fromBrain(frame(mom, rent))
        await settle()
        alerts.answer(mom, .done)
        harness.clear()
        alerts.forget()
        #expect(harness.removed == ["remy-reminder-" + rent.id])
        alerts.held = { true }
        alerts.fromBrain(frame(rent))
        alerts.answer(rent, .done)
        await settle()
        #expect(harness.added.isEmpty && harness.sent.isEmpty)
        alerts.held = { false }
        alerts.fromBrain(frame())
        #expect(harness.sent.isEmpty)
    }

    @Test func itRingsAtThatMomentInAnyTimeZone() {
        let now = Date(), date = Date(timeIntervalSince1970: (now.timeIntervalSince1970 + 7200).rounded(.down))
        let trigger = ReminderAlerts.trigger(date, now: now) as? UNCalendarNotificationTrigger
        #expect(trigger?.nextTriggerDate() == date)
        #expect(trigger?.dateComponents.timeZone == .gmt)
        #expect(ReminderAlerts.trigger(now, now: now) == nil)
    }

    @Test func whatHePressesSaysWhichReminder() throws {
        let mom = Reminder(issue: "TODO-1", text: "Call mom", at: 5)
        let content = ReminderAlerts.content(mom)
        let done = try #require(ReminderAlerts.press(ReminderAlerts.doneAction, content))
        #expect(done.0 == mom && done.1 == .done)
        #expect(ReminderAlerts.press("snooze.60", content)?.1 == .snooze(minutes: 60))
        #expect(ReminderAlerts.press(UNNotificationDefaultActionIdentifier, content)?.1 == .open)
        #expect(ReminderAlerts.press(UNNotificationDismissActionIdentifier, content) == nil)
        #expect(NeedsAlerts.target(UNNotificationDefaultActionIdentifier, content) == nil)
        #expect(ReminderAlerts.press(ReminderAlerts.doneAction, NeedsAlerts.content("One", needs: ["a"], thread: nil, quiet: false)) == nil)
        #expect(ReminderAlerts.notificationCategory.actions.map(\.title) == ["Done", "Snooze 10 Minutes", "Snooze 1 Hour"])
    }
}
