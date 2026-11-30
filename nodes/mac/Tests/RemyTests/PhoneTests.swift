import AppKit
import Foundation
import Testing
@testable import Remy

@MainActor
struct PhoneTests {
    private func phone(_ lines: [String], taps: [String: String] = [:], app: String? = nil) -> FakePhone {
        FakePhone(["screen": .init(lines: lines, taps: taps), "next": .init(lines: ["Next screen"])], start: "screen")
    }

    // MARK: the flag

    @Test func phoneControlIsOffUntilTheOwnerTurnsItOn() async {
        let driver = PhoneDriver(phone(["General"]))
        driver.settings = PhoneSettings()
        let result = await driver.call("phone_read")
        #expect(result.error == "iPhone control is off on this Mac.")
        #expect(PhoneSettings(UserDefaults(suiteName: "phone-tests-\(UUID().uuidString)")!).enabled == false)
    }

    // MARK: the consent gate

    @Test func aConsequentialLabelAsksFirstAndAYesLetsItThroughOnce() async {
        let fake = phone(["Your usual", "Place Order"], taps: ["Place Order": "next"])
        let driver = PhoneDriver(fake)
        let asked = await driver.call("phone_tap", ["text": "Place Order"])
        #expect(asked.consent?.contains("“Place Order”") == true)
        #expect(!fake.tapped("Place Order"))
        let done = await driver.call("phone_tap", ["text": "Place Order", "approved": .string(asked.consent!)])
        #expect(done.ok && fake.tapped("Place Order"))
        let again = await driver.call("phone_tap", ["text": "Next screen", "approved": .string(asked.consent!)])
        #expect(again.ok)
    }

    @Test func everyWordOnTheListAsks() {
        for label in ["Send", "Pay $12.40", "Buy", "Purchase", "Checkout", "Place order", "Reorder", "Request Lyft", "Book ride", "Confirm",
                      "Approve", "Deny", "Accept", "Post", "Share", "Delete", "Remove", "Transfer", "Submit", "Sign Out", "Unlock",
                      "Yes, it's me", "Slide to pay", "Subscribe", "Tip"] {
            #expect(PhoneSafety.question(action: "tap", label: label, point: nil, size: FakePhone.size, screen: [], app: nil) != nil, "\(label)")
        }
        for label in ["General", "Orders", "Settings", "Wi-Fi", "Search", "Home", "Requests", "Facebook", "Tips", "Back", "Messages"] {
            #expect(PhoneSafety.question(action: "tap", label: label, point: nil, size: FakePhone.size, screen: [], app: nil) == nil, "\(label)")
        }
    }

    @Test func aPlainButtonOnAPaymentOrApprovalScreenAsks() {
        let checkout = FakePhone.texts(["Checkout", "Total $23.40", "Continue"])
        #expect(PhoneSafety.question(action: "tap", label: "Continue", point: nil, size: FakePhone.size, screen: checkout, app: "DoorDash")?.contains("a payment or order") == true)
        #expect(PhoneSafety.question(action: "tap", label: nil, point: CGPoint(x: 300, y: 340), size: FakePhone.size, screen: checkout, app: nil) != nil)
        let approval = FakePhone.texts(["Are you trying to sign in?", "GitHub", "42", "No, it's not me", "Yes"])
        #expect(PhoneSafety.question(action: "tap", label: "42", point: nil, size: FakePhone.size, screen: approval, app: nil)?.contains("sign-in approval") == true)
        #expect(PhoneSafety.question(action: "type", label: nil, point: nil, size: FakePhone.size, screen: approval, app: nil) != nil)
    }

    @Test func approveInDuoOrMicrosoftAuthenticatorAlwaysAsks() {
        let push = FakePhone.texts(["Are you trying to sign in?", "GitHub", "Deny", "Approve"])
        for app in ["Duo Mobile", "Microsoft Authenticator"] {
            #expect(PhoneSafety.question(action: "tap", label: "Approve", point: nil, size: FakePhone.size, screen: [], app: app) != nil)
            #expect(PhoneSafety.question(action: "tap", label: "GitHub", point: nil, size: FakePhone.size, screen: push, app: app) != nil)
            #expect(PhoneSafety.question(action: "tap", label: "GitHub", point: nil, size: FakePhone.size, screen: FakePhone.texts(["GitHub", "Contoso"]), app: app) == nil)
        }
    }

    @Test func theUnlabeledSendButtonInAComposeBoxAsks() {
        let chat = FakePhone.texts(["Sam", "See you at 6", "iMessage@200,1180"])
        #expect(PhoneSafety.question(action: "tap", label: nil, point: CGPoint(x: 560, y: 1180), size: FakePhone.size, screen: chat, app: "Messages") != nil)
        #expect(PhoneSafety.question(action: "submit", label: nil, point: nil, size: FakePhone.size, screen: chat, app: "Messages") != nil)
        #expect(PhoneSafety.question(action: "tap", label: nil, point: CGPoint(x: 40, y: 160), size: FakePhone.size, screen: chat, app: "Messages") == nil)
    }

    @Test func aSidewaysSwipeOrDragAsksFirstBecauseOnARowItDeletes() async {
        let fake = phone(["Inbox", "Weekly digest"])
        let driver = PhoneDriver(fake)
        let asked = await driver.call("phone_swipe", ["direction": "left"])
        #expect(asked.consent?.contains("delete or archive") == true)
        #expect(await driver.call("phone_drag", ["from_x": 500, "from_y": 250, "to_x": 100, "to_y": 250]).consent != nil)
        #expect(fake.log.isEmpty)
        #expect(await driver.call("phone_swipe", ["direction": "up"]).ok)
        #expect(await driver.call("phone_swipe", ["direction": "left"], yes: true).ok)
        #expect(fake.log == ["drag", "drag"])
    }

    @Test func theStatusBarNeverChangesTheQuestion() {
        let at941 = FakePhone.texts(["9:41@60,30", "Place order"]), at942 = FakePhone.texts(["9:42@60,30", "Place order"])
        #expect(PhoneSafety.question(action: "tap", label: "Place order", point: nil, size: FakePhone.size, screen: at941, app: nil)
                == PhoneSafety.question(action: "tap", label: "Place order", point: nil, size: FakePhone.size, screen: at942, app: nil))
    }

    // MARK: sending what's typed (KAR-251, JARA-140 PH-01)

    @Test func returnOrSendAfterTypingAsksEvenOnceThePlaceholderIsGone() async {
        let fake = FakePhone(["chat": .init(lines: ["Sam", "See you at 6", "iMessage@200,1180"], typed: "draft"),
                              "draft": .init(lines: ["Sam", "See you at 6", "hi@200,1180"], returned: "sent")], start: "chat")
        let driver = PhoneDriver(fake)
        #expect(await driver.call("phone_type", ["text": "hi"]).ok)
        #expect(await driver.call("phone_type", ["text": "", "submit": true]).consent == "Press Return to send what's typed on your iPhone?")
        #expect(await driver.call("phone_tap", ["x": 560, "y": 1180]).consent == "Tap what looks like Send on your iPhone?")
        #expect(fake.log == ["type hi"])
        #expect(await driver.call("phone_type", ["text": "", "submit": true], yes: true).ok)
        #expect(fake.log == ["type hi", "keys return"])
    }

    @Test func aSlackPlaceholderAsksBeforeReturnAndTheYesDoesNotTypeTwice() async {
        let fake = FakePhone(["chat": .init(lines: ["# general", "Message #general@250,1180"], typed: "draft"),
                              "draft": .init(lines: ["# general", "hi@200,1180"], returned: "sent"),
                              "sent": .init(lines: ["# general", "hi"])], start: "chat")
        let driver = PhoneDriver(fake)
        #expect(await driver.call("phone_type", ["text": "hi", "submit": true], yes: true).ok)
        #expect(driver.questions == ["Press Return to send what's typed on your iPhone?"])
        #expect(fake.log == ["type hi", "keys return"])
        let slack = FakePhone.texts(["Message #general@250,1180"])
        #expect(PhoneSafety.question(action: "submit", label: nil, point: nil, size: FakePhone.size, screen: slack, app: "Slack") != nil)
    }

    @Test func aMessageNamingABankAsksInsteadOfBeingRefused() async {
        let fake = FakePhone(["chat": .init(lines: ["Sam", "Chase@300,700", "iMessage@200,1180"], returned: "chat")], start: "chat")
        let driver = PhoneDriver(fake)
        #expect(await driver.call("phone_type", ["text": "which bank?", "submit": true]).consent == "Press Return to send what's typed on your iPhone?")
    }

    @Test func afterAYesTheSameTextTypedAgainIsTyped() async {
        let fake = FakePhone(["chat": .init(lines: ["# general", "Message #general@250,1180"], returned: "chat")], start: "chat")
        let driver = PhoneDriver(fake)
        #expect(await driver.call("phone_type", ["text": "hi", "submit": true], yes: true).ok)
        #expect(await driver.call("phone_type", ["text": "hi"]).ok)
        #expect(fake.log == ["type hi", "keys return", "type hi"])
    }

    @Test func typedTextAtTheBottomIsAMessageAndASearchAtTheTopIsNot() {
        let chat = FakePhone.texts(["Sam", "Online"])
        #expect(PhoneSafety.drafting("hi", before: chat, after: chat + FakePhone.texts(["hi@200,1180"]), size: FakePhone.size))
        #expect(PhoneSafety.drafting("hi", before: chat, after: chat, size: FakePhone.size))
        let maps = FakePhone.texts(["Search Maps"])
        #expect(!PhoneSafety.drafting("SFO", before: maps, after: FakePhone.texts(["SFO", "San Francisco International Airport"]), size: FakePhone.size))
    }

    @Test func anIconBesideTextHasNoLabelSoAPlainScreenStillAsks() {
        let photo = FakePhone.texts(["Photo from Sam@300,600", "Delete@300,1000"])
        #expect(PhoneScreen.label(at: CGPoint(x: 300, y: 640), in: photo) == nil)
        #expect(PhoneSafety.question(action: "tap", label: nil, point: CGPoint(x: 300, y: 640), size: FakePhone.size, screen: photo, app: "Photos") != nil)
    }

    // MARK: blocked apps

    @Test func moneyAppsAreBlockedUntilHeAllowsOne() async {
        let settings = PhoneSettings(enabled: true)
        for app in ["Wallet", "Venmo", "Cash App", "PayPal", "Chase", "Bank of America", "Acme Credit Union", "Coinbase Wallet", "venmo"] {
            #expect(settings.blockedApp(app) != nil, "\(app)")
        }
        for app in ["Lyft", "DoorDash", "Settings", "Authenticator", "Uber Eats"] { #expect(settings.blockedApp(app) == nil, "\(app)") }
        #expect(PhoneSettings(enabled: true, allowed: ["Chase"]).blockedApp("Chase") == nil)
        #expect(PhoneSettings(enabled: true, allowed: ["Chase"]).blockedApp("Venmo") != nil)
        let title = FakePhone.texts(["Bank of America Checking@300,160"])
        #expect(PhoneSettings(enabled: true, allowed: ["Bank of America"]).blockedScreen(title, size: FakePhone.size) == nil)
        #expect(PhoneSettings(enabled: true).blockedScreen(title, size: FakePhone.size) != nil)
        #expect(PhoneSettings(enabled: true, blocked: ["Tinder"]).blockedApp("Tinder") != nil)

        let fake = phone(["Venmo", "Lyft"], taps: ["Venmo": "next"])
        let driver = PhoneDriver(fake)
        let open = await driver.call("phone_open", ["app": "Venmo"])
        #expect(open.error?.hasPrefix("Refused: Venmo is blocked") == true)
        let tap = await driver.call("phone_tap", ["text": "Venmo"])
        #expect(tap.error?.hasPrefix("Refused") == true)
        #expect(fake.log.isEmpty)
    }

    @Test func aMoneyAppsIconTappedByPointIsBlockedByTheLabelUnderIt() async {
        let fake = phone(["Venmo@150,500", "Lyft@450,500"])
        let driver = PhoneDriver(fake)
        #expect(await driver.call("phone_tap", ["x": 150, "y": 430]).error?.hasPrefix("Refused: Venmo is blocked") == true)
        #expect(fake.log.isEmpty)
        #expect(await driver.call("phone_tap", ["x": 450, "y": 430]).ok)
    }

    @Test func spotlightReturnCannotOpenABlockedAppAndItsScreenIsRefused() async {
        let fake = FakePhone(["spotlight": .init(lines: ["Search"], returned: "venmo"),
                              "spotlight:venm": .init(lines: ["Venmo"]),
                              "venmo": .init(lines: ["Venmo balance $1,234", "Pay or Request"])], start: "home")
        let driver = PhoneDriver(fake)
        #expect(await driver.call("phone_go", ["to": "spotlight"]).ok)
        #expect(await driver.call("phone_type", ["text": "Venmo", "submit": true]).error?.hasPrefix("Refused: Return here could open Venmo") == true)
        #expect(await driver.call("phone_type", ["text": "Venm", "submit": true]).error?.hasPrefix("Refused: Return here could open Venmo") == true)
        #expect(!fake.log.contains("keys return"))

        fake.current = "venmo"
        let opened = PhoneDriver(fake)
        #expect(await opened.call("phone_read").error?.hasPrefix("Refused: his iPhone looks like it's showing Venmo") == true)
        #expect(await opened.call("phone_scroll").error?.hasPrefix("Refused") == true)
        #expect(await opened.call("phone_go", ["to": "home"]).ok)
    }

    @Test func aSpotlightResultsIconBesideABlockedAppIsNotTapped() async {
        let fake = FakePhone(["spotlight:venmo": .init(lines: ["Venmo@300,340"])], start: "home")
        let driver = PhoneDriver(fake)
        #expect(await driver.call("phone_go", ["to": "spotlight"]).ok)
        #expect(await driver.call("phone_type", ["text": "Venmo"]).ok)
        #expect(await driver.call("phone_tap", ["x": 200, "y": 340]).error?.contains("Spotlight") == true)
        #expect(!fake.log.contains { $0.hasPrefix("tap") })
    }

    @Test func theAppSwitcherAndTheDockCannotOpenABlockedApp() async {
        let fake = FakePhone(["switcher": .init(lines: ["Venmo@150,300", "Lyft@450,300"]), "home": .init(lines: ["Lyft@150,500", "Maps@450,500"])], start: "home")
        let driver = PhoneDriver(fake)
        #expect(await driver.call("phone_go", ["to": "app_switcher"]).ok)
        #expect(await driver.call("phone_tap", ["x": 450, "y": 700]).error?.contains("App Switcher") == true)
        #expect(await driver.call("phone_go", ["to": "home"]).ok)
        #expect(await driver.call("phone_tap", ["x": 300, "y": 1200]).error?.contains("Home Screen") == true)
        #expect(await driver.call("phone_tap", ["x": 150, "y": 430]).ok)
        #expect(fake.log.filter { $0.hasPrefix("tap") } == ["tap (150,430)"])
    }

    // MARK: passwords, Face ID, camera, microphone, prompts

    @Test func nothingIsTypedOnAPasswordOrPasscodeScreen() async {
        let login = phone(["Sign in", "Email", "Password"])
        #expect(await PhoneDriver(login).call("phone_type", ["text": "hunter2"]).error?.hasPrefix("Refused") == true)
        let keypad = phone(["Enter iPhone Passcode", "1", "2", "ABC", "DEF", "GHI", "JKL", "MNO", "PQRS", "TUV", "WXYZ"])
        let result = await PhoneDriver(keypad).call("phone_tap", ["text": "1"])
        #expect(result.error?.contains("Face ID or its passcode") == true)
        #expect(login.log.isEmpty && keypad.log.isEmpty)
    }

    @Test func cameraFaceIDAndMicrophoneStepsGoBackToHim() async {
        let fake = phone(["Scan QR Code", "Use Face ID", "FaceTime"])
        let driver = PhoneDriver(fake)
        #expect(await driver.call("phone_tap", ["text": "Scan QR Code"]).error?.contains("camera") == true)
        #expect(await driver.call("phone_tap", ["text": "Use Face ID"]).error?.contains("Face ID") == true)
        #expect(await driver.call("phone_tap", ["text": "FaceTime"]).error?.contains("microphone") == true)
        #expect(fake.log.isEmpty)
    }

    @Test func aPermissionPromptCanBeReadButNeverAnswered() async {
        let fake = phone(["“Lyft” Would Like to Use Your Location", "Allow Once", "Allow While Using App", "Don’t Allow"])
        let driver = PhoneDriver(fake)
        #expect(await driver.call("phone_read").ok)
        #expect(await driver.call("phone_tap", ["text": "Allow Once"]).error?.contains("permission prompt") == true)
        #expect(fake.log.isEmpty)
    }

    @Test func mirroringStatesAreClearErrors() async {
        let fake = phone(["General"])
        fake.state = .notRunning
        #expect(await PhoneDriver(fake).call("phone_read").error?.contains("isn't open") == true)
        fake.state = .hidden
        #expect(await PhoneDriver(fake).call("phone_read").error?.contains("minimized or hidden") == true)
        let inUse = phone(["iPhone in Use", "Lock your iPhone to continue"])
        #expect(await PhoneDriver(inUse).call("phone_read").error?.contains("unlocked and in use") == true)
        let paused = phone(["iPhone Mirroring has paused", "Try Again"])
        #expect(await PhoneDriver(paused).call("phone_tap", ["text": "Try Again"]).error?.contains("isn't connected") == true)
    }

    // MARK: the clipboard and the logs

    @Test func typedTextNeverStaysOnTheClipboard() async {
        let fake = phone(["Where to?"])
        fake.typingUsesClipboard = true
        let result = await PhoneDriver(fake).call("phone_type", ["text": "123456"])
        #expect(result.ok)
        #expect(fake.clipboard == [["public.utf8-plain-text": Data("his own clipboard".utf8)]])
        let clean = phone(["Where to?"])
        _ = await PhoneDriver(clean).call("phone_type", ["text": "SFO"])
        #expect(!clean.log.contains("clipboard restored"))
    }

    @Test func phoneCallsStayOutOfTheRequestLog() {
        for tool in Phone.names { #expect(BrainLink.isPrivate(tool, [:])) }
        #expect(BrainLink.isPrivate("type_text", ["private": .bool(true), "text": .string("123456")]))
        #expect(!BrainLink.isPrivate("type_text", ["text": .string("hello")]))
    }

    @Test func aReadReturnsTextAndPointsAndAScreenshotOnlyWhenAsked() async {
        let fake = phone(["Authenticator", "GitHub@200,400", "123 456@200,440", "karan@example.com@200,480", "Google@200,700", "654 321@200,740"])
        let result = await PhoneDriver(fake).call("phone_read", ["query": "github"])
        #expect(result.text?.contains("“123 456” (200, 440)") == true)
        #expect(result.text?.contains("654 321") == false)
        #expect(result.image == nil)
        #expect(await PhoneDriver(fake).call("phone_read", ["look": .bool(true)]).image != nil)
    }

    // MARK: macOS 27.3 and taking the screen

    @Test func onMacOS27Point3InputWaitsUntilHeIsAway() async {
        let fake = phone(["General"], taps: ["General": "next"])
        fake.macOS = OperatingSystemVersion(majorVersion: 27, minorVersion: 3, patchVersion: 0)
        fake.idle = 10
        let driver = PhoneDriver(fake)
        #expect(await driver.call("phone_tap", ["text": "General"]).error?.contains("away from the Mac") == true)
        #expect(await driver.call("phone_read").ok)
        #expect(fake.log.isEmpty)
        fake.idle = 300
        #expect(await driver.call("phone_tap", ["text": "General"]).ok)
        #expect(fake.tapped("General"))
        let older = phone(["General"], taps: ["General": "next"])
        older.macOS = OperatingSystemVersion(majorVersion: 27, minorVersion: 2, patchVersion: 9)
        #expect(await PhoneDriver(older).call("phone_tap", ["text": "General"]).ok)
    }

    @Test func aLongPressTakesTheScreenOnlyWhileHeIsAwayOrAfterHisYes() async {
        let fake = FakePhone(["screen": .init(lines: ["Photos"], held: "menu"), "menu": .init(lines: ["Edit Home Screen"])], start: "screen")
        fake.backgroundGestures = false
        let driver = PhoneDriver(fake)
        let asked = await driver.call("phone_tap", ["text": "Photos", "long": .bool(true)])
        #expect(asked.consent?.contains("needs your screen") == true)
        #expect(!fake.log.contains("hold foreground"))
        fake.idle = 300
        let done = await driver.call("phone_tap", ["text": "Photos", "long": .bool(true)])
        #expect(done.ok && fake.log.contains("hold foreground") && fake.current == "menu")
    }

    @Test func aStepThatChangesNothingSaysItMayNotHaveLanded() async {
        let result = await PhoneDriver(phone(["General"])).call("phone_tap", ["text": "General"])
        #expect(result.text?.contains("didn't change") == true)
    }

    @Test func twoMatchesAskWhichOne() async {
        let result = await PhoneDriver(phone(["Sam", "Sam"])).call("phone_tap", ["text": "Sam"])
        #expect(result.error?.contains("shows 2 times") == true)
    }

    // MARK: Vision, for real, on a rendered screen

    @Test func visionReadsACodeAndItsAccountOffARenderedScreen() async throws {
        let size = NSSize(width: 600, height: 400)
        let image = NSImage(size: size, flipped: true) { _ in
            NSColor.white.setFill()
            NSRect(origin: .zero, size: size).fill()
            ("GitHub" as NSString).draw(at: NSPoint(x: 40, y: 60), withAttributes: [.font: NSFont.systemFont(ofSize: 40)])
            ("123 456" as NSString).draw(at: NSPoint(x: 40, y: 160), withAttributes: [.font: NSFont.monospacedDigitSystemFont(ofSize: 64, weight: .regular)])
            return true
        }
        let cgImage = try #require(image.cgImage(forProposedRect: nil, context: nil, hints: nil))
        let texts = try await LivePhoneHands.recognize(cgImage)
        let github = try #require(texts.first { $0.text == "GitHub" })
        let code = try #require(texts.first { $0.text.replacingOccurrences(of: " ", with: "") == "123456" })
        #expect(github.box.minY < code.box.minY)
        #expect(PhoneScreen.lines(texts, query: "github").contains(code))
    }

    /// #297 review: payment, sign-in and delete wording on screen always takes a tap, even in a chat, since OCR can't tell
    /// a chat from a checkout, an approval or a delete dialog in front of the composer (KAR-397). A plain chat stays spoken.
    @Test func protectedWordingOnScreenAlwaysTakesATap() {
        let corner = CGPoint(x: FakePhone.size.width - 20, y: FakePhone.size.height - 30)
        let deleting = [PhoneText(text: "Please delete the old copy", box: CGRect(x: 20, y: 300, width: 300, height: 20)),
                        PhoneText(text: "iMessage", box: CGRect(x: 20, y: 760, width: 200, height: 20))]
        let send = PhoneSafety.question(action: "tap", label: "Send", point: nil, size: FakePhone.size, screen: deleting, app: "Messages")
        #expect(send == "Tap “Send” on your iPhone in Messages, on a screen showing a delete?")
        #expect(send.map(NodeTools.phoneTier) == .tap)
        let enter = PhoneSafety.question(action: "submit", label: nil, point: nil, size: FakePhone.size, screen: deleting, app: "Messages")
        #expect(enter == "Press Return on your iPhone in Messages, on a screen showing a delete?")
        #expect(enter.map(NodeTools.phoneTier) == .tap)
        let plain = [PhoneText(text: "See you soon", box: CGRect(x: 20, y: 300, width: 300, height: 20)),
                     PhoneText(text: "iMessage", box: CGRect(x: 20, y: 760, width: 200, height: 20))]
        #expect(PhoneSafety.question(action: "submit", label: nil, point: nil, size: FakePhone.size, screen: plain, app: "Messages")
                .map(NodeTools.phoneTier) == .spoken)
        #expect(PhoneSafety.question(action: "tap", label: "Send", point: nil, size: FakePhone.size, screen: plain, app: "Messages")
                .map(NodeTools.phoneTier) == .spoken)
        let swipe = PhoneSafety.sideways(from: CGPoint(x: 500, y: 600), to: CGPoint(x: 100, y: 600), size: FakePhone.size, app: "Mail “Send” Pro")
        #expect(swipe.map(NodeTools.phoneTier) == .tap, "a quoted app name can't stand in for a label")
        let quotedApp = PhoneSafety.question(action: "tap", label: "Pay", point: nil, size: FakePhone.size, screen: [], app: "“Send”")
        #expect(quotedApp.map(NodeTools.phoneTier) == .tap)
        let tip = [PhoneText(text: "Tip $5", box: CGRect(x: 20, y: 300, width: 300, height: 20))]
        #expect(PhoneSafety.question(action: "tap", label: "Send Tip", point: nil, size: FakePhone.size, screen: tip, app: "Uber")
                .map(NodeTools.phoneTier) == .tap, "a tip is a payment")
        let filled = [PhoneText(text: "Are you sure?", box: CGRect(x: 20, y: 300, width: 300, height: 20)),
                      PhoneText(text: "Yes, I sent it", box: CGRect(x: 20, y: 760, width: 200, height: 20))]
        let draftSend = PhoneSafety.question(action: "tap", label: "Send", point: nil, size: FakePhone.size, screen: filled, app: "Messages", drafted: true)
        #expect(draftSend.map(NodeTools.phoneTier) == .tap, "a delete dialog's wording over a draft")
        let arrow = PhoneSafety.question(action: "tap", label: nil, point: corner, size: FakePhone.size, screen: filled, app: "Messages", drafted: true)
        #expect(arrow.map(NodeTools.phoneTier) == .tap, "an unlabeled press could be the dialog's Delete")
        let record = [PhoneText(text: "Delete this record?", box: CGRect(x: 20, y: 300, width: 300, height: 20))]
        let labeled = PhoneSafety.question(action: "tap", label: "Continue…", point: corner, size: FakePhone.size, screen: record, app: "Admin", drafted: true)
        #expect(labeled == "Tap “Continue…” on your iPhone in Admin, on a screen showing a delete?", "a labeled control in the Send corner")
        #expect(labeled.map(NodeTools.phoneTier) == .tap)

        let paying = [PhoneText(text: "Did the payment go through?", box: CGRect(x: 20, y: 300, width: 300, height: 20)),
                      PhoneText(text: "iMessage", box: CGRect(x: 20, y: 760, width: 200, height: 20))]
        for question in [PhoneSafety.question(action: "tap", label: "Send", point: nil, size: FakePhone.size, screen: paying, app: "Messages", drafted: true),
                         PhoneSafety.question(action: "submit", label: nil, point: nil, size: FakePhone.size, screen: paying, app: "Messages", drafted: true),
                         PhoneSafety.question(action: "tap", label: nil, point: corner, size: FakePhone.size, screen: paying, app: "Messages", drafted: true),
                         PhoneSafety.question(action: "tap", label: "Pay", point: nil, size: FakePhone.size, screen: paying, app: "Messages", drafted: true)] {
            #expect(question.map(NodeTools.phoneTier) == .tap)
        }
    }

    /// #297 review: a checkout's "Message to seller" box isn't a chat, so its Submit and Return keep the payment tap.
    @Test func aCheckoutNoteKeepsThePaymentTap() {
        let checkout = [PhoneText(text: "Total $50.00", box: CGRect(x: 20, y: 300, width: 300, height: 20)),
                        PhoneText(text: "Message to seller", box: CGRect(x: 20, y: 700, width: 300, height: 20))]
        let submit = PhoneSafety.question(action: "tap", label: "Submit", point: nil, size: FakePhone.size, screen: checkout, app: "Etsy")
        #expect(submit.map(NodeTools.phoneTier) == .tap)
        let enter = PhoneSafety.question(action: "submit", label: nil, point: nil, size: FakePhone.size, screen: checkout, app: "Etsy", drafted: true)
        #expect(enter.map(NodeTools.phoneTier) == .tap)
        let send = PhoneSafety.question(action: "tap", label: "Send", point: nil, size: FakePhone.size, screen: checkout, app: "Venmo", drafted: true)
        #expect(send == "Tap “Send” on your iPhone in Venmo, on a screen showing a payment or order?")
        #expect(send.map(NodeTools.phoneTier) == .tap)
    }

    /// #297 review: a labeled control in the Send corner, sign-in wording over a composer and a delete screen's Submit
    /// all keep their question and tap.
    @Test func protectedScreensKeepTheirTapAroundADraft() {
        let corner = CGPoint(x: FakePhone.size.width - 20, y: FakePhone.size.height - 30)
        let checkout = [PhoneText(text: "Total $50.00", box: CGRect(x: 20, y: 300, width: 300, height: 20))]
        let next = PhoneSafety.question(action: "tap", label: "Continue", point: corner, size: FakePhone.size, screen: checkout, app: "Venmo", drafted: true)
        #expect(next == "Tap “Continue” on your iPhone in Venmo, on a screen showing a payment or order?")
        #expect(next.map(NodeTools.phoneTier) == .tap)
        let signIn = [PhoneText(text: "Is this you?", box: CGRect(x: 20, y: 300, width: 300, height: 20)),
                      PhoneText(text: "Yes, this is me", box: CGRect(x: 120, y: 600, width: 200, height: 20)),
                      PhoneText(text: "iMessage", box: CGRect(x: 20, y: 760, width: 200, height: 20))]
        #expect(PhoneSafety.question(action: "type", label: nil, point: nil, size: FakePhone.size, screen: signIn, app: "Messages") != nil)
        let yes = PhoneSafety.question(action: "tap", label: "Yes, this is me", point: nil, size: FakePhone.size, screen: signIn, app: "Messages")
        #expect(yes.map(NodeTools.phoneTier) == .tap)
        for question in [PhoneSafety.question(action: "tap", label: "Send", point: nil, size: FakePhone.size, screen: signIn, app: "Messages", drafted: true),
                         PhoneSafety.question(action: "submit", label: nil, point: nil, size: FakePhone.size, screen: signIn, app: "Messages", drafted: true),
                         PhoneSafety.question(action: "tap", label: nil, point: corner, size: FakePhone.size, screen: signIn, app: "Messages", drafted: true)] {
            #expect(question.map(NodeTools.phoneTier) == .tap)
        }
        let settings = [PhoneText(text: "Password & Security", box: CGRect(x: 20, y: 300, width: 300, height: 20))]
        for label in ["Change Password", "Sign In", "Turn Off Passcode"] {
            let account = PhoneSafety.question(action: "tap", label: label, point: nil, size: FakePhone.size, screen: settings, app: "Settings")
            #expect(account == "Tap “\(label)” on your iPhone in Settings?", "a control the shared classifier names always asks")
            #expect(account.map(NodeTools.phoneTier) == .tap)
        }
        let erase = [PhoneText(text: "Are you sure you want to delete this account data?", box: CGRect(x: 20, y: 300, width: 400, height: 20))]
        let confirmDelete = PhoneSafety.question(action: "tap", label: "Submit", point: nil, size: FakePhone.size, screen: erase, app: "Settings")
        #expect(confirmDelete.map(NodeTools.phoneTier) == .tap)
    }

    /// #297 review: a protected button stays tap-only even when a send word comes first or the screen shows a post.
    @Test func aProtectedButtonOnAPostStaysTapOnly() {
        #expect(NodeTools.phoneTier("Tap “Remove Post” on your iPhone in Instagram, on a screen showing a post?") == .tap)
        #expect(NodeTools.phoneTier("Tap “Post” on your iPhone in Instagram, on a screen showing a post?") == .spoken)
        #expect(NodeTools.phoneTier("Tap what looks like Send on your iPhone in Messages?") == .spoken)
        #expect(NodeTools.phoneTier("Tap “Clear All” on your iPhone in Instagram, on a screen showing a post?") == .tap)
        #expect(NodeTools.phoneTier("Press Return on your iPhone in Instagram, on a screen showing a post?") == .spoken)
        #expect(NodeTools.phoneTier("Tap “Publish” on your iPhone in Medium?") == .spoken)
        #expect(NodeTools.phoneTier("Tap “Send” on your iPhone in Messages, on a screen showing a delete?") == .tap)
        let tier = { (label: String) in
            PhoneSafety.question(action: "tap", label: label, point: nil, size: FakePhone.size, screen: [], app: "Etsy").map(NodeTools.phoneTier)
        }
        #expect(tier("Post “Listing” and Pay $5") == .tap, "a quote inside the label")
        #expect(tier("Post “Now” on your iPhone and Pay $5") == .tap, "the question's own words inside the label")
        #expect(tier("Post “Listing”") == .spoken)
        #expect(tier("Post and Clear All") == .tap, "a phone-only protected word")
        #expect(tier("Publish and Withdraw") == .tap)
        #expect(tier("Send Tip") == .tap)
        #expect(NodeTools.phoneTier("Tap “Delete” on your iPhone in Photos, on a screen showing a delete?") == .tap)
        #expect(NodeTools.phoneTier("Tap “Send” on your iPhone in Cash App, on a screen showing a payment or order?") == .tap)
        #expect(NodeTools.tier(of: "Remove Post") == .tap)
        #expect(NodeTools.tier(of: "Reply") == .spoken)
    }
}
