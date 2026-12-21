import CoreGraphics
import Foundation
import Testing
@testable import Remy

/// KAR-439's first run: the Email step, Gmail's scan in it, the picker after it, and the spoken count.
@MainActor
struct OnboardingEmailTests {
    private func defaults() -> UserDefaults {
        UserDefaults(suiteName: "remy.onboarding.email.\(UUID().uuidString)")!
    }

    /// The model on its email step, with a brain that records what it's sent.
    private func atEmail(_ defaults: UserDefaults, checked: Bool = true) -> (Onboarding, Box) {
        let model = Onboarding(check: { _ in true }, prompts: { _ in false }, defaults: defaults)
        let box = Box()
        model.apps.send = { message, _ in box.sent.append(message) }
        model.apps.open = { _ in }
        model.steps = Onboarding.plan(account: .signedIn, missing: [.microphone], resuming: false)
        model.index = 1
        model.apps.refresh(email: true)
        if checked, let id = box.sent.last?["id"] as? String {
            model.apps.fromBrain(["type": "apps", "id": id, "apps": []])
            box.sent.removeAll()
        }
        return (model, box)
    }

    private final class Box {
        var sent: [[String: Any]] = []
    }

    private final class FakeSpeech: LocalSpeaking {
        var spoken: [String] = []
        var speaking = false
        func speak(_ text: String) { spoken.append(text) }
    }

    private func frame(_ state: String, scan: String = "s1", read: Int = 896, found: Int = 1, retry: Bool = false, id: String? = nil,
                       speak: (mode: String, text: String)? = nil, foundBy: [String: Int] = [:]) -> JSONValue {
        var fields: [String: JSONValue] = [
            "type": .string("scan"), "scan": .string(scan), "source": .string("gmail"), "state": .string(state),
            "read": .number(Double(read)), "found": .number(Double(found)), "window_days": .number(14),
            "started_at": .number(1_765_400_000_000), "connected_at": .number(1_765_399_990_000), "deadline_at": .number(1_765_400_120_000),
        ]
        if let id { fields["id"] = .string(id) }
        if retry { fields["retry"] = .bool(true) }
        if found > 0 { fields["first_offer_at"] = .number(1_765_400_030_000) }
        if let speak { fields["speak"] = .object(["mode": .string(speak.mode), "text": .string(speak.text)]) }
        if !foundBy.isEmpty { fields["found_by"] = .object(foundBy.mapValues { .number(Double($0)) }) }
        return .object(fields)
    }

    // MARK: plan

    @Test func emailFollowsThePermissionsAndThePickerFollowsIt() {
        #expect(Onboarding.plan(account: .signedOut, missing: [.microphone], resuming: false)
                == [.signIn, .permission(.microphone), .email, .watch, .apps, .devices, .hello])
        #expect(Onboarding.plan(account: .signedOut, missing: [.microphone], resuming: false, emailConnected: true)
                == [.signIn, .permission(.microphone), .watch, .apps, .devices, .hello])
        #expect(Onboarding.plan(account: .signedIn, missing: [], resuming: false, emailConnected: true).isEmpty)
        #expect(Onboarding.Step(key: "email") == .email)
        #expect(Onboarding.Step(key: "watch") == .watch)
        #expect(Onboarding.Step.email.shortName == "Email")
    }

    @Test func aRelaunchComesBackToEmailUnlessGmailConnectedSince() {
        #expect(Onboarding.plan(account: .signedIn, missing: [], resuming: true, at: .email) == [.email, .watch, .apps, .devices, .hello])
        #expect(Onboarding.plan(account: .signedIn, missing: [], resuming: true, at: .email, emailConnected: true) == [.watch, .apps, .devices, .hello])
        #expect(Onboarding.plan(account: .signedIn, missing: [], resuming: true, at: .watch) == [.watch, .apps, .devices, .hello])
        #expect(Onboarding.plan(account: .signedIn, missing: [], resuming: true, at: .apps) == [.apps, .devices, .hello])
        let saved = defaults()
        saved.set(Onboarding.Step.email.key, forKey: Onboarding.stepKey)
        saved.set(true, forKey: Onboarding.doneKey)
        #expect(Onboarding.steps(account: .signedIn, defaults: saved, appOnly: false).contains(.email))
        saved.set(true, forKey: Onboarding.emailConnectedKey)
        #expect(!Onboarding.steps(account: .signedIn, defaults: saved, appOnly: false).contains(.email))
    }

    // MARK: the step

    @Test func skipForNowMovesOnAndMarksHomesConnectCard() {
        let store = defaults()
        let (model, _) = atEmail(store)
        #expect(model.step == .email)
        #expect(!store.bool(forKey: Onboarding.connectEmailKey))
        model.skipEmail()
        #expect(model.step == .watch)
        #expect(store.bool(forKey: Onboarding.connectEmailKey))
        #expect(store.string(forKey: Onboarding.stepKey) == "watch")
    }

    @Test(arguments: ["skip", "close", "disconnect"])
    func leavingEmailRetiresTheBrowserAttempt(_ exit: String) throws {
        let (model, box) = atEmail(defaults())
        var opened: [URL] = []
        model.apps.open = { opened.append($0) }
        model.connectEmail()
        let old = try #require(box.sent.last?["id"] as? String)
        #expect(model.apps.state("gmail") == .opening)
        switch exit {
        case "skip": model.skipEmail()
        case "close": model.closed()
        default: model.disconnected()
        }
        #expect(model.apps.state("gmail") == .idle)
        #expect(model.apps.fromBrain(["type": "apps.connect", "id": old, "url": "https://example.com/late"]))
        #expect(opened.isEmpty)
        #expect(model.apps.note == nil)
    }

    @Test func continuingAfterGmailConnectsKeepsTheCompletedGrant() {
        let (model, _) = atEmail(defaults())
        model.connectEmail()
        model.apps.fromBrain(["type": "apps", "apps": [["slug": "gmail", "status": "connected"]]])
        model.advance()
        #expect(model.step == .watch)
        #expect(model.apps.state("gmail") == .connected)
    }

    @Test func aGmailAlreadyConnectedSkipsTheStepButOneJustConnectedStays() {
        let store = defaults()
        let (model, _) = atEmail(store)
        model.apps.fromBrain(["type": "apps", "apps": [["slug": "gmail", "status": "connected"]]])
        model.refresh()
        #expect(model.step == .watch)
        #expect(store.bool(forKey: Onboarding.emailConnectedKey))
        #expect(!store.bool(forKey: Onboarding.connectEmailKey))

        let (tried, box) = atEmail(defaults())
        tried.connectEmail()
        #expect(box.sent.last?["type"] as? String == "apps.connect")
        #expect(box.sent.last?["slug"] as? String == "gmail")
        tried.apps.fromBrain(["type": "apps", "apps": [["slug": "gmail", "status": "connected"]]])
        tried.refresh()
        #expect(tried.step == .email)
        #expect(tried.emailPhase == .connected(nil))
    }

    /// JARA-383 383-A: the app-only launch reaches Email through the same link lifecycle as the legacy one.
    @Test func appOnlyEmailRetiresOnDisconnectAndNeedsAFreshLookupAfterReconnect() throws {
        let model = Onboarding(check: { _ in true }, prompts: { _ in false }, defaults: defaults())
        let box = Box()
        var opened: [URL] = []
        model.apps.send = { message, _ in box.sent.append(message) }
        model.apps.open = { opened.append($0) }
        model.embed([.email, .watch, .apps, .devices], start: {}, completed: {})
        #expect(model.appOnly)
        #expect(model.step == .email)
        #expect(box.sent.last?["type"] as? String == "apps.list")
        let first = try #require(box.sent.last?["id"] as? String)
        _ = model.fromBrainLink(["type": "apps", "id": first, "apps": []])
        #expect(model.apps.catalog == .loaded)
        model.connectEmail()
        let attempt = try #require(box.sent.last?["id"] as? String)
        #expect(box.sent.last?["type"] as? String == "apps.connect")

        model.brainConnected(false)
        #expect(model.apps.state("gmail") == .idle)
        _ = model.fromBrainLink(["type": "apps.connect", "id": attempt, "url": "https://example.com/late"])
        #expect(opened.isEmpty)

        let sent = box.sent.count
        model.brainConnected(true)
        let lookup = try #require(box.sent.last?["id"] as? String)
        #expect(box.sent.count == sent + 1)
        #expect(box.sent.last?["type"] as? String == "apps.list")
        model.connectEmail()
        _ = model.fromBrainLink(["type": "apps", "id": first, "apps": []])
        model.connectEmail()
        #expect(box.sent.count == sent + 1)
        _ = model.fromBrainLink(["type": "apps", "id": lookup, "apps": []])
        #expect(box.sent.count == sent + 1)
        model.connectEmail()
        #expect(box.sent.count == sent + 2)
        #expect(box.sent.last?["type"] as? String == "apps.connect")
        #expect(box.sent.last?["id"] as? String != attempt)
    }

    @Test func appOnlyResendsSubmittedPicksAndRoutesTheirReply() throws {
        let model = Onboarding(check: { _ in true }, prompts: { _ in false }, defaults: defaults())
        model.apps.send = { _, _ in }
        var writes: [[String: Any]] = []
        model.watch.send = { message, _ in writes.append(message) }
        model.embed([.watch, .apps, .devices], start: {}, completed: {})
        model.watch.set(.bills, on: false)
        model.watch.save()
        let id = try #require(writes.last?["id"] as? String)
        #expect(model.watch.unsaved)
        model.brainConnected(false)
        model.brainConnected(true)
        #expect(writes.count == 2)
        let resent = try #require(writes.last?["id"] as? String)
        #expect(resent != id)
        _ = model.fromBrainLink(["type": "suggestions.settings", "id": id])
        #expect(model.watch.unsaved)
        _ = model.fromBrainLink(["type": "suggestions.settings", "id": resent])
        #expect(!model.watch.unsaved)
    }

    @Test func gmailNeedsAFreshSuccessfulLookupAndAnotherPress() throws {
        let (model, box) = atEmail(defaults(), checked: false)
        let old = try #require(box.sent.last?["id"] as? String)
        model.connectEmail()
        #expect(!model.emailTried)
        model.disconnected()
        model.apps.refresh(email: true)
        let current = try #require(box.sent.last?["id"] as? String)
        model.apps.fromBrain(["type": "apps", "id": old, "apps": []])
        model.connectEmail()
        #expect(!model.emailTried)
        model.apps.fromBrain(["type": "error", "id": current, "error": "Unavailable"])
        #expect(EmailCopy.isError(model.emailPhase))
        model.connectEmail()
        #expect(box.sent.compactMap { $0["type"] as? String } == ["apps.list", "apps.list", "apps.list"])
        let retry = try #require(box.sent.last?["id"] as? String)
        model.apps.fromBrain(["type": "apps", "id": retry, "apps": []])
        #expect(box.sent.count == 3)
        model.connectEmail()
        #expect(box.sent.count == 4)
        #expect(box.sent.last?["type"] as? String == "apps.connect")
    }

    @Test func anEarlyPressDoesNotStartSignInOrPreventSkippingLinkedGmail() throws {
        let (model, box) = atEmail(defaults(), checked: false)
        model.connectEmail()
        let id = try #require(box.sent.last?["id"] as? String)
        model.apps.fromBrain(["type": "apps", "id": id, "apps": [["slug": "gmail", "status": "connected"]]])
        model.connectEmail()
        model.refresh()
        #expect(model.step == .watch)
        #expect(box.sent.count == 1)
    }

    @Test func aRefusedSignInSaysSoAndOffersTryAgain() {
        let (model, box) = atEmail(defaults())
        #expect(model.emailPhase == .choose)
        model.connectEmail()
        let id = box.sent.last?["id"] as! String
        model.apps.fromBrain(["type": "apps.connect", "id": id, "url": "https://example.com/gmail"])
        #expect(model.emailPhase == .signingIn)
        #expect(EmailCopy.headline(model.emailPhase) == "Finish signing in to Gmail")
        let sent = box.sent.count
        model.connectEmail()
        #expect(box.sent.count == sent, "one sign-in at a time")

        let (refused, refusedBox) = atEmail(defaults())
        refused.connectEmail()
        refused.apps.fromBrain(["type": "apps.connect", "id": refusedBox.sent.last?["id"] as! String, "error": "unknown"])
        guard case .failed(let why) = refused.emailPhase else { Issue.record("expected a failed sign-in"); return }
        #expect(why.contains("didn't connect"))
        #expect(EmailCopy.isError(refused.emailPhase))
        #expect(EmailCopy.headline(refused.emailPhase) == "Connect your email")
    }

    // MARK: the scan

    @Test func theScanCountsLiveAndEndsHonestly() {
        let (model, _) = atEmail(defaults())
        let scans = ScanProgress()
        model.scans = scans
        model.emailTried = true
        model.apps.fromBrain(["type": "apps", "apps": [["slug": "gmail", "status": "connected"]]])
        #expect(EmailCopy.headline(model.emailPhase) == "Gmail is connected")

        _ = scans.fromBrain(frame("running", read: 896, found: 0))
        #expect(EmailCopy.headline(model.emailPhase) == "896 emails read")
        #expect(EmailCopy.line(model.emailPhase).hasPrefix("Reading the last two weeks"))
        _ = scans.fromBrain(frame("running", read: 984, found: 1))
        #expect(EmailCopy.headline(model.emailPhase) == "984 emails read · 1 thing for you")

        _ = scans.fromBrain(frame("done", read: 984, found: 3))
        #expect(EmailCopy.line(model.emailPhase) == "Done. 3 things for you on Home.")
        #expect(!EmailCopy.retries(model.emailPhase))

        _ = scans.fromBrain(frame("done", scan: "s2", read: 984, found: 0))
        #expect(EmailCopy.headline(model.emailPhase) == "984 emails read")
        #expect(EmailCopy.line(model.emailPhase) == "Nothing needs you from the last two weeks.")
        #expect(!EmailCopy.isError(model.emailPhase))

        _ = scans.fromBrain(frame("partial", scan: "s3", read: 640, found: 0, retry: true))
        #expect(EmailCopy.headline(model.emailPhase) == "640 emails read")
        #expect(EmailCopy.line(model.emailPhase) == "Some mail couldn't be read.")
        #expect(EmailCopy.retries(model.emailPhase))

        _ = scans.fromBrain(frame("failed", scan: "s4", read: 0, found: 0, retry: true))
        #expect(EmailCopy.headline(model.emailPhase) == "Couldn't read your mail")
        #expect(EmailCopy.retries(model.emailPhase))
        _ = scans.fromBrain(frame("failed", scan: "s5", read: 0, found: 0))
        #expect(!EmailCopy.retries(model.emailPhase))
    }

    @Test func aScanOfAnotherSourceIsntGmails() {
        let (model, _) = atEmail(defaults())
        let scans = ScanProgress()
        model.scans = scans
        var calendar = frame("running").object!
        calendar["source"] = .string("googlecalendar")
        _ = scans.fromBrain(.object(calendar))
        #expect(model.emailScan == nil)
        #expect(model.emailPhase == .choose)
    }

    // MARK: spoken count

    @Test func theCountIsSpokenOncePerScanOnlyWhenPushedAndNeverForItems() {
        let scans = ScanProgress()
        let speech = FakeSpeech()
        var allowed = true
        ScanSpeech.attach(speech, to: scans) { allowed }

        _ = scans.fromBrain(frame("running", speak: nil))
        #expect(speech.spoken.isEmpty)
        _ = scans.fromBrain(frame("done", found: 2, speak: ("count", "Remy found 2 things for you.")))
        #expect(speech.spoken == ["Remy found 2 things for you."])
        _ = scans.fromBrain(frame("done", found: 2, speak: ("count", "Remy found 2 things for you.")))
        #expect(speech.spoken.count == 1, "at most once per scan")

        _ = scans.fromBrain(frame("done", scan: "s2", found: 2, id: "status-1", speak: ("count", "Remy found 2 things for you.")))
        #expect(speech.spoken.count == 1, "never on a scan.status reply")

        _ = scans.fromBrain(frame("done", scan: "s3", found: 1, speak: ("item", "Your flight to SFO is on Friday.")))
        #expect(speech.spoken.count == 1, "item speech is ignored")

        allowed = false
        _ = scans.fromBrain(frame("done", scan: "s4", found: 1, speak: ("count", "Remy found 1 thing for you.")))
        #expect(speech.spoken.count == 1, "nothing while Remy is paused")
    }

    @Test func aCountThatArrivesDuringAConversationIsSkippedNotQueued() {
        let scans = ScanProgress()
        let speech = FakeSpeech()
        var conversing = true
        ScanSpeech.attach(speech, to: scans) { !conversing }

        _ = scans.fromBrain(frame("done", scan: "s1", found: 2, speak: ("count", "Remy found 2 things for you.")))
        #expect(speech.spoken.isEmpty)
        conversing = false
        _ = scans.fromBrain(frame("done", scan: "s1", found: 2, speak: ("count", "Remy found 2 things for you.")))
        #expect(speech.spoken.isEmpty, "not replayed when the conversation ends")

        _ = scans.fromBrain(frame("done", scan: "s2", found: 1, speak: ("count", "Remy found 1 thing for you.")))
        #expect(speech.spoken == ["Remy found 1 thing for you."])
    }

    @Test func aCountNeverCutsOffAnotherLocalLine() {
        let scans = ScanProgress()
        let speech = FakeSpeech()
        ScanSpeech.attach(speech, to: scans)

        speech.speaking = true
        _ = scans.fromBrain(frame("done", scan: "s1", found: 2, speak: ("count", "Remy found 2 things for you.")))
        #expect(speech.spoken.isEmpty)
        speech.speaking = false
        _ = scans.fromBrain(frame("done", scan: "s1", found: 2, speak: ("count", "Remy found 2 things for you.")))
        #expect(speech.spoken.isEmpty, "not replayed when the other line ends")

        _ = scans.fromBrain(frame("done", scan: "s2", found: 1, speak: ("count", "Remy found 1 thing for you.")))
        #expect(speech.spoken == ["Remy found 1 thing for you."])
    }

    @Test func helloAdvertisesLocalSpeechOnceBesideScanProgress() {
        let advertised = BrainLink.capabilities(requiresReceipts: false) + BrainLink.localSpeechCapabilities
        #expect(advertised.filter { $0 == "speech.local" }.count == 1)
        #expect(advertised.contains(BrainLink.scanProgressCapability))
    }

    // MARK: what to watch

    @Test func tilesMapToTheSuggestionSettingsTheyChange() throws {
        #expect(WatchPicks.message(id: "w", off: [], touched: []) == nil)
        let picks = WatchPicks()
        var sent: [[String: Any]] = []
        picks.send = { message, _ in sent.append(message) }
        picks.save()
        #expect(sent.isEmpty, "untouched defaults write nothing")

        picks.set(.trips, on: false)
        picks.set(.brief, on: false)
        picks.set(.deliveries, on: false)
        picks.set(.deliveries, on: true)
        picks.save()
        let message = try #require(sent.last)
        #expect(message["type"] as? String == "suggestions.settings")
        #expect(message["mute"] as? [String] == ["gmail.travel", "gmail.event"])
        #expect(message["unmute"] as? [String] == ["gmail.delivery"])
        #expect(message["kinds"] as? [String: Bool] == ["brief": false])

        #expect(WatchTopic.bills.rules == ["gmail.bill", "gmail.renewal"])
        #expect(WatchTopic.deliveries.rules == ["gmail.delivery"])
        #expect(WatchTopic.appointments.rules == ["gmail.appointment", "calendar.rsvp", "calendar.connect"])
        #expect(!WatchTopic.allCases.flatMap(\.rules).contains("gmail.reply"), "the brain hides gmail.reply from Macs, so no tile claims it")
        #expect(WatchTopic.brief.rules.isEmpty)
    }

    @Test func aPickThatCouldntBeSentGoesOutOnTheNextConnection() {
        let picks = WatchPicks()
        var reachable = false
        var sent: [[String: Any]] = []
        picks.send = { message, failed in
            sent.append(message)
            if !reachable { failed() }
        }
        picks.set(.deliveries, on: false)
        picks.save()
        #expect(picks.unsaved)
        reachable = true
        picks.connected()
        #expect(sent.count == 2)
        #expect(!picks.fromBrain(["type": "suggestions.settings", "id": sent.last?["id"] as! String, "muted": []]), "the settings go on to Home")
        #expect(!picks.unsaved)
        picks.connected()
        #expect(sent.count == 2)
    }

    @Test func aConnectionDoesNotSubmitAnOpenPickerOrLetAnOldAnswerClearANewerEdit() throws {
        let picks = WatchPicks()
        var sent: [[String: Any]] = []
        picks.send = { message, _ in sent.append(message) }
        picks.set(.trips, on: false)
        picks.connected()
        #expect(sent.isEmpty)
        picks.save()
        let firstID = try #require(sent.last?["id"] as? String)
        picks.set(.bills, on: false)
        picks.fromBrain(["type": "suggestions.settings", "id": firstID])
        #expect(picks.unsaved)
        picks.save()
        #expect(sent.count == 2)
        #expect(sent.last?["mute"] as? [String] == ["gmail.travel", "gmail.event", "gmail.bill", "gmail.renewal"])
    }

    @Test func aWriteTheOldSocketTookButNeverAnsweredGoesAgainOnReconnect() {
        let picks = WatchPicks()
        var sent: [[String: Any]] = []
        picks.send = { message, _ in sent.append(message) }
        picks.set(.bills, on: false)
        picks.save()
        #expect(sent.count == 1)
        picks.connected()
        #expect(sent.count == 2, "no ok arrived before the drop, so the picks go again")
        #expect(sent.last?["mute"] as? [String] == ["gmail.bill", "gmail.renewal"])
        #expect(!picks.fromBrain(["type": "suggestions.settings", "id": sent[0]["id"] as! String]))
        #expect(picks.unsaved, "the old socket's answer doesn't settle the new write")
        #expect(!picks.fromBrain(["type": "suggestions.settings", "id": sent[1]["id"] as! String]))
        #expect(!picks.unsaved)
        picks.connected()
        #expect(sent.count == 2)
    }

    @Test func changingAccountsDiscardsPendingPicksAndThePreviousMailState() throws {
        let store = defaults()
        let (model, _) = atEmail(store)
        model.skipEmail()
        let scans = ScanProgress()
        model.scans = scans
        scans.fromBrain(frame("done", foundBy: ["bill": 1]))
        model.apps.fromBrain(["type": "apps", "apps": [["slug": "gmail", "status": "connected"]]])
        store.set(true, forKey: Onboarding.emailConnectedKey)
        var writes: [[String: Any]] = []
        model.watch.send = { message, _ in writes.append(message) }
        model.watch.set(.bills, on: false)
        model.watch.save()
        let oldID = try #require(writes.first?["id"] as? String)
        #expect(model.watch.unsaved)

        model.forgetAccount()
        model.watch.connected()
        #expect(writes.count == 1)
        #expect(model.emailScan == nil)
        #expect(model.apps.state("gmail") == .idle)
        #expect(!store.bool(forKey: Onboarding.emailConnectedKey))
        #expect(!store.bool(forKey: Onboarding.connectEmailKey))
        #expect(model.watch.isOn(.bills))
        model.watch.set(.trips, on: false)
        model.watch.save()
        _ = model.watch.fromBrain(["type": "suggestions.settings", "id": oldID])
        #expect(model.watch.unsaved)
        #expect(writes.last?["mute"] as? [String] == ["gmail.travel", "gmail.event"])
    }

    @Test func aRefusedTryAgainSaysWhyAndOffersToConnectGmailAgain() throws {
        let (model, box) = atEmail(defaults())
        let scans = ScanProgress()
        var toBrain: [[String: Any]] = []
        scans.send = { toBrain.append($0) }
        model.scans = scans
        model.emailTried = true
        model.apps.fromBrain(["type": "apps", "apps": [["slug": "gmail", "status": "connected"]]])
        _ = scans.fromBrain(frame("partial", read: 640, found: 0, retry: true))
        #expect(EmailCopy.retries(model.emailPhase))

        model.retryScan()
        let retry = try #require(toBrain.last)
        #expect(retry["type"] as? String == "scan.retry")
        #expect(!model.fromBrain(["type": "error", "id": "other-1", "error": "nope"]))
        #expect(model.scanRefusal == nil)
        _ = model.fromBrain(["type": "error", "id": retry["id"] as! String, "error": "Reconnect the app from this device to try again."])
        #expect(model.emailPhase.connected)
        #expect(EmailCopy.line(model.emailPhase) == "Reconnect the app from this device to try again.")
        #expect(EmailCopy.isError(model.emailPhase))
        #expect(!EmailCopy.retries(model.emailPhase), "Try again would only be refused again")

        model.connectEmailAgain()
        #expect(model.scanRefusal == nil)
        #expect(box.sent.last?["type"] as? String == "apps.connect")
        #expect(box.sent.last?["slug"] as? String == "gmail")
        #expect(model.emailPhase == .signingIn)
    }

    @Test func aRetryRefusalBeforeTheAppsListStaysVisibleWhenGmailStatusArrives() throws {
        let (model, box) = atEmail(defaults(), checked: false)
        let scans = ScanProgress()
        var retry: [String: Any]?
        scans.send = { retry = $0 }
        model.scans = scans
        scans.fromBrain(frame("failed", read: 0, found: 0, retry: true, id: "scan-status-1"))
        #expect(model.apps.state("gmail") == .idle)
        #expect(EmailCopy.retries(model.emailPhase))
        model.retryScan()
        let id = try #require(retry?["id"] as? String)
        let reason = "Reconnect the app from this device to try again."
        _ = model.fromBrain(["type": "error", "id": id, "error": reason])
        #expect(EmailCopy.line(model.emailPhase) == reason)
        #expect(!EmailCopy.retries(model.emailPhase))

        model.apps.fromBrain(["type": "apps", "apps": [["slug": "gmail", "status": "connected"]]])
        model.refresh()
        #expect(model.step == .email)
        #expect(EmailCopy.line(model.emailPhase) == reason)
        model.connectEmailAgain()
        #expect(box.sent.last?["type"] as? String == "apps.connect")
        #expect(model.emailPhase == .signingIn)
    }

    @Test func aRetryRefusalBelongsOnlyToItsRequestAndScan() throws {
        let (model, _) = atEmail(defaults())
        let scans = ScanProgress()
        var requests: [[String: Any]] = []
        scans.send = { requests.append($0) }
        model.scans = scans
        scans.fromBrain(frame("partial", retry: true))
        model.retryScan()
        let first = try #require(requests.last?["id"] as? String)
        model.retryScan()
        let second = try #require(requests.last?["id"] as? String)
        #expect(first != second)
        _ = model.fromBrain(["type": "error", "id": first, "error": "Old refusal"])
        #expect(model.scanRefusal == nil)
        _ = model.fromBrain(["type": "error", "id": second, "error": "Reconnect Gmail."])
        scans.fromBrain(frame("partial", retry: true, id: "scan-status-2"))
        #expect(model.scanRefusal == "Reconnect Gmail.")

        scans.fromBrain(frame("done", scan: "new"))
        #expect(model.scanRefusal == nil)
        _ = model.fromBrain(["type": "error", "id": second, "error": "Late refusal"])
        model.connectEmailAgain()
        #expect(model.emailPhase == .connected(scans.latest))
    }

    @Test(arguments: ["new scan", "disconnect", "account change", "close"])
    func aPendingRetryCannotRefuseAfterItsScanOrSessionEnds(_ end: String) throws {
        let (model, _) = atEmail(defaults())
        let scans = ScanProgress()
        var request: [String: Any]?
        scans.send = { request = $0 }
        model.scans = scans
        scans.fromBrain(frame("failed", retry: true))
        model.retryScan()
        let id = try #require(request?["id"] as? String)
        switch end {
        case "new scan": scans.fromBrain(frame("partial", scan: "new", retry: true))
        case "disconnect": model.disconnected()
        case "account change":
            model.forgetAccount()
            scans.fromBrain(frame("failed", retry: true))
        default: model.closed()
        }
        _ = model.fromBrain(["type": "error", "id": id, "error": "Old refusal"])
        #expect(model.scanRefusal == nil)
        #expect(EmailCopy.retries(model.emailPhase))
    }

    @Test func theFilmsHomeIsDrawnOffEveryDisplay() {
        let screens = [CGRect(x: 0, y: 0, width: 3024, height: 1964), CGRect(x: -2560, y: 200, width: 2560, height: 1440),
                       CGRect(x: 3024, y: -1080, width: 1920, height: 1080)]
        let frame = HomeWindow.offDisplayFrame(CGSize(width: 1080, height: 720), screens: screens)
        #expect(frame.size == CGSize(width: 1080, height: 720))
        #expect(!screens.contains { $0.intersects(frame) })
        #expect(!HomeWindow.offDisplayFrame(CGSize(width: 1080, height: 720), screens: []).intersects(CGRect(x: 0, y: 0, width: 8000, height: 8000)))
    }

    @Test func aHomeSnapshotOfOneFlatColourReadsAsUnpainted() throws {
        func image(_ draw: (CGContext) -> Void) throws -> CGImage {
            let context = try #require(CGContext(data: nil, width: 216, height: 144, bitsPerComponent: 8, bytesPerRow: 0,
                                                 space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
            draw(context)
            return try #require(context.makeImage())
        }
        let grey = CGColor(red: 0x22 / 255, green: 0x22 / 255, blue: 0x22 / 255, alpha: 1)
        let clear = try image { _ in }
        let flat = try image { $0.setFillColor(grey); $0.fill(CGRect(x: 0, y: 0, width: 216, height: 144)) }
        let painted = try image { context in
            context.setFillColor(grey)
            context.fill(CGRect(x: 0, y: 0, width: 216, height: 144))
            context.setFillColor(CGColor(gray: 1, alpha: 1))
            context.fill(CGRect(x: 40, y: 30, width: 120, height: 50))
        }
        #expect(HomeWindow.isFlat(clear))
        #expect(HomeWindow.isFlat(flat))
        #expect(!HomeWindow.isFlat(painted))
    }

    @Test func tilesArePrecheckedFromWhatTheScanFound() {
        #expect(WatchTopic.found(in: [:]).isEmpty)
        #expect(WatchTopic.found(in: ["event": 1, "renewal": 2, "invite": 1, "reply": 0, "promise": 3])
                == [.trips, .bills, .appointments])
        #expect(WatchTopic.found(in: ["delivery": 1, "reply": 4]) == [.deliveries])
    }
}
