import AppKit
import CoreAudio
import Foundation
import os
import UserNotifications

/// KAR-500: an important new offer reaches him outside Home. The brain sends `offer.alert` for a trip, a bill due
/// within 48 hours or an invitation he hasn't answered (docs/node-protocol.md). Each one becomes a notification with
/// Open and Not now; Open shows that offer's card in Home, where any send, write or payment still needs his yes. When
/// the brain marks it `speak` (at most 3 a day) and the moment allows, Remy also says one short line on this Mac.
struct OfferAlertSettings {
    static let notifyKey = "alerts.notify"
    static let speakKey = "alerts.speak"
    static let quietNightsKey = "alerts.quietNights"
    static let askedKey = "alerts.permissionAsked"
    static let seenKey = "alerts.seen"
    static let spokenKey = "alerts.spoken"
    var defaults = UserDefaults.standard

    var notify: Bool {
        get { defaults.object(forKey: Self.notifyKey) as? Bool ?? true }
        nonmutating set { defaults.set(newValue, forKey: Self.notifyKey) }
    }
    var speak: Bool {
        get { defaults.object(forKey: Self.speakKey) as? Bool ?? true }
        nonmutating set { defaults.set(newValue, forKey: Self.speakKey) }
    }
    var quietNights: Bool {
        get { defaults.object(forKey: Self.quietNightsKey) as? Bool ?? true }
        nonmutating set { defaults.set(newValue, forKey: Self.quietNightsKey) }
    }
}

struct OfferAlert: Equatable {
    enum Kind: String { case trip, bill, invite }

    let id: String
    let kind: Kind
    let title: String
    let detail: String?
    let speak: Bool
    let connectionKey: String?

    init?(_ frame: [String: Any]) {
        guard frame["type"] as? String == "offer.alert", let kind = (frame["alert"] as? String).flatMap(Kind.init(rawValue:)),
              let suggestion = frame["suggestion"] as? [String: Any], let id = suggestion["id"] as? String, !id.isEmpty,
              let title = (suggestion["title"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty else { return nil }
        self.id = id
        connectionKey = frame["connection_key"] as? String
        self.kind = kind
        self.title = title
        let detail = (suggestion["detail"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.detail = detail?.isEmpty == false ? detail : nil
        speak = frame["speak"] as? Bool == true
    }

    /// The notification's small heading, above the offer's own title.
    var heading: String {
        switch kind {
        case .trip: "Trip"
        case .bill: "Bill due soon"
        case .invite: "Invitation waiting on you"
        }
    }

    /// The one line Remy says: what kind of thing landed and its title, short enough to hear in a breath.
    var spokenLine: String {
        let title = Self.spoken(title)
        switch kind {
        case .trip: return "Heads up, a trip: \(title). It's in Home."
        case .bill: return "Heads up, a bill due soon: \(title). It's in Home."
        case .invite: return "Heads up, an invitation is waiting on you: \(title). It's in Home."
        }
    }

    static func spoken(_ title: String) -> String {
        var plain = title.replacingOccurrences(of: "[#*_~`|<>\\[\\]{}]", with: " ", options: .regularExpression)
            .replacingOccurrences(of: "\\b(?=[A-Z0-9-]*\\d)(?=[A-Z0-9-]*[A-Z])[A-Z0-9-]{5,}\\b", with: " ", options: .regularExpression)
            .replacingOccurrences(of: "\\b\\d{5,}\\b", with: " ", options: .regularExpression)
            .replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
            .trimmingCharacters(in: CharacterSet(charactersIn: " -–—:.!?"))
            .replacingOccurrences(of: "(?i)[\\s,:#-]*\\b(?:PNR|booking|confirmation|ref|reference|code|number|no)\\b[\\s:#.-]*$", with: "", options: .regularExpression)
        if plain.count > 70 {
            let cut = String(plain.prefix(70))
            plain = (cut.range(of: " ", options: .backwards).map { String(cut[..<$0.lowerBound]) } ?? cut) + "…"
        }
        return plain
    }
}

/// What the Mac is doing right now, as far as speaking out loud goes. `nil` means Remy couldn't tell.
struct SpeechMoment {
    enum Focus { case on, off, unknown }

    var idleSeconds: Double
    var screenLocked: Bool
    var displayAsleep: Bool
    var focus: Focus
    var micInUseElsewhere: Bool?
    var night: Bool
    var conversing: Bool
}

enum SpeechGate {
    /// No keyboard, mouse or trackpad input for this long: he isn't in the middle of something on this Mac.
    static let idleAfter: Double = 60
    static let perDay = 3

    /// Why Remy stays quiet right now, or nil when it may say one line. Anything it can't check counts as a no.
    static func refusal(_ moment: SpeechMoment, quietNights: Bool) -> String? {
        if quietNights, moment.night { return "night" }
        if moment.conversing { return "conversing" }
        if moment.screenLocked { return "locked" }
        if moment.displayAsleep { return "display_asleep" }
        if moment.idleSeconds < idleAfter { return "active" }
        switch moment.focus {
        case .on: return "focus"
        case .unknown: return "focus_unknown"
        case .off: break
        }
        switch moment.micInUseElsewhere {
        case true?: return "call"
        case nil: return "call_unknown"
        case false?: return nil
        }
    }

    /// 10 pm to 8 am, local time.
    static func night(_ date: Date, calendar: Calendar = .current) -> Bool {
        let hour = calendar.component(.hour, from: date)
        return hour >= 22 || hour < 8
    }
}

/// Focus from the files Control Center keeps (`~/Library/DoNotDisturb/DB`). macOS lets Remy read them only with Full
/// Disk Access; unreadable or unfamiliar files are `unknown`, never `off`. Remy can't use the Focus Status API: its
/// entitlement needs a provisioning profile that the Developer ID build doesn't have.
enum FocusFiles {
    static func state(assertions: Any?, modes: Any?, minuteOfDay: Int) -> SpeechMoment.Focus {
        guard let assertions = (assertions as? [String: Any])?["data"] as? [[String: Any]] else { return .unknown }
        if assertions.contains(where: { ($0["storeAssertionRecords"] as? [Any])?.isEmpty == false }) { return .on }
        guard let modes = ((modes as? [String: Any])?["data"] as? [[String: Any]])?.first?["modeConfigurations"] as? [String: Any] else {
            return .unknown
        }
        for case let mode as [String: Any] in modes.values {
            for case let trigger as [String: Any] in ((mode["triggers"] as? [String: Any])?["triggers"] as? [Any]) ?? [] {
                guard trigger["enabledSetting"] as? Int == 2, let startHour = trigger["timePeriodStartTimeHour"] as? Int,
                      let endHour = trigger["timePeriodEndTimeHour"] as? Int else { continue }
                let start = startHour * 60 + (trigger["timePeriodStartTimeMinute"] as? Int ?? 0)
                let end = endHour * 60 + (trigger["timePeriodEndTimeMinute"] as? Int ?? 0)
                if start < end ? (minuteOfDay >= start && minuteOfDay < end) : (minuteOfDay >= start || minuteOfDay < end) { return .on }
            }
        }
        return .off
    }

    static func current(now: Date = Date(), calendar: Calendar = .current) -> SpeechMoment.Focus {
        let db = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/DoNotDisturb/DB")
        func json(_ name: String) -> Any? {
            (try? Data(contentsOf: db.appendingPathComponent(name))).flatMap { try? JSONSerialization.jsonObject(with: $0) }
        }
        let parts = calendar.dateComponents([.hour, .minute], from: now)
        return state(assertions: json("Assertions.json"), modes: json("ModeConfigurations.json"),
                     minuteOfDay: (parts.hour ?? 0) * 60 + (parts.minute ?? 0))
    }
}

enum MacMoment {
    static func current(conversing: Bool, now: Date = Date()) -> SpeechMoment {
        let session = CGSessionCopyCurrentDictionary() as? [String: Any]
        return SpeechMoment(
            idleSeconds: CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: CGEventType(rawValue: ~0)!),
            screenLocked: session?["CGSSessionScreenIsLocked"] as? Bool ?? false,
            displayAsleep: CGDisplayIsAsleep(CGMainDisplayID()) != 0,
            focus: FocusFiles.current(now: now),
            micInUseElsewhere: micInUseElsewhere(),
            night: SpeechGate.night(now),
            conversing: conversing)
    }

    /// Whether another app is capturing from a microphone now (a call, a recording), from Core Audio's process list.
    /// Remy's own wake-word stream doesn't count. nil when Core Audio can't say.
    static func micInUseElsewhere() -> Bool? {
        let system = AudioObjectID(kAudioObjectSystemObject)
        var address = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyProcessObjectList,
                                                 mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
        var size: UInt32 = 0
        guard AudioObjectGetPropertyDataSize(system, &address, 0, nil, &size) == noErr else { return nil }
        var processes = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
        guard AudioObjectGetPropertyData(system, &address, 0, nil, &size, &processes) == noErr else { return nil }
        let me = ProcessInfo.processInfo.processIdentifier
        for process in processes {
            var running: UInt32 = 0
            var runningSize = UInt32(MemoryLayout<UInt32>.size)
            var input = AudioObjectPropertyAddress(mSelector: kAudioProcessPropertyIsRunningInput,
                                                   mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
            guard AudioObjectGetPropertyData(process, &input, 0, nil, &runningSize, &running) == noErr else { return nil }
            guard running != 0 else { continue }
            var pid: pid_t = 0
            var pidSize = UInt32(MemoryLayout<pid_t>.size)
            var pidAddress = AudioObjectPropertyAddress(mSelector: kAudioProcessPropertyPID,
                                                        mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
            guard AudioObjectGetPropertyData(process, &pidAddress, 0, nil, &pidSize, &pid) == noErr else { return nil }
            if pid == me { continue }
            let bundle = NSRunningApplication(processIdentifier: pid)?.bundleIdentifier ?? ""
            if bundle.hasPrefix("com.karanvirkang.remy") { continue }
            OfferAlerts.log.notice("mic_in_use_elsewhere bundle=\(bundle, privacy: .public)")
            return true
        }
        return false
    }
}

/// The one delegate for Remy's notifications: timers ring with a sound; an offer's Open shows it in Home.
@MainActor
final class NotificationRouter: NSObject, UNUserNotificationCenterDelegate {
    static let shared = NotificationRouter()
    var onOpenOffer: ((String) -> Void)?
    var onOpenNeeds: ((NeedsAlerts.Target) -> Void)?
    var onReminder: ((Reminder, ReminderAlerts.Press) -> Void)?

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async
        -> UNNotificationPresentationOptions {
        [OfferAlerts.category, NeedsAlerts.category].contains(notification.request.content.categoryIdentifier) ? [.banner, .list] : [.banner, .list, .sound]
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        if let target = NeedsAlerts.target(response.actionIdentifier, response.notification.request.content) {
            return await MainActor.run { self.onOpenNeeds?(target) }
        }
        if let (reminder, press) = ReminderAlerts.press(response.actionIdentifier, response.notification.request.content) {
            return await MainActor.run { self.onReminder?(reminder, press) }
        }
        guard let id = OfferAlerts.offer(response.actionIdentifier, response.notification.request.content) else { return }
        await MainActor.run { self.onOpenOffer?(id) }
    }
}

@MainActor
final class OfferAlerts {
    nonisolated static let log = Logger(subsystem: "com.karanvirkang.remy", category: "alerts")
    nonisolated static let category = "remy.offer"
    nonisolated static let openAction = "open"
    nonisolated static let notNowAction = "notnow"
    private static let prefix = "remy-offer-"
    private static let remembered = 200

    private let permissionAsk = PermissionAsk()
    private var askedNow = false
    private var removed = Set<String>()
    var settings = OfferAlertSettings()
    private(set) var permission = "ask"
    var paused: () -> Bool = { false }
    var conversing: () -> Bool = { false }
    var speak: (String) -> Void = { _ in }
    var moment: (Bool) -> SpeechMoment = { MacMoment.current(conversing: $0) }
    var now: () -> Date = Date.init
    var authorizationStatus: @MainActor () async -> UNAuthorizationStatus = {
        await UNUserNotificationCenter.current().notificationSettings().authorizationStatus
    }
    var requestAuthorization: @MainActor () async -> Bool = {
        (try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound])) == true
    }
    var post: @MainActor (OfferAlert, _ quiet: Bool, _ added: @escaping @MainActor @Sendable () -> Void) -> Void = { alert, quiet, added in
        let request = UNNotificationRequest(identifier: prefix + alert.id, content: content(alert, quiet: quiet), trigger: nil)
        UNUserNotificationCenter.current().add(request) { error in
            if let error { log.error("offer_alert_failed \(error.localizedDescription, privacy: .public)") }
            Task { @MainActor in added() }
        }
    }
    var retract: (String) -> Void = { key in
        Task {
            let center = UNUserNotificationCenter.current()
            let delivered = await center.deliveredNotifications()
            let ids = delivered.map(\.request).filter {
                $0.content.categoryIdentifier == OfferAlerts.category && $0.content.userInfo["connection_key"] as? String == key
            }.map(\.identifier)
            if !ids.isEmpty { center.removeDeliveredNotifications(withIdentifiers: ids) }
        }
    }

    var snapshot: SettingsSnapshot.OfferAlertSnapshot {
        .init(notify: settings.notify, speak: settings.speak, quietNights: settings.quietNights, permission: permission,
              focusReadable: FocusFiles.current() != .unknown)
    }

    func refreshPermission() async { permission = await Self.permission() }

    static func register() {
        let center = UNUserNotificationCenter.current()
        center.delegate = NotificationRouter.shared
        center.setNotificationCategories([UNNotificationCategory(
            identifier: category,
            actions: [UNNotificationAction(identifier: openAction, title: "Open", options: [.foreground]),
                      UNNotificationAction(identifier: notNowAction, title: "Not now", options: [])],
            intentIdentifiers: [], options: []), NeedsAlerts.notificationCategory, ReminderAlerts.notificationCategory])
    }

    /// The offer a notification response opens: its body or Open. Not now and dismissing open nothing.
    nonisolated static func offer(_ action: String, _ content: UNNotificationContent) -> String? {
        guard content.categoryIdentifier == category, action == UNNotificationDefaultActionIdentifier || action == openAction else { return nil }
        return content.userInfo["offer"] as? String
    }

    /// Takes the brain's `offer.alert` frames; anything else is Home's.
    @discardableResult
    func fromBrain(_ frame: [String: Any]) -> Bool {
        if frame["type"] as? String == "apps" {
            var removals = frame["removals"] as? [Any] ?? []
            if let removal = frame["removed"] { removals.append(removal) }
            for case let removal as [String: Any] in removals {
                guard let key = removal["key"] as? String, !key.isEmpty else { continue }
                removed.insert(key)
                retract(key)
            }
            return false
        }
        guard frame["type"] as? String == "offer.alert" else { return false }
        guard let alert = OfferAlert(frame), isCurrent(alert), firstTime(alert.id) else { return true }
        let date = now()
        let quiet = settings.quietNights && SpeechGate.night(date)
        Self.log.notice("offer_alert kind=\(alert.kind.rawValue, privacy: .public) speak=\(alert.speak, privacy: .public)")
        if settings.notify {
            Task { await notify(alert, quiet: quiet) }
        }
        if alert.speak, settings.speak {
            if let reason = spokenToday(date) >= SpeechGate.perDay ? "cap" : SpeechGate.refusal(moment(conversing()), quietNights: settings.quietNights) {
                Self.log.notice("offer_alert_silent reason=\(reason, privacy: .public)")
            } else {
                countSpoken(date)
                speak(alert.spokenLine)
            }
        }
        return true
    }

    private func firstTime(_ id: String) -> Bool {
        var seen = settings.defaults.stringArray(forKey: OfferAlertSettings.seenKey) ?? []
        guard !seen.contains(id) else { return false }
        seen.append(id)
        settings.defaults.set(Array(seen.suffix(Self.remembered)), forKey: OfferAlertSettings.seenKey)
        return true
    }

    private static func day(_ date: Date) -> String {
        let parts = Calendar.current.dateComponents([.year, .month, .day], from: date)
        return "\(parts.year ?? 0)-\(parts.month ?? 0)-\(parts.day ?? 0)"
    }

    private func spokenToday(_ date: Date) -> Int {
        let said = settings.defaults.dictionary(forKey: OfferAlertSettings.spokenKey)
        return said?["day"] as? String == Self.day(date) ? said?["count"] as? Int ?? 0 : 0
    }

    private func countSpoken(_ date: Date) {
        settings.defaults.set(["day": Self.day(date), "count": spokenToday(date) + 1], forKey: OfferAlertSettings.spokenKey)
    }

    private func isCurrent(_ alert: OfferAlert) -> Bool {
        if let key = alert.connectionKey, removed.contains(key) { return false }
        return !paused()
    }

    /// Posts one offer. The first time there's something worth notifying about is when Remy asks to notify, once.
    func notify(_ alert: OfferAlert, quiet: Bool) async {
        guard await allowed({ self.isCurrent(alert) }) else { return }
        post(alert, quiet) { [weak self] in
            if let self, let key = alert.connectionKey, self.removed.contains(key) { self.retract(key) }
        }
    }

    /// Whether he lets Remy notify him about something still `wanted`, asking macOS the one time it may. With `always` the
    /// switch for offers doesn't count, and he is asked once more in a run that finds macOS never got an answer.
    func allowed(_ wanted: @MainActor () -> Bool, always: Bool = false) async -> Bool {
        guard wanted(), always || settings.notify else { return false }
        switch await authorizationStatus() {
        case .authorized, .provisional, .ephemeral: break
        case .notDetermined:
            guard wanted(), always || settings.notify else { return false }
            let granted = await permissionAsk.answer(mayAsk: {
                guard !askedNow, always || !settings.defaults.bool(forKey: OfferAlertSettings.askedKey) else { return false }
                askedNow = true
                settings.defaults.set(true, forKey: OfferAlertSettings.askedKey)
                return true
            }, ask: requestAuthorization)
            guard granted else { return false }
        default: return false
        }
        return wanted() && (always || settings.notify)
    }

    static func content(_ alert: OfferAlert, quiet: Bool) -> UNMutableNotificationContent {
        let content = UNMutableNotificationContent()
        content.title = alert.heading
        content.subtitle = alert.title
        if let detail = alert.detail { content.body = detail.count > 160 ? String(detail.prefix(159)) + "…" : detail }
        content.categoryIdentifier = category
        content.threadIdentifier = category
        content.userInfo = ["offer": alert.id]
        if let key = alert.connectionKey { content.userInfo["connection_key"] = key }
        content.interruptionLevel = quiet ? .passive : .active
        if !quiet { content.sound = .default }
        return content
    }

    /// What Settings shows for notifications: on, off in System Settings, or not asked yet.
    static func permission() async -> String {
        switch await UNUserNotificationCenter.current().notificationSettings().authorizationStatus {
        case .authorized, .provisional, .ephemeral: "on"
        case .notDetermined: "ask"
        default: "off"
        }
    }

    /// Asks for notifications from Settings, where he just turned them on.
    static func ask() async {
        let center = UNUserNotificationCenter.current()
        guard await center.notificationSettings().authorizationStatus == .notDetermined else {
            if let pane = URL(string: "x-apple.systempreferences:com.apple.Notifications-Settings.extension") { NSWorkspace.shared.open(pane) }
            return
        }
        UserDefaults.standard.set(true, forKey: OfferAlertSettings.askedKey)
        _ = try? await center.requestAuthorization(options: [.alert, .sound])
    }
}

/// Notification permission is asked once. Alerts that land while that request is still open wait for its answer, so a
/// burst of offers before he answers isn't lost after he says yes.
@MainActor
final class PermissionAsk {
    private var asking: Task<Bool, Never>?

    func answer(mayAsk: () -> Bool, ask: @escaping @MainActor () async -> Bool) async -> Bool {
        if let asking { return await asking.value }
        guard mayAsk() else { return false }
        let request = Task { await ask() }
        asking = request
        let granted = await request.value
        asking = nil
        return granted
    }
}
