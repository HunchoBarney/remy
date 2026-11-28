import RemyKit
import UserNotifications

/// Opens a sealed push: the brain's real title and body replace "Remy needs
/// your OK". A push it can't open keeps the generic text.
final class NotificationService: UNNotificationServiceExtension {
    override func didReceive(_ request: UNNotificationRequest, withContentHandler handler: @escaping (UNNotificationContent) -> Void) {
        guard let content = request.content.mutableCopy() as? UNMutableNotificationContent,
              let sealed = content.userInfo["remy"] as? [AnyHashable: Any], let opened = PushContent.open(sealed) else {
            return handler(request.content)
        }
        content.title = opened.title
        content.body = opened.body
        handler(content)
    }
}
