import Foundation
import UserNotifications

/// Tells him when a bot needs him, also while Home's window is closed. The brain sends `core.alerts` with everything
/// that waits for him (docs/core-protocol.md). Each request is told once, and its notification goes away when it leaves
/// the list, so an answer on one Mac clears the others. A notification never answers for him: it opens the request.
struct NeedsAlert: Equatable {
    let id: String
    let thread: String?
    let text: String

    init?(_ entry: [String: Any]) {
        guard let id = entry["id"] as? String, !id.isEmpty,
              let text = (entry["text"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty else { return nil }
        self.id = id
        self.text = text
        thread = (entry["thread"] as? String).flatMap { $0.isEmpty ? nil : $0 }
    }
}

@MainActor
final class NeedsAlerts {
    nonisolated static let category = "remy.needs"
    nonisolated static let openAction = "open"
    static let seenKey = "needs.seen"
    /// More new ones than this at once, such as after a night offline, are told as one.
    static let most = 3
    private static let prefix = "remy-needs-"

    var defaults = UserDefaults.standard
    private var open = Set<String>()
    /// Signed out or being set up: nothing is told, and nothing counts as told.
    var held: () -> Bool = { false }
    /// Whether that conversation is in front of him now.
    var onScreen: (String) -> Bool = { _ in false }
    var quiet: () -> Bool = { false }
    /// Whether he lets Remy notify him, asking once if he was never asked. The closure says whether it's still wanted.
    var allowed: @MainActor (@escaping @MainActor () -> Bool) async -> Bool = { _ in false }
    var post: @MainActor (String, UNNotificationContent, _ added: @escaping @MainActor @Sendable () -> Void) -> Void = { id, content, added in
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: id, content: content, trigger: nil)) { error in
            if let error { OfferAlerts.log.error("needs_alert_failed \(error.localizedDescription, privacy: .public)") }
            Task { @MainActor in added() }
        }
    }
    /// Removes the notifications whose requests are all settled, by what is open once macOS has said which ones it shows.
    var clear: @MainActor (_ open: @escaping @MainActor @Sendable () -> Set<String>) -> Void = { open in
        Task {
            let center = UNUserNotificationCenter.current()
            let shown = await center.deliveredNotifications().map(\.request)
            let now = open()
            let settled = shown.filter { NeedsAlerts.settled($0.content, open: now) }.map(\.identifier)
            if !settled.isEmpty { center.removeDeliveredNotifications(withIdentifiers: settled) }
        }
    }

    nonisolated static func settled(_ content: UNNotificationContent, open: Set<String>) -> Bool {
        content.categoryIdentifier == category && open.isDisjoint(with: content.userInfo["needs"] as? [String] ?? [])
    }

    static var notificationCategory: UNNotificationCategory {
        UNNotificationCategory(identifier: category, actions: [UNNotificationAction(identifier: openAction, title: "Open", options: [.foreground])],
                               intentIdentifiers: [], options: [])
    }

    /// Where a notification leads: a conversation, or everything that needs him. nil when it isn't one of these, or he dismissed it.
    enum Target: Equatable { case thread(String), all }
    nonisolated static func target(_ action: String, _ content: UNNotificationContent) -> Target? {
        guard content.categoryIdentifier == category, action == UNNotificationDefaultActionIdentifier || action == openAction else { return nil }
        return (content.userInfo["thread"] as? String).map(Target.thread) ?? .all
    }

    /// Takes the brain's `core.alerts` frames; anything else is someone else's.
    @discardableResult
    func fromBrain(_ frame: [String: Any]) -> Bool {
        guard frame["type"] as? String == "core.alerts" else { return false }
        guard !held(), let list = frame["open"] as? [[String: Any]] else { return true }
        let alerts = list.compactMap(NeedsAlert.init)
        open = Set(alerts.map(\.id))
        clear { [weak self] in self?.open ?? [] }
        let seen = Set(defaults.stringArray(forKey: Self.seenKey) ?? [])
        // The list is always whole and an id is never reused, so only the open ones are worth remembering.
        defaults.set(alerts.map(\.id), forKey: Self.seenKey)
        let new = alerts.filter { !seen.contains($0.id) && !($0.thread.map(onScreen) ?? false) }
        if !new.isEmpty { Task { await tell(new) } }
        return true
    }

    private func tell(_ alerts: [NeedsAlert]) async {
        let waiting: @MainActor () -> Bool = { [weak self] in
            guard let self, !self.held() else { return false }
            return alerts.contains { self.open.contains($0.id) }
        }
        guard waiting(), await allowed(waiting) else { return }
        let still = alerts.filter { open.contains($0.id) }
        guard !still.isEmpty, !held() else { return }
        if still.count > Self.most {
            add("all-" + still[0].id, String(still.count) + " things need you", needs: still.map(\.id), thread: nil)
        } else {
            for alert in still { add(alert.id, alert.text, needs: [alert.id], thread: alert.thread) }
        }
    }

    /// One answered while macOS was still adding its notification is cleared once that is done.
    private func add(_ id: String, _ text: String, needs: [String], thread: String?) {
        post(Self.prefix + id, Self.content(text, needs: needs, thread: thread, quiet: quiet())) { [weak self] in
            if let self, self.open.isDisjoint(with: needs) { self.clear { self.open } }
        }
    }

    static func content(_ text: String, needs: [String], thread: String?, quiet: Bool) -> UNMutableNotificationContent {
        let content = UNMutableNotificationContent()
        content.title = text
        content.categoryIdentifier = category
        content.threadIdentifier = category
        content.userInfo = ["needs": needs]
        if let thread { content.userInfo["thread"] = thread }
        content.interruptionLevel = quiet ? .passive : .active
        if !quiet { content.sound = .default }
        return content
    }
}
