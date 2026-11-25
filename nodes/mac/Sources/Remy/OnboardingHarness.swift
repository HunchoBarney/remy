#if DEBUG
import AppKit
import SwiftUI

/// Debug builds only: renders the first-run and feedback windows in each
/// state, light and dark, to PNGs for the owner's preview. Every permission
/// is stubbed, so it asks macOS for nothing, and it makes no network calls.
///
///     remy-shots --onboarding-shots <dir>
@MainActor
enum OnboardingHarness {
    static func run(_ arguments: [String]) -> Never {
        guard let index = arguments.firstIndex(of: "--onboarding-shots"), arguments.indices.contains(index + 1) else {
            print("usage: --onboarding-shots <dir>")
            exit(2)
        }
        let dir = URL(fileURLWithPath: arguments[index + 1], isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        _ = NSApplication.shared
        NSApp.setActivationPolicy(.prohibited)
        let defaults = UserDefaults(suiteName: "remy.onboarding.harness.\(UUID().uuidString)")!
        let all: [Onboarding.Step] = [.signIn] + Permission.allCases.map(Onboarding.Step.permission) + [.hello]

        func onboarding(_ step: Int, granted: Set<Permission> = [], prompts: Set<Permission> = [.microphone, .automation],
                        _ change: (Onboarding) -> Void = { _ in }) -> some View {
            let model = Onboarding(check: { granted.contains($0) }, prompts: { prompts.contains($0) }, defaults: defaults)
            model.steps = all
            model.index = step
            model.granted = granted
            change(model)
            return OnboardingView(model: model)
        }
        func feedback(_ change: (FeedbackForm) -> Void) -> some View {
            let form = FeedbackForm(send: { _ in })
            change(form)
            return FeedbackView(form: form)
        }

        let shots: [(String, AnyView)] = [
            ("01-invite", AnyView(onboarding(0))),
            ("02-invite-error", AnyView(onboarding(0) { $0.code = "REMY-7K2D-QX9P"; $0.codeError = Account.RedeemError.invalid.message })),
            ("03-microphone", AnyView(onboarding(1))),
            ("04-microphone-allowed", AnyView(onboarding(1, granted: [.microphone]))),
            ("05-accessibility", AnyView(onboarding(2))),
            ("06-screen-recording", AnyView(onboarding(3))),
            ("07-screen-recording-asked", AnyView(onboarding(3) { $0.askedScreen = true })),
            ("08-automation", AnyView(onboarding(4))),
            ("09-automation-denied", AnyView(onboarding(4, prompts: []))),
            ("10-hey-remy", AnyView(onboarding(5))),
            ("11-hey-remy-listening", AnyView(onboarding(5) { $0.voice = .listening; $0.level = 0.6 })),
            ("12-all-set", AnyView(onboarding(5) { $0.heard = true })),
            ("13-feedback", AnyView(feedback { _ in })),
            ("14-feedback-typed", AnyView(feedback { $0.text = "Asked it to open my notes and it opened Notion instead." })),
            ("15-feedback-sent", AnyView(feedback { $0.text = "Asked it to open my notes and it opened Notion instead."; $0.sent = true })),
            ("16-feedback-error", AnyView(feedback { $0.text = "Asked it to open my notes and it opened Notion instead."; $0.error = "Couldn't send. Try again." })),
        ]
        for (name, view) in shots {
            for (suffix, appearance) in [("light", NSAppearance.Name.aqua), ("dark", .darkAqua)] {
                shot(view, NSAppearance(named: appearance)!, to: dir.appending(path: "\(name)-\(suffix).png"))
            }
        }
        exit(0)
    }

    private static func shot(_ view: AnyView, _ appearance: NSAppearance, to url: URL) {
        let host = NSHostingView(rootView: view.environment(\.controlActiveState, .key))
        host.frame = NSRect(origin: .zero, size: host.fittingSize)
        let window = NSWindow(contentRect: host.frame, styleMask: [.borderless], backing: .buffered, defer: false)
        window.appearance = appearance
        window.backgroundColor = .windowBackgroundColor
        window.contentView = host
        host.layoutSubtreeIfNeeded()
        RunLoop.main.run(until: Date().addingTimeInterval(0.4))
        appearance.performAsCurrentDrawingAppearance {
            guard let rep = host.bitmapImageRepForCachingDisplay(in: host.bounds) else { return }
            host.cacheDisplay(in: host.bounds, to: rep)
            let canvas = NSImage(size: host.bounds.size)
            canvas.lockFocus()
            NSColor.windowBackgroundColor.setFill()
            host.bounds.fill()
            NSImage(cgImage: rep.cgImage!, size: host.bounds.size).draw(in: host.bounds)
            canvas.unlockFocus()
            guard let tiff = canvas.tiffRepresentation, let bitmap = NSBitmapImageRep(data: tiff),
                  let png = bitmap.representation(using: .png, properties: [:]) else { return }
            try? png.write(to: url)
        }
    }
}
#endif
