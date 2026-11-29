import Foundation
import UserNotifications

/// Timers as scheduled notifications: macOS delivers each one with a sound
/// when it ends, even if Remy has quit by then. The first timer asks for
/// permission to notify.
@MainActor
enum TimersTool {
    static let names: Set<String> = ["set_timer", "timers", "cancel_timer"]
    private static let prefix = "remy-timer-"
    private static let presenter = Presenter()

    /// Shows a timer that ends while Remy is the active app, which macOS would otherwise hold back.
    private final class Presenter: NSObject, UNUserNotificationCenterDelegate {
        func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async
            -> UNNotificationPresentationOptions { [.banner, .list, .sound] }
    }

    static func run(_ tool: String, _ args: [String: JSONValue]) async -> NodeResult {
        let center = UNUserNotificationCenter.current()
        center.delegate = presenter
        switch tool {
        case "set_timer":
            guard let seconds = args["seconds"]?.integer, seconds > 0, seconds <= 7 * 86_400 else {
                return .failed("A timer needs a length between a second and a week.")
            }
            return await scheduleWhenAuthorized(status: { await center.notificationSettings().authorizationStatus }, request: {
                (try? await center.requestAuthorization(options: [.alert, .sound])) == true
            }, schedule: {
                let label = args["label"]?.string?.trimmingCharacters(in: .whitespaces) ?? ""
                let ends = Date().addingTimeInterval(TimeInterval(seconds))
                let content = UNMutableNotificationContent()
                content.title = label.isEmpty ? "Timer done" : "\(label.prefix(1).uppercased() + label.dropFirst()) timer done"
                content.body = "Your \(length(seconds)) timer is up."
                content.sound = .default
                content.userInfo = ["ends": ends.timeIntervalSince1970, "label": label]
                let id = String(UUID().uuidString.prefix(4)).lowercased()
                let request = UNNotificationRequest(identifier: prefix + id, content: content,
                                                    trigger: UNTimeIntervalNotificationTrigger(timeInterval: TimeInterval(seconds), repeats: false))
                do { try await center.add(request) } catch { return .failed("macOS didn't take the timer: \(error.localizedDescription)") }
                guard await pending(center).contains(where: { $0.id == id }) else { return .failed("macOS didn't keep the timer.") }
                return NodeResult(text: "\(label.isEmpty ? "Timer" : "\(label) timer") set for \(length(seconds)), ending at \(ends.formatted(date: .omitted, time: .shortened)).")
            })
        case "timers":
            let timers = await pending(center)
            guard !timers.isEmpty else { return NodeResult(text: "No timers are running.") }
            return NodeResult(text: timers.map { timer in
                "\(timer.id): \(timer.label.isEmpty ? "timer" : timer.label), \(length(Int(max(0, timer.ends.timeIntervalSinceNow).rounded()))) left"
            }.joined(separator: "; ") + ".")
        default:
            let id = args["id"]?.string?.lowercased() ?? ""
            let timers = await pending(center)
            guard !Task.isCancelled else { return .failed("This request was stopped.") }
            let chosen = id == "all" ? timers : timers.filter { $0.id == id }
            guard !chosen.isEmpty else { return .failed(timers.isEmpty ? "No timers are running." : "There's no timer \(id).") }
            center.removePendingNotificationRequests(withIdentifiers: chosen.map { prefix + $0.id })
            return NodeResult(text: chosen.count == 1 ? "Cancelled the \(chosen[0].label.isEmpty ? "" : "\(chosen[0].label) ")timer." : "Cancelled \(chosen.count) timers.")
        }
    }

    static func scheduleWhenAuthorized(status: @MainActor () async -> UNAuthorizationStatus, request: @MainActor () async -> Bool,
                                       schedule: @MainActor () async -> NodeResult) async -> NodeResult {
        let status = await status()
        guard !Task.isCancelled else { return .failed("This request was stopped.") }
        switch status {
        case .authorized, .provisional, .ephemeral: break
        case .notDetermined:
            guard await request() else { return .failed("Remy isn't allowed to show notifications, so a timer couldn't alert you.") }
        default:
            return .failed("Notifications are off for Remy in System Settings, so a timer couldn't alert you.")
        }
        guard !Task.isCancelled else { return .failed("This request was stopped.") }
        return await schedule()
    }

    private static func pending(_ center: UNUserNotificationCenter) async -> [(id: String, label: String, ends: Date)] {
        await center.pendingNotificationRequests()
            .filter { $0.identifier.hasPrefix(prefix) }
            .map { request in
                (String(request.identifier.dropFirst(prefix.count)), request.content.userInfo["label"] as? String ?? "",
                 Date(timeIntervalSince1970: request.content.userInfo["ends"] as? Double ?? 0))
            }
            .sorted { $0.ends < $1.ends }
    }

    /// "10 minutes", "1 hour 30 minutes", "45 seconds".
    static func length(_ seconds: Int) -> String {
        let parts = [(seconds / 3600, "hour"), (seconds % 3600 / 60, "minute"), (seconds % 60, "second")]
            .filter { $0.0 > 0 }.map { "\($0.0) \($0.1)\($0.0 == 1 ? "" : "s")" }
        return parts.isEmpty ? "0 seconds" : parts.joined(separator: " ")
    }
}
