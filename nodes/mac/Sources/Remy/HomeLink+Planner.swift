import AppKit
import EventKit
import WebKit

extension HomeLink {
    /// Asks macOS what Remy may use of Calendar and Reminders, and reads them again if that changed.
    func checkEventKit() async {
        guard let before = eventKit.access else {
            // Whatever was asked for before this first answer waits for it and goes on by itself.
            await eventKit.ready()
            watchEventKit()
            return settingsChanged()
        }
        await eventKit.recheck()
        guard eventKit.access != before else { return }
        eventKitRevision += 1
        watchEventKit()
        settingsChanged()
        refreshLocalPlanner()
    }

    func addReminder(_ id: String, epoch: String, key: String?, owner: String?,
                     load: @MainActor () async -> [[String: Any]],
                     add: @MainActor ([[String: Any]]) throws -> HomeEventKit.Made) async {
        let open = await load()
        guard epoch == homeEpoch, let owner, acceptsWork(owner) else {
            window.send(["type": "error", "id": id, "error": "Your Remy account changed, so Remy didn't add it."])
            return
        }
        if let key, let prior = receipt(key) {
            window.send(["type": "ok", "id": id, "made": prior])
            return
        }
        made(id, app: "Reminders", key: key) { try add(open) }
    }

    /// What Home's adds on this Mac made, by activity id, so Undo removes
    /// exactly those and nothing else, for a day.
    static let undoKey = "home.undos"
    static let undoWindow: TimeInterval = 24 * 60 * 60

    /// What each card write on this Mac answered, by the write's key, for a
    /// day, so a retry after a lost reply gets that answer and adds nothing.
    static let receiptKey = "home.cardReceipts"

    func receipt(_ key: String) -> [String: Any]? {
        let kept = (defaults.dictionary(forKey: Self.receiptKey) as? [String: [String: Any]]) ?? [:]
        guard let entry = kept[key], Date().timeIntervalSince1970 - ((entry["at"] as? Double) ?? 0) < Self.undoWindow else { return nil }
        return entry["made"] as? [String: Any]
    }

    private func keepReceipt(_ key: String, _ made: [String: Any]) {
        var kept = (defaults.dictionary(forKey: Self.receiptKey) as? [String: [String: Any]]) ?? [:]
        let now = Date().timeIntervalSince1970
        kept = kept.filter { now - (($0.value["at"] as? Double) ?? 0) < Self.undoWindow }
        kept[key] = ["made": made, "at": now]
        defaults.set(kept, forKey: Self.receiptKey)
    }

    private func keepUndo(_ activity: String, kind: String, item: String, print: String) {
        var kept = (defaults.dictionary(forKey: Self.undoKey) as? [String: [String: Any]]) ?? [:]
        let now = Date().timeIntervalSince1970
        kept = kept.filter { now - (($0.value["at"] as? Double) ?? 0) < Self.undoWindow }
        kept[activity] = ["kind": kind, "item": item, "print": print, "at": now]
        defaults.set(kept, forKey: Self.undoKey)
    }

    /// Home's Undo for things this Mac added: each activity's own event or
    /// reminder is removed once, within the day; anything else is refused.
    @discardableResult
    func undo(_ id: String?, _ activities: [String]) -> [String] {
        var kept = (defaults.dictionary(forKey: Self.undoKey) as? [String: [String: Any]]) ?? [:]
        let now = Date().timeIntervalSince1970
        var undone: [String] = [], failed: [String] = []
        var what: Set<String> = []
        for activity in activities {
            guard let entry = kept[activity], let item = entry["item"] as? String, let kind = entry["kind"] as? String, let print = entry["print"] as? String,
                  now - ((entry["at"] as? Double) ?? 0) < Self.undoWindow, eventKit.fingerprint(kind: kind, item: item) == print else { failed.append(activity); continue }
            do {
                let text = try kind == "event" ? eventKit.delete(event: item) : eventKit.deleteTask(item)
                kept[activity] = nil
                undone.append(activity)
                what.insert(kind)
                let receipt: [String: Any] = ["id": "mac-" + UUID().uuidString, "at": Int(now * 1000), "app": kind == "event" ? "Calendar" : "Reminders",
                                              "text": text, "undoable": false, "undone": true, "verified": true]
                rememberActivity(receipt)
                window.send(activityFrame(receipt))
            } catch {
                failed.append(activity)
            }
        }
        defaults.set(kept, forKey: Self.undoKey)
        if let id { window.send(["type": "undone", "id": id, "undone": undone, "failed": failed]) }
        if what.contains("event") { sendCalendar(id: nil) }
        if what.contains("task") { Task { await sendTasks(id: nil) } }
        return undone
    }

    /// A card's add: answers with what was made so the card can verify it and
    /// undo exactly that, and shows it in Activity unless it was already there.
    func made(_ id: String, app: String, key: String?, _ change: () throws -> HomeEventKit.Made) {
        do {
            let made = try change()
            let activity = "mac-" + UUID().uuidString
            let kind = app == "Calendar" ? "event" : "task"
            let print = made.existing || made.id.isEmpty ? nil : eventKit.fingerprint(kind: kind, item: made.id)
            let undoable = print != nil
            if let print { keepUndo(activity, kind: kind, item: made.id, print: print) }
            let answer: [String: Any] = ["id": made.id, "activity": activity, "existing": made.existing, "verified": made.verified, "undo": undoable]
            if let key { keepReceipt(key, answer) }
            window.send(["type": "ok", "id": id, "made": answer])
            if !made.existing {
                let item: [String: Any] = ["id": activity, "at": Int(Date().timeIntervalSince1970 * 1000), "app": app, "text": made.text,
                                           "undoable": false, "verified": made.verified]
                rememberActivity(item)
                window.send(activityFrame(item))
            }
        } catch {
            window.send(["type": "error", "id": id, "error": (error as? HomeError)?.message ?? "That didn't work."])
        }
        if app == "Calendar" { sendCalendar(id: nil) } else { Task { await sendTasks(id: nil) } }
    }

    func write(_ id: String, app: String, _ change: () throws -> String) {
        do {
            let text = try change()
            ok(id)
            let item: [String: Any] = ["id": "mac-" + UUID().uuidString, "at": now, "app": app, "text": text,
                                       "undoable": false, "verified": true]
            rememberActivity(item)
            window.send(activityFrame(item))
        } catch {
            window.send(["type": "error", "id": id, "error": (error as? HomeError)?.message ?? "\(app) didn't save that: \(error.localizedDescription)"])
        }
        if app == "Calendar" { sendCalendar(id: nil) } else { Task { await sendTasks(id: nil) } }
    }

    func sendCalendar(id: String?) {
        guard let range else { return }
        sendCalendar(id: id, range: range)
    }

    private func sendCalendar(id: String?, range: (from: Int, to: Int)) {
        guard eventKit.access != nil else {
            Task {
                await eventKit.ready()
                sendCalendar(id: id, range: range)
            }
            return
        }
        var message = eventKit.calendar(from: range.from, to: range.to)
        message["type"] = "calendar"
        message["part"] = "mac"
        message["from"] = range.from
        message["to"] = range.to
        if let id { message["id"] = id }
        window.send(message)
    }

    func sendTasks(id: String?) async {
        await eventKit.ready()
        guard var message = await Self.currentPlannerSnapshot(stamp: plannerStamp, load: { await eventKit.tasks() }) else { return }
        message["type"] = "tasks"
        message["part"] = "mac"
        if let id { message["id"] = id }
        window.send(message)
    }

    /// Calendar or Reminders changed, here or synced: Home's Mac half follows.
    func watchEventKit() {
        guard eventKitObserver == nil, eventKit.access != nil else { return }
        eventKitObserver = eventKit.observe { [weak self] in
            self?.refreshLocalPlanner()
        }
    }

    private func refreshLocalPlanner() {
        guard window.webView != nil else { return }
        sendCalendar(id: nil)
        Task { await sendTasks(id: nil) }
        Task { await sendAgenda() }
    }

    struct PlannerStamp: Equatable {
        var revision: Int
        var calendar: Bool
        var reminders: Bool
    }

    private func plannerStamp() -> PlannerStamp {
        PlannerStamp(revision: eventKitRevision, calendar: eventKit.calendarAllowed, reminders: eventKit.remindersAllowed)
    }

    static func currentPlannerSnapshot<Value>(stamp: () -> PlannerStamp, load: () async -> Value) async -> Value? {
        let before = stamp()
        let result = await load()
        return before == stamp() ? result : nil
    }

    func sendAgenda() async {
        await eventKit.ready()
        guard let items = await Self.currentPlannerSnapshot(stamp: plannerStamp, load: agenda) else { return }
        window.send(["type": "agenda", "items": items])
    }

    // MARK: agenda

    /// Today's and tomorrow's events and the reminders due by then, read only
    /// when Remy already has full access, so opening Home never prompts.
    private func agenda() async -> [[String: Any]] {
        guard eventKit.calendarAllowed || eventKit.remindersAllowed else { return [] }
        let store = EKEventStore()
        let calendar = Calendar.current
        let start = calendar.startOfDay(for: Date())
        guard let end = calendar.date(byAdding: .day, value: 2, to: start) else { return [] }
        var items: [[String: Any]] = []
        if eventKit.calendarAllowed {
            let shown = eventKit.shownCalendars(in: store)
            let events = shown.isEmpty ? [] : store.events(matching: store.predicateForEvents(withStart: start, end: end, calendars: shown))
            for event in events where !event.isAllDay {
                var item: [String: Any] = ["id": eventKit.eventID(event), "kind": "event", "title": event.title ?? "Untitled",
                                           "calendar": HomeEventKit.prefix + event.calendar.calendarIdentifier,
                                           "at": ms(event.startDate), "end": ms(event.endDate)]
                let location = event.location?.trimmingCharacters(in: .whitespaces) ?? ""
                if let link = HomeEventKit.meetingLink(in: [event.url?.absoluteString, location, event.notes]) {
                    item["link"] = link
                    item["place"] = location.isEmpty || location.contains("://") ? meetingName(link) : location
                } else if !location.isEmpty {
                    item["place"] = location
                }
                items.append(item)
            }
        }
        if eventKit.remindersAllowed {
            let predicate = store.predicateForIncompleteReminders(withDueDateStarting: nil, ending: end, calendars: nil)
            let reminders = await withCheckedContinuation { (done: CheckedContinuation<[[String: Any]], Never>) in
                store.fetchReminders(matching: predicate) { found in
                    done.resume(returning: (found ?? []).compactMap { reminder in
                        guard let due = reminder.dueDateComponents.flatMap({ Calendar.current.date(from: $0) }) else { return nil }
                        return ["id": reminder.calendarItemIdentifier, "kind": "reminder", "title": reminder.title ?? "Untitled",
                                "at": Int(due.timeIntervalSince1970 * 1000)]
                    })
                }
            }
            items += reminders
        }
        return items.sorted { ($0["at"] as? Int ?? 0) < ($1["at"] as? Int ?? 0) }
    }

    func complete(reminder: String, id: String) async {
        guard eventKit.remindersAllowed else {
            return window.send(["type": "error", "id": id, "error": "Remy isn't allowed to use Reminders."])
        }
        let store = EKEventStore()
        guard let item = store.calendarItem(withIdentifier: reminder) as? EKReminder else {
            return window.send(["type": "error", "id": id, "error": "That reminder is gone."])
        }
        item.isCompleted = true
        do {
            try store.save(item, commit: true)
            ok(id)
        } catch {
            window.send(["type": "error", "id": id, "error": "Reminders didn't save it."])
        }
        await sendAgenda()
    }

    private func ms(_ date: Date) -> Int { Int(date.timeIntervalSince1970 * 1000) }

    private func meetingName(_ link: String) -> String {
        let host = URL(string: link)?.host?.lowercased() ?? ""
        if host.hasSuffix("zoom.us") { return "Zoom" }
        if host.hasSuffix("meet.google.com") { return "Google Meet" }
        if host.hasSuffix("teams.microsoft.com") { return "Teams" }
        if host.hasSuffix("webex.com") { return "Webex" }
        return "FaceTime"
    }
}
