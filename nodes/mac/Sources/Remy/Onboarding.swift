import AppKit
import ApplicationServices
import AVFoundation
import CoreGraphics
import CoreLocation
import PermissionFlow
import RemyBuddy
import SwiftUI

/// What Remy needs from macOS, in the order first run asks for it.
/// Location is optional: asked once, last, and never a reason to show first run.
enum Permission: CaseIterable, Identifiable {
    case microphone, accessibility, screenRecording, automation, location

    var id: Self { self }

    var title: String {
        switch self {
        case .microphone: "Microphone"
        case .accessibility: "Accessibility"
        case .screenRecording: "Screen Recording"
        case .automation: "Automation"
        case .location: "Location"
        }
    }

    var headline: String {
        switch self {
        case .microphone: "Let Remy hear you"
        case .accessibility: "Let Remy use your apps"
        case .screenRecording: "Let Remy see your screen"
        case .automation: "Let Remy change settings"
        case .location: "Let Remy know where you are"
        }
    }

    var line: String {
        switch self {
        case .microphone: "It hears “Hey Remy” right on your Mac, so the mic dot stays on. Nothing leaves until you say it."
        case .accessibility: "So it can click and type in your apps, only when you ask."
        case .screenRecording: "So it can see what's on screen, only when a task needs it."
        case .automation: "So it can change settings like dark mode and Do Not Disturb."
        case .location: "Location lets Remy answer local questions, like weather and what's nearby. If you skip it, Remy can use a rough estimate."
        }
    }

    var granted: Bool {
        switch self {
        case .microphone: AVCaptureDevice.authorizationStatus(for: .audio) == .authorized
        case .accessibility: AXIsProcessTrusted()
        case .screenRecording: CGPreflightScreenCaptureAccess()
        case .automation: Automation.status() == .granted
        case .location: Self.whereabouts == .authorizedAlways
        }
    }

    private static var whereabouts: CLAuthorizationStatus { MainActor.assumeIsolated { MacPlace.shared.authorizationStatus } }

    /// Missing in a way first run can fix. Automation counts only when macOS
    /// has an answer for System Events, so a Mac where it isn't running
    /// doesn't open the window for it; a request asks then instead.
    var missing: Bool {
        switch self {
        case .automation: [.denied, .notAsked].contains(Automation.status())
        case .location: Self.whereabouts == .notDetermined
        default: !granted
        }
    }

    /// Whether pressing Allow raises the system's own prompt rather than opening System Settings.
    var prompts: Bool {
        switch self {
        case .microphone: AVCaptureDevice.authorizationStatus(for: .audio) == .notDetermined
        case .automation: Automation.status() != .denied
        case .location: Self.whereabouts == .notDetermined
        default: false
        }
    }

    var settingsURL: URL? {
        let pane = switch self {
        case .microphone: "Privacy_Microphone"
        case .accessibility: "Privacy_Accessibility"
        case .screenRecording: "Privacy_ScreenCapture"
        case .automation: "Privacy_Automation"
        case .location: "Privacy_LocationServices"
        }
        return URL(string: "x-apple.systempreferences:com.apple.preference.security?\(pane)")
    }

    /// The system's own prompt when it still has one, else the Settings pane.
    /// Accessibility and Screen Recording open their pane with PermissionFlow's
    /// guide docked beside System Settings: Remy's icon to drag into the list.
    @MainActor
    func ask() async {
        switch self {
        case .microphone where AVCaptureDevice.authorizationStatus(for: .audio) == .notDetermined:
            _ = await AVCaptureDevice.requestAccess(for: .audio)
            return
        case .accessibility:
            PermissionGuide.show(.accessibility)
            return
        case .screenRecording:
            PermissionGuide.show(.screenRecording)
            return
        case .automation:
            guard await Automation.ask() == .denied else { return }
        case .location where Self.whereabouts == .notDetermined:
            MacPlace.shared.requestPermission()
            return
        default:
            break
        }
        if let settingsURL { NSWorkspace.shared.open(settingsURL) }
    }
}

/// PermissionFlow's floating guide (MIT, github.com/jaywcjlove/PermissionFlow):
/// it opens the pane and docks a card with Remy's icon beside System Settings,
/// which the person drags into the list. First run closes it once the grant lands.
@MainActor
enum PermissionGuide {
    private static let flow = PermissionFlowController(configuration: .init(requiredAppURLs: [Bundle.main.bundleURL], promptForAccessibilityTrust: false))

    static func show(_ pane: PermissionFlowPane) {
        let from = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion ? nil : NSApp.keyWindow?.frame
        flow.authorize(pane: pane, suggestedAppURLs: [Bundle.main.bundleURL], sourceFrameInScreen: from)
    }

    static func close() {
        flow.closePanel()
    }
}

/// Whether Screen Recording is on now. macOS answers a process from its first
/// check onwards, so after the person turns it on Remy asks a fresh copy of
/// itself (--screen-recording-granted) before offering a restart.
enum ScreenRecordingGrant {
    static func fresh() async -> Bool {
        guard let executable = Bundle.main.executableURL else { return false }
        return await withCheckedContinuation { done in
            let check = Process()
            check.executableURL = executable
            check.arguments = ["--screen-recording-granted"]
            check.standardOutput = FileHandle.nullDevice
            check.standardError = FileHandle.nullDevice
            check.terminationHandler = { done.resume(returning: $0.terminationStatus == 0) }
            do { try check.run() } catch { done.resume(returning: false) }
        }
    }

    @MainActor
    static func restart() throws {
        let app = Bundle.main.bundleURL
        guard app.pathExtension == "app" else { throw CocoaError(.fileReadUnsupportedScheme) }
        let launch = Process()
        launch.executableURL = URL(fileURLWithPath: "/bin/sh")
        launch.arguments = ["-c", """
            i=0
            while [ "$i" -lt 150 ]; do
                if ! kill -0 "$1" 2>/dev/null; then exec /usr/bin/open "$2"; fi
                i=$((i+1))
                sleep 0.1
            done
            """, "remy-restart", String(ProcessInfo.processInfo.processIdentifier), app.path]
        launch.standardOutput = FileHandle.nullDevice
        launch.standardError = FileHandle.nullDevice
        try launch.run()
        NSApp.terminate(nil)
    }
}

/// Automation is granted per target app. First run asks for System Events,
/// which settings like dark mode and Do Not Disturb go through; the others
/// (Spotify, Notes, Mail) are asked the first time a request uses them.
enum Automation {
    enum Status { case granted, denied, notAsked, unknown }

    static let systemEvents = "com.apple.systemevents"

    /// Never prompts unless asked to. macOS answers only while that app runs.
    nonisolated static func status(of app: String = systemEvents, ask: Bool = false) -> Status {
        let target = NSAppleEventDescriptor(bundleIdentifier: app)
        guard let desc = target.aeDesc else { return .unknown }
        switch Int(AEDeterminePermissionToAutomateTarget(desc, typeWildCard, typeWildCard, ask)) {
        case Int(noErr): return .granted
        case errAEEventNotPermitted: return .denied
        case errAEEventWouldRequireUserConsent: return .notAsked
        default: return .unknown
        }
    }

    /// Starts System Events in the background, then shows macOS's prompt for it.
    static func ask() async -> Status {
        let configuration = NSWorkspace.OpenConfiguration()
        configuration.activates = false
        configuration.addsToRecentItems = false
        _ = try? await NSWorkspace.shared.openApplication(at: URL(fileURLWithPath: "/System/Library/CoreServices/System Events.app"),
                                                          configuration: configuration)
        return await Task.detached { status(ask: true) }.value
    }
}

/// This install's account on the brain: an invite code redeemed on first
/// run binds the install to its owner's home (JARA-91's /v1/account). The
/// same code signs in again on a reinstall or another Mac.
enum Account {
    /// `moved`: this install re-linked to a new token on another device (a copied token raced this Mac's re-link).
    enum Status: Equatable {
        case signedIn, signedOut, moved(Date?), invalidated, unknown

        var needsReplacement: Bool {
            switch self {
            case .moved, .invalidated: true
            default: false
            }
        }

        var signInMessage: String? {
            switch self {
            case .signedOut: "Sign in with your invite code or a code from Remy on another device."
            case .invalidated: "Your sign-in is no longer valid on this Mac. Enter a new invite code."
            case .moved(let at):
                "Your sign-in moved to another device" + (at.map { " at " + $0.formatted(date: .abbreviated, time: .shortened) } ?? "") + ". Enter a new invite code."
            case .signedIn, .unknown: nil
            }
        }
    }
    enum RelinkResult { case registered, retry, usedUp, refused }

    enum RedeemError: Error {
        case invalid, usedUp, otherAccount, rateLimited, unreachable, replacementExpired, needsKey
        case installRejected(Status)

        /// A link code from another device reads differently when it's spent or wrong.
        func message(link: Bool = false) -> String {
            switch self {
            case .invalid: link ? "That code doesn't work. Check it on your other device." : "That code doesn't work."
            case .usedUp: link ? "That code was used or expired. Get a new code on your other device." : "That invite was used, expired, or revoked. Ask for a new code."
            case .otherAccount: "This Mac is signed in to another account."
            case .rateLimited: "Too many tries. Wait a while and try again."
            case .unreachable: "Remy can't reach its home. Try again."
            case .replacementExpired: "This sign-in attempt expired. Try again with your new invite."
            case .needsKey: "This Mac needs an update before it can join with a code."
            case .installRejected(let status): status.signInMessage ?? "Remy can't reach its home. Try again."
            }
        }
    }

    /// A code from Remy on another device (devices.link) rather than an
    /// invite: six characters, read without case, spaces or dashes.
    static func isLinkCode(_ code: String) -> Bool {
        let plain = code.uppercased().filter { $0 != "-" && !$0.isWhitespace }
        return plain.count == 6 && plain.allSatisfy { "23456789ABCDEFGHJKMNPQRSTVWXYZ".contains($0) }
    }

    /// Signed out only when the brain says so. A brain without accounts, or
    /// one out of reach, never holds first run up.
    static func status(token: String? = nil) async -> Status {
        guard let (status, reply) = await call("v1/account", method: "GET", token: token) else { return .unknown }
        return accountStatus(status, reply: reply)
    }

    static func revoked(_ token: String) async -> Bool {
        await confirmedRevocation(
            ask: { await call("v1/account/state", method: "GET", headers: $0, token: token) },
            proof: { try? await DeviceKey.accountStateHeaders(token: token) }
        )
    }

    static func confirmedRevocation(ask: ([String: String]) async -> (Int, [String: Any])?,
                                    proof: () async -> [String: String]?) async -> Bool {
        guard var (status, body) = await ask([:]) else { return false }
        if status == 401, body["error"] as? String == "device_proof_required" {
            guard let headers = await proof(), let reply = await ask(headers) else { return false }
            (status, body) = reply
        }
        return status == 410 && body["state"] as? String == "revoked"
    }

    static func accountStatus(_ status: Int, reply: [String: Any]) -> Status {
        switch (status, reply["error"] as? String) {
        case (200, _): .signedIn
        case (401, "unknown_install"): .invalidated
        case (404, "no_account"): .signedOut
        case (410, "moved"): .moved((reply["at"] as? Double).flatMap {
            $0.isFinite ? Date(timeIntervalSince1970: $0 / 1000) : nil
        })
        default: .unknown
        }
    }

    /// `unconfirmed`: the revoke may have gone through without a reply (no reply, a 5xx, or a sign-out the brain is still
    /// finishing), so only the same token trying again can tell.
    enum SignOut: Equatable { case signedOut, ownerHome, failed, unconfirmed }

    /// The account this install is signed in to, as GET /v1/account names it (`{id, name?}`); nil when it isn't or the brain is out of reach.
    static func details() async -> [String: Any]? {
        guard let (status, reply) = await call("v1/account", method: "GET"), status == 200 else { return nil }
        return reply["account"] as? [String: Any]
    }

    /// Signs this install out of its home (POST /v1/account/sign-out, with a sign_out proof when the Secure Enclave can
    /// give one): the brain revokes its token and unbinds it, and no other device. A token the brain already refuses or
    /// that's in no home counts as signed out; the owner's Mac is removed from the dashboard instead.
    @MainActor static func signOut(retrying: Bool = false, home: HomeLink? = nil,
                                   install: () async throws -> String = { try await Services.installToken() },
                                   request: (String) async -> (Int, [String: Any])? = sendSignOut,
                                   checkRevocation: (String) async -> Bool = revoked) async -> SignOut {
        guard let token = try? await install() else { return retrying ? .unconfirmed : .failed }
        let owner = home?.taskFileOwner(for: token)
        let reply = await request(token)
        let result = signOutResult(reply, retrying: retrying)
        guard result == .signedOut, let owner, let home else { return result }
        if reply?.0 == 401, !(await checkRevocation(token)) { return result }
        if let current = home.localSignIn(), current != token { return result }
        if owner == home.taskFileOwner(for: token) { home.window.codeHost.forgetTaskFiles(of: owner) }
        return result
    }

    private static func sendSignOut(_ token: String) async -> (Int, [String: Any])? {
        let proof = (try? await DeviceKey.signOutHeaders(token: token)) ?? [:]
        return await call("v1/account/sign-out", method: "POST", headers: proof, token: token)
    }

    /// A token the brain already refuses, or that's in no home, counts as signed out; a 502 is jarvis-keys refusing the
    /// revoke, and the owner's Mac never starts one. After a try the brain may have taken (\`retrying\`), nothing else is
    /// certain: a proof that fails now says nothing about the earlier revoke.
    static func signOutResult(_ reply: (Int, [String: Any])?, retrying: Bool = false) -> SignOut {
        guard let (status, body) = reply else { return .unconfirmed }
        switch (status, body["error"] as? String) {
        case (200, _):
            guard body["error"] == nil, let flag = body["signed_out"] as? NSNumber,
                  CFGetTypeID(flag) == CFBooleanGetTypeID(), flag.boolValue else { return .unconfirmed }
            return .signedOut
        case (401, "unknown_install"), (403, "no_account"): return .signedOut
        case (502, "keys_unavailable"): return .failed
        case (409, "owner_home"): return .ownerHome
        case (404, "not_found"): return .failed
        case _ where retrying: return .unconfirmed
        case (409, "signing_out"), (500..., _): return .unconfirmed
        default: return .failed
        }
    }

    /// Whether this install needs a device key; nil if the account check was inconclusive.
    static func keyless() async -> Bool? {
        guard let (status, reply) = await call("v1/account", method: "GET") else { return nil }
        if status == 404, reply["error"] as? String == "no_account" { return false }
        if status == 410, reply["error"] as? String == "moved" { return false }
        guard status == 200 else { return nil }
        switch reply["device_key"] as? String {
        case "none": return true
        case "registered": return false
        default: return nil
        }
    }

    static func redeemReplacement(_ code: String, token: String) async throws(RedeemError) {
        guard let proof = try? await DeviceKey.redeemHeaders(token: token) else {
            if let (status, _) = await call("v1/account", method: "GET", token: token), status == 401 || status == 410 {
                throw .replacementExpired
            }
            throw .unreachable
        }
        guard let body = try? JSONSerialization.data(withJSONObject: ["code": code]),
              let (status, reply) = await call("v1/account/redeem", method: "POST", body: body, headers: proof, token: token) else { throw .unreachable }
        if status == 401, reply["error"] as? String == "unknown_install" { throw .replacementExpired }
        if status == 410, reply["error"] as? String == "moved" { throw .replacementExpired }
        try check(status)
        guard status == 200, let id = (reply["account"] as? [String: Any])?["id"] as? String else { throw .unreachable }
        if reply["device_key"] as? String == "registered" { return }
        guard reply["device_key"] == nil,
              let (status, account) = await call("v1/account", method: "GET", token: token),
              status == 200, account["device_key"] as? String == "registered",
              (account["account"] as? [String: Any])?["id"] as? String == id else { throw .unreachable }
    }

    /// Signs `token`, a re-link's new install token, in with a re-link code and this Mac's device key; whether its key registered.
    static func relink(_ code: String, token: String) async -> RelinkResult {
        guard let proof = try? await DeviceKey.redeemHeaders(token: token),
              let body = try? JSONSerialization.data(withJSONObject: ["code": code]),
              let (status, reply) = await call("v1/account/redeem", method: "POST", body: body, headers: proof, token: token) else { return .retry }
        if status == 200 && reply["device_key"] as? String == "registered" { return .registered }
        if status == 410 && reply["error"] as? String == "used_up" { return .usedUp }
        return status >= 500 || status == 429 ? .retry : .refused
    }

    enum Redeemed: Equatable {
        case signedIn
        /// The device that made the code hasn't tapped Allow yet. The fingerprint is this Mac's key, which that device shows too.
        case waiting(until: Date, fingerprint: String?)
        /// The account is signed in; the brain connection will re-link its keyless install.
        case relink
    }

    /// An invite signs in at once. A link code from another device answers
    /// 202 until that device taps Allow, so the caller asks again every few seconds.
    static func redeem(_ code: String) async throws(RedeemError) -> Redeemed {
        var request: [String: Any] = ["code": code.trimmingCharacters(in: .whitespacesAndNewlines)]
        if isLinkCode(code) { request["device"] = ["kind": "mac", "name": Host.current().localizedName ?? "Mac"] }
        let body = try? JSONSerialization.data(withJSONObject: request)
        let headers = (try? await DeviceKey.redeemHeaders()) ?? [:]
        guard !Task.isCancelled else { throw .unreachable }
        guard let (status, reply) = await call("v1/account/redeem", method: "POST", body: body, headers: headers) else { throw .unreachable }
        return try await redeemResponse(status, reply: reply)
    }

    static func redeemResponse(_ status: Int, reply: [String: Any]) async throws(RedeemError) -> Redeemed {
        let account = accountStatus(status, reply: reply)
        if account.needsReplacement { throw .installRejected(account) }
        switch status {
        case 202:
            guard let expires = reply["expires_at"] as? Double, expires.isFinite else { throw .unreachable }
            var fingerprint = reply["fingerprint"] as? String
            if fingerprint == nil { fingerprint = await DeviceKey.fingerprint() }
            return .waiting(until: Date(timeIntervalSince1970: expires / 1000), fingerprint: fingerprint)
        case 200: return reply["device_key"] as? String == "relink_required" ? .relink : .signedIn
        case 401 where reply["error"] as? String == "device_key_required": throw .needsKey
        default:
            try check(status)
            throw .unreachable
        }
    }

    private static func check(_ status: Int) throws(RedeemError) {
        switch status {
        case 200..<300: return
        case 400: throw .invalid
        case 409: throw .otherAccount
        case 410: throw .usedUp
        case 429: throw .rateLimited
        default: throw .unreachable
        }
    }

    private static func call(_ path: String, method: String, body: Data? = nil, headers: [String: String] = [:], token: String? = nil) async -> (Int, [String: Any])? {
        var resolved = token
        if resolved == nil { resolved = try? await Services.installToken() }
        guard let token = resolved else { return nil }
        var request = URLRequest(url: Services.brain.appending(path: path), timeoutInterval: 6)
        request.httpMethod = method
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        for (name, value) in headers { request.setValue(value, forHTTPHeaderField: name) }
        if let body {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = body
        }
        guard let (data, response) = try? await Services.session.data(for: request),
              let status = (response as? HTTPURLResponse)?.statusCode else { return nil }
        return (status, (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:])
    }
}

/// Home's Settings → Sign Out, kept in defaults from the first try until the brain refuses it for certain or the Mac has
/// recorded that it's signed out (\`end\`), so a revoke that went through without a reply still ends with this Mac signed
/// out. Until then Remy holds the microphone, the brain link and new work closed, and the same token asks again.
@MainActor
final class SignOutIntent {
    static let key = "account.signOutPending"
    private let defaults: UserDefaults
    private let retryAfter: Duration
    private let attempt: @MainActor (_ retrying: Bool) async -> Account.SignOut

    init(defaults: UserDefaults = .standard, retryAfter: Duration = .seconds(20),
         attempt: @escaping @MainActor (_ retrying: Bool) async -> Account.SignOut = { await Account.signOut(retrying: $0) }) {
        self.defaults = defaults
        self.retryAfter = retryAfter
        self.attempt = attempt
    }

    var pending: Bool { defaults.bool(forKey: Self.key) }

    /// The first try; an unconfirmed result stays pending for `finish`.
    func begin() async -> Account.SignOut {
        defaults.set(true, forKey: Self.key)
        return settled(await attempt(false))
    }

    /// Asks again until the brain answers for certain.
    func finish() async -> Account.SignOut {
        while true {
            let result = settled(await attempt(true))
            if result != .unconfirmed { return result }
            try? await Task.sleep(for: retryAfter)
        }
    }

    /// The Mac has recorded that it's signed out.
    func end() {
        defaults.removeObject(forKey: Self.key)
    }

    private func settled(_ result: Account.SignOut) -> Account.SignOut {
        if result == .failed || result == .ownerHome { end() }
        return result
    }
}

/// First run: one window that signs in, then asks for each missing
/// permission in turn with its live status, then waits to hear “Hey Remy”.
/// A Mac that has everything never sees it. Screen Recording applies only
/// in a new process, so Remy can offer to restart and pick up where it was.
@MainActor
@Observable
final class Onboarding {
    enum Step: Hashable {
        case signIn
        case privacy
        case permission(Permission)
        case email
        case watch
        case apps
        case devices
        case hello

        /// The step's name in the list along the top. Permissions share one.
        var name: String {
            switch self {
            case .signIn: "Welcome"
            case .privacy: "Privacy"
            case .permission: "Permissions"
            case .email: "Email"
            case .watch: "What to watch"
            case .apps: "Connect your apps"
            case .devices: "Your devices"
            case .hello: "Try it"
            }
        }

        /// How the step is saved between launches, so a relaunch comes back to it.
        var key: String {
            switch self {
            case .signIn: "signIn"
            case .privacy: "privacy"
            case .permission(let permission): "permission.\(permission)"
            case .email: "email"
            case .watch: "watch"
            case .apps: "apps"
            case .devices: "devices"
            case .hello: "hello"
            }
        }

        init?(key: String) {
            guard let step = ([.signIn, .privacy, .email, .watch, .apps, .devices, .hello] + Permission.allCases.map(Step.permission)).first(where: { $0.key == key }) else { return nil }
            self = step
        }

        /// The same, where the full names don't fit.
        var shortName: String {
            switch self {
            case .watch: "Watch"
            case .apps: "Apps"
            case .devices: "Devices"
            default: name
            }
        }
    }

    static let resumeKey = "onboarding.inProgress"
    /// The step first run was on, kept until it finishes or the person closes it, so any relaunch lands back there.
    static let stepKey = "onboarding.step"
    /// Set once first run is finished, or was never needed; the brain hears it on hello as onboarded.
    static let doneKey = "onboarding.done"
    private static let skippedKey = "onboarding.skippedPermissions"
    /// Gmail was seen connected, so a later first run skips the email step.
    static let emailConnectedKey = "onboarding.emailConnected"
    /// Email was skipped in first run: Home leads with Connect your email until it's connected.
    static let connectEmailKey = "home.connectEmail"

    var steps: [Step] = []
    var index = 0
    var granted: Set<Permission> = []
    var code = ""
    var redeeming = false
    /// A link code was taken: this Mac waits for the device that made it to tap Allow.
    var waitingForAllow = false
    /// This Mac's key fingerprint while it waits, for the person to compare with the Allow prompt.
    var waitingFingerprint: String?
    var codeError: String?
    var recoveryMessage: String?
    var recoveryNeedsInvite = true
    /// Permissions first run sent to System Settings this run.
    var asked: Set<Permission> = []
    var screenNeedsRestart = false
    var screenRestartError: String?
    var heard = false
    var wakeEnabled = true
    /// Remy's voice state while the window shows, for the mark.
    var voice: RemyState = .idle
    var level = 0.0
    /// The apps step's tiles, over the brain's apps bridge.
    let apps = AppConnections()
    /// The devices step: link codes for a phone or computer, and the TV.
    let devices = DeviceLinks()
    let tv: TVPairing
    /// Whether the devices step offers the TV, from the brain's features or the TV setting.
    var tvEnabled: Bool
    /// Whether the brain can link devices (its features include devices.link). Without it the devices step is skipped and unnamed.
    var devicesEnabled = false
    /// The brain's connection scans, shared with the brain link; the email step shows Gmail's.
    var scans: ScanProgress?
    /// What to keep an eye on, written to the brain's suggestion settings as the step is left.
    let watch = WatchPicks()
    /// The person pressed Connect or Try again, so a late Gmail status doesn't skip the step.
    var emailTried = false
    /// Why the brain refused Try again on Gmail's scan, until the person acts.
    var scanRefusal: String? { scans?.retryRefusal }

    @ObservationIgnored private let check: (Permission) -> Bool
    /// A check that sees a grant this process can't yet, for Screen Recording; nil in tests.
    @ObservationIgnored private let fresh: ((Permission) async -> Bool)?
    @ObservationIgnored private var asking = false
    @ObservationIgnored let prompts: (Permission) -> Bool
    @ObservationIgnored private let defaults: UserDefaults
    @ObservationIgnored private var window: NSWindow?
    @ObservationIgnored private var poll: Task<Void, Never>?
    @ObservationIgnored private var redeemTask: Task<Void, Never>?
    @ObservationIgnored private var advancing: Task<Void, Never>?
    @ObservationIgnored private var activeObserver: NSObjectProtocol?
    @ObservationIgnored private var closeObserver: NSObjectProtocol?
    @ObservationIgnored private var start: (() -> Void)?
    @ObservationIgnored private var completed: (() -> Void)?
    private(set) var appOnly = false
    private var embeddedHidden = false
    @ObservationIgnored var onSignedIn: (() -> Void)?
    @ObservationIgnored var onInstallRejected: ((Account.Status) -> Void)?
    @ObservationIgnored private var terminateObserver: NSObjectProtocol?
    /// Remy is quitting (its own relaunch, or macOS's Quit & Reopen), so first run picks up again at the next launch.
    @ObservationIgnored private var quitting = false

    init(check: @escaping (Permission) -> Bool = { $0.granted }, prompts: @escaping (Permission) -> Bool = { $0.prompts },
         defaults: UserDefaults = .standard, tv: TVPairing? = nil, fresh: ((Permission) async -> Bool)? = nil) {
        self.check = check
        self.fresh = fresh
        self.tv = tv ?? TVPairing()
        self.prompts = prompts
        self.defaults = defaults
        tvEnabled = TVSettings(defaults).enabled
    }

    var step: Step { steps.indices.contains(index) ? steps[index] : .hello }

    /// The steps this run shows by name.
    var shown: [Step] { devicesEnabled ? steps : steps.filter { $0 != .devices } }

    /// What this Mac still needs, in order. Hello follows any other step, and
    /// a first run that was cut short always ends with it. Sign-in and the
    /// permissions are re-checked live, so a resumed run asks only for what's
    /// still missing, then carries on from the step it was on. Email follows
    /// the permissions unless Gmail is already connected; what to watch
    /// follows it, while Gmail's scan runs.
    static func plan(account: Account.Status, missing: [Permission], resuming: Bool, at saved: Step? = nil,
                     privacyPending: Bool = false, emailConnected: Bool = false) -> [Step] {
        var steps: [Step] = account == .signedOut ? [.signIn] : []
        steps += missing.map(Step.permission)
        guard steps.contains(where: { $0 != .permission(.location) }) || resuming else { return [] }
        if privacyPending { steps.insert(.privacy, at: account == .signedOut ? 1 : 0) }
        let rest: [Step] = (emailConnected ? [] : [.email]) + [.watch, .apps, .devices, .hello]
        return steps + rest[(saved.flatMap { rest.firstIndex(of: $0) } ?? 0)...]
    }

    static func steps(account: Account.Status, defaults: UserDefaults = .standard, appOnly: Bool = true,
                      missing: () -> [Permission] = { Permission.allCases.filter(\.missing) }) -> [Step] {
        let saved = defaults.string(forKey: stepKey).flatMap(Step.init(key:))
        let privacyPending = !defaults.bool(forKey: doneKey) && (saved == nil || saved == .signIn || saved == .privacy)
        if appOnly {
            var steps: [Step] = account == .signedOut ? [.signIn] : []
            guard !defaults.bool(forKey: doneKey), account != .unknown else { return steps }
            if privacyPending { steps.append(.privacy) }
            let rest: [Step] = (defaults.bool(forKey: emailConnectedKey) ? [] : [.email]) + [.watch, .apps, .devices]
            return steps + rest[(saved.flatMap { rest.firstIndex(of: $0) } ?? 0)...]
        }
        let skipped = Set(defaults.stringArray(forKey: skippedKey) ?? [])
        return plan(account: account, missing: missing().filter { !skipped.contains(Step.permission($0).key) },
                    resuming: saved != nil || defaults.bool(forKey: resumeKey), at: saved, privacyPending: privacyPending,
                    emailConnected: defaults.bool(forKey: emailConnectedKey))
    }

    /// Whether Home opens before the brain has said whose Mac this is, as it does with the brain out of reach: he has
    /// finished setting Remy up, and this Mac still holds its sign-in.
    static func opensHome(signIn: String?, defaults: UserDefaults = .standard) -> Bool {
        signIn != nil && defaults.bool(forKey: doneKey)
    }

    func embed(_ steps: [Step], start: @escaping () -> Void, completed: @escaping () -> Void) {
        appOnly = true
        self.steps = steps
        self.start = start
        self.completed = completed
        index = 0
        code = ""
        codeError = nil
        if recoveryMessage == nil { defaults.set(true, forKey: Self.resumeKey) }
        entered()
    }

    func hideSetup() {
        embeddedHidden = true
        left()
    }

    func reopenSetup() {
        guard embeddedHidden else { return }
        embeddedHidden = false
        reconnectDevices()
    }

    func reconnectDevices() {
        if !embeddedHidden, step == .devices, devices.link == nil { devices.start() }
    }

    func skipPermission() {
        guard case .permission = step else { return }
        let skipped = Set(defaults.stringArray(forKey: Self.skippedKey) ?? [])
        defaults.set(Array(skipped.union([step.key])), forKey: Self.skippedKey)
        advance()
    }

    /// Shows the window. The start closure arms the voice and the brain link:
    /// at the hello step, or when the window closes before it.
    func show(_ steps: [Step], start: @escaping () -> Void) {
        if let window {
            NSApp.activate()
            window.makeKeyAndOrderFront(nil)
            return
        }
        self.steps = steps
        self.start = start
        index = 0
        asked = []
        granted = []
        screenNeedsRestart = false
        screenRestartError = nil
        heard = false
        if recoveryMessage == nil { defaults.set(true, forKey: Self.resumeKey) }
        let window = Self.window()
        let host = NSHostingView(rootView: OnboardingView(model: self))
        host.sizingOptions = []
        window.contentView = host
        window.center()
        self.window = window
        NSApp.activate()
        window.makeKeyAndOrderFront(nil)
        closeObserver = NotificationCenter.default.addObserver(forName: NSWindow.willCloseNotification, object: window, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.closed() }
        }
        activeObserver = NotificationCenter.default.addObserver(forName: NSApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.cameBack() }
        }
        terminateObserver = NotificationCenter.default.addObserver(forName: NSApplication.willTerminateNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.quitting = true }
        }
        poll = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(1))
                guard !Task.isCancelled else { return }
                self?.refresh()
            }
        }
        entered()
    }

    func showRecovery(_ message: String, requiresInvite: Bool, onRecovered: @escaping () -> Void) {
        recoveryMessage = message
        recoveryNeedsInvite = requiresInvite
        show([.signIn], start: onRecovered)
    }

    func focusSignIn() -> Bool {
        guard step == .signIn, let window else { return false }
        NSApp.activate()
        window.makeKeyAndOrderFront(nil)
        return true
    }

    func disconnected() {
        apps.reset()
        scans?.retireRetry()
    }

    /// The brain link dropped or came back, on either launch. A drop retires pending sign-ins and the scan's retry; a return
    /// re-reads the apps on Email or Apps, so only a fresh lookup and a new press can start a sign-in, resends submitted
    /// picks and resumes device pairing.
    func brainConnected(_ up: Bool) {
        guard up else { return disconnected() }
        if step == .email || step == .apps { apps.refresh(email: step == .email) }
        watch.connected()
        reconnectDevices()
    }

    /// A brain message for first run's steps. Returns true when it answers them alone.
    func fromBrainLink(_ message: [String: Any]) -> Bool {
        apps.fromBrain(message) || devices.fromBrain(message) || watch.fromBrain(message) || fromBrain(message)
    }

    func forgetAccount() {
        watch.reset()
        scans?.reset()
        apps.reset()
        emailTried = false
        defaults.removeObject(forKey: Self.emailConnectedKey)
        defaults.removeObject(forKey: Self.connectEmailKey)
    }

    func suspend() {
        start = nil
        if appOnly {
            completed = nil
            cancelWaiting()
            left()
            steps = []
            return
        }
        let wasQuitting = quitting
        quitting = true
        window?.close()
        quitting = wasQuitting
    }

    /// The first-run window: titled with only a close button, so the brand
    /// sits beside it in the title bar.
    static func window() -> NSWindow {
        let window = NSWindow(contentRect: NSRect(origin: .zero, size: OnboardingView.size),
                              styleMask: [.titled, .closable, .fullSizeContentView], backing: .buffered, defer: false)
        window.titlebarAppearsTransparent = true
        window.titleVisibility = .hidden
        window.title = "Set up Remy"
        window.isMovableByWindowBackground = true
        window.isReleasedWhenClosed = false
        window.setFrame(NSRect(origin: .zero, size: OnboardingView.size), display: false)
        window.standardWindowButton(.miniaturizeButton)?.isHidden = true
        window.standardWindowButton(.zoomButton)?.isHidden = true
        return window
    }

    // MARK: actions

    func redeem(using redeemAccount: @escaping @MainActor (String) async throws(Account.RedeemError) -> Account.Redeemed = Account.redeem,
                pollEvery: Duration = .seconds(3)) async {
        let code = self.code
        guard !redeeming, !code.trimmingCharacters(in: .whitespaces).isEmpty else { return }
        redeeming = true
        codeError = nil
        if recoveryMessage != nil, recoveryNeedsInvite {
            defer { redeeming = false }
            do {
                try await ReplacementSignIn.live.signIn(code)
                self.code = ""
                window?.close()
                begin()
            } catch {
                codeError = error.message()
            }
            return
        }
        let task = Task {
            defer {
                redeemTask = nil
                redeeming = false
                waitingForAllow = false
                waitingFingerprint = nil
            }
            do throws(Account.RedeemError) {
                while !Task.isCancelled {
                    let redeemed = try await redeemAccount(code)
                    guard !Task.isCancelled else { return }
                    switch redeemed {
                    case .signedIn, .relink:
                        if recoveryMessage != nil {
                            window?.close()
                            begin()
                        } else {
                            onSignedIn?()
                            advance()
                        }
                        return
                    case .waiting(let until, let fingerprint):
                        let remaining = until.timeIntervalSinceNow
                        guard remaining > 0 else { throw .usedUp }
                        waitingForAllow = true
                        waitingFingerprint = fingerprint
                        try? await Task.sleep(for: min(pollEvery, .seconds(remaining)))
                    }
                }
            } catch {
                guard !Task.isCancelled else { return }
                if case .installRejected(let status) = error, let onInstallRejected {
                    self.code = ""
                    onInstallRejected(status)
                    return
                }
                codeError = error.message(link: Account.isLinkCode(code))
            }
        }
        redeemTask = task
        await task.value
    }

    /// Stops waiting for Allow on the other device; the code can be typed again.
    func cancelWaiting() { redeemTask?.cancel() }

    /// Gmail's latest connection scan, from the brain's scan frames.
    var emailScan: ScanProgress.Scan? {
        guard let scan = scans?.latest, scan.source == "gmail" else { return nil }
        return scan
    }

    var emailPhase: EmailPhase {
        let scan = emailScan
        switch apps.state("gmail") {
        case .opening, .signingIn: return .signingIn
        case .idle where scan == nil:
            if apps.catalog == .failed { return .failed("Remy couldn't check whether Gmail is connected. Try again.") }
            return emailTried ? apps.note.map(EmailPhase.failed) ?? .choose : .choose
        case .idle, .connected: return scanRefusal.map { .refused(scan, $0) } ?? .connected(scan)
        }
    }

    /// The brain's refusal of Try again, when this connection didn't start the scan (a reconnect since): the step says
    /// so and offers to connect Gmail again, which starts a new read from here.
    func fromBrain(_ message: [String: Any]) -> Bool {
        guard message["type"] as? String == "error", let id = message["id"] as? String,
              step == .email else { return false }
        scans?.refuseRetry(id, reason: message["error"] as? String ?? "Remy couldn't try again. Connect Gmail again to read your mail.")
        return false
    }

    func connectEmailAgain() {
        guard step == .email, scanRefusal != nil else { return }
        scans?.retireRetry()
        emailTried = true
        apps.reconnect("gmail")
    }

    /// Gmail's sign-in, through the same apps bridge as the apps step. Its
    /// read-only scan starts on the brain once the sign-in lands.
    func connectEmail() {
        guard step == .email, apps.state("gmail") == .idle, emailScan == nil else { return }
        if apps.catalog == .failed { return apps.refresh(email: true) }
        guard apps.catalog == .loaded else { return }
        emailTried = true
        apps.connect("gmail")
    }

    /// Skip for now: Home leads with Connect your email instead.
    func skipEmail() {
        guard step == .email else { return }
        defaults.set(true, forKey: Self.connectEmailKey)
        advance()
    }

    func retryScan() {
        emailTried = true
        scans?.retry()
    }

    /// The picker's tiles that the scan found a real example of.
    var watchFound: Set<WatchTopic> {
        WatchTopic.found(in: emailScan?.foundBy ?? [:])
    }

    var locationShared: Bool { check(.location) }

    func allow(_ permission: Permission) async {
        asked.insert(permission)
        await permission.ask()
        refresh()
    }

    func restartRemy(using restart: @MainActor () throws -> Void = ScreenRecordingGrant.restart) {
        guard step == .permission(.screenRecording), screenNeedsRestart, !check(.screenRecording) else { return }
        screenRestartError = nil
        quitting = true
        do {
            try restart()
        } catch {
            quitting = false
            screenRestartError = "Remy couldn’t restart. Quit and open Remy again to finish this step."
        }
    }

    func advance() {
        advancing?.cancel()
        advancing = nil
        guard index + 1 < steps.count else { return finish() }
        left()
        index += 1
        while step == .devices, !devicesEnabled, index + 1 < steps.count { index += 1 }
        entered()
    }

    func finish() {
        defaults.removeObject(forKey: Self.resumeKey)
        defaults.removeObject(forKey: Self.stepKey)
        defaults.set(true, forKey: Self.doneKey)
        if appOnly {
            let completed = self.completed
            self.completed = nil
            left()
            steps = []
            begin()
            completed?()
            return
        }
        window?.close()
    }

    func voiceChanged(_ state: RemyState) {
        voice = state
    }

    func confirmedWake() {
        guard steps.indices.contains(index), step == .hello, wakeEnabled else { return }
        heard = true
    }

    // MARK: private

    private func entered() {
        if appOnly, step == .devices, !devicesEnabled { return finish() }
        if recoveryMessage == nil { defaults.set(step.key, forKey: Self.stepKey) }
        if [.email, .watch, .apps, .devices, .hello].contains(step) { begin() }
        if step == .email || step == .apps { apps.refresh(email: step == .email) }
        if step == .devices, !embeddedHidden { devices.start() }
        refresh()
    }

    /// Leaving the devices step stops its code renewal and any TV search; leaving the picker writes its picks.
    private func left() {
        if step == .email {
            apps.cancelConnect("gmail")
            scans?.retireRetry()
        }
        if step == .watch { watch.save() }
        guard step == .devices else { return }
        devices.stop(clearLink: appOnly)
        tv.cancel()
    }

    private func begin() {
        let start = self.start
        self.start = nil
        start?()
    }

    /// Ticks off what's allowed, and moves on a beat after the current step's permission is.
    /// Screen Recording can be granted but not yet usable by this process.
    func refresh() {
        if step == .email { return emailChecked() }
        guard case .permission(let current) = step else { return }
        if check(current) {
            if current == .screenRecording {
                screenNeedsRestart = false
                screenRestartError = nil
            }
            allowed(current)
            return
        }
        granted.remove(current)
        advancing?.cancel()
        advancing = nil
        if current == .screenRecording, asked.contains(current), let fresh, !asking, !screenNeedsRestart {
            let at = index
            asking = true
            Task { [weak self] in
                let on = await fresh(current)
                guard let self else { return }
                self.asking = false
                guard on, self.index == at, self.step == .permission(current), self.asked.contains(current),
                      !self.check(current) else { return }
                self.screenNeedsRestart = true
                if let window = self.window {
                    PermissionGuide.close()
                    NSApp.activate()
                    window.makeKeyAndOrderFront(nil)
                }
            }
        }
    }

    /// Gmail connected: remembered so a relaunch skips the step, and a Gmail
    /// that was already connected before the person pressed anything skips it now.
    private func emailChecked() {
        guard apps.state("gmail") == .connected else { return }
        defaults.set(true, forKey: Self.emailConnectedKey)
        if !emailTried { advance() }
    }

    /// The first tick for a guided permission closes the guide and brings first run back in front.
    private func allowed(_ current: Permission) {
        let first = !granted.contains(current)
        granted.insert(current)
        if first, let window, current == .accessibility || current == .screenRecording {
            PermissionGuide.close()
            NSApp.activate()
            window.makeKeyAndOrderFront(nil)
        }
        guard advancing == nil else { return }
        let at = index
        advancing = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(700))
            guard let self, !Task.isCancelled, self.index == at else { return }
            self.advance()
        }
    }

    /// Back from System Settings: the apps step re-reads its connections, a permission step checks again.
    func cameBack() {
        if step == .email || step == .apps { apps.cameBack() }
        refresh()
    }

    func closed() {
        poll?.cancel()
        advancing?.cancel()
        advancing = nil
        cancelWaiting()
        if window != nil { PermissionGuide.close() }
        left()
        for observer in [activeObserver, closeObserver, terminateObserver].compactMap({ $0 }) { NotificationCenter.default.removeObserver(observer) }
        activeObserver = nil
        closeObserver = nil
        terminateObserver = nil
        window = nil
        if recoveryMessage != nil {
            code = ""
            codeError = nil
            return
        }
        guard !quitting else { return }
        if step == .signIn {
            start = nil
            return
        }
        if step == .email, !emailPhase.connected { defaults.set(true, forKey: Self.connectEmailKey) }
        defaults.removeObject(forKey: Self.resumeKey)
        defaults.removeObject(forKey: Self.stepKey)
        begin()
    }
}
