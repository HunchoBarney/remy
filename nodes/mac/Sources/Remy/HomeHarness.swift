#if DEBUG
import AppKit
import AVFoundation
import WebKit

/// Debug builds only: opens the real Home window and bridge with canned brain
/// messages, with no brain socket and no microphone, and saves a snapshot of
/// each step, so Home can be shown without touching the installed Remy.
/// `--empty` leaves out the brain's calendar and tasks, for the empty states.
///
///     Remy --home-shots <dir> [--empty]
@MainActor
enum HomeHarness {
    static func checkWindow(_ home: HomeLink, brain: BrainLink, setup: @escaping (Account.Status) -> Void, signOut: @escaping () -> Void) {
        guard Bundle.main.bundleIdentifier == "dev.remy.app-only-check", let scenario = CommandLine.arguments.dropFirst().first,
              ["fresh", "upgraded", "relaunch"].contains(scenario) else { exit(2) }
        let defaults = UserDefaults.standard
        if scenario == "fresh" {
            defaults.removeObject(forKey: Onboarding.doneKey)
            defaults.removeObject(forKey: Onboarding.stepKey)
        } else if scenario == "upgraded" {
            defaults.set(true, forKey: "wake.enabled")
            defaults.set(true, forKey: Onboarding.doneKey)
            defaults.set("permission.microphone", forKey: Onboarding.stepKey)
            defaults.set(false, forKey: "buddy.hidden")
        }
        let permissions = { [AVCaptureDevice.authorizationStatus(for: .audio), AVCaptureDevice.authorizationStatus(for: .video)].map(\.rawValue) }
        let before = permissions()
        let hidden = CommandLine.arguments.contains("--offscreen")
        let directory = URL(fileURLWithPath: FileManager.default.currentDirectoryPath, isDirectory: true)
        let window = home.window
        window.forgetStoredPage = {}
        home.localSignIn = { nil }
        // `--code`: Code serves a stand-in account from a throwaway directory, never the person's.
        let codeDirectory = CommandLine.arguments.contains("--code")
            ? FileManager.default.temporaryDirectory.appending(path: "remy-code-harness-\(UUID().uuidString)") : nil
        var codeAccount = UUID()
        if let codeDirectory {
            window.codeHost.directory = { codeDirectory }
            window.codeAccount = { codeAccount }
        }
        var sent: [String] = []
        var answers: [Bool] = []
        brain.frames = {
            sent.append($0["type"] as? String ?? "")
            if $0["type"] as? String == "confirm.answer", let yes = $0["yes"] as? Bool { answers.append(yes) }
        }
        brain.onConnected = { home.connected($0) }
        let receive = window.onMessage
        var loaded = 0
        window.onMessage = { message in
            switch message["type"] as? String {
            case "hello":
                loaded += 1
                window.send(["type": "settings", "settings": ["appOnly": true, "hotkey": "", "apps": []] as [String: Any]])
                window.send(["type": "connection", "state": "online"])
                if hidden {
                    for frame in brainMessages() where ["calendar", "tasks", "history", "memory"].contains(frame["type"] as? String ?? "") {
                        window.send(frame)
                    }
                    window.send(["type": "apps", "apps": []])
                    window.send(["type": "feed", "items": []])
                    window.send(["type": "devices", "devices": []])
                }
            case "request", "stop", "pause", "voice.start", "eyes.calibrate", "wake.settings", "confirm.answer":
                receive?(message)
            default: break
            }
        }
        let interrupt = hidden ? NSApplication.didBecomeActiveNotification : NSApplication.didResignActiveNotification
        let observer = NotificationCenter.default.addObserver(forName: interrupt, object: nil, queue: .main) { _ in exit(3) }
        let monitor = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown, .keyDown]) { _ in exit(3) }
        func check(_ phase: String) {
            let visible = NSApp.windows.filter(\.isVisible)
            print("\(phase) regular=\(NSApp.activationPolicy() == .regular) windows=\(visible.count) permissions=\(permissions())")
            if hidden {
                guard !NSApp.isActive, visible.allSatisfy({ $0.alphaValue == 0 && $0.ignoresMouseEvents }),
                      before == permissions() else { exit(4) }
                return
            }
            guard NSApp.activationPolicy() == .regular, visible.count == 1, visible.first?.level == .normal,
                  !(visible.first is NSPanel), before == permissions() else { exit(4) }
        }
        func connect() {
            brain.handle(.object(["type": .string("ready")]))
            brain.handle(.object(["type": .string("features"), "types": .array([.string("app-only.v1")])]))
        }
        func open() {
            if hidden { window.showHidden() } else { window.show() }
        }
        open()
        setup(scenario == "fresh" ? .signedOut : .signedIn)
        Task {
            try? await Task.sleep(for: .milliseconds(700))
            check(scenario)
            if scenario == "fresh" {
                guard case .setup(let model) = window.surface?.page, model.step == .signIn, window.webView == nil else { exit(5) }
            } else {
                connect()
                var reloads = 0
                for attempt in 1...2 {
                    for _ in 0..<100 where loaded < attempt + reloads { try? await Task.sleep(for: .milliseconds(100)) }
                    guard loaded == attempt + reloads, let web = window.webView else { exit(6) }
                    await visitViews(home, web: web, gallery: hidden && attempt == 1, directory: directory, check: check, answers: { answers })
                    if codeDirectory != nil {
                        func refreshed() async -> Bool {
                            let reply = try? await web.callAsyncJavaScript(
                                "return await window.webkit.messageHandlers.remyCode.postMessage({command: {type: 'refresh'}, revision: 0})",
                                in: nil, contentWorld: .page)
                            return (reply as? [String: Any])?["revision"] != nil
                        }
                        guard await refreshed() else { exit(13) }
                        if attempt == 1 {
                            codeAccount = UUID()
                            window.codeAccountChanged()
                            reloads += 1
                            for _ in 0..<50 where !window.codeHost.serves(codeAccount, on: web) || loaded < attempt + reloads {
                                try? await Task.sleep(for: .milliseconds(100))
                            }
                            guard window.codeHost.serves(codeAccount, on: web), loaded == attempt + reloads, await refreshed() else { exit(15) }
                        }
                        await checkQuit(window, web: web, attempt: attempt)
                    }
                    await post(home, ["type": "request", "id": "test\(attempt)", "text": "open Safari"])
                    await post(home, ["type": "voice.start"])
                    await post(home, ["type": "stop"])
                    try? await Task.sleep(for: .milliseconds(150))
                    guard sent.suffix(2) == ["request", "stop"] else { exit(8) }
                    if attempt == 1 {
                        brain.disconnect(message: "Offline")
                        window.close()
                        for _ in 0..<70 where window.webView != nil { try? await Task.sleep(for: .milliseconds(100)) }
                        guard window.webView == nil else { exit(12) }
                        open()
                        connect()
                    }
                }
                signOut()
                try? await Task.sleep(for: .milliseconds(300))
                guard window.webView == nil, case .setup(let model) = window.surface?.page, model.step == .signIn else { exit(9) }
                check("signed out")
            }
            if let codeDirectory { try? FileManager.default.removeItem(at: codeDirectory) }
            print("PASS \(scenario) loaded=\(loaded) frames=\(sent)")
            NotificationCenter.default.removeObserver(observer)
            if let monitor { NSEvent.removeMonitor(monitor) }
            exit(0)
        }
    }

    private static func visitViews(_ home: HomeLink, web: WKWebView, gallery: Bool, directory: URL,
                                   check: @MainActor (String) -> Void, answers: @MainActor () -> [Bool]) async {
        let views = gallery ? ["Home", "Chat", "Calendar", "Tasks", "Inbox", "Devices", "Memory", "Activity", "Settings"] : ["Chat", "Calendar", "Settings"]
        for view in views {
            let result = try? await web.evaluateJavaScript("""
                (() => { const b = [...document.querySelectorAll('nav button')].find(b => b.textContent.includes('\(view)'));
                b?.click(); return !!b && window.remyAppOnly === true; })()
                """)
            guard result as? Bool == true else { exit(7) }
            try? await Task.sleep(for: .milliseconds(350))
            check(view)
            let active = try? await web.evaluateJavaScript("document.querySelector('nav button[aria-current=page]')?.textContent.includes('\(view)')")
            guard active as? Bool == true else { exit(10) }
            if gallery {
                if view == "Home" {
                    home.fromBrain(.object(["type": .string("confirm"), "id": .string("fixture"), "kind": .string("other"),
                                            "prompt": .string("Move the design review to 3 pm?"),
                                            "expires_at": .number(Date.now.addingTimeInterval(180).timeIntervalSince1970 * 1000)]))
                    try? await Task.sleep(for: .milliseconds(500))
                }
                await shot(home, directory, view)
                if view == "Home" {
                    await home.window.evaluate("""
                        const button = [...document.querySelectorAll('[data-live] button')].find(b => b.textContent === 'Not now');
                        button?.click(); button?.click();
                        """)
                    try? await Task.sleep(for: .milliseconds(200))
                    guard answers() == [false] else { exit(11) }
                    home.fromBrain(.object(["type": .string("confirm.cleared"), "id": .string("fixture"), "outcome": .string("no")]))
                }
            }
        }
    }

    private static func checkQuit(_ window: HomeWindow, web: WKWebView, attempt: Int) async {
        var answers: [Bool] = []
        let decision = window.requestQuit { answers.append($0) }
        for _ in 0..<50 where answers.isEmpty { try? await Task.sleep(for: .milliseconds(100)) }
        guard decision == .terminateLater, answers == [true], !window.codeHost.installed, window.codeHost.sealed,
              window.notesSealed, (web.window?.firstResponder as? NSView)?.isDescendant(of: web) != true,
              window.requestQuit({ _ in }) == .terminateCancel else { exit(14) }
        window.resumeAfterQuitCheck()
        guard !window.notesSealed, !window.codeHost.sealed else { exit(14) }
        print("code attempt=\(attempt) quit=\(answers)")
    }

    static func run(_ arguments: [String]) -> Never {
        guard let index = arguments.firstIndex(of: "--home-shots"), arguments.indices.contains(index + 1) else {
            print("usage: --home-shots <dir>")
            exit(2)
        }
        let dir = URL(fileURLWithPath: arguments[index + 1], isDirectory: true)
        let empty = arguments.contains("--empty")
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        let home = HomeLink.staged()
        home.ask = { id, text, receipt, _ in
            home.requested(id: id, text: text)
            if receipt { home.ok(id) }
            Task {
                try? await Task.sleep(for: .seconds(1.5))
                if text.contains("Alex") {
                    home.replied(id: id, text: "I drafted a reply to Alex: \"3 pm Friday works, see you in the big room.\" Should I send it?", state: "confirm")
                } else {
                    home.replied(id: id, text: "Light rain from about 4 pm, so take an umbrella to the design review. Tomorrow is dry, 58°.", state: "done")
                }
            }
        }
        home.answer = { id, yes in home.replied(id: id, text: yes ? "Sent." : "Okay, I won't send it.", state: "done") }
        Task {
            home.window.showOffDisplay()
            try? await Task.sleep(for: .seconds(3))
            for message in brainMessages() where !empty || !["calendar", "tasks"].contains(message["type"] as? String ?? "") {
                home.window.send(message)
            }
            try? await Task.sleep(for: .seconds(3))
            await shot(home, dir, "1-home")
            await home.window.evaluate("[...document.querySelectorAll('nav button')].find(b => b.textContent.includes('Chat'))?.click()")
            await post(home, ["type": "request", "id": "t1", "text": "What's the weather looking like today?", "via": "typed"])
            try? await Task.sleep(for: .seconds(2.5))
            await shot(home, dir, "2-chat")
            await post(home, ["type": "request", "id": "t2", "text": "Reply to Alex that 3 pm Friday works", "via": "typed"])
            try? await Task.sleep(for: .seconds(1))
            await home.window.evaluate("[...document.querySelectorAll('nav button')].find(b => b.textContent.includes('Home'))?.click()")
            try? await Task.sleep(for: .seconds(2))
            await shot(home, dir, "3-home-confirm")
            await home.window.evaluate("[...document.querySelectorAll('nav button')].find(b => b.textContent.includes('Settings'))?.click()")
            try? await Task.sleep(for: .seconds(1.5))
            await shot(home, dir, "4-settings")
            await home.window.evaluate("[...document.querySelectorAll('nav button')].find(b => b.textContent.includes('Memory'))?.click()")
            try? await Task.sleep(for: .seconds(1.5))
            await shot(home, dir, "5-memory")
            for (index, tab) in ["Calendar", "Tasks", "Inbox", "Activity"].enumerated() {
                await home.window.evaluate("[...document.querySelectorAll('nav button')].find(b => b.textContent.includes('\(tab)'))?.click()")
                try? await Task.sleep(for: .seconds(2))
                await shot(home, dir, "\(6 + index)-\(tab.lowercased())")
            }
            await home.window.evaluate("[...document.querySelectorAll('nav button')].find(b => b.textContent.includes('Calendar'))?.click()")
            try? await Task.sleep(for: .seconds(1.5))
            await home.window.evaluate("[...document.querySelectorAll('[role=button],div')].filter(e => e.children.length < 6 && e.textContent.trim().startsWith('Dinner with Maya')).pop()?.click()")
            try? await Task.sleep(for: .seconds(1))
            await shot(home, dir, "10-calendar-event")
            home.window.close()
            exit(0)
        }
        app.run()
        exit(0)
    }

    private static func post(_ home: HomeLink, _ message: [String: Any]) async {
        guard let data = try? JSONSerialization.data(withJSONObject: message), let json = String(data: data, encoding: .utf8) else { return }
        await home.window.evaluate("window.webkit.messageHandlers.remy.postMessage(\(json))")
    }

    private static func shot(_ home: HomeLink, _ dir: URL, _ name: String) async {
        guard let image = await home.window.paintedSnapshot() else {
            print("shot \(name) failed: Home never painted")
            exit(1)
        }
        guard let tiff = image.tiffRepresentation,
              let png = NSBitmapImageRep(data: tiff)?.representation(using: .png, properties: [:]) else {
            print("shot \(name) failed")
            return
        }
        try? png.write(to: dir.appending(path: name + ".png"))
        print("shot \(name)")
    }

    /// What the brain would send. Straight to the page: through `fromBrain` they
    /// would switch the bridge to the brain's own turns.
    private static func brainMessages() -> [[String: Any]] {
        let now = Int(Date().timeIntervalSince1970 * 1000)
        let minute = 60_000, hour = 3_600_000
        let logo = { (slug: String) in "https://logos.composio.dev/api/\(slug)" }
        let midnight = Int(Calendar.current.startOfDay(for: Date()).timeIntervalSince1970 * 1000)
        let day = { (offset: Int, hourOfDay: Int) in midnight + offset * 24 * hour + hourOfDay * hour }
        return [
            ["type": "place", "city": "San Francisco", "region": "CA", "country": "US", "lat": 37.77, "lon": -122.42, "source": "ip"],
            ["type": "apps", "apps": [
                ["slug": "gmail", "name": "Gmail", "logo": logo("gmail"), "account": "karan@example.com", "status": "connected"],
                ["slug": "slack", "name": "Slack", "logo": logo("slack"), "account": "Remy", "status": "connected"],
                ["slug": "linear", "name": "Linear", "logo": logo("linear"), "account": "Remy", "status": "connected"],
                ["slug": "github", "name": "GitHub", "logo": logo("github"), "account": "hunchobarney", "status": "needs_auth"],
            ]],
            ["type": "feed", "items": [
                ["id": "slack:C08:1732", "app": "slack", "kind": "mention", "from": ["name": "Priya Raman", "handle": "#remy-launch"],
                 "title": "Can you look at the onboarding copy before 4?", "snippet": "I left comments on the second screen, mostly the permissions step.", "at": now - 38 * minute],
                ["id": "gmail:18f2a", "app": "gmail", "kind": "reply", "from": ["name": "Alex Chen"], "title": "Re: Friday design sync",
                 "snippet": "Does 3 pm work for you? I can book the big room.", "at": now - 3 * hour],
                ["id": "linear:REM-212", "app": "linear", "kind": "due", "title": "REM-212 Ship the Home window",
                 "snippet": "In progress · High", "at": now - 24 * hour, "due_at": now + 6 * hour],
            ]],
            ["type": "memory", "facts": [
                ["id": "fact-1", "source": "saved", "kind": "preference", "text": "Likes meetings after 10 am", "at": now - 48 * hour],
                ["id": "sm_8f2c", "source": "learned", "kind": "note", "text": "Is building Remy, a voice assistant for the Mac", "at": now - 20 * hour],
            ], "learning": true],
            ["type": "calendar", "part": "brain", "from": now - 7 * 24 * hour, "to": now + 14 * 24 * hour, "calendars": [
                ["id": "google:karan@example.com", "name": "karan@example.com", "source": "googlecalendar", "account": "Google Calendar", "color": "#507EEC", "writable": true, "shown": true],
                ["id": "remy", "name": "Remy", "source": "remy", "account": "Kept by Remy", "color": "#E85262", "writable": true, "shown": true],
            ], "events": [
                ["id": "g1", "calendar": "google:karan@example.com", "title": "Design review", "start": day(0, 10), "end": day(0, 11), "link": "https://zoom.us/j/8812", "place": "Zoom"],
                ["id": "g2", "calendar": "google:karan@example.com", "title": "Lunch with Jordan", "start": day(1, 13), "end": day(1, 14), "place": "Souvla, Hayes St", "leave_by": day(1, 12) + 48 * minute, "travel": "12 min walk"],
                ["id": "r1", "calendar": "remy", "title": "Dinner with Maya", "start": day(0, 19), "end": day(0, 21), "place": "Nopa", "leave_by": day(0, 18) + 37 * minute, "travel": "18 min drive"],
            ]],
            ["type": "tasks", "part": "brain", "lists": [
                ["id": "linear:me", "name": "Assigned to me", "source": "linear", "account": "Linear", "writable": true],
                ["id": "remy", "name": "Remy", "source": "remy", "account": "Kept by Remy", "writable": true, "default": true],
            ], "tasks": [
                ["id": "t1", "list": "linear:me", "title": "REM-212 Ship the Home window", "due": day(0, 17), "priority": "high"],
                ["id": "t2", "list": "remy", "title": "Book the dentist", "due": day(2, 9), "due_all_day": true],
            ]],
            ["type": "history", "id": "", "more": false, "turns": [
                ["id": "h1", "conversation": "c1", "at": now - 26 * hour, "who": "you", "via": "voice", "text": "Remind me to call the landlord tomorrow at 5"],
                ["id": "h1.remy", "conversation": "c1", "at": now - 26 * hour + 4000, "who": "remy", "text": "Okay, I'll remind you tomorrow at 5 pm."],
            ]],
        ]
    }
}

extension HomeLink {
    /// The harnesses' Home, on stand-in data only: held, so it looks up no
    /// account, and it never reads this Mac's sign-in or its saved Home.
    static func staged(brain: BrainLink? = nil) -> HomeLink {
        guard let defaults = UserDefaults(suiteName: "RemyHomeHarness-\(UUID().uuidString)") else {
            print("Couldn’t create an isolated Home for the harness.")
            exit(2)
        }
        let home = HomeLink(brain: brain ?? BrainLink(tools: NodeTools()), defaults: defaults,
                            eventKit: HomeEventKit(defaults: defaults, access: false))
        home.held = { true }
        home.localSignIn = { nil }
        home.window.forgetStoredPage = {}
        home.travelTime = TravelTime(locate: { nil }, route: { _, _, _ in nil })
        return home
    }
}

extension HomeWindow {
    func evaluate(_ script: String) async {
        _ = try? await webView?.evaluateJavaScript(script)
    }

    func snapshot() async -> NSImage? {
        try? await webView?.takeSnapshot(configuration: nil)
    }

    /// The page once it has painted: nil when every snapshot for `seconds`
    /// stays one flat colour, as a page WebKit never drew does.
    func paintedSnapshot(within seconds: Double = 10) async -> NSImage? {
        let deadline = ContinuousClock.now + .seconds(seconds)
        repeat {
            if let image = await snapshot(), let cgImage = image.cgImage(forProposedRect: nil, context: nil, hints: nil),
               !Self.isFlat(cgImage) {
                return image
            }
            try? await Task.sleep(for: .milliseconds(250))
        } while ContinuousClock.now < deadline
        return nil
    }

    /// Whether an image is one colour throughout, read from a 64-point thumbnail.
    nonisolated static func isFlat(_ image: CGImage) -> Bool {
        let side = 64
        var pixels = [UInt8](repeating: 0, count: side * side * 4)
        let drawn = pixels.withUnsafeMutableBytes { raw -> Bool in
            guard let context = CGContext(data: raw.baseAddress, width: side, height: side, bitsPerComponent: 8, bytesPerRow: side * 4,
                                          space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return false }
            context.draw(image, in: CGRect(x: 0, y: 0, width: side, height: side))
            return true
        }
        guard drawn else { return true }
        return stride(from: 0, to: pixels.count, by: 4).allSatisfy { pixel in
            (0..<4).allSatisfy { abs(Int(pixels[pixel + $0]) - Int(pixels[$0])) <= 8 }
        }
    }
}
#endif
