import EventKit
import Foundation

/// The person's Reminders through EventKit: the open ones, adding one (the
/// node's saveReminder) and marking one done. Reminders reach the brain
/// under short ids ("r2") that hold while Remy runs.
@MainActor
enum RemindersTool {
    static let names: Set<String> = ["reminders", "add_reminder", "complete_reminder"]
    private static var refs: [String: String] = [:]
    private static var nextRef = 1

    private struct Item: Sendable { let id: String; let title: String; let due: Date?; let list: String }

    static func run(_ tool: String, _ args: [String: JSONValue], _ integrations: AppIntegrations,
                    loadStore: () async -> EKEventStore? = { await AppIntegrations.store(for: .reminder) }) async -> NodeResult {
        let store = await loadStore()
        guard !Task.isCancelled else { return .failed("This request was stopped.") }
        guard let store else { return .failed("Remy isn't allowed to use Reminders.") }
        let lists = store.calendars(for: .reminder)
        let named = args["list"]?.string?.trimmingCharacters(in: .whitespaces).nilIfEmpty
        let list = named.flatMap { name in lists.first { $0.title.compare(name, options: [.caseInsensitive, .diacriticInsensitive]) == .orderedSame } }
        if let named, list == nil {
            return .failed("There's no Reminders list called “\(named)”. Lists: \(lists.map(\.title).joined(separator: "; ")).")
        }
        switch tool {
        case "reminders": return await open(in: store, list: list)
        case "add_reminder":
            let title = args["title"]?.string?.trimmingCharacters(in: .whitespaces) ?? ""
            guard !title.isEmpty else { return .failed("A reminder needs a title.") }
            var due: Date?
            if let text = args["due"]?.string {
                guard let date = ISO8601DateFormatter().date(from: text) else { return .failed("The due time must be ISO 8601.") }
                due = date
            }
            switch await integrations.addReminder(title, due, list?.title) {
            case .saved:
                let whenText = due.map { ", due \(CalendarTool.when($0, allDay: false))" } ?? ""
                return NodeResult(text: "Added “\(title)” to \(list?.title ?? store.defaultCalendarForNewReminders()?.title ?? "Reminders")\(whenText).")
            case .denied: return .failed("Remy isn't allowed to use Reminders.")
            case .failed, .exists: return .failed("Reminders didn't save it.")
            }
        default:
            let ref = args["id"]?.string ?? ""
            guard let id = refs[ref], let reminder = store.calendarItem(withIdentifier: id) as? EKReminder else {
                return .failed("I can't find reminder \(ref); read the reminders again.")
            }
            guard !Task.isCancelled else { return .failed("This request was stopped.") }
            reminder.isCompleted = true
            do { try store.save(reminder, commit: true) } catch { return .failed("Reminders didn't save it: \(error.localizedDescription)") }
            guard (store.calendarItem(withIdentifier: id) as? EKReminder)?.isCompleted == true else { return .failed("Reminders didn't mark it done.") }
            return NodeResult(text: "Marked “\(reminder.title ?? "the reminder")” done.")
        }
    }

    private static func open(in store: EKEventStore, list: EKCalendar?) async -> NodeResult {
        let predicate = store.predicateForIncompleteReminders(withDueDateStarting: nil, ending: nil, calendars: list.map { [$0] })
        let items = await withCheckedContinuation { (done: CheckedContinuation<[Item], Never>) in
            store.fetchReminders(matching: predicate) { found in
                done.resume(returning: (found ?? []).map {
                    Item(id: $0.calendarItemIdentifier, title: $0.title ?? "Untitled",
                         due: $0.dueDateComponents.flatMap { Calendar.current.date(from: $0) }, list: $0.calendar.title)
                })
            }
        }
        guard !items.isEmpty else { return NodeResult(text: "No open reminders\(list.map { " in \($0.title)" } ?? "").") }
        let sorted = items.sorted { ($0.due ?? .distantFuture, $0.title) < ($1.due ?? .distantFuture, $1.title) }
        let lines = sorted.prefix(40).map { item -> String in
            let ref = refs.first { $0.value == item.id }?.key ?? {
                let ref = "r\(nextRef)"
                nextRef += 1
                refs[ref] = item.id
                return ref
            }()
            return "\(ref): \(item.title)\(item.due.map { ", due \(CalendarTool.when($0, allDay: false))" } ?? "") (\(item.list))"
        }
        let more = items.count > 40 ? " And \(items.count - 40) more." : ""
        return NodeResult(text: "Open reminders: " + lines.joined(separator: "; ") + "." + more)
    }
}

private extension String {
    var nilIfEmpty: String? { isEmpty ? nil : self }
}
