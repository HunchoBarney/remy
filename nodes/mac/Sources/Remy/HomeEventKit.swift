import AppKit
import CoreLocation
import EventKit

/// The Mac's half of Home's Calendar and Tasks: the person's calendars and
/// Reminders through EventKit, read and changed only when Remy already has
/// full access, so Home never raises a prompt. Everything here carries ids
/// that start with `mac:`; the brain answers the other half (connected apps
/// and Remy's own calendar and list) and Home shows the two together.
@MainActor
final class HomeEventKit {
    static let prefix = "mac:"
    private static let hiddenKey = "home.hiddenCalendars"

    private let defaults: UserDefaults
    private let ask: (@Sendable () -> Access)?
    private var store: EKEventStore?

    /// What Remy may use here.
    struct Access: Equatable, Sendable {
        var calendar = false
        var reminders = false

        @Sendable static func asked() -> Access {
            Access(calendar: EKEventStore.authorizationStatus(for: .event) == .fullAccess,
                   reminders: EKEventStore.authorizationStatus(for: .reminder) == .fullAccess)
        }
    }

    /// macOS's last answer; nil until the first. It can take a tenth of a second to give one, which held up the window
    /// when every read asked again, so it's asked off the main thread and kept until `recheck`.
    private(set) var access: Access?
    private var asked = 0
    private var answered = 0
    private var first: Task<Void, Never>?

    /// `access: false` reads as never allowed, so nothing reaches this Mac's
    /// Calendar or Reminders: the harnesses' Home, on stand-in data only.
    init(defaults: UserDefaults = .standard, access: Bool = true, ask: @escaping @Sendable () -> Access = Access.asked) {
        self.defaults = defaults
        self.ask = access ? ask : nil
        if !access { self.access = Access() }
    }

    /// Waits for macOS's first answer.
    func ready() async {
        guard access == nil else { return }
        let first = first ?? Task { await recheck() }
        self.first = first
        await first.value
    }

    /// Asks macOS again. An answer to an earlier question never replaces a later one.
    func recheck() async {
        guard let ask else { return }
        asked += 1
        let turn = asked
        let answer = await Task.detached(priority: .userInitiated) { ask() }.value
        guard turn > answered else { return }
        answered = turn
        access = answer
    }

    /// A change he makes before the first answer is in asks for it there and then.
    private var allowed: Access {
        if let access { return access }
        let answer = ask?() ?? Access()
        access = answer
        return answer
    }

    static func isMac(_ id: String?) -> Bool { id?.hasPrefix(prefix) == true }

    var calendarAllowed: Bool { allowed.calendar }
    var remindersAllowed: Bool { allowed.reminders }

    /// The store, made only once access is already granted: making it never
    /// prompts, but asking through it would.
    private func allowedStore() -> EKEventStore? {
        guard calendarAllowed || remindersAllowed else { return nil }
        if let store { return store }
        let made = EKEventStore()
        store = made
        return made
    }

    /// Fires when anything in Calendar or Reminders changes, on this Mac or synced.
    func observe(_ changed: @escaping @MainActor () -> Void) -> NSObjectProtocol? {
        guard let store = allowedStore() else { return nil }
        return NotificationCenter.default.addObserver(forName: .EKEventStoreChanged, object: store, queue: .main) { _ in
            MainActor.assumeIsolated { changed() }
        }
    }

    // MARK: calendar

    func calendar(from: Int, to: Int) -> [String: Any] {
        guard calendarAllowed, let store = allowedStore() else { return ["calendars": [Any](), "events": [Any]()] }
        let hidden = Set(defaults.stringArray(forKey: Self.hiddenKey) ?? [])
        let calendars = store.calendars(for: .event)
        let defaultCalendar = store.defaultCalendarForNewEvents?.calendarIdentifier
        let sources = calendars.map { calendar -> [String: Any] in
            let id = Self.prefix + calendar.calendarIdentifier
            var source: [String: Any] = ["id": id, "name": calendar.title, "source": "mac", "account": calendar.source.title,
                                         "color": hex(calendar.cgColor), "writable": calendar.allowsContentModifications, "shown": !hidden.contains(id)]
            if calendar.calendarIdentifier == defaultCalendar { source["default"] = true }
            return source
        }
        let start = Date(timeIntervalSince1970: Double(from) / 1000)
        let end = Date(timeIntervalSince1970: Double(to) / 1000)
        var events: [[String: Any]] = []
        if end > start {
            for event in store.events(matching: store.predicateForEvents(withStart: start, end: end, calendars: calendars)) {
                var item: [String: Any] = ["id": eventID(event), "calendar": Self.prefix + event.calendar.calendarIdentifier,
                                           "title": event.title ?? "Untitled", "start": ms(event.startDate), "end": ms(event.endDate)]
                if event.isAllDay { item["all_day"] = true }
                let location = event.location?.trimmingCharacters(in: .whitespaces) ?? ""
                if let link = Self.meetingLink(in: [event.url?.absoluteString, location, event.notes]) { item["link"] = link }
                if !location.isEmpty, !location.contains("://") {
                    item["place"] = location
                    if let pin = Self.pin(of: event.structuredLocation, in: location) { item["pin"] = pin }
                }
                if let notes = event.notes?.nilIfEmpty { item["notes"] = notes }
                item.merge(Self.shared(event)) { $1 }
                events.append(item)
            }
        }
        return ["calendars": sources, "events": events]
    }

    /// Who is on an event, and whether it repeats, for Home to ask before deleting it. The list is there even
    /// when it's empty: Home asks about any event without one, as older Macs sent them.
    static func shared(_ event: EKEvent) -> [String: Any] {
        var said: [String: Any] = ["guest_list": guests(of: event)]
        if event.hasRecurrenceRules { said["repeats"] = true }
        return said
    }

    private static func guests(of event: EKEvent) -> [[String: Any]] {
        let organizer = event.organizer
        var people = (event.attendees ?? []).filter { $0.participantType != .room && $0.participantType != .resource }
        if !people.isEmpty, let organizer, !people.contains(where: { $0.url == organizer.url }) { people.insert(organizer, at: 0) }
        return people.map { person in
            var guest: [String: Any] = ["name": person.name ?? person.url.absoluteString.replacingOccurrences(of: "mailto:", with: "")]
            if person.isCurrentUser { guest["you"] = true }
            if person.url == organizer?.url { guest["organizer"] = true }
            return guest
        }
    }

    /// Where Calendar puts the event's place, unless the point was left behind by an older one.
    static func pin(of place: EKStructuredLocation?, in location: String) -> [String: Double]? {
        guard let place, let point = place.geoLocation?.coordinate,
              let title = place.title?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty, location.contains(title),
              CLLocationCoordinate2DIsValid(point), point.latitude != 0 || point.longitude != 0 else { return nil }
        return ["lat": point.latitude, "lon": point.longitude]
    }

    func show(calendar: String, shown: Bool) {
        var hidden = Set(defaults.stringArray(forKey: Self.hiddenKey) ?? [])
        if shown { hidden.remove(calendar) } else { hidden.insert(calendar) }
        defaults.set(hidden.sorted(), forKey: Self.hiddenKey)
    }

    func shownCalendars(in store: EKEventStore) -> [EKCalendar] {
        let hidden = Set(defaults.stringArray(forKey: Self.hiddenKey) ?? [])
        return store.calendars(for: .event).filter { !hidden.contains(Self.prefix + $0.calendarIdentifier) }
    }

    /// What a card's add made: the activity line, the new item's id, whether
    /// an identical one was already there (so nothing was added), and whether
    /// reading it back found it.
    struct Made {
        let text: String
        let id: String
        let existing: Bool
        let verified: Bool
    }

    static func matchesBooking(_ reference: String?, target: String?, calendar: String?, notes: String?) -> Bool {
        guard let reference else { return true }
        guard let calendar, target == prefix + calendar else { return false }
        return cardRef(notes) == reference
    }

    func add(event fields: [String: Any]) throws -> Made {
        guard calendarAllowed, let store = allowedStore() else { throw HomeError("Remy isn't allowed to use Calendar. Allow it in Settings.") }
        if let start = fields["start"] as? Double, let end = fields["end"] as? Double, end >= start {
            let title = ((fields["title"] as? String) ?? "").trimmingCharacters(in: .whitespaces).lowercased()
            let from = Date(timeIntervalSince1970: start / 1000), to = Date(timeIntervalSince1970: end / 1000)
            let window = store.predicateForEvents(withStart: from.addingTimeInterval(-1), end: to.addingTimeInterval(1), calendars: nil)
            let allDay = fields["all_day"] as? Bool == true
            let ref = Self.cardRef(fields["notes"] as? String)
            if let same = store.events(matching: window).first(where: {
                ($0.title ?? "").trimmingCharacters(in: .whitespaces).lowercased() == title
                    && Self.matchesBooking(ref, target: fields["calendar"] as? String, calendar: $0.calendar?.calendarIdentifier, notes: $0.notes)
                    && (allDay ? $0.isAllDay && Calendar.current.isDate($0.startDate, inSameDayAs: from)
                        : $0.startDate == from && $0.endDate == to)
            }) {
                return Made(text: "“\(same.title ?? "The event")” is already in \(same.calendar.title)", id: eventID(same), existing: true, verified: true)
            }
        }
        let text = try save(event: fields, id: nil)
        guard let saved = lastSaved else { return Made(text: text, id: "", existing: false, verified: false) }
        let found = saved.eventIdentifier.flatMap { store.event(withIdentifier: $0) }
        return Made(text: text, id: eventID(saved), existing: false, verified: found != nil)
    }

    private var lastSaved: EKEvent?

    /// Home ends an all-day event on the midnight after its last day, which Calendar would count as one day more.
    static func kept(end: Date, from start: Date, allDay: Bool) -> Date {
        allDay && end > start ? end.addingTimeInterval(-1) : end
    }

    /// Adds or changes an event; returns the activity line for it.
    func save(event fields: [String: Any], id: String?) throws -> String {
        guard calendarAllowed, let store = allowedStore() else { throw HomeError("Remy isn't allowed to use Calendar. Allow it in Settings.") }
        let event: EKEvent
        if let id {
            guard let found = occurrence(id, in: store) else { throw HomeError("That event is gone.") }
            guard found.calendar.allowsContentModifications else { throw HomeError("That calendar can't be changed.") }
            if let organizer = found.organizer, !organizer.isCurrentUser {
                throw HomeError("\(organizer.name ?? "Someone else") organizes it, so only they can change it.")
            }
            event = found
        } else {
            event = EKEvent(eventStore: store)
        }
        if let calendarID = fields["calendar"] as? String, Self.isMac(calendarID) {
            guard let calendar = store.calendar(withIdentifier: String(calendarID.dropFirst(Self.prefix.count))),
                  calendar.allowsContentModifications else { throw HomeError("That calendar can't be changed.") }
            event.calendar = calendar
        }
        guard event.calendar != nil else { throw HomeError("Pick a calendar for it.") }
        guard let start = fields["start"] as? Double, let end = fields["end"] as? Double, end >= start else {
            throw HomeError("The event needs a start before its end.")
        }
        event.title = (fields["title"] as? String)?.trimmingCharacters(in: .whitespaces).nilIfEmpty ?? "New event"
        event.startDate = Date(timeIntervalSince1970: start / 1000)
        let allDay = fields["all_day"] as? Bool ?? false
        event.endDate = Self.kept(end: Date(timeIntervalSince1970: end / 1000), from: event.startDate, allDay: allDay)
        event.isAllDay = allDay
        if let place = fields["place"] as? String { event.location = place.nilIfEmpty }
        if let notes = fields["notes"] as? String { event.notes = notes.nilIfEmpty }
        if let link = fields["link"] as? String {
            if link.isEmpty {
                event.url = nil
            } else {
                guard let url = URL(string: link.contains("://") ? link : "https://" + link),
                      let scheme = url.scheme?.lowercased(), ["https", "http"].contains(scheme),
                      let host = url.host, !host.isEmpty else { throw HomeError("That event link isn't a web address.") }
                event.url = url
            }
        }
        do { try store.save(event, span: .thisEvent, commit: true) } catch { throw HomeError("Calendar didn't save it.") }
        lastSaved = event
        return (id == nil ? "Added “" : "Changed “") + (event.title ?? "the event") + "” in " + event.calendar.title
    }

    func delete(event id: String) throws -> String {
        guard calendarAllowed, let store = allowedStore() else { throw HomeError("Remy isn't allowed to use Calendar. Allow it in Settings.") }
        guard let event = occurrence(id, in: store) else { throw HomeError("That event is gone.") }
        guard event.calendar.allowsContentModifications else { throw HomeError("That calendar can't be changed.") }
        if let organizer = event.organizer, !organizer.isCurrentUser {
            throw HomeError("\(organizer.name ?? "Someone else") organizes it, so only they can remove it.")
        }
        let title = event.title ?? "the event"
        do { try store.remove(event, span: .thisEvent, commit: true) } catch { throw HomeError("Calendar didn't delete it.") }
        return "Deleted “\(title)” from \(event.calendar.title)"
    }

    /// "mac:<event id>@<start ms>": a repeating event shares one identifier, so the start picks the occurrence.
    func eventID(_ event: EKEvent) -> String {
        Self.prefix + (event.eventIdentifier ?? event.calendarItemIdentifier) + "@" + String(ms(event.startDate))
    }

    private func occurrence(_ id: String, in store: EKEventStore) -> EKEvent? {
        let body = id.dropFirst(Self.prefix.count)
        guard let at = body.lastIndex(of: "@"), let startMS = Double(body[body.index(after: at)...]) else { return nil }
        let identifier = String(body[..<at])
        let start = Date(timeIntervalSince1970: startMS / 1000)
        return store.events(matching: store.predicateForEvents(withStart: start.addingTimeInterval(-60), end: start.addingTimeInterval(60), calendars: nil))
            .first { ($0.eventIdentifier ?? $0.calendarItemIdentifier) == identifier && abs($0.startDate.timeIntervalSince(start)) < 1 }
    }

    // MARK: tasks

    func tasks() async -> [String: Any] {
        guard remindersAllowed, let store = allowedStore() else { return ["lists": [Any](), "tasks": [Any]()] }
        let defaultList = store.defaultCalendarForNewReminders()?.calendarIdentifier
        let lists = store.calendars(for: .reminder).map { list -> [String: Any] in
            var item: [String: Any] = ["id": Self.prefix + list.calendarIdentifier, "name": list.title, "source": "mac",
                                       "account": list.source.title, "writable": list.allowsContentModifications]
            if list.calendarIdentifier == defaultList { item["default"] = true }
            return item
        }
        let today = Calendar.current.startOfDay(for: Date())
        let open = store.predicateForIncompleteReminders(withDueDateStarting: nil, ending: nil, calendars: nil)
        let done = store.predicateForCompletedReminders(withCompletionDateStarting: today, ending: nil, calendars: nil)
        let tasks = await fetch(open, in: store) + fetch(done, in: store)
        return ["lists": lists, "tasks": tasks]
    }

    func addTask(_ fields: [String: Any]) throws -> String {
        guard remindersAllowed, let store = allowedStore() else { throw HomeError("Remy isn't allowed to use Reminders. Allow it in Settings.") }
        guard let listID = fields["list"] as? String,
              let list = store.calendar(withIdentifier: String(listID.dropFirst(Self.prefix.count))),
              list.allowsContentModifications else { throw HomeError("That list can't be changed.") }
        let reminder = EKReminder(eventStore: store)
        reminder.calendar = list
        try fill(reminder, fields)
        do { try store.save(reminder, commit: true) } catch { throw HomeError("Reminders didn't save it.") }
        lastReminder = reminder
        return "Added “\(reminder.title ?? "the task")” to \(list.title)"
    }

    /// The mark Home writes in a card item's notes, so two cards' generic
    /// "Flight" or "Pay a bill" at the same time aren't taken for one.
    static func cardRef(_ notes: String?) -> String? {
        guard let notes, let range = notes.range(of: #"Remy ref [0-9a-f]{6}"#, options: .regularExpression) else { return nil }
        return String(notes[range])
    }

    /// The open reminders, for a card's add to find one already there.
    func openReminders() async -> [[String: Any]] {
        guard remindersAllowed, let store = allowedStore() else { return [] }
        return await fetch(store.predicateForIncompleteReminders(withDueDateStarting: nil, ending: nil, calendars: nil), in: store)
    }

    /// Adds a reminder unless an open one with the same title and due minute
    /// is already among `open`; the new one is read back by its id.
    func addTaskMade(_ fields: [String: Any], open: [[String: Any]]) throws -> Made {
        let title = ((fields["title"] as? String) ?? "").trimmingCharacters(in: .whitespaces).lowercased()
        let due = fields["due"] as? Double
        let ref = Self.cardRef(fields["notes"] as? String)
        if let same = open.first(where: { item in
            guard ((item["title"] as? String) ?? "").trimmingCharacters(in: .whitespaces).lowercased() == title else { return false }
            if let ref, !((item["notes"] as? String) ?? "").contains(ref) { return false }
            guard let due else { return item["due"] == nil }
            guard let at = item["due"] as? Int else { return false }
            return abs(Double(at) - due) < 60_000
        }), let id = same["id"] as? String {
            return Made(text: "“\((same["title"] as? String) ?? "The task")” is already in Reminders", id: id, existing: true, verified: true)
        }
        let text = try addTask(fields)
        guard let saved = lastReminder else { return Made(text: text, id: "", existing: false, verified: false) }
        let found = allowedStore()?.calendarItem(withIdentifier: saved.calendarItemIdentifier) as? EKReminder
        return Made(text: text, id: Self.prefix + saved.calendarItemIdentifier, existing: false, verified: found != nil)
    }

    private var lastReminder: EKReminder?

    /// What an item Remy added holds now, so Undo can tell it was changed
    /// since and leave it alone; nil once it's gone.
    func fingerprint(kind: String, item: String) -> String? {
        guard let store = allowedStore() else { return nil }
        if kind == "event" {
            guard let event = occurrence(item, in: store) else { return nil }
            return [event.title ?? "", String(ms(event.startDate)), String(ms(event.endDate)), String(event.isAllDay), event.location ?? "",
                    event.notes ?? "", event.url?.absoluteString ?? "", event.calendar.calendarIdentifier, String(event.availability.rawValue),
                    alarms(event), String(event.attendees?.count ?? 0), rules(event)].joined(separator: "\u{1F}")
        }
        guard let reminder = store.calendarItem(withIdentifier: String(item.dropFirst(Self.prefix.count))) as? EKReminder else { return nil }
        let due = reminder.dueDateComponents.flatMap { Calendar.current.date(from: $0) }.map { String(ms($0)) } ?? ""
        let parts = reminder.dueDateComponents.map { [$0.hour, $0.minute].map { $0.map(String.init) ?? "-" }.joined(separator: ":") } ?? ""
        return [reminder.title ?? "", due, parts, reminder.notes ?? "", String(reminder.isCompleted), reminder.calendar.calendarIdentifier,
                String(reminder.priority), reminder.url?.absoluteString ?? "", alarms(reminder), rules(reminder)].joined(separator: "\u{1F}")
    }

    private func rules(_ item: EKCalendarItem) -> String {
        (item.recurrenceRules ?? []).map(\.description).joined(separator: ";")
    }

    private func alarms(_ item: EKCalendarItem) -> String {
        (item.alarms ?? []).map { alarm in alarm.absoluteDate.map { "@" + String(ms($0)) } ?? String(alarm.relativeOffset) }.joined(separator: ",")
    }

    /// Removes a reminder Remy added, for a card's Undo.
    func deleteTask(_ id: String) throws -> String {
        let reminder = try existing(id)
        let title = reminder.title ?? "the task"
        do { try allowedStore()?.remove(reminder, commit: true) } catch { throw HomeError("Reminders didn't delete it.") }
        return "Deleted “\(title)” from \(reminder.calendar.title)"
    }

    func updateTask(_ fields: [String: Any]) throws -> String {
        let reminder = try existing(fields["id"] as? String)
        try fill(reminder, fields, updating: true)
        try commit(reminder)
        return "Changed “\(reminder.title ?? "the task")”"
    }

    func completeTask(_ id: String, done: Bool) throws -> String {
        let reminder = try existing(id)
        reminder.isCompleted = done
        try commit(reminder)
        return (done ? "Completed “" : "Reopened “") + (reminder.title ?? "the task") + "”"
    }

    private func existing(_ id: String?) throws -> EKReminder {
        guard remindersAllowed, let store = allowedStore() else { throw HomeError("Remy isn't allowed to use Reminders. Allow it in Settings.") }
        guard let id, let reminder = store.calendarItem(withIdentifier: String(id.dropFirst(Self.prefix.count))) as? EKReminder else {
            throw HomeError("That task is gone.")
        }
        guard reminder.calendar.allowsContentModifications else { throw HomeError("That list can't be changed.") }
        return reminder
    }

    private func commit(_ reminder: EKReminder) throws {
        do { try allowedStore()?.save(reminder, commit: true) } catch { throw HomeError("Reminders didn't save it.") }
    }

    private func fill(_ reminder: EKReminder, _ fields: [String: Any], updating: Bool = false) throws {
        if !updating || fields["title"] != nil || fields["due"] == nil {
            guard let title = (fields["title"] as? String)?.trimmingCharacters(in: .whitespaces), !title.isEmpty else {
                throw HomeError("A task needs a title.")
            }
            reminder.title = title
        }
        if fields.keys.contains("notes") { reminder.notes = (fields["notes"] as? String)?.nilIfEmpty }
        if let due = fields["due"] {
            if due is NSNull {
                reminder.dueDateComponents = nil
            } else {
                guard let millis = due as? Double, millis.isFinite else { throw HomeError("That due date isn't a date.") }
                let date = Date(timeIntervalSince1970: millis / 1000)
                let allDay = fields["due_all_day"] as? Bool ?? false
                reminder.dueDateComponents = Calendar.current.dateComponents(allDay ? [.year, .month, .day] : [.year, .month, .day, .hour, .minute], from: date)
                if fields["alert"] as? Bool == true, !allDay, reminder.alarms?.isEmpty ?? true { reminder.addAlarm(EKAlarm(absoluteDate: date)) }
            }
        }
        if let priority = fields["priority"] as? String {
            reminder.priority = priority == "high" ? 1 : priority == "medium" ? 5 : 9
        }
    }

    private func fetch(_ predicate: NSPredicate, in store: EKEventStore) async -> [[String: Any]] {
        await withCheckedContinuation { (done: CheckedContinuation<[[String: Any]], Never>) in
            store.fetchReminders(matching: predicate) { found in
                done.resume(returning: (found ?? []).map { reminder in
                    var item: [String: Any] = ["id": Self.prefix + reminder.calendarItemIdentifier,
                                               "list": Self.prefix + reminder.calendar.calendarIdentifier,
                                               "title": reminder.title ?? "Untitled"]
                    if let parts = reminder.dueDateComponents, let due = Calendar.current.date(from: parts) {
                        item["due"] = Int(due.timeIntervalSince1970 * 1000)
                        if parts.hour == nil { item["due_all_day"] = true }
                    }
                    if reminder.isCompleted { item["done"] = true }
                    if let notes = reminder.notes?.trimmingCharacters(in: .whitespacesAndNewlines), !notes.isEmpty { item["notes"] = notes }
                    switch reminder.priority {
                    case 1...4: item["priority"] = "high"
                    case 5: item["priority"] = "medium"
                    case 6...9: item["priority"] = "low"
                    default: break
                    }
                    return item
                })
            }
        }
    }

    // MARK: helpers

    private func ms(_ date: Date) -> Int { Int(date.timeIntervalSince1970 * 1000) }

    private func hex(_ color: CGColor?) -> String {
        guard let color, let rgb = NSColor(cgColor: color)?.usingColorSpace(.sRGB) else { return "#8E8E93" }
        return String(format: "#%02X%02X%02X", Int(rgb.redComponent * 255), Int(rgb.greenComponent * 255), Int(rgb.blueComponent * 255))
    }

    static func meetingLink(in texts: [String?]) -> String? {
        let detector = try? NSDataDetector(types: NSTextCheckingResult.CheckingType.link.rawValue)
        for text in texts.compactMap({ $0 }) {
            let range = NSRange(text.startIndex..., in: text)
            for match in detector?.matches(in: text, range: range) ?? [] {
                guard let url = match.url, let host = url.host?.lowercased() else { continue }
                if ["zoom.us", "meet.google.com", "teams.microsoft.com", "webex.com", "facetime.apple.com"].contains(where: { host.hasSuffix($0) }) {
                    return url.absoluteString
                }
            }
        }
        return nil
    }
}

struct HomeError: Error {
    let message: String
    init(_ message: String) { self.message = message }
}

private extension String {
    var nilIfEmpty: String? { isEmpty ? nil : self }
}
