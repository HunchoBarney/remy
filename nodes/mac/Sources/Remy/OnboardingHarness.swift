#if DEBUG
import AppKit
import AVFoundation
import SwiftUI

/// Debug builds only: renders the first-run and feedback windows in each
/// state, light and dark, to PNGs for the owner's preview, and the first-run
/// demos to an MP4. Every permission and the brain are stubbed, so it asks
/// macOS for nothing; its only network calls fetch the public app logos.
///
///     remy-shots --onboarding-shots <dir>
///     remy-shots --onboarding-film <file.mp4>
@MainActor
enum OnboardingHarness {
    static func run(_ arguments: [String]) -> Never {
        let film = arguments.firstIndex(of: "--onboarding-film")
        guard let index = film ?? arguments.firstIndex(of: "--onboarding-shots"), arguments.indices.contains(index + 1) else {
            print("usage: --onboarding-shots <dir> | --onboarding-film <file.mp4>")
            exit(2)
        }
        let out = URL(fileURLWithPath: arguments[index + 1])
        _ = NSApplication.shared
        NSApp.setActivationPolicy(.prohibited)
        if film != nil {
            record(to: out)
        } else {
            if arguments.contains("--remote-approval-only") {
                let confirmations = RemoteConfirmations()
                confirmations.presents = false
                _ = confirmations.fromBrain(["type": "confirm", "remote": true, "id": "sample", "tier": "ordinary",
                    "prompt": "Demo PC: Click Send?", "action": String(repeating: "a", count: 64),
                    "expires_at": Date().addingTimeInterval(60).timeIntervalSince1970 * 1000])
                try? FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
                saveShots([("remote-approval", AnyView(RemoteConfirmPrompt(confirmations: confirmations)), false)], to: out)
            } else if arguments.contains("--resume-only") {
                try? FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
                saveShots([("resume-prompt", resumePrompt(account: "Karanvir Kang"), false), ("resume-prompt-no-account", resumePrompt(account: nil), false),
                           ("resume-prompt-long-account", resumePrompt(account: "karanvir.kang.longest.address@a-very-long-company-domain.io"), false)], to: out)
            } else {
                shots(to: out, recoveryOnly: arguments.contains("--recovery-only"))
            }
        }
        exit(0)
    }

    /// A finished sign-in's Finish it prompt, with a long two-line request so the whole of it shows.
    private static func resumePrompt(account: String?) -> AnyView {
        let offers = ResumeOffers()
        offers.presents = false
        var offer: [String: Any] = ["type": "resume", "offer": "o1", "app": "notion", "name": "Notion",
            "request": "Read my Notion pages from this week, pull out every decision we made about the Remy launch,\nthen put them in one list with who owns each and the date it's due", "expires_at": Date.distantFuture.timeIntervalSince1970 * 1000]
        if let account { offer["account"] = account }
        offers.fromBrain(offer)
        return AnyView(ResumePrompt(offers: offers))
    }

    private static let defaults = UserDefaults(suiteName: "remy.onboarding.harness.\(UUID().uuidString)")
    private static let all: [Onboarding.Step] = [.signIn] + Permission.allCases.map(Onboarding.Step.permission) + [.email, .watch, .apps, .devices, .hello]

    private static func onboarding(_ step: Int, granted: Set<Permission> = [], prompts: Set<Permission> = [.microphone, .automation],
                                   _ change: (Onboarding) -> Void = { _ in }) -> Onboarding {
        guard let defaults else {
            print("Could not create isolated preferences for the onboarding harness.")
            exit(1)
        }
        let model = Onboarding(check: { granted.contains($0) }, prompts: { prompts.contains($0) }, defaults: defaults)
        model.steps = all
        model.devicesEnabled = true
        model.index = step
        model.granted = granted
        change(model)
        return model
    }

    /// Stand-in catalog pages for the stills: real Composio slugs and logos,
    /// not the brain's live list, which needs its Composio key.
    private static let catalog: [(String, String, String)] = [
        ("gmail", "Gmail", "managed"), ("googlecalendar", "Google Calendar", "managed"), ("slack", "Slack", "managed"),
        ("notion", "Notion", "managed"), ("linear", "Linear", "managed"), ("github", "GitHub", "managed"),
        ("googledrive", "Google Drive", "managed"), ("todoist", "Todoist", "managed"), ("outlook", "Outlook", "managed"),
        ("googlesheets", "Google Sheets", "managed"), ("googledocs", "Google Docs", "managed"), ("hackernews", "Hacker News", "none"),
        ("asana", "Asana", "managed"), ("trello", "Trello", "managed"), ("jira", "Jira", "managed"),
        ("hubspot", "HubSpot", "managed"), ("dropbox", "Dropbox", "managed"), ("figma", "Figma", "managed"),
        ("zoom", "Zoom", "managed"), ("airtable", "Airtable", "managed"), ("clickup", "ClickUp", "managed"),
        ("youtube", "YouTube", "managed"), ("calendly", "Calendly", "managed"), ("discord", "Discord", "managed"),
    ]

    /// Plays the brain's side of the apps bridge: the catalog, and each
    /// slug's sign-in opening, refused, or landing.
    private static func apps(_ model: Onboarding, query: String = "", connected: [String] = [], signingIn: [String] = [], opening: [String] = [], refused: [String] = []) {
        var sent: [String: String] = [:]
        let apps = model.apps
        apps.send = { [weak apps] message, _ in
            if let id = message["id"] as? String, let slug = message["slug"] as? String { sent[slug] = id }
            guard message["type"] as? String == "apps.catalog", let id = message["id"] as? String else { return }
            let q = (message["query"] as? String ?? "").lowercased()
            let matched = catalog.filter { q.isEmpty || $0.1.lowercased().contains(q) }
            apps?.fromBrain(["type": "apps.catalog", "id": id, "total": matched.count, "apps": matched.map { slug, name, auth in
                ["slug": slug, "name": name, "auth": auth, "logo": "https://logos.composio.dev/api/\(slug)"] as [String: Any]
            }])
        }
        apps.open = { _ in }
        apps.refresh()
        if !query.isEmpty {
            apps.query = query
            apps.refresh()
        }
        for slug in signingIn + opening + refused { model.apps.connect(slug) }
        for slug in signingIn {
            guard let id = sent[slug] else { continue }
            model.apps.fromBrain(["type": "apps.connect", "id": id, "url": "https://example.com/\(slug)"])
        }
        for slug in refused {
            guard let id = sent[slug] else { continue }
            model.apps.fromBrain(["type": "apps.connect", "id": id, "error": "unknown"])
        }
        model.apps.fromBrain(["type": "apps", "apps": connected.map { ["slug": $0, "name": $0, "status": "connected"] }])
    }

    /// Plays the brain's side of the device link: a fresh code, or an
    /// error, and the device list with whatever has joined.
    private static func devices(_ model: Onboarding, tv: Bool = true, select: DeviceLinks.Row = .iphone, error: String? = nil,
                                joined: [(String, String)] = [], pairing: TVPairing.State? = nil) {
        let links = model.devices
        links.send = { [weak links] message, _ in
            guard message["type"] as? String == "devices.link", let id = message["id"] as? String else { return }
            links?.fromBrain(error.map { ["type": "devices.link", "id": id, "error": $0] }
                ?? ["type": "devices.link", "id": id, "code": "K7Q2XP", "url": "https://brain.remy.example/link/K7Q2XP", "expires_at": Date().addingTimeInterval(600).timeIntervalSince1970 * 1000])
        }
        model.tvEnabled = tv
        links.start()
        links.stop()
        links.fromBrain(["type": "devices", "devices": [["id": "this", "kind": "mac", "name": "Karanvir's MacBook Pro", "this": true]]
            + joined.enumerated().map { ["id": "joined-\($0.offset)", "kind": $0.element.0, "name": $0.element.1] }])
        links.selected = select
        if let pairing { model.tv.show(pairing) }
    }

    private static func logos() {
        var done = false
        Task {
            for (slug, _, _) in catalog {
                guard let url = URL(string: "https://logos.composio.dev/api/\(slug)") else { continue }
                await AppLogos.shared.load(url)
            }
            done = true
        }
        let deadline = Date().addingTimeInterval(20)
        while !done, Date() < deadline { RunLoop.main.run(until: Date().addingTimeInterval(0.05)) }
    }

    private static func shots(to dir: URL, recoveryOnly: Bool) {
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        func first(_ model: Onboarding) -> AnyView { AnyView(OnboardingView(model: model).environment(\.onboardingDemoTime, 10)) }
        let recovery = ("02c-sign-in-recovery", first(onboarding(0) {
            $0.steps = [.signIn]
            $0.recoveryMessage = "Your sign-in moved to another device at Nov 28, 1:42 PM. Contact the Remy team for a new invite code."
        }), true)
        if recoveryOnly {
            saveShots([recovery], to: dir)
            return
        }
        logos()
        func feedback(_ change: (FeedbackForm) -> Void) -> AnyView {
            let form = FeedbackForm(send: { _ in })
            change(form)
            return AnyView(FeedbackView(form: form))
        }
        let typed = "Asked it to open my notes and it opened Notion instead."
        let shots: [(String, AnyView, Bool)] = [
            ("01-invite", first(onboarding(0)), true),
            ("02-invite-error", first(onboarding(0) { $0.code = "REMY-7K2D-QX9P"; $0.codeError = Account.RedeemError.invalid.message() }), true),
            ("02a-link-code-waiting", first(onboarding(0) { $0.code = "K7Q-2XP"; $0.redeeming = true; $0.waitingForAllow = true; $0.waitingFingerprint = "R4TN-7CWE-MQ3K-PZ2A" }), true),
            ("02b-link-code-used", first(onboarding(0) { $0.code = "K7Q-2XP"; $0.codeError = Account.RedeemError.usedUp.message(link: true) }), true),
            recovery,
            ("03-microphone", first(onboarding(1)), true),
            ("04-microphone-allowed", first(onboarding(1, granted: [.microphone])), true),
            ("05-accessibility", first(onboarding(2)), true),
            ("06-screen-recording", first(onboarding(3)), true),
            ("07-screen-recording-asked", first(onboarding(3) { $0.asked = [.screenRecording] }), true),
            ("08-automation", first(onboarding(4)), true),
            ("09-automation-denied", first(onboarding(4, prompts: [])), true),
            ("09b-location", first(onboarding(5, prompts: [.location])), true),
            ("09c-email", first(onboarding(6) { apps($0) }), true),
            ("09d-email-signing-in", first(onboarding(6) { apps($0, signingIn: ["gmail"]); $0.emailTried = true }), true),
            ("09e-email-sign-in-failed", first(onboarding(6) { apps($0, refused: ["gmail"]); $0.emailTried = true }), true),
            ("09f-email-connected", first(onboarding(6) { apps($0, connected: ["gmail"]); $0.emailTried = true; $0.scans = ScanProgress() }), true),
            ("09g-scan-running", first(onboarding(6) { scan($0, "running", read: 212, found: 0) }), true),
            ("09h-scan-first-find", first(onboarding(6) { scan($0, "running", read: 896, found: 1) }), true),
            ("09i-scan-done", first(onboarding(6) { scan($0, "done", read: 1284, found: 3, foundBy: ["travel": 1, "bill": 1, "reply": 1]) }), true),
            ("09j-scan-nothing-found", first(onboarding(6) { scan($0, "done", read: 1284, found: 0) }), true),
            ("09k-scan-partial", first(onboarding(6) { scan($0, "partial", read: 640, found: 1, retry: true, foundBy: ["delivery": 1]) }), true),
            ("09l-scan-failed", first(onboarding(6) { scan($0, "failed", read: 0, found: 0, retry: true) }), true),
            ("09m-scan-huge-counts", first(onboarding(6) { scan($0, "running", read: 128_406, found: 1_203) }), true),
            ("09n-watch-defaults", first(onboarding(7)), true),
            ("09o-watch-from-scan", first(onboarding(7, granted: [.location]) { scan($0, "done", read: 1284, found: 4, foundBy: ["travel": 1, "event": 1, "bill": 1, "reply": 1]) }), true),
            ("09p-watch-while-reading", first(onboarding(7, granted: [.location]) { scan($0, "running", read: 896, found: 1); $0.watch.set(.deliveries, on: false); $0.watch.set(.brief, on: false) }), true),
            ("10-apps", first(onboarding(8) { apps($0) }), true),
            ("11-apps-connecting", first(onboarding(8) { apps($0, connected: ["gmail"], signingIn: ["slack"], opening: ["notion"]) }), true),
            ("12-apps-search", first(onboarding(8) { apps($0, query: "goo", connected: ["googlecalendar"]) }), true),
            ("12b-apps-refused", first(onboarding(8) { apps($0, connected: ["gmail", "googlecalendar", "linear"], refused: ["todoist"]) }), true),
            ("12c-apps-unavailable", first(onboarding(8) { $0.apps.refresh() }), true),
            ("12d-devices-iphone", first(onboarding(9) { devices($0) }), true),
            ("12e-devices-computer", first(onboarding(9) { devices($0, select: .computer) }), true),
            ("12f0-join-prompt", { let joins = DeviceJoins(); joins.presents = false; joins.fromBrain(["type": "devices.join", "join": "j1", "device": ["id": "pc", "kind": "windows", "name": "Karanvir's PC", "fingerprint": "EDRC-YZAU-6KT4-OQPD"], "expires_at": Date.distantFuture.timeIntervalSince1970 * 1000]); return AnyView(JoinPrompt(joins: joins)) }(), false),
            ("12f1-resume-prompt", resumePrompt(account: "Karanvir Kang"), false),
            ("12f-devices-joined", first(onboarding(9) { devices($0, joined: [("ios", "Karanvir's iPhone"), ("windows", "Karanvir's PC")]) }), true),
            ("12g-devices-no-tv", first(onboarding(9) { devices($0, tv: false, select: .computer) }), true),
            ("12h-devices-unavailable", first(onboarding(9) { devices($0, error: "unavailable") }), true),
            ("12i-devices-rate-limited", first(onboarding(9) { devices($0, select: .computer, error: "rate_limited") }), true),
            ("12j-devices-tv-searching", first(onboarding(9) { devices($0, select: .tv, pairing: .searching([])) }), true),
            ("12k-devices-tv-not-found", first(onboarding(9) { devices($0, select: .tv, pairing: .notFound) }), true),
            ("12l-devices-tv-debugging", first(onboarding(9) { devices($0, select: .tv, pairing: .needsDebugging(TVPairing.TVFound(name: "Fire TV, living room", host: "192.168.1.24"))) }), true),
            ("12m-devices-tv-allow", first(onboarding(9) { devices($0, select: .tv, pairing: .waitingForAllow(TVPairing.TVFound(name: "Fire TV, living room", host: "192.168.1.24"))) }), true),
            ("12m2-devices-samsung-allow", first(onboarding(9) { devices($0, select: .tv, pairing: .waitingForAllow(TVPairing.TVFound(name: "Samsung, living room", host: "192.168.1.31", brand: .samsung))) }), true),
            ("12m3-devices-google-tv-code", first(onboarding(9) { devices($0, select: .tv, pairing: .needsCode(TVPairing.TVFound(name: "Google TV, bedroom", host: "192.168.1.32", brand: .googleTV), length: 6)) }), true),
            ("12n-devices-tv-connected", first(onboarding(9) { devices($0, select: .tv, pairing: .connected(TVPairing.TVFound(name: "Fire TV, living room", host: "192.168.1.24"))) }), true),
            ("12o-devices-tv-failed", first(onboarding(9) { devices($0, select: .tv, pairing: .failed(TVPairing.TVFound(name: "Fire TV, living room", host: "192.168.1.24"), "The TV stopped answering. Check it's on.")) }), true),
            ("12p-devices-long-names", first(onboarding(9) { devices($0, select: .computer, joined: [("ios", "Karanvir Kang's iPhone 17 Pro Max (Work)"), ("windows", "DESKTOP-7Q2K9XZ-KARANVIR-GAMING-RIG")], pairing: .connected(TVPairing.TVFound(name: "Samsung The Frame 65-inch, upstairs living room", host: "192.168.1.30"))) }), true),
            ("13-hey-remy", first(onboarding(10)), true),
            ("14-hey-remy-listening", first(onboarding(10) { $0.voice = .listening; $0.level = 0.6 }), true),
            ("15-all-set", first(onboarding(10) { $0.heard = true }), true),
            ("15b-short-path", first({ let model = onboarding(0) { _ in }; model.steps = [.apps, .devices, .hello]; model.index = 1; devices(model); return model }()), true),
            ("16-feedback", feedback { _ in }, false),
            ("17-feedback-typed", feedback { $0.text = typed }, false),
            ("18-feedback-sent", feedback { $0.text = typed; $0.sent = true }, false),
            ("19-feedback-error", feedback { $0.text = typed; $0.error = "Couldn't send. Try again." }, false),
        ]
        saveShots(shots, to: dir)
    }

    private static func saveShots(_ shots: [(String, AnyView, Bool)], to dir: URL) {
        for (name, view, chrome) in shots {
            for (suffix, appearance) in [("light", NSAppearance.Name.aqua), ("dark", .darkAqua)] {
                guard let style = NSAppearance(named: appearance) else { continue }
                let frame = Frame(appearance: style, chrome: chrome)
                frame.show(view)
                guard let image = frame.image(), let png = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:]) else { continue }
                try? png.write(to: dir.appending(path: "\(name)-\(suffix).png"))
            }
        }
    }

    /// Each step's demo in turn, light, 30 frames a second, holding its end a beat:
    /// Gmail connecting, its read counting up to done, the picker, and Home after it.
    private static func record(to url: URL) {
        logos()
        let clips: [(() -> Onboarding, Double, ((Onboarding, Double) -> Void)?)] = [
            ({ onboarding(0) }, 2.6, nil),
            ({ onboarding(1) }, 2.4, nil),
            ({ onboarding(2) }, 2.4, nil),
            ({ onboarding(3) }, 2.4, nil),
            ({ onboarding(4, prompts: []) }, 2.4, nil),
            ({ onboarding(6) { apps($0) } }, 2.6, nil),
            ({ onboarding(6) { apps($0, signingIn: ["gmail"]); $0.emailTried = true; $0.scans = ScanProgress() } }, 5.2, read),
            ({ onboarding(7, granted: [.location]) { scan($0, "done", read: 1284, found: 3, foundBy: ["travel": 1, "bill": 1, "reply": 1]) } }, 2.4, nil),
            ({ onboarding(8) { apps($0) } }, 2.6, nil),
            ({ onboarding(9) { devices($0) } }, 2.6, nil),
            ({ onboarding(10) { $0.voice = .listening } }, 2.4, nil),
        ]
        guard let appearance = NSAppearance(named: .aqua), let space = CGColorSpace(name: CGColorSpace.sRGB) else { return }
        let frame = Frame(appearance: appearance, chrome: true)
        frame.show(AnyView(OnboardingView(model: clips[0].0()).environment(\.onboardingDemoTime, 0)))
        guard let first = frame.image() else { return }
        try? FileManager.default.removeItem(at: url)
        guard let writer = try? AVAssetWriter(outputURL: url, fileType: .mp4) else { return }
        let input = AVAssetWriterInput(mediaType: .video, outputSettings: [
            AVVideoCodecKey: AVVideoCodecType.h264, AVVideoWidthKey: first.width, AVVideoHeightKey: first.height,
        ])
        let adaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: input, sourcePixelBufferAttributes: [
            kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
            kCVPixelBufferWidthKey as String: first.width, kCVPixelBufferHeightKey as String: first.height,
        ])
        writer.add(input)
        writer.startWriting()
        writer.startSession(atSourceTime: .zero)
        var count: Int64 = 0
        func append(_ draw: (CGContext) -> Void) {
            guard let pool = adaptor.pixelBufferPool else { return }
            var buffer: CVPixelBuffer?
            CVPixelBufferPoolCreatePixelBuffer(nil, pool, &buffer)
            guard let buffer else { return }
            CVPixelBufferLockBaseAddress(buffer, [])
            if let context = CGContext(data: CVPixelBufferGetBaseAddress(buffer), width: first.width, height: first.height, bitsPerComponent: 8,
                                       bytesPerRow: CVPixelBufferGetBytesPerRow(buffer), space: space,
                                       bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue) {
                draw(context)
            }
            CVPixelBufferUnlockBaseAddress(buffer, [])
            while !input.isReadyForMoreMediaData { RunLoop.main.run(until: Date().addingTimeInterval(0.005)) }
            adaptor.append(buffer, withPresentationTime: CMTime(value: count, timescale: 30))
            count += 1
        }
        let bounds = CGRect(x: 0, y: 0, width: first.width, height: first.height)
        var last = first
        for (make, seconds, tick) in clips {
            let model = make()
            for index in 0..<Int(seconds * 30) {
                let time = Double(index) / 30
                tick?(model, time)
                if model.step == .hello { model.level = 0.3 + 0.35 * abs(sin(time * 5.5)) * (time > 0.4 ? 1 : 0) }
                frame.show(AnyView(OnboardingView(model: model).environment(\.onboardingDemoTime, time)), settle: index == 0 ? 0.5 : 0.02)
                guard let image = frame.image() else { continue }
                last = image
                append { $0.draw(image, in: bounds) }
            }
        }
        if let home = homeImage() {
            let scale = min(bounds.width / CGFloat(home.width), bounds.height / CGFloat(home.height))
            let size = CGSize(width: CGFloat(home.width) * scale, height: CGFloat(home.height) * scale)
            let placed = CGRect(x: (bounds.width - size.width) / 2, y: (bounds.height - size.height) / 2, width: size.width, height: size.height)
            let background = NSColor.windowBackgroundColor.usingColorSpace(.sRGB)?.cgColor ?? CGColor(gray: 1, alpha: 1)
            let held = last
            for index in 0..<Int(3.2 * 30) {
                let fade = min(1, Double(index) / 7)
                append { context in
                    context.setFillColor(background)
                    context.fill(bounds)
                    context.setAlpha(1 - fade)
                    context.draw(held, in: bounds)
                    context.setAlpha(fade)
                    context.draw(home, in: placed)
                    context.setAlpha(1)
                }
            }
        } else {
            print("Home didn't render; the film ends at first run")
        }
        let shown = NSApp.windows.filter { window in window.isVisible && NSScreen.screens.contains { $0.frame.intersects(window.frame) } }
        guard shown.isEmpty else {
            print("a harness window reached the screen: \(shown.map(\.title))")
            exit(1)
        }
        input.markAsFinished()
        var finished = false
        writer.finishWriting { finished = true }
        while !finished { RunLoop.main.run(until: Date().addingTimeInterval(0.02)) }
        print("wrote \(count) frames to \(url.path)")
    }

    /// The film's scan: the browser sign-in lands, then Gmail's read counts up, finds three things and finishes.
    private static func read(_ model: Onboarding, _ time: Double) {
        if time >= 0.6, model.apps.state("gmail") != .connected {
            model.apps.fromBrain(["type": "apps", "apps": [["slug": "gmail", "name": "Gmail", "status": "connected"]]])
        }
        guard time >= 1.0, let scans = model.scans else { return }
        let done = time >= 4.0
        let read = done ? 1284 : Int(1284 * min(1, (time - 1.0) / 3.0) * 0.97)
        let found = time >= 3.4 ? 3 : time >= 2.2 ? 1 : 0
        guard scans.latest?.read != read || scans.latest?.found != found || (done && scans.latest?.state != .done) else { return }
        _ = scans.fromBrain(scanFrame(done ? "done" : "running", read: read, found: found, foundBy: done ? ["travel": 1, "bill": 1, "reply": 1] : [:]))
    }

    /// A Gmail scan in one state, as the brain's scan frame carries it.
    private static func scan(_ model: Onboarding, _ state: String, read: Int, found: Int, retry: Bool = false, foundBy: [String: Int] = [:]) {
        apps(model, connected: ["gmail"])
        model.emailTried = true
        let scans = ScanProgress()
        model.scans = scans
        _ = scans.fromBrain(scanFrame(state, read: read, found: found, retry: retry, foundBy: foundBy))
    }

    private static func scanFrame(_ state: String, read: Int, found: Int, retry: Bool = false, foundBy: [String: Int] = [:]) -> JSONValue {
        let now = (Date().timeIntervalSince1970 * 1000).rounded()
        var fields: [String: JSONValue] = [
            "type": .string("scan"), "scan": .string("harness-scan"), "source": .string("gmail"), "state": .string(state),
            "read": .number(Double(read)), "found": .number(Double(found)), "window_days": .number(14),
            "started_at": .number(now - 40_000), "connected_at": .number(now - 45_000), "deadline_at": .number(now + 120_000),
        ]
        if retry { fields["retry"] = .bool(true) }
        if found > 0 { fields["first_offer_at"] = .number(now - 20_000) }
        if !foundBy.isEmpty { fields["found_by"] = .object(foundBy.mapValues { .number(Double($0)) }) }
        return .object(fields)
    }

    /// Home after first run, from the real Home page and bridge, with Gmail
    /// connected and three stand-in cards the read found, drawn off every
    /// display so nothing reaches the screen. Nil when the app's Home bundle
    /// isn't beside this build.
    private static func homeImage() -> CGImage? {
        let home = HomeLink.staged()
        home.window.showOffDisplay()
        let loaded = Date().addingTimeInterval(10)
        while !home.window.pageReady, Date() < loaded { RunLoop.main.run(until: Date().addingTimeInterval(0.05)) }
        guard home.window.pageReady else { return nil }
        let now = (Date().timeIntervalSince1970 * 1000).rounded()
        let hour = 3_600_000.0
        let messages: [[String: Any]] = [
            ["type": "apps", "apps": [["slug": "gmail", "name": "Gmail", "logo": "https://logos.composio.dev/api/gmail", "account": "sam@example.com", "status": "connected"]]],
            ["type": "feed", "items": [
                ["id": "gmail:film-1", "app": "gmail", "kind": "reply", "from": ["name": "Alex Chen"], "title": "Re: Friday design sync",
                 "snippet": "Does 3 pm work for you? I can book the big room.", "at": now - 3 * hour],
                ["id": "gmail:film-2", "app": "gmail", "kind": "due", "title": "Electric bill due Dec 18", "snippet": "City Power · $84.20", "at": now - 26 * hour, "due_at": now + 6 * 24 * hour],
                ["id": "gmail:film-3", "app": "gmail", "kind": "invite", "from": ["name": "Jordan Lee"], "title": "Lunch on Tuesday?", "snippet": "Souvla, Hayes St at 1 pm", "at": now - 5 * hour],
            ]],
        ]
        for message in messages { home.window.send(message) }
        RunLoop.main.run(until: Date().addingTimeInterval(2.5))
        var image: CGImage?
        var done = false
        Task {
            image = await home.window.paintedSnapshot()?.cgImage(forProposedRect: nil, context: nil, hints: nil)
            done = true
        }
        let deadline = Date().addingTimeInterval(15)
        while !done, Date() < deadline { RunLoop.main.run(until: Date().addingTimeInterval(0.05)) }
        return image
    }

    /// An offscreen window to draw a view in: the first-run window itself,
    /// title bar and close button included, or a plain one.
    @MainActor
    private final class Frame {
        let window: NSWindow
        let host = NSHostingView(rootView: AnyView(EmptyView()))
        let appearance: NSAppearance
        let chrome: Bool

        init(appearance: NSAppearance, chrome: Bool) {
            self.appearance = appearance
            self.chrome = chrome
            window = chrome ? Onboarding.window() : NSWindow(contentRect: .zero, styleMask: [.borderless], backing: .buffered, defer: false)
            window.appearance = appearance
            window.backgroundColor = .windowBackgroundColor
            if chrome { host.sizingOptions = [] }
            window.contentView = host
        }

        func show(_ view: AnyView, settle: TimeInterval = 0.5) {
            host.rootView = AnyView(view.environment(\.controlActiveState, .key))
            if !chrome { window.setContentSize(host.fittingSize) }
            host.layoutSubtreeIfNeeded()
            RunLoop.main.run(until: Date().addingTimeInterval(settle))
        }

        func image() -> CGImage? {
            let view = chrome ? (host.superview ?? host) : host
            var image: CGImage?
            appearance.performAsCurrentDrawingAppearance {
                view.layoutSubtreeIfNeeded()
                guard let rep = view.bitmapImageRepForCachingDisplay(in: view.bounds) else { return }
                view.cacheDisplay(in: view.bounds, to: rep)
                guard let cached = rep.cgImage else { return }
                let canvas = NSImage(size: view.bounds.size)
                canvas.lockFocus()
                NSColor.windowBackgroundColor.setFill()
                view.bounds.fill()
                NSImage(cgImage: cached, size: view.bounds.size).draw(in: view.bounds)
                canvas.unlockFocus()
                image = canvas.cgImage(forProposedRect: nil, context: nil, hints: nil)
            }
            return image
        }
    }
}
#endif
