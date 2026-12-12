#if DEBUG
import AppKit

/// Debug builds only: opens the real Home window and bridge with canned brain
/// messages, with no brain socket and no microphone, and saves a snapshot of
/// each step, so Home can be shown without touching the installed Remy.
/// `--empty` leaves out the brain's calendar and tasks, for the empty states.
///
///     Remy --home-shots <dir> [--empty]
@MainActor
enum HomeHarness {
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
        home.ask = { id, text, receipt in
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
