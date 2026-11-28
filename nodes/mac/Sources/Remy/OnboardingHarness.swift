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
            shots(to: out)
        }
        exit(0)
    }

    private static let defaults = UserDefaults(suiteName: "remy.onboarding.harness.\(UUID().uuidString)")!
    private static let all: [Onboarding.Step] = [.signIn] + Permission.allCases.map(Onboarding.Step.permission) + [.apps, .hello]

    private static func onboarding(_ step: Int, granted: Set<Permission> = [], prompts: Set<Permission> = [.microphone, .automation],
                                   _ change: (Onboarding) -> Void = { _ in }) -> Onboarding {
        let model = Onboarding(check: { granted.contains($0) }, prompts: { prompts.contains($0) }, defaults: defaults)
        model.steps = all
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
        for slug in signingIn { model.apps.fromBrain(["type": "apps.connect", "id": sent[slug]!, "url": "https://example.com/\(slug)"]) }
        for slug in refused { model.apps.fromBrain(["type": "apps.connect", "id": sent[slug]!, "error": "unknown"]) }
        model.apps.fromBrain(["type": "apps", "apps": connected.map { ["slug": $0, "name": $0, "status": "connected"] }])
    }

    private static func logos() {
        var done = false
        Task {
            for (slug, _, _) in catalog { await AppLogos.shared.load(URL(string: "https://logos.composio.dev/api/\(slug)")!) }
            done = true
        }
        let deadline = Date().addingTimeInterval(20)
        while !done, Date() < deadline { RunLoop.main.run(until: Date().addingTimeInterval(0.05)) }
    }

    private static func shots(to dir: URL) {
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        logos()
        func first(_ model: Onboarding) -> AnyView { AnyView(OnboardingView(model: model).environment(\.onboardingDemoTime, 10)) }
        func feedback(_ change: (FeedbackForm) -> Void) -> AnyView {
            let form = FeedbackForm(send: { _ in })
            change(form)
            return AnyView(FeedbackView(form: form))
        }
        let typed = "Asked it to open my notes and it opened Notion instead."
        let shots: [(String, AnyView, Bool)] = [
            ("01-invite", first(onboarding(0)), true),
            ("02-invite-error", first(onboarding(0) { $0.code = "REMY-7K2D-QX9P"; $0.codeError = Account.RedeemError.invalid.message }), true),
            ("03-microphone", first(onboarding(1)), true),
            ("04-microphone-allowed", first(onboarding(1, granted: [.microphone])), true),
            ("05-accessibility", first(onboarding(2)), true),
            ("06-screen-recording", first(onboarding(3)), true),
            ("07-screen-recording-asked", first(onboarding(3) { $0.askedScreen = true }), true),
            ("08-automation", first(onboarding(4)), true),
            ("09-automation-denied", first(onboarding(4, prompts: [])), true),
            ("10-apps", first(onboarding(5) { apps($0) }), true),
            ("11-apps-connecting", first(onboarding(5) { apps($0, connected: ["gmail"], signingIn: ["slack"], opening: ["notion"]) }), true),
            ("12-apps-search", first(onboarding(5) { apps($0, query: "goo", connected: ["googlecalendar"]) }), true),
            ("12b-apps-refused", first(onboarding(5) { apps($0, connected: ["gmail", "googlecalendar", "linear"], refused: ["todoist"]) }), true),
            ("12c-apps-unavailable", first(onboarding(5) { $0.apps.refresh() }), true),
            ("13-hey-remy", first(onboarding(6)), true),
            ("14-hey-remy-listening", first(onboarding(6) { $0.voice = .listening; $0.level = 0.6 }), true),
            ("15-all-set", first(onboarding(6) { $0.heard = true }), true),
            ("16-feedback", feedback { _ in }, false),
            ("17-feedback-typed", feedback { $0.text = typed }, false),
            ("18-feedback-sent", feedback { $0.text = typed; $0.sent = true }, false),
            ("19-feedback-error", feedback { $0.text = typed; $0.error = "Couldn't send. Try again." }, false),
        ]
        for (name, view, chrome) in shots {
            for (suffix, appearance) in [("light", NSAppearance.Name.aqua), ("dark", .darkAqua)] {
                let frame = Frame(appearance: NSAppearance(named: appearance)!, chrome: chrome)
                frame.show(view)
                guard let image = frame.image(), let png = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:]) else { continue }
                try? png.write(to: dir.appending(path: "\(name)-\(suffix).png"))
            }
        }
    }

    /// Each step's demo in turn, light, 30 frames a second, holding its end a beat.
    private static func record(to url: URL) {
        logos()
        let clips: [(Onboarding, Double)] = [
            (onboarding(0), 2.6),
            (onboarding(1), 2.4),
            (onboarding(2), 2.4),
            (onboarding(3), 2.4),
            (onboarding(4, prompts: []), 2.4),
            (onboarding(5) { apps($0) }, 2.6),
            (onboarding(6) { $0.voice = .listening }, 2.4),
        ]
        let frame = Frame(appearance: NSAppearance(named: .aqua)!, chrome: true)
        frame.show(AnyView(OnboardingView(model: clips[0].0).environment(\.onboardingDemoTime, 0)))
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
        for (model, seconds) in clips {
            for tick in 0..<Int(seconds * 30) {
                let time = Double(tick) / 30
                if model.step == .hello { model.level = 0.3 + 0.35 * abs(sin(time * 5.5)) * (time > 0.4 ? 1 : 0) }
                frame.show(AnyView(OnboardingView(model: model).environment(\.onboardingDemoTime, time)), settle: tick == 0 ? 0.5 : 0.02)
                guard let image = frame.image(), let pool = adaptor.pixelBufferPool else { continue }
                var buffer: CVPixelBuffer?
                CVPixelBufferPoolCreatePixelBuffer(nil, pool, &buffer)
                guard let buffer else { continue }
                CVPixelBufferLockBaseAddress(buffer, [])
                let context = CGContext(data: CVPixelBufferGetBaseAddress(buffer), width: image.width, height: image.height, bitsPerComponent: 8,
                                        bytesPerRow: CVPixelBufferGetBytesPerRow(buffer), space: CGColorSpace(name: CGColorSpace.sRGB)!,
                                        bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue)
                context?.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
                CVPixelBufferUnlockBaseAddress(buffer, [])
                while !input.isReadyForMoreMediaData { RunLoop.main.run(until: Date().addingTimeInterval(0.005)) }
                adaptor.append(buffer, withPresentationTime: CMTime(value: count, timescale: 30))
                count += 1
            }
        }
        input.markAsFinished()
        var finished = false
        writer.finishWriting { finished = true }
        while !finished { RunLoop.main.run(until: Date().addingTimeInterval(0.02)) }
        print("wrote \(count) frames to \(url.path)")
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
                let canvas = NSImage(size: view.bounds.size)
                canvas.lockFocus()
                NSColor.windowBackgroundColor.setFill()
                view.bounds.fill()
                NSImage(cgImage: rep.cgImage!, size: view.bounds.size).draw(in: view.bounds)
                canvas.unlockFocus()
                image = canvas.cgImage(forProposedRect: nil, context: nil, hints: nil)
            }
            return image
        }
    }
}
#endif
