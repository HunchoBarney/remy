import AppKit
import EventKit

/// What the Home window says and hears. Brain messages pass through
/// BrainLink unchanged, on its one socket; the Mac answers its own (agenda,
/// settings, permissions, voice). Until the brain sends Home's chat turns and
/// questions itself, the Mac makes them from the brain's replies.
@MainActor
final class HomeLink {
    /// Home's requests the brain answers. Anything else stays on the Mac.
    private static let toBrain: Set<String> = [
        "history.get", "history.delete", "memory.list", "memory.update", "memory.forget", "memory.learning",
        "apps.list", "apps.connect", "apps.disconnect", "feed.get", "feed.act",
    ]
    /// Reads Home makes on its own: while the brain is out of reach they just
    /// come back empty, since Home already shows it's connecting.
    private static let loads: Set<String> = ["history.get", "memory.list", "apps.list", "feed.get"]

    let window = HomeWindow()
    var ask: ((_ id: String, _ text: String) -> Void)?
    var answer: ((_ yes: Bool) -> Void)?
    var stop: (() -> Void)?
    var listen: (() -> Void)?

    private let brain: BrainLink
    private let defaults: UserDefaults
    /// Set by the first Home message from the brain: from then on it sends
    /// Home's turns and questions itself.
    private var brainSpeaks = false
    private var typed: Set<String> = []
    private var asked: [String: (text: String, at: Int)] = [:]
    /// The brain's open question, and the run it holds up.
    private var question: (id: String, run: String, title: String)?
    private var voiceState = "standby"
    /// The brain sends its place once, as it connects; Home may open later.
    private var place: [String: Any]?
    /// What the Mac has made from the brain's replies, replayed when Home
    /// opens: a window that was shut, or reopened, would otherwise miss it.
    private var made: [[String: Any]] = []

    init(brain: BrainLink, defaults: UserDefaults = .standard) {
        self.brain = brain
        self.defaults = defaults
        window.onMessage = { [weak self] message in self?.receive(message) }
    }

    func isTyped(_ id: String) -> Bool { typed.contains(id) }

    // MARK: from the Mac

    func connected(_ up: Bool) {
        window.send(["type": "connection", "state": up ? "online" : "connecting"])
    }

    func show(_ state: RemyState) {
        let voice = switch state {
        case .listening: "listening"
        case .thinking, .acting: "thinking"
        default: "standby"
        }
        guard voice != voiceState else { return }
        voiceState = voice
        window.send(["type": "voice", "state": voice])
    }

    /// A request on its way to the brain or the Mac's own lane, spoken or typed.
    func requested(id: String, text: String) {
        guard !brainSpeaks else { return }
        let at = now
        asked[id] = (text, asked[id]?.at ?? at)
        make(["type": "turn", "turn": turn(id: id, who: "you", text: text, at: asked[id]!.at,
                                           via: typed.contains(id) ? "typed" : "voice")])
        make(["type": "run", "id": id, "title": text, "app": "", "device": "Mac", "state": "running"])
    }

    func replied(id: String, text: String, state: String) {
        typed.remove(id)
        let request = asked.removeValue(forKey: id)
        guard !brainSpeaks else { return }
        make(["type": "turn", "turn": turn(id: id + ".remy", who: "remy", text: text, at: now)])
        let run = request.map { (id, $0.text) } ?? question.map { ($0.run, $0.title) }
        if let run {
            make(["type": "run", "id": run.0, "title": run.1, "app": "", "device": "Mac",
                  "state": state == "error" ? "failed" : state == "confirm" ? "waiting" : "done"])
        }
        if let question { make(["type": "confirm.cleared", "id": question.id, "outcome": "expired"]) }
        question = nil
        guard state == "confirm", let run else { return }
        question = ("confirm-" + id, run.0, run.1)
        make(["type": "confirm", "id": "confirm-" + id, "prompt": text, "kind": "other", "expires_at": now + 300_000])
    }

    func fromBrain(_ message: JSONValue) {
        guard let object = message.foundation as? [String: Any] else { return }
        brainSpeaks = true
        made = []
        if object["type"] as? String == "place" { place = object }
        window.send(object)
    }

    // MARK: from the page

    private func receive(_ message: [String: Any]) {
        guard let type = message["type"] as? String else { return }
        let id = message["id"] as? String ?? ""
        if Self.toBrain.contains(type) || (brainSpeaks && type == "confirm.answer") {
            if type == "feed.act" { typed.insert(id) }
            return brain.forward(message) { [weak self] in
                guard !Self.loads.contains(type) else { return }
                self?.window.send(["type": "error", "id": id, "message": "Remy can't reach its home right now."])
            }
        }
        switch type {
        case "hello":
            hello()
        case "request":
            guard let text = (message["text"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty else { return }
            typed.insert(id)
            ask?(id, text)
            ok(id)
        case "confirm.answer":
            let yes = message["yes"] as? Bool ?? false
            make(["type": "confirm.cleared", "id": id, "outcome": yes ? "yes" : "no"])
            answer?(yes)
        case "stop":
            stop?()
            ok(id)
        case "voice.start":
            listen?()
            ok(id)
        case "window.close":
            window.close()
        case "window.drag":
            window.drag()
        case "open":
            if let target = message["target"] as? String, let url = URL(string: target),
               ["http", "https", "mailto"].contains(url.scheme?.lowercased()) {
                NSWorkspace.shared.open(url)
            }
            ok(id)
        case "settings.set":
            let patch = message["patch"] as? [String: Any] ?? [:]
            for key in ["voice", "suggestions", "sounds"] { if let value = patch[key] { defaults.set(value, forKey: "home." + key) } }
            window.send(["type": "settings", "settings": settings()])
            ok(id)
        case "permission.request":
            let app = message["app"] as? String ?? ""
            Task {
                if let permission = Permission.allCases.first(where: { $0.title == app }) { await permission.ask() }
                else if app == "Calendar" || app == "Reminders" { _ = await AppIntegrations.store(for: app == "Calendar" ? .event : .reminder) }
                window.send(["type": "settings", "settings": settings()])
                ok(id)
                if app == "Calendar" || app == "Reminders" { window.send(["type": "agenda", "items": await agenda()]) }
            }
        case "reminder.complete":
            Task { await complete(reminder: message["reminder"] as? String ?? "", id: id) }
        case "undo":
            window.send(["type": "error", "id": id, "message": "Remy can't undo that yet."])
        default:
            ok(id)
        }
    }

    /// Everything the Mac knows, sent whenever the page starts.
    private func hello() {
        window.send(["type": "connection", "state": brain.connected ? "online" : "connecting"])
        window.send(["type": "voice", "state": voiceState])
        window.send(["type": "settings", "settings": settings()])
        window.send(["type": "activity", "items": [Any]()])
        window.send(["type": "suggestion", "suggestion": NSNull()])
        if let place { window.send(place) }
        made.forEach(window.send)
        Task { window.send(["type": "agenda", "items": await agenda()]) }
    }

    private func make(_ message: [String: Any]) {
        made = made.suffix(199) + [message]
        window.send(message)
    }

    private func ok(_ id: String) {
        window.send(["type": "ok", "id": id])
    }

    private var now: Int { Int(Date().timeIntervalSince1970 * 1000) }

    private func turn(id: String, who: String, text: String, at: Int, via: String? = nil) -> [String: Any] {
        var turn: [String: Any] = ["id": id, "conversation": "mac", "at": at, "who": who, "text": text]
        if let via { turn["via"] = via }
        return turn
    }

    private func settings() -> [String: Any] {
        var apps = Permission.allCases.map { ["app": $0.title, "granted": $0.granted] as [String: Any] }
        apps.append(["app": "Calendar", "granted": EKEventStore.authorizationStatus(for: .event) == .fullAccess])
        apps.append(["app": "Reminders", "granted": EKEventStore.authorizationStatus(for: .reminder) == .fullAccess])
        return [
            "voice": defaults.string(forKey: "home.voice") ?? "live",
            "suggestions": defaults.string(forKey: "home.suggestions") ?? "few",
            "sounds": defaults.bool(forKey: "home.sounds"),
            "hotkey": "⌃⌥Space",
            "apps": apps,
        ]
    }

    // MARK: agenda

    /// Today's and tomorrow's events and the reminders due by then, read only
    /// when Remy already has full access, so opening Home never prompts.
    private func agenda() async -> [[String: Any]] {
        let store = EKEventStore()
        let calendar = Calendar.current
        let start = calendar.startOfDay(for: Date())
        let end = calendar.date(byAdding: .day, value: 2, to: start)!
        var items: [[String: Any]] = []
        if EKEventStore.authorizationStatus(for: .event) == .fullAccess {
            for event in store.events(matching: store.predicateForEvents(withStart: start, end: end, calendars: nil)) where !event.isAllDay {
                var item: [String: Any] = ["id": event.calendarItemIdentifier, "kind": "event", "title": event.title ?? "Untitled",
                                           "at": ms(event.startDate), "end": ms(event.endDate)]
                let location = event.location?.trimmingCharacters(in: .whitespaces) ?? ""
                if let link = meetingLink(in: [event.url?.absoluteString, location, event.notes]) {
                    item["link"] = link
                    item["place"] = location.isEmpty || location.contains("://") ? meetingName(link) : location
                } else if !location.isEmpty {
                    item["place"] = location
                }
                items.append(item)
            }
        }
        if EKEventStore.authorizationStatus(for: .reminder) == .fullAccess {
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

    private func complete(reminder: String, id: String) async {
        guard EKEventStore.authorizationStatus(for: .reminder) == .fullAccess else {
            return window.send(["type": "error", "id": id, "message": "Remy isn't allowed to use Reminders."])
        }
        let store = EKEventStore()
        guard let item = store.calendarItem(withIdentifier: reminder) as? EKReminder else {
            return window.send(["type": "error", "id": id, "message": "That reminder is gone."])
        }
        item.isCompleted = true
        do {
            try store.save(item, commit: true)
            ok(id)
        } catch {
            window.send(["type": "error", "id": id, "message": "Reminders didn't save it."])
        }
        window.send(["type": "agenda", "items": await agenda()])
    }

    private func ms(_ date: Date) -> Int { Int(date.timeIntervalSince1970 * 1000) }

    private func meetingLink(in texts: [String?]) -> String? {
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

    private func meetingName(_ link: String) -> String {
        let host = URL(string: link)?.host?.lowercased() ?? ""
        if host.hasSuffix("zoom.us") { return "Zoom" }
        if host.hasSuffix("meet.google.com") { return "Google Meet" }
        if host.hasSuffix("teams.microsoft.com") { return "Teams" }
        if host.hasSuffix("webex.com") { return "Webex" }
        return "FaceTime"
    }
}
