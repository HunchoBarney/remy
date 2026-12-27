import Foundation
import UserNotifications

/// One reminder of a to-do. `at` is in milliseconds, and its id changes with it.
struct Reminder: Equatable {
    let id: String
    let issue: String
    let text: String
    let at: Int

    init(issue: String, text: String, at: Int) {
        id = "remind:\(issue):\(at)"
        self.issue = issue
        self.text = text
        self.at = at
    }

    init?(_ entry: [String: Any]) {
        guard let id = entry["id"] as? String, !id.isEmpty, let issue = entry["issue"] as? String, !issue.isEmpty,
              let text = entry["text"] as? String, !text.isEmpty, let at = (entry["at"] as? NSNumber)?.intValue else { return nil }
        self.id = id
        self.issue = issue
        self.text = text
        self.at = at
    }

    var date: Date { Date(timeIntervalSince1970: Double(at) / 1000) }
}

/// Reminds him of his to-dos at their time. The brain sends every reminder with `core.alerts` (docs/core-protocol.md) and
/// macOS keeps those to come, so they reach him with Remy closed or offline. Each is told once, and goes away when it leaves
/// the list, so an answer on one Mac clears the others. Done and Snooze pressed offline are kept until the brain has them.
@MainActor
final class ReminderAlerts {
    nonisolated static let category = "remy.reminder"
    nonisolated static let doneAction = "done"
    nonisolated static let snoozes = [(action: "snooze.10", title: "Snooze 10 Minutes", minutes: 10), (action: "snooze.60", title: "Snooze 1 Hour", minutes: 60)]
    static let givenKey = "reminders.given"
    static let answersKey = "reminders.answers"
    static let toldKey = "reminders.told"
    /// How many to come macOS keeps at once, soonest first.
    static let most = 40
    /// How many that were told and left the list are remembered.
    private static let remembered = 200
    private static let hour: TimeInterval = 3600
    private static let prefix = "remy-reminder-"
    private nonisolated static let sent = "reminder-"

    enum Press: Equatable, Sendable { case open, done, snooze(minutes: Int) }

    /// What he answered. Without `at` it is done.
    private struct Answer: Codable {
        var key = UUID().uuidString
        let issue: String
        let was: Int
        let at: Int?

        func applied(to reminder: Reminder) -> Reminder? {
            guard reminder.issue == issue, reminder.at == was else { return reminder }
            guard let at else { return nil }
            return Reminder(issue: issue, text: reminder.text, at: at)
        }

        func follows(_ earlier: Answer) -> Bool {
            issue == earlier.issue && was == earlier.at
        }

        var message: [String: Any] {
            let command: [String: Any]
            if let at {
                command = ["op": "issue.remind", "issue": issue, "at": at, "was": was]
            } else {
                command = ["op": "issue.update", "issue": issue, "was": was, "set": ["state": "done"]]
            }
            return ["type": "core.change", "id": ReminderAlerts.sent + key, "key": key, "command": command]
        }
    }

    var defaults = UserDefaults.standard
    var now: () -> Date = Date.init
    /// Signed out or being set up: nothing is told, and no answer is taken.
    var held: () -> Bool = { false }
    /// Whether he lets Remy notify him, asking once if he was never asked. The closure says whether it's still wanted.
    var allowed: @MainActor (@escaping @MainActor () -> Bool) async -> Bool = { _ in false }
    /// Sends to the brain, or does nothing while there is no connection.
    var send: ([String: Any]) -> Void = { _ in }
    var add: @MainActor (String, UNNotificationContent, UNNotificationTrigger?, _ added: @escaping @MainActor @Sendable (Bool) -> Void) -> Void = { id, content, trigger, added in
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: id, content: content, trigger: trigger)) { error in
            if let error { OfferAlerts.log.error("reminder_failed \(error.localizedDescription, privacy: .public)") }
            let taken = error == nil
            Task { @MainActor in added(taken) }
        }
    }
    var remove: @MainActor ([String]) -> Void = { ids in
        let center = UNUserNotificationCenter.current()
        center.removePendingNotificationRequests(withIdentifiers: ids)
        center.removeDeliveredNotifications(withIdentifiers: ids)
    }

    var wait: @MainActor (TimeInterval) async throws -> Void = { try await Task.sleep(for: .seconds($0)) }

    /// The brain's last list, unknown until it has said.
    private var list: [Reminder]?
    private var waiting: Task<Void, Never>?
    /// The ids macOS was given, to come or told.
    private var deliveries: [String: String] {
        get {
            var saved = [String: String]()
            for entry in defaults.stringArray(forKey: Self.givenKey) ?? [] {
                let parts = entry.components(separatedBy: "|")
                saved[parts[0]] = parts.count == 2 ? parts[1] : "legacy"
            }
            return saved
        }
        set {
            let entries = newValue.map { id, owner in owner == "legacy" ? id : id + "|" + owner }
            defaults.set(entries.sorted(), forKey: Self.givenKey)
        }
    }
    private var given: Set<String> { Set(deliveries.keys) }
    /// The ids that were told and have left the list, so one that comes back, as when he takes back Done, isn't told again.
    private var told: [String] {
        get { defaults.stringArray(forKey: Self.toldKey) ?? [] }
        set { defaults.set(Array(newValue.suffix(Self.remembered)), forKey: Self.toldKey) }
    }
    private var account: String?
    private var accountRetry: Date?
    var resolveAccount: () -> Void = {}

    func retryAccount() {
        if accountRetry != nil && !held() { requestAccount() }
    }

    private func requestAccount() {
        accountRetry = now().addingTimeInterval(Self.hour)
        resolveAccount()
    }

    func identify(_ key: String) {
        guard account != key else { return }
        if account != nil { forget() }
        account = key
        accountRetry = nil
        told = told.compactMap { entry in
            if entry.hasPrefix("remind:") { return nil }
            if entry.hasPrefix("pending:") { return toldID(String(entry.dropFirst("pending:".count))) }
            return entry
        }
        var saved = deliveries
        for (id, owner) in saved where owner.isEmpty { saved[id] = ownerID(id) }
        deliveries = saved
        if list != nil { Task { await keep() } }
    }

    private func ownerID(_ id: String) -> String {
        account.map { HomeLink.accountKey($0 + ":" + id) } ?? ""
    }

    private func toldID(_ id: String, owner: String = "") -> String {
        let proof = owner.isEmpty ? ownerID(id) : owner
        return proof.isEmpty ? "pending:" + id : HomeLink.accountKey(id) + ":" + proof
    }

    private func reviewID(_ id: String) -> String { "review:" + HomeLink.accountKey(id) }

    private var answers: [Answer] {
        get { defaults.data(forKey: Self.answersKey).flatMap { try? JSONDecoder().decode([Answer].self, from: $0) } ?? [] }
        set { defaults.set(try? JSONEncoder().encode(newValue), forKey: Self.answersKey) }
    }
    /// The list as his answers leave it.
    private var current: [Reminder]? {
        let kept = answers
        return list?.compactMap { reminder in kept.reduce(Optional(reminder)) { left, answer in left.flatMap { answer.applied(to: $0) } } }
    }

    static var notificationCategory: UNNotificationCategory {
        UNNotificationCategory(identifier: category, actions: [UNNotificationAction(identifier: doneAction, title: "Done", options: [])]
                                + snoozes.map { UNNotificationAction(identifier: $0.action, title: $0.title, options: []) },
                               intentIdentifiers: [], options: [])
    }

    /// What he pressed and on which reminder. nil when it isn't one of these, or he dismissed it.
    nonisolated static func press(_ action: String, _ content: UNNotificationContent) -> (Reminder, Press)? {
        guard content.categoryIdentifier == category, let info = content.userInfo as? [String: Any], let reminder = Reminder(info) else { return nil }
        if action == UNNotificationDefaultActionIdentifier { return (reminder, .open) }
        if action == doneAction { return (reminder, .done) }
        return snoozes.first { $0.action == action }.map { (reminder, .snooze(minutes: $0.minutes)) }
    }

    static func content(_ reminder: Reminder) -> UNMutableNotificationContent {
        let content = UNMutableNotificationContent()
        content.title = reminder.text
        content.body = "Reminder"
        content.sound = .default
        content.categoryIdentifier = category
        content.threadIdentifier = category
        content.userInfo = ["id": reminder.id, "issue": reminder.issue, "text": reminder.text, "at": reminder.at]
        return content
    }

    /// Rings at that moment whatever the time zone is by then. nil, which is at once, when it has come.
    static func trigger(_ date: Date, now: Date) -> UNNotificationTrigger? {
        guard date.timeIntervalSince(now) > 1 else { return nil }
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = .gmt
        var parts = calendar.dateComponents([.year, .month, .day, .hour, .minute, .second], from: date)
        parts.calendar = calendar
        parts.timeZone = .gmt
        return UNCalendarNotificationTrigger(dateMatching: parts, repeats: false)
    }

    /// Takes the reminders out of the brain's `core.alerts`, which is left for the others, and the replies to his answers.
    @discardableResult
    func fromBrain(_ frame: [String: Any]) -> Bool {
        let type = frame["type"] as? String
        if type == "core.alerts" {
            guard !held(), let entries = frame["reminders"] as? [[String: Any]] else { return false }
            list = entries.compactMap(Reminder.init)
            refresh()
            return false
        }
        guard type == "core" || type == "error", let id = frame["id"] as? String, id.hasPrefix(Self.sent) else { return false }
        var pending = answers
        guard let index = pending.firstIndex(where: { Self.sent + $0.key == id }) else { return true }
        let answer = pending.remove(at: index)
        // Refused is also how the brain says that it couldn't take it just now. Then it goes again, unless the reminder is gone.
        if type == "error" {
            let code = frame["code"] as? String ?? ""
            let gone = list?.contains { $0.issue == answer.issue } == false
            guard ["conflict", "not_found", "invalid"].contains(code) || (code == "refused" && gone) else { return true }
            var failed = answer
            while let next = pending.firstIndex(where: { $0.follows(failed) }) {
                failed = pending.remove(at: next)
                if code == "conflict" {
                    let id = "remind:\(failed.issue):\(failed.was)"
                    let review = reviewID(id)
                    let prior = toldID(id)
                    told = told.filter { $0 != prior && $0 != review } + [review]
                }
            }
        } else {
            list = list?.compactMap { answer.applied(to: $0) }
        }
        answers = pending
        if type == "core", !held(), let next = pending.first(where: { $0.follows(answer) }) { send(next.message) }
        Task { await keep() }
        return true
    }

    /// Sends what the brain hasn't taken and looks again at what to tell, as he may have allowed notifications by now.
    func refresh() {
        guard !held(), list != nil else { return }
        sendReady()
        Task { await keep() }
    }

    private func sendReady(for issue: String? = nil) {
        let pending = answers
        for (index, answer) in pending.enumerated() where issue == nil || answer.issue == issue {
            if !pending[..<index].contains(where: { answer.follows($0) }) { send(answer.message) }
        }
    }

    func answer(_ reminder: Reminder, _ press: Press) {
        guard !held(), press != .open, given.contains(reminder.id),
              current?.contains(where: { $0.id == reminder.id }) != false else { return }
        var at: Int?
        if case .snooze(let minutes) = press { at = Int(now().timeIntervalSince1970 * 1000) + minutes * 60_000 }
        let answer = Answer(issue: reminder.issue, was: reminder.at, at: at)
        answers.append(answer)
        drop([reminder.id])
        if let later = answer.applied(to: reminder) { give(later) }
        sendReady(for: answer.issue)
    }

    /// Another account may sign in next: nothing of this one's is told, kept or sent. Which ones were told stays, for when it is the same.
    func forget() {
        waiting?.cancel()
        list = nil
        drop(given)
        accountRetry = nil
        told.removeAll { $0.hasPrefix("remind:") || $0.hasPrefix("pending:") || $0.hasPrefix("review:") }
        account = nil
        answers = []
    }

    /// Gives macOS the reminders to come and those due that weren't told, and takes back those that are gone.
    private func keep() async {
        let may = await allowed { [weak self] in
            guard let self, !self.held() else { return false }
            return self.current?.isEmpty == false
        }
        guard !held(), let current else { return }
        defer { lookAgain(current) }
        drop(given.subtracting(may ? current.map(\.id) : []))
        guard may else {
            accountRetry = nil
            return
        }
        // One less than a second away is given at once, so it counts as told already.
        let date = now().addingTimeInterval(1), rang = given, past = Set(told)
        var deferred = false
        for reminder in current where reminder.date <= date && !rang.contains(reminder.id) {
            let review = past.contains(reviewID(reminder.id))
            if !review && past.contains(toldID(reminder.id)) { continue }
            if !review && account == nil {
                let prefix = HomeLink.accountKey(reminder.id) + ":"
                if past.contains(where: { $0.hasPrefix(prefix) }) {
                    deferred = true
                    continue
                }
            }
            give(reminder, review: review)
        }
        if !deferred {
            accountRetry = nil
        } else if (accountRetry ?? .distantPast) <= now() {
            requestAccount()
        }
        for reminder in current.filter({ $0.date > date }).sorted(by: { $0.at < $1.at }).prefix(Self.most) { give(reminder) }
    }

    /// The next look is when one is due, which makes room for another, and within the hour.
    private func lookAgain(_ current: [Reminder]) {
        waiting?.cancel()
        guard !current.isEmpty || !answers.isEmpty else { return }
        let date = now()
        let next = current.map { $0.date.timeIntervalSince(date) }.filter { $0 > 0 }.min() ?? Self.hour
        let retry = accountRetry?.timeIntervalSince(date) ?? Self.hour
        let delay = max(1, min(next, retry, Self.hour))
        waiting = Task { [weak self, wait = self.wait] in
            try? await wait(delay)
            guard !Task.isCancelled else { return }
            self?.refresh()
        }
    }

    /// Giving one to come again replaces it, with the to-do's name as it is now.
    private func give(_ reminder: Reminder, review: Bool = false) {
        if account != nil || deliveries[reminder.id] == nil { deliveries[reminder.id] = ownerID(reminder.id) }
        let content = Self.content(reminder)
        if review { content.body = "Couldn’t confirm your last action. Choose again." }
        add(Self.prefix + reminder.id, content, Self.trigger(reminder.date, now: now())) { [weak self] taken in
            guard let self else { return }
            if !taken { self.deliveries.removeValue(forKey: reminder.id) } else if !self.given.contains(reminder.id) { self.remove([Self.prefix + reminder.id]) }
        }
    }

    private func drop(_ ids: Set<String>) {
        guard !ids.isEmpty else { return }
        let saved = deliveries
        let date = Int(now().timeIntervalSince1970 * 1000) + 1000
        let due = ids.filter { id in id.split(separator: ":").last.flatMap { Int($0) }.map { $0 <= date } ?? false }
        let past = Set(due.compactMap { id -> String? in
            guard let owner = saved[id], owner != "legacy" else { return nil }
            return toldID(id, owner: owner)
        })
        let reviewed = Set(due.map { reviewID($0) })
        told = told.filter { !reviewed.contains($0) } + past.subtracting(told).sorted()
        deliveries = saved.filter { !ids.contains($0.key) }
        remove(ids.sorted().map { Self.prefix + $0 })
    }
}
