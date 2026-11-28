import RemyKit
import UIKit
import UserNotifications

/// Remy's notifications. They never carry what Remy wants to do or what it
/// said, because the lock screen and Apple's servers would see it. A tap opens
/// Remy, where the question shows as a card and his tap there is the yes.
/// Until the Apple Developer account exists (KAR-255) the app posts them
/// itself while it still runs; with push on, the brain sends the same ones.
enum Notifications {
    static let confirmCategory = "REMY_CONFIRM"
    static let replyCategory = "REMY_REPLY"

    static var pushEnabled: Bool { (Bundle.main.object(forInfoDictionaryKey: "RemyPush") as? String) == "YES" }
    static var pushEnvironment: String { (Bundle.main.object(forInfoDictionaryKey: "RemyPushEnv") as? String) ?? "sandbox" }

    @MainActor
    static func ask() async {
        _ = try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge])
        if pushEnabled { UIApplication.shared.registerForRemoteNotifications() }
    }

    static func post(_ confirm: Confirm) {
        let content = UNMutableNotificationContent()
        content.title = "Remy needs your yes"
        content.body = switch confirm.kind {
        case .send: "To send something"
        case .delete: "To delete something"
        case .pay: "To pay"
        case .other: "To go ahead"
        }
        content.categoryIdentifier = confirmCategory
        content.sound = .default
        content.interruptionLevel = .timeSensitive
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: "confirm-" + confirm.id, content: content, trigger: nil))
    }

    static func post(replyTo id: String) {
        let content = UNMutableNotificationContent()
        content.title = "Remy"
        content.body = "Answered"
        content.categoryIdentifier = replyCategory
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: "reply-" + id, content: content, trigger: nil))
    }

    static func clear(confirm id: String) {
        UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: ["confirm-" + id])
        UNUserNotificationCenter.current().removePendingNotificationRequests(withIdentifiers: ["confirm-" + id])
    }
}

final class AppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    func application(_ application: UIApplication, didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        if Notifications.pushEnabled { application.registerForRemoteNotifications() }
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken token: Data) {
        let hex = token.map { String(format: "%02x", $0) }.joined()
        Task { @MainActor in Remy.shared.registered(pushToken: hex) }
    }

    /// In the app the question is already a card and the answer already on screen.
    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async -> UNNotificationPresentationOptions {
        []
    }
}
