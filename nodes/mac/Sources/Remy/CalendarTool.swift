import EventKit
import Foundation

/// The person's calendar through EventKit, with the same Calendar access
/// new_event uses: read the events in a window, move one, delete one. Events
/// reach the brain under short ids ("e3") that hold while Remy runs. A move
/// that would notify guests, and every delete, asks the person first.
@MainActor
enum CalendarTool {
    static let names: Set<String> = ["calendar_events", "move_event", "delete_event"]
    private static var refs: [String: (id: String, start: Date)] = [:]
    private static var nextRef = 1

    /// `confirmMove`: every move asks first, not only one that tells guests, and with the exact times it ends up at (ChatTools).
    static func run(_ tool: String, _ args: [String: JSONValue],
                    loadStore: () async -> EKEventStore? = { await AppIntegrations.store(for: .event) },
                    confirmMove: ((String, [String: JSONValue]) -> NodeResult?)? = nil,
                    confirm: (String) -> NodeResult?) async -> NodeResult {
        let store = await loadStore()
        guard !Task.isCancelled else { return .failed("This request was stopped.") }
        guard let store else { return .failed("Remy isn't allowed to use Calendar.") }
        switch tool {
        case "calendar_events": return events(in: store, args)
        case "move_event": return move(in: store, args, confirmMove: confirmMove, confirm: confirm)
        default: return delete(in: store, args, confirm: confirm)
        }
    }

    private static func events(in store: EKEventStore, _ args: [String: JSONValue]) -> NodeResult {
        let iso = ISO8601DateFormatter()
        let from = args["from"]?.string.flatMap(iso.date(from:)) ?? Date()
        let to = args["to"]?.string.flatMap(iso.date(from:))
            ?? (args["from"] == nil ? Calendar.current.startOfDay(for: from).addingTimeInterval(86_400) : from.addingTimeInterval(86_400))
        guard to > from else { return .failed("The end of the window is before its start.") }
        let query = args["query"]?.string?.trimmingCharacters(in: .whitespaces) ?? ""
        let found = store.events(matching: store.predicateForEvents(withStart: from, end: to, calendars: nil))
            .filter { event in
                query.isEmpty || [event.title, event.location, event.notes].contains { $0?.localizedCaseInsensitiveContains(query) == true }
            }
            .sorted { $0.startDate < $1.startDate }
        let window = "\(when(from, allDay: false)) to \(when(to, allDay: false))"
        guard !found.isEmpty else {
            return NodeResult(text: query.isEmpty ? "Nothing on the calendar from \(window)." : "No events matching “\(query)” from \(window).")
        }
        let lines = found.prefix(30).map { event -> String in
            var line = "\(ref(for: event)): \(event.title ?? "Untitled"), \(span(of: event))"
            if let location = event.location, !location.isEmpty { line += ", at \(location)" }
            if let guests = event.attendees?.count, guests > 0 { line += ", with \(guests) guest\(guests == 1 ? "" : "s")" }
            if event.hasRecurrenceRules { line += ", repeats" }
            return line + " (\(event.calendar.title))"
        }
        let more = found.count > 30 ? " And \(found.count - 30) more." : ""
        return NodeResult(text: "From \(window): " + lines.joined(separator: "; ") + "." + more)
    }

    /// new_event: adds one event to the default calendar, unless it's already there.
    static func add(_ args: [String: JSONValue], _ integrations: AppIntegrations) async -> NodeResult {
        let iso = ISO8601DateFormatter()
        guard let title = args["title"]?.string, let start = args["start"]?.string.flatMap(iso.date(from:)),
              let end = args["end"]?.string.flatMap(iso.date(from:)), end > start else {
            return .failed("An event needs a title and a start before its end, in ISO 8601.")
        }
        let allDay = args["all_day"]?.bool ?? false
        let event = AppIntegrations.NewEvent(title: title, start: start, end: end, allDay: allDay, place: args["place"]?.string, notes: args["notes"]?.string)
        switch await integrations.addEvent(event) {
        case .saved: return NodeResult(text: "Added \(title) to the calendar, \(when(start, allDay: allDay)).")
        case .exists: return NodeResult(text: "\(title) is already on the calendar, \(when(start, allDay: allDay)).")
        case .denied: return .failed("Remy isn't allowed to use Calendar.")
        case .failed: return .failed("Calendar didn't save the event.")
        }
    }

    /// What a move asks first: nil when it tells nobody and needn't ask.
    static func moveQuestion(_ title: String, to when: String, guests: Int, alwaysAsk: Bool) -> String? {
        guard guests > 0 || alwaysAsk else { return nil }
        return "Move “\(title)” to \(when)?" + (guests > 0 ? " Its \(guests) guest\(guests == 1 ? "" : "s") will get an update." : "")
    }

    /// Where a move puts an event that now lasts `lasting`: without an end of its own, it keeps that length.
    static func moveTimes(_ args: [String: JSONValue], lasting: TimeInterval) -> (start: Date, end: Date)? {
        let iso = ISO8601DateFormatter()
        guard let start = args["start"]?.string.flatMap(iso.date(from:)) else { return nil }
        return (start, args["end"]?.string.flatMap(iso.date(from:)) ?? start.addingTimeInterval(lasting))
    }

    /// What a move asks first, naming where the event starts and ends, and the step a yes covers: those times too.
    static func moveAsk(_ title: String, _ args: [String: JSONValue], _ start: Date, _ end: Date, allDay: Bool, guests: Int,
                        alwaysAsk: Bool) -> (question: String, step: [String: JSONValue])? {
        moveQuestion(title, to: span(start, end, allDay: allDay), guests: guests, alwaysAsk: alwaysAsk).map {
            ($0, args.merging(["start": .number(start.timeIntervalSince1970), "end": .number(end.timeIntervalSince1970)]) { $1 })
        }
    }

    private static func move(in store: EKEventStore, _ args: [String: JSONValue], confirmMove: ((String, [String: JSONValue]) -> NodeResult?)?,
                             confirm: (String) -> NodeResult?) -> NodeResult {
        let ref = args["id"]?.string ?? ""
        guard let event = occurrence(ref, in: store) else { return .failed("I can't find event \(ref); read the calendar again.") }
        guard let (start, end) = moveTimes(args, lasting: event.endDate.timeIntervalSince(event.startDate)) else { return .failed("The new start must be ISO 8601.") }
        guard end > start else { return .failed("The new end is before the new start.") }
        guard event.calendar.allowsContentModifications else { return .failed("“\(event.title ?? "That event")” is on a calendar Remy can't change.") }
        if let organizer = event.organizer, !organizer.isCurrentUser {
            return .failed("\(organizer.name ?? "Someone else") organizes “\(event.title ?? "that event")”, so only they can move it.")
        }
        if let ask = moveAsk(event.title ?? "Untitled", args, start, end, allDay: event.isAllDay, guests: event.attendees?.count ?? 0, alwaysAsk: confirmMove != nil) {
            let stop: NodeResult? = if let confirmMove { confirmMove(ask.question, ask.step) } else { confirm(ask.question) }
            if let stop { return stop }
        }
        guard !Task.isCancelled else { return .failed("This request was stopped.") }
        event.startDate = start
        event.endDate = end
        do { try store.save(event, span: .thisEvent, commit: true) } catch { return .failed("Calendar didn't move it: \(error.localizedDescription)") }
        refs[ref] = (event.eventIdentifier, start)
        guard let moved = occurrence(ref, in: store), abs(moved.startDate.timeIntervalSince(start)) < 1 else {
            return .failed("Calendar took the change but the event isn't at the new time.")
        }
        return NodeResult(text: "Moved “\(moved.title ?? "Untitled")” to \(span(of: moved)).")
    }

    private static func delete(in store: EKEventStore, _ args: [String: JSONValue], confirm: (String) -> NodeResult?) -> NodeResult {
        let ref = args["id"]?.string ?? ""
        guard let event = occurrence(ref, in: store) else { return .failed("I can't find event \(ref); read the calendar again.") }
        guard event.calendar.allowsContentModifications else { return .failed("“\(event.title ?? "That event")” is on a calendar Remy can't change.") }
        var question = "Delete “\(event.title ?? "Untitled")” on \(when(event.startDate, allDay: event.isAllDay)) from your calendar?"
        if event.hasRecurrenceRules { question += " Only this one, not the rest of the series." }
        if let guests = event.attendees?.count, guests > 0 { question += " Its \(guests) guest\(guests == 1 ? "" : "s") will be told." }
        if let stop = confirm(question) { return stop }
        guard !Task.isCancelled else { return .failed("This request was stopped.") }
        let title = event.title ?? "Untitled"
        do { try store.remove(event, span: .thisEvent, commit: true) } catch { return .failed("Calendar didn't delete it: \(error.localizedDescription)") }
        guard occurrence(ref, in: store) == nil else { return .failed("Calendar still shows “\(title)”.") }
        refs[ref] = nil
        return NodeResult(text: "Deleted “\(title)”.")
    }

    /// The one occurrence a short id names: a repeating event shares its
    /// identifier across occurrences, so the start picks the one.
    private static func occurrence(_ ref: String, in store: EKEventStore) -> EKEvent? {
        guard let (id, start) = refs[ref] else { return nil }
        return store.events(matching: store.predicateForEvents(withStart: start.addingTimeInterval(-60), end: start.addingTimeInterval(60), calendars: nil))
            .first { $0.eventIdentifier == id && abs($0.startDate.timeIntervalSince(start)) < 1 }
    }

    private static func ref(for event: EKEvent) -> String {
        if let known = refs.first(where: { $0.value.id == event.eventIdentifier && $0.value.start == event.startDate })?.key { return known }
        let ref = "e\(nextRef)"
        nextRef += 1
        refs[ref] = (event.eventIdentifier, event.startDate)
        return ref
    }

    /// "Tue, Nov 25, 3:00 PM", or the day alone for an all-day event.
    static func when(_ date: Date, allDay: Bool) -> String {
        date.formatted(allDay ? .dateTime.weekday(.abbreviated).month(.abbreviated).day()
                              : .dateTime.weekday(.abbreviated).month(.abbreviated).day().hour().minute())
    }

    private static func span(of event: EKEvent) -> String { span(event.startDate, event.endDate, allDay: event.isAllDay) }

    /// "Tue, Nov 25, 3:00 PM to 3:30 PM", or the days of an all-day event.
    static func span(_ start: Date, _ end: Date, allDay: Bool) -> String {
        if allDay {
            // An all-day event ends as its last day does, or at the midnight after.
            let last = max(start, end.addingTimeInterval(-1))
            let days = Calendar.current.isDate(start, inSameDayAs: last) ? when(start, allDay: true) : "\(when(start, allDay: true)) to \(when(last, allDay: true))"
            return days + ", all day"
        }
        let until = Calendar.current.isDate(start, inSameDayAs: end) ? end.formatted(date: .omitted, time: .shortened) : when(end, allDay: false)
        return "\(when(start, allDay: false)) to \(until)"
    }
}
