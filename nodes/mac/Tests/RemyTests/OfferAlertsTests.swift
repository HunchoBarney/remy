import Foundation
import Testing
import UserNotifications
@testable import Remy

@MainActor
struct OfferAlertsTests {
    private static func frame(_ id: String = "gmail.next:gmail:1", kind: String = "trip", title: String = "Flight to Vancouver PNR A2D7Q9",
                              speak: Bool = true) -> [String: Any] {
        ["type": "offer.alert", "alert": kind, "speak": speak,
         "suggestion": ["id": id, "title": title, "detail": "Confirmed flight on Dec 20. Add to calendar?"]]
    }

    private static let away = SpeechMoment(idleSeconds: 300, screenLocked: false, displayAsleep: false, focus: .off,
                                           micInUseElsewhere: false, night: false, conversing: false)

    private final class Harness {
        var posted: [(OfferAlert, Bool)] = []
        var said: [String] = []
    }

    private func make(moment: SpeechMoment = away, paused: Bool = false) -> (OfferAlerts, Harness) {
        let alerts = OfferAlerts()
        let harness = Harness()
        alerts.settings = OfferAlertSettings(defaults: UserDefaults(suiteName: "offer-alerts-\(UUID().uuidString)")!)
        alerts.moment = { _ in moment }
        alerts.paused = { paused }
        alerts.authorizationStatus = { .authorized }
        alerts.requestAuthorization = { Issue.record("Unexpected permission request"); return false }
        alerts.retract = { _ in Issue.record("Unexpected notification retraction") }
        alerts.post = { alert, quiet, added in
            harness.posted.append((alert, quiet))
            added()
        }
        alerts.speak = { harness.said.append($0) }
        alerts.now = { Calendar.current.date(bySettingHour: 14, minute: 0, second: 0, of: Date(timeIntervalSince1970: 1_797_000_000))! }
        return (alerts, harness)
    }

    private func settle() async { for _ in 0..<5 { await Task.yield() } }

    @Test func removalRetractsOnlyThatConnectionsNotificationsAndIgnoresLateAlerts() async {
        let (alerts, harness) = make()
        let work = String(repeating: "a", count: 64)
        let personal = String(repeating: "b", count: 64)
        var removed: [String] = []
        alerts.retract = { removed.append($0) }
        func send(_ id: String, _ key: String) {
            var frame = Self.frame(id, speak: false)
            frame["connection_key"] = key
            alerts.fromBrain(frame)
        }
        send("first", work)
        send("second", personal)
        await settle()
        #expect(!alerts.fromBrain(["type": "apps", "removed": ["slug": "gmail", "key": work], "apps": []]))
        send("late", work)
        send("third", personal)
        await settle()
        #expect(removed == [work])
        #expect(harness.posted.map { $0.0.id }.sorted() == ["first", "second", "third"])
    }

    @Test(arguments: [false, true])
    func removalWhileCheckingPermissionPreventsEnqueueButNotSiblingAlerts(duringPrompt: Bool) async throws {
        let (alerts, harness) = make()
        let work = String(repeating: "a", count: 64)
        let personal = String(repeating: "b", count: 64)
        var removed: [String] = []
        alerts.retract = { removed.append($0) }
        let removal = ["slug": "gmail", "key": work]
        alerts.authorizationStatus = { [unowned alerts] in
            if duringPrompt { return .notDetermined }
            alerts.fromBrain(["type": "apps", "removed": removal, "apps": []])
            return .authorized
        }
        alerts.requestAuthorization = { [unowned alerts] in
            alerts.fromBrain(["type": "apps", "id": "readback", "removals": [removal], "apps": []])
            return true
        }
        var frame = Self.frame("work", speak: false)
        frame["connection_key"] = work
        let pending = try #require(OfferAlert(frame))
        await alerts.notify(pending, quiet: false)
        #expect(removed == [work])
        #expect(harness.posted.isEmpty)

        alerts.authorizationStatus = { .authorized }
        var sibling = Self.frame("personal", speak: false)
        sibling["connection_key"] = personal
        let active = try #require(OfferAlert(sibling))
        await alerts.notify(active, quiet: false)
        #expect(harness.posted.map { $0.0.connectionKey } == [personal])
    }

    @Test func inventoryRemovalsFenceEveryRemovedAccountBeforeSpeechOrEnqueue() async {
        let (alerts, harness) = make()
        var removed: [String] = []
        alerts.retract = { removed.append($0) }
        let removals = ["work", "school"].map { ["slug": "gmail", "key": $0] }
        #expect(!alerts.fromBrain(["type": "apps", "id": "readback", "removals": removals, "apps": []]))
        for key in ["work", "school", "personal"] {
            var frame = Self.frame(key, title: key)
            frame["connection_key"] = key
            alerts.fromBrain(frame)
        }
        await settle()
        #expect(removed.sorted() == ["school", "work"])
        #expect(harness.posted.map { $0.0.id } == ["personal"])
        #expect(harness.said == ["Heads up, a trip: personal. It's in Home."])
    }

    @Test func removalAfterEnqueueRetractsAgainWhenTheAddCompletes() async throws {
        let (alerts, _) = make()
        var removed: [String] = []
        alerts.retract = { removed.append($0) }
        alerts.post = { [unowned alerts] _, _, added in
            alerts.fromBrain(["type": "apps", "removed": ["slug": "gmail", "key": "work"]])
            #expect(removed == ["work"])
            added()
        }
        var frame = Self.frame("work", speak: false)
        frame["connection_key"] = "work"
        let pending = try #require(OfferAlert(frame))
        await alerts.notify(pending, quiet: false)
        #expect(removed == ["work", "work"])
    }

    @Test func anAlertFrameParsesAndAnythingElseIsHomes() {
        #expect(OfferAlert(Self.frame())?.kind == .trip)
        #expect(OfferAlert(Self.frame(kind: "nudge")) == nil)
        #expect(OfferAlert(Self.frame(title: "  ")) == nil)
        let (alerts, _) = make()
        #expect(!alerts.fromBrain(["type": "suggestion"]))
        #expect(alerts.fromBrain(["type": "offer.alert", "alert": "bogus"]), "a malformed alert is still kept from Home")
    }

    @Test func theSpokenLineIsShortAndDropsCodes() {
        let line = OfferAlert(Self.frame())!.spokenLine
        #expect(line == "Heads up, a trip: Flight to Vancouver. It's in Home.")
        let long = OfferAlert.spoken(String(repeating: "very long subject ", count: 10))
        #expect(long.count <= 71 && long.hasSuffix("…"))
        #expect(!OfferAlert(Self.frame(kind: "bill", title: "Statement 1234567"))!.spokenLine.contains("1234567"))
    }

    @Test func anImportantOfferNotifiesAndSpeaksOnceWhenHeIsAway() async {
        let (alerts, harness) = make()
        #expect(alerts.fromBrain(Self.frame()))
        #expect(alerts.fromBrain(Self.frame()))
        await settle()
        #expect(harness.posted.count == 1)
        #expect(harness.posted.first?.1 == false)
        #expect(harness.said == ["Heads up, a trip: Flight to Vancouver. It's in Home."])
    }

    @Test func alertsThatLandWhilePermissionIsBeingAskedWaitForTheAnswer() async {
        let ask = PermissionAsk()
        let harness = Harness()
        let answer = AsyncStream<Bool>.makeStream()
        var asked = false
        let mayAsk = { () -> Bool in
            guard !asked else { return false }
            asked = true
            return true
        }
        let request: @MainActor () async -> Bool = {
            harness.said.append("asked")
            for await granted in answer.stream { return granted }
            return false
        }
        let first = Task { await ask.answer(mayAsk: mayAsk, ask: request) }
        await settle()
        let second = Task { await ask.answer(mayAsk: mayAsk, ask: request) }
        await settle()
        answer.continuation.yield(true)
        #expect(await first.value)
        #expect(await second.value, "an alert that arrived mid-request is posted once he says yes")
        #expect(harness.said == ["asked"])
        #expect(!(await ask.answer(mayAsk: mayAsk, ask: request)), "after that one request, Remy never asks again on its own")
        #expect(harness.said == ["asked"])
    }

    @Test func hisOwnRemindersDontFollowTheSwitchForOffersAndAskOnceMoreARunWhenMacOSHasNoAnswer() async {
        let (alerts, harness) = make()
        alerts.settings.notify = false
        #expect(!(await alerts.allowed({ true })))
        #expect(await alerts.allowed({ true }, always: true))
        alerts.settings.defaults.set(true, forKey: OfferAlertSettings.askedKey)
        alerts.authorizationStatus = { .notDetermined }
        alerts.requestAuthorization = {
            harness.said.append("asked")
            return false
        }
        #expect(!(await alerts.allowed({ true }, always: true)))
        #expect(!(await alerts.allowed({ true }, always: true)))
        #expect(harness.said == ["asked"])
    }

    @Test func remySpeaksAtMostThreeTimesADayAndOnlyWhenTheBrainAsks() async {
        let (alerts, harness) = make()
        alerts.fromBrain(Self.frame("a", speak: false))
        for id in ["b", "c", "d", "e"] { alerts.fromBrain(Self.frame(id)) }
        await settle()
        #expect(harness.posted.count == 5)
        #expect(harness.said.count == SpeechGate.perDay)
    }

    @Test func eachSettingAndPauseIsHonored() async {
        let (paused, pausedHarness) = make(paused: true)
        paused.fromBrain(Self.frame())
        let (quiet, quietHarness) = make()
        quiet.settings.notify = false
        quiet.settings.speak = false
        quiet.fromBrain(Self.frame())
        await settle()
        #expect(pausedHarness.posted.isEmpty && pausedHarness.said.isEmpty)
        #expect(quietHarness.posted.isEmpty && quietHarness.said.isEmpty)
    }

    @Test func atNightTheNotificationIsPassiveAndRemyStaysQuiet() async {
        var night = Self.away
        night.night = true
        let (alerts, harness) = make(moment: night)
        alerts.now = { Calendar.current.date(bySettingHour: 23, minute: 0, second: 0, of: Date())! }
        alerts.fromBrain(Self.frame())
        await settle()
        #expect(harness.posted.first?.1 == true)
        #expect(harness.said.isEmpty)
        let content = OfferAlerts.content(harness.posted[0].0, quiet: true)
        #expect(content.interruptionLevel == .passive && content.sound == nil)
        #expect(OfferAlerts.content(harness.posted[0].0, quiet: false).sound != nil)
    }

    @Test func everyMomentRemyCantSpeakIntoIsRefused() {
        var moment = Self.away
        #expect(SpeechGate.refusal(moment, quietNights: true) == nil)
        let cases: [(WritableKeyPath<SpeechMoment, Bool>, String)] = [(\.night, "night"), (\.conversing, "conversing"),
                                                                     (\.screenLocked, "locked"), (\.displayAsleep, "display_asleep")]
        for (path, reason) in cases {
            moment = Self.away
            moment[keyPath: path] = true
            #expect(SpeechGate.refusal(moment, quietNights: true) == reason)
        }
        moment = Self.away
        moment.night = true
        #expect(SpeechGate.refusal(moment, quietNights: false) == nil, "quiet nights off lets it speak at night")
        moment = Self.away
        moment.idleSeconds = 10
        #expect(SpeechGate.refusal(moment, quietNights: true) == "active")
        moment = Self.away
        moment.focus = .on
        #expect(SpeechGate.refusal(moment, quietNights: true) == "focus")
        moment.focus = .unknown
        #expect(SpeechGate.refusal(moment, quietNights: true) == "focus_unknown")
        moment = Self.away
        moment.micInUseElsewhere = true
        #expect(SpeechGate.refusal(moment, quietNights: true) == "call")
        moment.micInUseElsewhere = nil
        #expect(SpeechGate.refusal(moment, quietNights: true) == "call_unknown")
    }

    @Test func nightIsTenToEight() {
        let calendar = Calendar(identifier: .gregorian)
        let at = { (hour: Int) in calendar.date(bySettingHour: hour, minute: 30, second: 0, of: Date())! }
        #expect(SpeechGate.night(at(22), calendar: calendar))
        #expect(SpeechGate.night(at(7), calendar: calendar))
        #expect(!SpeechGate.night(at(8), calendar: calendar))
        #expect(!SpeechGate.night(at(21), calendar: calendar))
    }

    @Test func focusComesFromTheFilesAndUnreadableIsUnknown() {
        let none: [String: Any] = ["data": [["storeAssertionRecords": [] as [Any]]]]
        let manual: [String: Any] = ["data": [["storeAssertionRecords": [["assertionDetails": ["assertionDetailsModeIdentifier": "com.apple.donotdisturb.mode.default"]]]]]]
        let schedule: [String: Any] = ["data": [["modeConfigurations": ["sleep": ["triggers": ["triggers": [[
            "enabledSetting": 2, "timePeriodStartTimeHour": 22, "timePeriodStartTimeMinute": 30, "timePeriodEndTimeHour": 7, "timePeriodEndTimeMinute": 0,
        ]]]]]]]]
        let empty: [String: Any] = ["data": [["modeConfigurations": [String: Any]()]]]
        #expect(FocusFiles.state(assertions: nil, modes: nil, minuteOfDay: 600) == .unknown)
        #expect(FocusFiles.state(assertions: ["other": 1], modes: empty, minuteOfDay: 600) == .unknown)
        #expect(FocusFiles.state(assertions: manual, modes: nil, minuteOfDay: 600) == .on)
        #expect(FocusFiles.state(assertions: none, modes: nil, minuteOfDay: 600) == .unknown)
        #expect(FocusFiles.state(assertions: none, modes: empty, minuteOfDay: 600) == .off)
        #expect(FocusFiles.state(assertions: none, modes: schedule, minuteOfDay: 23 * 60) == .on)
        #expect(FocusFiles.state(assertions: none, modes: schedule, minuteOfDay: 6 * 60) == .on)
        #expect(FocusFiles.state(assertions: none, modes: schedule, minuteOfDay: 12 * 60) == .off)
    }

    @Test func openAndTheBodyOpenTheOfferAndNotNowOpensNothing() {
        let content = OfferAlerts.content(OfferAlert(Self.frame("gmail.next:gmail:9"))!, quiet: false)
        #expect(content.categoryIdentifier == OfferAlerts.category)
        #expect(OfferAlerts.offer(OfferAlerts.openAction, content) == "gmail.next:gmail:9")
        #expect(OfferAlerts.offer(UNNotificationDefaultActionIdentifier, content) == "gmail.next:gmail:9")
        #expect(OfferAlerts.offer(OfferAlerts.notNowAction, content) == nil)
        #expect(OfferAlerts.offer(UNNotificationDismissActionIdentifier, content) == nil)
        let timer = UNMutableNotificationContent()
        timer.userInfo = ["offer": "x"]
        #expect(OfferAlerts.offer(OfferAlerts.openAction, timer) == nil)
    }

    @Test func aReplysItemsAreSpokenOnlyBeforeTheyExpire() {
        let now = Date(timeIntervalSince1970: 1_797_000_000)
        let speak: JSONValue = .object(["mode": .string("items"), "text": .string("Two things."), "expires_at": .number(now.timeIntervalSince1970 * 1000 + 1000)])
        #expect(LocalSpeech.items(speak, now: now) == "Two things.")
        #expect(LocalSpeech.items(speak, now: now.addingTimeInterval(2)) == nil)
        #expect(LocalSpeech.items(.object(["mode": .string("count"), "text": .string("x"), "expires_at": .number(.infinity)]), now: now) == nil)
        #expect(LocalSpeech.items(nil, now: now) == nil)
    }

    @Test func theBrainLinkHandsItemsToLocalSpeechAndLiveGetsAQuietReply() {
        let brain = BrainLink(tools: NodeTools(consent: LocalConsent()))
        var replies: [(String, Bool)] = []
        var spoken: [(String, String)] = []
        brain.onReply = { id, text, _, _, quiet, _ in replies.append((text, quiet)) }
        brain.onLocalSpeech = { id, items, _ in spoken.append((id, items)) }
        let expires = Date().timeIntervalSince1970 * 1000 + 60_000
        brain.handle(.object(["type": .string("reply"), "id": .string("r1"), "text": .string("I found 2 things for you to check in Home."), "state": .string("done"),
                              "speak": .object(["mode": .string("items"), "text": .string("Two things. First, a trip."), "expires_at": .number(expires)])]))
        brain.handle(.object(["type": .string("reply"), "id": .string("r2"), "text": .string("Done."), "state": .string("done")]))
        #expect(replies.map(\.1) == [true, false])
        #expect(spoken.map(\.1) == ["Two things. First, a trip."])
        #expect(replies.allSatisfy { !$0.0.contains("trip") })
    }

    @Test func theBriefingWaitsForAnotherRequestsSpokenAnswerInsteadOfClosingLiveOverIt() {
        let voice = Voice(broker: HostedLiveSessions(baseURL: URL(string: "https://example.invalid")!, installToken: { throw CancellationError() }))
        var local: [String] = []
        voice.working = ["timer"]
        voice.briefing("Two things. First, a trip.", pointer: "I found 2 things for you to check in Home.") { local.append($0) }
        #expect(local.isEmpty)
        voice.working = []
        voice.briefing("Two things. First, a trip.", pointer: "I found 2 things for you to check in Home.") { local.append($0) }
        #expect(local == ["Two things. First, a trip."])
    }

    @Test func aBusyBriefingGivesLiveOnlyThePointerNeverTheItems() {
        let items = "Two things. First, your flight to Vancouver PNR A2D7Q9."
        let pointer = "I found 2 things for you to check in Home."
        #expect(Voice.Briefing(items: items, pointer: pointer, busy: true) == .live(pointer))
        #expect(Voice.Briefing(items: items, pointer: pointer, busy: false) == .local(items))
        guard case .live(let line) = Voice.Briefing(items: items, pointer: pointer, busy: true) else {
            Issue.record("busy went local")
            return
        }
        #expect(!line.contains("Vancouver") && !line.contains("A2D7Q9"))
    }

    @Test func homeSettingsTurnTheAlertSwitches() {
        let home = HomeLink(brain: BrainLink(tools: NodeTools(consent: LocalConsent())))
        var turned: [(SettingsSnapshot.Key, Bool)] = []
        home.setNative = { turned.append(($0, $1)) }
        home.window.onMessage?(["type": "settings.set", "id": "1", "key": "alerts_notify", "on": false])
        home.window.onMessage?(["type": "settings.set", "id": "2", "key": "alerts_speak", "on": false])
        home.window.onMessage?(["type": "settings.set", "id": "3", "key": "alerts_quiet_nights", "on": true])
        #expect(turned.map(\.0) == [.alertsNotify, .alertsSpeak, .alertsQuietNights])
        let fields = SettingsSnapshot(mac: "Mac", version: nil, login: .off, crashReports: false, floating: true, menuEvents: true,
                                      alerts: .init(notify: true, speak: false, quietNights: true, permission: "off", focusReadable: false)).fields
        let alerts = fields["alerts"] as? [String: Any]
        #expect(alerts?["speak"] as? Bool == false && alerts?["permission"] as? String == "off" && alerts?["focus_readable"] as? Bool == false)
    }
}
