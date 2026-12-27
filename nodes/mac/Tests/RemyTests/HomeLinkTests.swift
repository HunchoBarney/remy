import CoreLocation
import EventKit
import Foundation
import Synchronization
import os
import WebKit
import Testing
@testable import Remy

@MainActor
struct HomeLinkTests {
    private let defaults = UserDefaults(suiteName: "HomeLinkTests-\(UUID().uuidString)")!

    @Test func ticketReceiptsRequireTheBookingAndChosenCalendar() {
        let reference = "Remy ref 012abc"
        #expect(HomeEventKit.matchesBooking(reference, target: "mac:one", calendar: "one", notes: reference))
        #expect(!HomeEventKit.matchesBooking(reference, target: "mac:one", calendar: "two", notes: reference))
        #expect(!HomeEventKit.matchesBooking(reference, target: "mac:one", calendar: "one", notes: "Remy ref 345def"))
        #expect(!HomeEventKit.matchesBooking(reference, target: "mac:one", calendar: "one", notes: nil))
    }

    @Test func aPinIsOnlyTheEventsOwnPlace() {
        func place(_ title: String, _ lat: Double?, _ lon: Double = -122.405818) -> EKStructuredLocation {
            let place = EKStructuredLocation(title: title)
            place.geoLocation = lat.map { CLLocation(latitude: $0, longitude: lon) }
            return place
        }
        #expect(HomeEventKit.pin(of: place("Coit Tower", 37.802374), in: "Coit Tower\n1 Telegraph Hill Blvd") == ["lat": 37.802374, "lon": -122.405818])
        #expect(HomeEventKit.pin(of: place("Coit Tower", 37.802374), in: "Ferry Building") == nil)
        #expect(HomeEventKit.pin(of: place("Coit Tower", nil), in: "Coit Tower") == nil)
        #expect(HomeEventKit.pin(of: place("Coit Tower", 0, 0), in: "Coit Tower") == nil)
        #expect(HomeEventKit.pin(of: nil, in: "Coit Tower") == nil)

        let event = EKEvent(eventStore: EKEventStore())
        event.structuredLocation = place("Coit Tower", 37.802374)
        #expect(HomeEventKit.pin(of: event.structuredLocation, in: event.location ?? "") != nil)
        event.location = "Coit Tower Cafe"
        #expect(HomeEventKit.pin(of: event.structuredLocation, in: event.location ?? "") == nil)
    }

    @Test func anAllDayEventIsKeptOnItsOwnDays() {
        let start = Calendar.current.startOfDay(for: Date(timeIntervalSince1970: 1_800_000_000))
        let midnight = Calendar.current.date(byAdding: .day, value: 1, to: start)!
        #expect(Calendar.current.isDate(HomeEventKit.kept(end: midnight, from: start, allDay: true), inSameDayAs: start))
        #expect(HomeEventKit.kept(end: midnight, from: start, allDay: false) == midnight)
        #expect(HomeEventKit.kept(end: start, from: start, allDay: true) == start)
    }

    @Test func aPlainEventSaysNobodyElseIsOnIt() {
        let event = EKEvent(eventStore: EKEventStore())
        #expect((HomeEventKit.shared(event)["guest_list"] as? [Any])?.isEmpty == true)
        #expect(HomeEventKit.shared(event)["repeats"] == nil)
        event.addRecurrenceRule(EKRecurrenceRule(recurrenceWith: .weekly, interval: 1, end: nil))
        #expect(HomeEventKit.shared(event)["repeats"] as? Bool == true)
    }

    private func home() -> HomeLink {
        let home = HomeLink(brain: BrainLink(tools: NodeTools(consent: LocalConsent())), defaults: defaults)
        home.window.forgetStoredPage = {}
        home.localSignIn = { "install-token-a" }
        return home
    }

    @Test func nativeShowCallsOnlyKnownViewsAndReturnsTheWindowVerdict() async {
        let tools = NodeTools(consent: LocalConsent())
        var called: [HomeWindow.View] = []
        tools.showRemyView = { view, live in
            #expect(live())
            called.append(view)
            return view == .activity ? .failed("Window not visible.") : NodeResult(text: "Verified \(view.title).")
        }

        let unrecognized = await tools.run("remy_show_view", ["view": .string("approve")])
        let visible = await tools.run("remy_show_view", ["view": .string("chat")])
        let hidden = await tools.run("remy_show_view", ["view": .string("activity")])
        #expect(!unrecognized.ok)
        #expect(called == [.chat, .activity])
        #expect(visible.ok && visible.text == "Verified Chat.")
        #expect(!hidden.ok && hidden.error == "Window not visible.")
    }

    @Test func stoppingARunInvalidatesItsPendingNativeNavigation() async {
        let tools = NodeTools(consent: LocalConsent())
        tools.showRemyView = { [weak tools] _, live in
            #expect(live())
            tools?.invalidate()
            #expect(!live())
            return .failed("This request was stopped.")
        }
        let result = await tools.run("remy_show_view", ["view": .string("chat")])
        #expect(!result.ok)
    }

    @Test func regularAppAndWindowCallsCannotTargetRemy() async {
        let tools = NodeTools(consent: LocalConsent())
        let open = await tools.run("open_app", ["name": .string("Remy Home")])
        let show = await tools.run("window", ["action": .string("show_app"), "app": .string("Remy")])
        let list = await tools.run("list_windows", ["app": .string("Remy")])
        #expect([open, show, list].allSatisfy { !$0.ok && $0.error == NodeTools.ownWindowRefusal })
    }

    @Test func aCallAimedAtRemyIsRefusedBeforeTheDriverStarts() async {
        let starts = Mutex(0)
        let host = CuaDaemonHost(mintOverride: {
            starts.withLock { $0 += 1 }
            throw DriverConnectionError.unavailable
        })
        let tools = NodeTools(consent: LocalConsent(), driverHost: host)
        _ = NSApplication.shared
        let hidden = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 80, height: 80), styleMask: [.titled], backing: .buffered, defer: false)
        hidden.isReleasedWhenClosed = false
        hidden.title = "Hidden \(UUID().uuidString)"
        defer { hidden.close() }
        let own = JSONValue.number(Double(ProcessInfo.processInfo.processIdentifier))
        var aimed: [(String, [String: JSONValue])] = [
            ("list_windows", ["app": .string("Remy")]),
            ("launch_app", ["name": .string("Remy.app")]),
            ("run_steps", ["steps": .array([.object(["wait_for": .object(["window": .string(" \(hidden.title) "), "role": .string("AXButton")])])])]),
            ("get_window_state", ["pid": own]),
            ("get_window_state", ["pid": .number(1), "window": .object(["pid": own])]),
            ("run_steps", ["steps": .array([.object(["wait_for": .object(["pid": own])])])]),
            ("run_steps", ["steps": .array([.object(["expect": .array([.object(["pid": own])])])])]),
        ]
        let listed = NSWorkspace.shared.runningApplications.first { $0.processIdentifier == ProcessInfo.processInfo.processIdentifier }
        if let name = listed?.localizedName, name.count > 2 {
            aimed.append(("list_windows", ["app": .string("\(name.dropLast())\n")]))
        }
        for (tool, args) in aimed {
            let result = await tools.run(tool, args)
            #expect(!result.ok && result.error == NodeTools.ownWindowRefusal, "\(tool) \(args)")
        }
        let quoted = JSONValue.string(String(ProcessInfo.processInfo.processIdentifier))
        let typed = JSONValue.object(["kind": .string("window"), "pid": quoted, "window_id": .number(1)])
        let unclear: [(String, [String: JSONValue])] = [
            ("get_window_state", ["pid": quoted]),
            ("click", ["target": typed]),
            ("run_steps", ["steps": .array([.object(["click": .object(["target": typed])])])]),
            ("launch_app", ["name": .string("/Applications/Remy.app")]),
        ]
        for (tool, args) in unclear { #expect(await !tools.run(tool, args).ok, "\(tool) \(args)") }
        await tools.endRun()
        #expect(starts.withLock { $0 } == 0)

        let others: [(String, [String: JSONValue])] = [
            ("list_apps", [:]),
            ("get_window_state", ["pid": .number(1), "window": .string(hidden.title)]),
        ]
        for (tool, args) in others {
            let before = starts.withLock { $0 }
            #expect(await !tools.run(tool, args).ok)
            #expect(starts.withLock { $0 } > before, "\(tool) reaches for the driver")
        }
    }

    private func turns(_ home: HomeLink, who: String, text: String) -> Int {
        home.made.filter { ($0["turn"] as? [String: Any]).map { $0["who"] as? String == who && $0["text"] as? String == text } == true }.count
    }

    @Test func remembersTheCurrentSocketFeaturesWhileHomeIsClosed() {
        let home = home()
        home.fromBrain(.object(["type": .string("features"), "types": .array([.string("usage.get"), .string("billing.test")])]))
        home.fromBrain(.object(["type": .string("ready")]))
        #expect(home.features == ["usage.get", "billing.test"])
        home.connected(false)
        #expect(home.features == nil)
    }

    @Test func mailOfferAcceptIsTypedBeforeForwarding() {
        weak var home: HomeLink?
        var typedAtForward: [String: Bool] = [:]
        var forwardedMailAction: String?
        let link = HomeLink(brain: BrainLink(tools: NodeTools(consent: LocalConsent()))) { message, _ in
            guard let id = message["id"] as? String else { return }
            typedAtForward[id] = home?.isTyped(id)
            if id == "mail-click" { forwardedMailAction = message["mail_action"] as? String }
        }
        home = link

        link.window.onMessage?(["type": "suggestion.act", "id": "mail-click", "suggestion": "mail-offer",
                                "action": "accept", "mail_action": "tracking"])
        link.window.onMessage?(["type": "suggestion.act", "id": "ordinary-click", "suggestion": "ordinary-offer", "action": "accept"])
        link.window.onMessage?(["type": "suggestion.act", "id": "mail-dismiss", "suggestion": "mail-offer",
                                "action": "dismiss", "mail_action": "tracking"])
        link.window.onMessage?(["type": "suggestions.get", "id": "read"])
        link.window.onMessage?(["type": "feed.act", "id": "feed-click", "action": "reply"])

        #expect(typedAtForward == ["mail-click": true, "ordinary-click": false, "mail-dismiss": false, "read": false, "feed-click": true])
        #expect(forwardedMailAction == "tracking")
        #expect(!link.isTyped("mail-offer"))
        #expect(link.isTyped("mail-click"))
        link.replied(id: "mail-click", text: "Tracking found.", state: "done")
        #expect(!link.isTyped("mail-click"))
    }

    @Test func phoneMessagesReachTheBrainUnchanged() {
        var forwarded: [[String: Any]] = []
        let home = HomeLink(brain: BrainLink(tools: NodeTools(consent: LocalConsent())), forward: { message, _ in forwarded.append(message) },
                            defaults: defaults)
        let types = ["phone.get", "phone.set", "phone.ring", "phone.call.shown", "phone.call.get", "phone.call.answer", "phone.call.stop", "phone.call.delete",
                     "phone.call.reply", "phone.request.answer"]
        for type in types {
            home.window.onMessage?(["type": type, "id": "phone-1", "call": "call-1", "yes": true, "action": "shown", "consent": true])
        }
        #expect(forwarded.compactMap { $0["type"] as? String } == types)
        #expect(forwarded.allSatisfy { $0["action"] as? String == "shown" && $0["yes"] as? Bool == true && $0["consent"] as? Bool == true })
        #expect(!home.isTyped("phone-1"))
    }

    @Test func whoopMessagesReachTheBrain() {
        var forwarded: [[String: Any]] = []
        let home = HomeLink(brain: BrainLink(tools: NodeTools(consent: LocalConsent())), forward: { message, _ in forwarded.append(message) },
                            defaults: defaults)
        let types = ["whoop.status", "whoop.connect", "whoop.disconnect", "whoop.day"]
        for type in types { home.window.onMessage?(["type": type, "id": "whoop-1", "removed": true]) }
        #expect(forwarded.compactMap { $0["type"] as? String } == types)
        #expect(forwarded.allSatisfy { $0["removed"] as? Bool == true })
    }

    @Test func clearsTheMailOfferMarkerWhenItCannotComplete() throws {
        var failed: (() -> Void)?
        let home = HomeLink(brain: BrainLink(tools: NodeTools(consent: LocalConsent()))) { _, onFailure in failed = onFailure }
        func accept(_ id: String) {
            home.window.onMessage?(["type": "suggestion.act", "id": id, "action": "accept", "mail_action": "tracking"])
            #expect(home.isTyped(id))
        }

        accept("send-failed")
        let fail = try #require(failed)
        fail()
        #expect(!home.isTyped("send-failed"))

        accept("refused")
        home.fromBrain(.object(["type": .string("error"), "id": .string("refused")]))
        #expect(!home.isTyped("refused"))

        accept("socket-closed")
        home.window.onMessage?(["type": "feed.act", "id": "feed-click", "action": "reply"])
        home.connected(false)
        #expect(!home.isTyped("socket-closed"))
        #expect(home.isTyped("feed-click"))
    }

    @Test func keepsRecentReceiptsWhileHomeIsClosedAndForgetsThemOnAccountChange() {
        let home = home()
        home.held = { true }
        func receipt(_ id: Int, at: Int) {
            home.fromBrain(.object(["type": .string("activity"), "item": .object([
                "id": .string("receipt-\(id)"), "at": .number(Double(at)),
            ])]))
        }
        for id in 0...200 { receipt(id, at: id) }
        receipt(200, at: 201)
        receipt(201, at: 0)
        #expect(home.activity.compactMap { $0["id"] as? String } == (1...200).reversed().map { "receipt-\($0)" })
        #expect(home.activity.first?["at"] as? Double == 201)
        home.accountChanged()
        #expect(home.activity.isEmpty)
    }

    @Test func signingOutMakesTheSavedHomeUnusableBeforeItIsPurged() {
        let home = home()
        let before = home.savedHomeKey()
        #expect(before != nil)
        home.held = { true }
        var keyAtPurge: String?? = .none
        home.window.forgetStoredPage = { keyAtPurge = .some(self.defaults.string(forKey: "RemySavedHomeKey")) }
        home.accountChanged()
        #expect(keyAtPurge == .some(nil))
        home.held = { false }
        #expect(home.savedHomeKey() != before)
    }

    @Test func noLocalSignInGetsNoKeyAtLaunch() {
        let home = home()
        let before = home.savedHomeKey()
        #expect(before != nil)
        home.localSignIn = { nil }
        #expect(home.savedHomeKey() == nil)
        #expect(HomeWindow.savedHomeKeyScript(home.savedHomeKey()).source == "window.remyHomeKey = null;")
    }

    @Test func activityReplayFollowsTheSavedHomeKey() {
        let home = home()
        let a = home.savedHomeKey()
        home.rememberActivity(["id": "mac-a", "at": 1, "app": "Calendar"])
        let replay = home.activityFrame()
        #expect(replay["home"] as? String == a)
        #expect((replay["items"] as? [[String: Any]])?.count == 1)
        #expect(home.savedHomeKey() == a)
        #expect(home.activity.count == 1)

        home.localSignIn = { "other-sign-in" }
        let b = home.savedHomeKey()
        #expect(b != nil && b != a)
        #expect(home.activity.isEmpty)
        let item: [String: Any] = ["id": "mac-b", "at": 2, "app": "Reminders"]
        home.rememberActivity(item)
        #expect(home.activityFrame(item)["home"] as? String == b)
        let next = home.activityFrame()
        #expect(next["home"] as? String == b)
        #expect((next["items"] as? [[String: Any]])?.compactMap { $0["id"] as? String } == ["mac-b"])
    }

    @Test(arguments: [false, true])
    func suspendedReminderOnlyWritesForItsOriginalHome(rotate: Bool) async throws {
        let home = HomeLink(brain: BrainLink(tools: NodeTools(consent: LocalConsent())), defaults: defaults,
                            eventKit: HomeEventKit(defaults: defaults, access: false))
        home.localSignIn = { "install-token-a" }
        let owner = try #require(home.savedHomeKey())
        let epoch = home.homeEpoch
        var writes = 0
        await home.addReminder("request", epoch: epoch, key: "card", owner: owner, load: {
            await Task { @MainActor in
                if rotate { home.localSignIn = { "install-token-b" } }
                _ = home.savedHomeKey()
            }.value
            return []
        }) { _ in
            writes += 1
            return HomeEventKit.Made(text: "Synthetic reminder", id: "mac:synthetic", existing: false, verified: true)
        }

        #expect(home.homeEpoch == epoch)
        let frame = home.activityFrame()
        let current = try #require(frame["home"] as? String)
        let items = try #require(frame["items"] as? [[String: Any]])
        if rotate {
            #expect(current != owner)
            #expect(writes == 0)
            #expect(home.receipt("card") == nil)
            #expect(home.activity.isEmpty && items.isEmpty)
        } else {
            #expect(current == owner)
            #expect(writes == 1)
            let receipt = try #require(home.receipt("card"))
            #expect(receipt["id"] as? String == "mac:synthetic")
            let activity = try #require(receipt["activity"] as? String)
            #expect(items.count == 1)
            #expect(items.first?["id"] as? String == activity)
        }
    }

    @Test func anotherLocalSignInNeverGetsTheOldKey() {
        let home = home()
        let a = home.savedHomeKey()
        #expect(a != nil && home.savedHomeKey() == a)
        home.localSignIn = { "install-token-b" }
        let b = home.savedHomeKey()
        #expect(b != nil && b != a)
        home.localSignIn = { "install-token-a" }
        #expect(home.savedHomeKey() != a)
        #expect(defaults.dictionaryRepresentation().values.compactMap { $0 as? String }.allSatisfy { !$0.contains("install-token") })
    }

    @Test func theHarnessHomeNeverReadsThisMacsSignIn() {
        let staged = HomeLink.staged(brain: BrainLink(tools: NodeTools(consent: LocalConsent())))
        #expect(staged.localSignIn() == nil)
        #expect(staged.held?() == true)
        #expect(staged.savedHomeKey() == nil)
    }

    @Test func aHomeHeldBySignInShowsNothingSaved() {
        let home = home()
        home.held = { true }
        #expect(home.savedHomeKey() == nil)
        #expect(defaults.string(forKey: "RemySavedHomeKey") == nil)
    }

    @Test func aRevokedHomeForgetsItsSavedHome() {
        let home = home()
        let before = home.savedHomeKey()
        var purged = 0
        home.window.forgetStoredPage = { purged += 1 }
        home.forgetSavedHome()
        #expect(purged == 1)
        #expect(defaults.string(forKey: "RemySavedHomeKey") == nil)
        #expect(home.savedHomeKey() != before)
    }

    @Test func aRevokedHomeForgetsEverythingAPageCouldReplay() {
        let home = home()
        home.held = { true }
        home.requested(id: "home-run", text: "Old title")
        home.fromBrain(.object(["type": .string("activity"), "item": .object(["id": .string("receipt"), "at": .number(1)])]))
        #expect(home.runs["home-run"] != nil)
        #expect(!home.activity.isEmpty)
        home.forgetSavedHome()
        #expect(home.runs.isEmpty)
        #expect(home.made.isEmpty)
        #expect(home.activity.isEmpty)
        home.savedHome(account: "acct_a")
        home.requested(id: "next-run", text: "Current title")
        home.savedHome(account: "acct_b")
        #expect(home.runs.isEmpty)
    }

    @Test func anotherAccountNeverSeesTheSavedHome() {
        let home = home()
        var purged = 0
        home.window.forgetStoredPage = { purged += 1 }
        home.savedHome(account: "acct_a")
        let a = home.savedHomeKey()
        home.savedHome(account: "acct_a")
        #expect(purged == 0 && home.savedHomeKey() == a)
        home.savedHome(account: "acct_b")
        #expect(purged == 1)
        #expect(home.savedHomeKey() != a)
    }

    @Test func theOpenPageHearsTheKeyOfTheHomeSignedInTo() {
        let home = home()
        var keys: [String?] = []
        home.window.sendHomeKey = { keys.append($0) }
        home.savedHome(account: "acct_a")
        let a = home.savedHomeKey()
        #expect(keys == [a])
        home.savedHome(account: "acct_b")
        #expect(keys == [a, home.savedHomeKey()])
        #expect(keys.first != keys.last)
        home.held = { true }
        home.savedHome(account: "acct_b")
        #expect(keys.count == 2)
    }

    @Test func thePageReadsTheSavedHomeKeyAsJSON() {
        #expect(HomeWindow.savedHomeKeyScript("k\"1").source == "window.remyHomeKey = \"k\\\"1\";")
        #expect(HomeWindow.savedHomeKeyScript(nil).source == "window.remyHomeKey = null;")
    }

    @Test func aCommandThatWorkedOnTheMacShowsOnce() {
        let home = home()
        home.ranOnMac(id: "mac-1", text: "Open Messages", reply: "Messages is in front.", ok: true)
        #expect(turns(home, who: "you", text: "Open Messages") == 1)
        #expect(turns(home, who: "remy", text: "Messages is in front.") == 1)
    }

    /// It failed on the Mac, so Live took the same breath and delegated it: Home shows it once, from Live's turn.
    @Test func aCommandThatFailedOnTheMacShowsOnceFromLive() {
        let home = home()
        home.ranOnMac(id: "mac-2", text: "Open Messages", reply: "That didn't work: There's no app called Messages on this Mac.", ok: false)
        #expect(home.made.isEmpty)
        home.requested(id: "d1", text: "Open Messages")
        home.replied(id: "d1", text: "I couldn't find Messages.", state: "error")
        #expect(turns(home, who: "you", text: "Open Messages") == 1)
        #expect(turns(home, who: "remy", text: "That didn't work: There's no app called Messages on this Mac.") == 0)
    }

    @Test func aHeldHomeNeverLooksUpTheAccount() async throws {
        let staged = HomeLink.staged()
        var stagedLookups = 0
        staged.accountDetails = { stagedLookups += 1; return nil }
        staged.window.onMessage?(["type": "hello"])
        staged.accountChanged()

        let open = HomeLink(brain: BrainLink(tools: NodeTools(consent: LocalConsent())), defaults: defaults,
                            eventKit: HomeEventKit(defaults: defaults, access: false))
        open.window.forgetStoredPage = {}
        var openLookups = 0
        open.accountDetails = { openLookups += 1; return nil }
        open.accountChanged()
        let deadline = ContinuousClock.now + .seconds(2)
        while openLookups == 0, ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(10)) }
        try await Task.sleep(for: .milliseconds(50))

        #expect(openLookups == 1)
        #expect(stagedLookups == 0)
    }

    @Test func theStagedHomeReadsNoCalendarOrReminders() {
        let eventKit = HomeEventKit(defaults: privateDefaults(), access: false)
        #expect(!eventKit.calendarAllowed && !eventKit.remindersAllowed)
        #expect(eventKit.observe {} == nil)
        #expect((eventKit.calendar(from: 0, to: Int.max)["events"] as? [Any])?.isEmpty == true)
        #expect(throws: HomeError.self) { try eventKit.save(event: ["start": 0.0, "end": 1.0], id: nil) }
    }

    @Test func macOSIsAskedOnceAboutCalendarAndRemindersUntilAskedToLookAgain() async {
        let mac = OSAllocatedUnfairLock(initialState: (asked: 0, access: HomeEventKit.Access(calendar: true)))
        let eventKit = HomeEventKit(defaults: privateDefaults(), ask: { mac.withLock { $0.asked += 1; return $0.access } })
        #expect(eventKit.access == nil)
        async let one: Void = eventKit.ready()
        async let other: Void = eventKit.ready()
        _ = await (one, other)
        #expect(eventKit.calendarAllowed && !eventKit.remindersAllowed)
        #expect(mac.withLock { $0.asked } == 1)

        mac.withLock { $0.access = .init(reminders: true) }
        #expect(eventKit.calendarAllowed)
        await eventKit.recheck()
        #expect(!eventKit.calendarAllowed && eventKit.remindersAllowed)
        #expect(mac.withLock { $0.asked } == 2)
    }

    @Test @MainActor func anOlderLoginAnswerNeverReplacesHisOwnChange() async {
        let (asked, asking) = AsyncStream.makeStream(of: Void.self)
        let answer = DispatchSemaphore(value: 0)
        let older = Task {
            await OpenAtLogin.check(asking: {
                asking.finish()
                answer.wait()
                return .off
            })
        }
        for await _ in asked {}
        OpenAtLogin.learn(.on)
        answer.signal()
        let changed = await older.value
        #expect(!changed)
        #expect(OpenAtLogin.known == .on)
        let later = await OpenAtLogin.check(asking: { .off })
        #expect(later)
        #expect(OpenAtLogin.known == .off)
    }

    private func privateDefaults() -> UserDefaults {
        UserDefaults(suiteName: "remy.home.staged.\(UUID().uuidString)")!
    }
}
