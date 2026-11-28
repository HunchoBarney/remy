import RemyKit
import UIKit
import UserNotifications

/// Remy's notifications. Locked, they say only "Remy needs your OK" (iOS
/// shows previews once Face ID unlocks the phone). A question's Allow opens
/// Remy after Face ID and answers it there, where a step on another device is
/// signed with the approval key; there's no answer that runs in the
/// background. Until the Apple Developer account exists (KAR-255) the app
/// posts these itself while it still runs. With push, the brain seals the
/// real text with this iPhone's push key and RemyNotify opens it, so Apple
/// only ever sees the generic text.
enum Notifications {
    static let confirmCategory = "REMY_CONFIRM"
    static let replyCategory = "REMY_REPLY"
    /// A remote step's question: no Allow, since only a tap on the card says yes.
    static let remoteConfirmCategory = "REMY_REMOTE_CONFIRM"
    /// The brain's daily notice that a remote step was approved. It's never a question.
    static let remoteActivityCategory = "REMY_REMOTE_ACTIVITY"
    static let allow = "REMY_ALLOW"

    static var pushEnabled: Bool { (Bundle.main.object(forInfoDictionaryKey: "RemyPush") as? String) == "YES" }
    static var pushEnvironment: String { (Bundle.main.object(forInfoDictionaryKey: "RemyPushEnv") as? String) ?? "sandbox" }

    static func registerCategories() {
        let allow = UNNotificationAction(identifier: allow, title: "Allow", options: [.foreground, .authenticationRequired])
        let confirm = UNNotificationCategory(identifier: confirmCategory, actions: [allow], intentIdentifiers: [],
                                             hiddenPreviewsBodyPlaceholder: "Remy needs your OK", options: [])
        let reply = UNNotificationCategory(identifier: replyCategory, actions: [], intentIdentifiers: [],
                                           hiddenPreviewsBodyPlaceholder: "Remy answered", options: [])
        let remoteConfirm = UNNotificationCategory(identifier: remoteConfirmCategory, actions: [], intentIdentifiers: [],
                                                   hiddenPreviewsBodyPlaceholder: "Remy needs your OK", options: [])
        let activity = UNNotificationCategory(identifier: remoteActivityCategory, actions: [], intentIdentifiers: [],
                                              hiddenPreviewsBodyPlaceholder: "A remote step was approved", options: [])
        UNUserNotificationCenter.current().setNotificationCategories([confirm, reply, remoteConfirm, activity])
    }

    @MainActor
    static func ask() async {
        _ = try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge])
        if pushEnabled { UIApplication.shared.registerForRemoteNotifications() }
    }

    static func post(_ confirm: Confirm) {
        let content = UNMutableNotificationContent()
        content.title = "Remy needs your yes"
        content.body = confirm.prompt
        content.categoryIdentifier = confirm.remote ? remoteConfirmCategory : confirmCategory
        content.sound = .default
        content.interruptionLevel = .timeSensitive
        content.userInfo = ["confirm": confirm.id]
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: "confirm-" + confirm.id, content: content, trigger: nil))
    }

    static func post(reply text: String, id: String) {
        let content = UNMutableNotificationContent()
        content.title = "Remy"
        content.body = String(text.prefix(180))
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
        Notifications.registerCategories()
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

    /// Allow opens Remy (after Face ID) and answers yes there, once the
    /// question is on screen; a plain tap just opens Remy to it. The remote
    /// activity notice opens Remy to the run with its Stop.
    @MainActor
    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        let info = response.notification.request.content.userInfo
        if response.notification.request.content.categoryIdentifier == Notifications.remoteActivityCategory {
            if let run = info["run"] as? String { Remy.shared.remoteStarted(run: run, text: nil) }
            return
        }
        guard response.actionIdentifier == Notifications.allow,
              let id = response.notification.request.content.userInfo["confirm"] as? String else { return }
        Remy.shared.allow(confirm: id)
    }
}
