import AppKit
import SwiftUI
import ThinkingOrbsKit

/// What the buddy shows beside the mark.
enum BuddyCard: Equatable {
    case acting(device: String, app: String, step: String)
    case confirm(prompt: String)
    case error(String)
}

/// The motion directions being prototyped, read once from the buddy's
/// defaults under `RemyBuddy.motion`. The one the owner picks replaces this
/// switch.
enum BuddyMotion: String {
    /// The mark acts every state with its own parts.
    case character
    /// The face becomes a Thinking Orb while Remy thinks and works.
    case orb
    /// A four-colour aura behind the mark, and a beam round the working card.
    case glow
}

/// Drives the mark's motion for each state. It follows the brand timeline:
/// the eyes always lead, every change picks up from where the last one is,
/// and nothing runs between events at rest apart from a blink every few
/// seconds (and, for the character, a glance now and then).
@MainActor
@Observable
final class BuddyModel {
    let size: CGFloat
    let motion: BuddyMotion

    var state: BuddyState = .idle {
        didSet { if state != oldValue { apply(from: oldValue) } }
    }
    var level = 0.0 {
        didSet {
            let rising = level > shownLevel
            withAnimation(.spring(response: rising ? 0.08 : 0.28, dampingFraction: 1)) { shownLevel = level }
        }
    }
    /// The voice level with a fast attack and a slower release, as drawn.
    private(set) var shownLevel = 0.0
    private(set) var eyes = EyePose.rest
    private(set) var blinking = false
    private(set) var eyesHidden = false
    private(set) var presses = [0.0, 0.0, 0.0, 0.0]
    private(set) var signal = false
    private(set) var listening = 0.0
    private(set) var waving = 0.0
    private(set) var card: BuddyCard?
    private(set) var appIcon: NSImage?
    private(set) var orb: OrbState?
    private(set) var lifted = false
    private(set) var tilt = 0.0
    private(set) var shakes = 0
    private(set) var hops = 0
    private(set) var landings = 0
    private(set) var cardOnLeading = false
    private(set) var cardHangsDown = false
    var reduceMotion = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion

    @ObservationIgnored var onApprove: (() -> Void)?
    @ObservationIgnored var onDecline: (() -> Void)?
    @ObservationIgnored var onStop: (() -> Void)?
    @ObservationIgnored private var loop: Task<Void, Never>?
    @ObservationIgnored private var blinker: Task<Void, Never>?
    @ObservationIgnored private var orbTask: Task<Void, Never>?

    init(size: CGFloat, motion: BuddyMotion = .character) {
        self.size = size
        self.motion = motion
        startBlinker()
        apply(from: .idle)
    }

    private static let glance = Animation.timingCurve(0.77, 0, 0.175, 1, duration: 0.24)
    private static let settle = Animation.timingCurve(0.23, 1, 0.32, 1, duration: 0.2)
    private static let cardMotion = Animation.spring(duration: 0.32, bounce: 0)

    private func apply(from old: BuddyState) {
        loop?.cancel()
        loop = nil
        if case .error = old, presses != [0, 0, 0, 0] {
            withAnimation(.spring(duration: 0.4, bounce: 0)) { presses = [0, 0, 0, 0] }
        }
        let nextCard: BuddyCard? = switch state {
        case let .acting(device, app, step): .acting(device: device, app: app, step: step)
        case let .confirm(prompt): .confirm(prompt: prompt)
        case let .error(message?): .error(message)
        default: nil
        }
        if nextCard != card {
            withAnimation(Self.cardMotion) { card = nextCard }
        }
        if case let .acting(_, app, _) = state {
            let icon = Self.icon(for: app)
            if icon !== appIcon { withAnimation(.spring(duration: 0.3, bounce: 0.2)) { appIcon = icon } }
        } else if appIcon != nil {
            withAnimation(.easeOut(duration: 0.15)) { appIcon = nil }
        }
        withAnimation(.easeOut(duration: state == .listening ? 0.12 : 0.3)) {
            signal = state == .listening
            listening = state == .listening ? 1 : 0
            waving = state == .thinking && !reduceMotion ? 1 : 0
        }
        applyOrb()

        switch state {
        case .idle:
            pose(.rest, Self.glance)
            if motion == .character { glanceNowAndThen() }
        case .listening:
            pose(.listening, .spring(response: 0.4, dampingFraction: 0.67))
        case .thinking:
            pose(.thinking, Self.glance)
        case .acting:
            let wasActing = if case .acting = old { true } else { false }
            if !wasActing {
                pose(motion == .character ? .looking(cardOnLeading ? -3.6 : 3.6) : .working, Self.glance)
            }
            guard motion == .character else { break }
            let arm: Arm = cardOnLeading ? .left : .right
            loop = Task { [weak self] in
                try? await Task.sleep(for: .milliseconds(wasActing ? 0 : 60))
                while !Task.isCancelled {
                    await self?.press(arm, depth: 3)
                    try? await Task.sleep(for: .milliseconds(1600))
                }
            }
        case .confirm:
            pose(.looking(cardOnLeading ? -2.4 : 2.4), Self.glance)
        case .done:
            pose(.done, Self.settle)
            if !reduceMotion, motion != .orb { hops += 1 }
            loop = Task { [weak self] in
                try? await Task.sleep(for: .milliseconds(2400))
                if !Task.isCancelled, self?.state == .done { self?.state = .idle }
            }
        case .error:
            pose(.error, Self.settle)
            if !reduceMotion { shakes += 1 }
            if motion == .character, !reduceMotion {
                withAnimation(.easeOut(duration: 0.25)) { presses = [1.4, 1.4, 1.4, 1.4] }
            }
            loop = Task { [weak self] in
                try? await Task.sleep(for: .seconds(4))
                if !Task.isCancelled, case .error = self?.state { self?.state = .idle }
            }
        }
    }

    /// The orb direction: the eyes close and the face fills with a Thinking
    /// Orb while Remy thinks or works, chosen by the app it works in.
    private func applyOrb() {
        guard motion == .orb else { return }
        let next: OrbState? = switch state {
        case .thinking: .solving
        case let .acting(_, app, _): Self.orbState(for: app)
        default: nil
        }
        guard next != orb else { return }
        orbTask?.cancel()
        if next == nil {
            withAnimation(.easeOut(duration: 0.15)) { orb = nil }
            withAnimation(Self.settle.delay(0.08)) { eyesHidden = false }
        } else if orb == nil {
            withAnimation(.timingCurve(0.77, 0, 0.175, 1, duration: 0.1)) { eyesHidden = true }
            orbTask = Task { [weak self] in
                try? await Task.sleep(for: .milliseconds(90))
                guard !Task.isCancelled else { return }
                withAnimation(.spring(duration: 0.3, bounce: 0)) { self?.orb = next }
            }
        } else {
            withAnimation(.easeInOut(duration: 0.2)) { orb = next }
        }
    }

    private static func orbState(for app: String) -> OrbState {
        switch app.lowercased() {
        case "safari", "chrome", "google chrome", "arc", "firefox", "aside": .searching
        case "mail", "notes", "messages", "pages", "slack": .composing
        case "terminal", "xcode", "cursor", "visual studio code": .weaving
        case "calendar", "reminders", "finder": .shaping
        default: .working
        }
    }

    private static func icon(for app: String) -> NSImage? {
        if let running = NSWorkspace.shared.runningApplications.first(where: { $0.localizedName == app }), let icon = running.icon {
            return icon
        }
        for folder in ["/Applications", "/System/Applications", "/System/Applications/Utilities", "/System/Volumes/Preboot/Cryptexes/App/System/Applications"] {
            let path = "\(folder)/\(app).app"
            if FileManager.default.fileExists(atPath: path) { return NSWorkspace.shared.icon(forFile: path) }
        }
        return nil
    }

    /// At rest the character looks around now and then, rarely enough to
    /// read as alive rather than restless.
    private func glanceNowAndThen() {
        guard !reduceMotion else { return }
        loop = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(Int.random(in: 9000...16000)))
                guard !Task.isCancelled, let self else { return }
                self.pose(.looking(Bool.random() ? -2.6 : 2.6), Self.glance)
                try? await Task.sleep(for: .milliseconds(Int.random(in: 600...1100)))
                guard !Task.isCancelled else { return }
                self.pose(.rest, Self.glance)
            }
        }
    }

    func setLifted(_ lifted: Bool) {
        withAnimation(reduceMotion ? nil : .spring(response: 0.25, dampingFraction: 0.7)) { self.lifted = lifted }
        if !lifted {
            if motion == .character, !reduceMotion { landings += 1 }
            withAnimation(.spring(response: 0.35, dampingFraction: 0.55)) { tilt = 0 }
            if state == .idle { pose(.rest, Self.glance) }
        }
    }

    /// While dragged, the character leans into the motion and looks where
    /// it's going.
    func dragged(velocityX: Double) {
        guard motion == .character, !reduceMotion else { return }
        let lean = min(max(velocityX / 90, -9), 9)
        withAnimation(.spring(response: 0.25, dampingFraction: 0.8)) { tilt = lean }
        if state == .idle {
            withAnimation(.spring(response: 0.2, dampingFraction: 1)) { eyes = .looking(min(max(velocityX / 400, -2.6), 2.6)) }
        }
    }

    func setCardSide(leading: Bool, hangsDown: Bool) {
        guard leading != cardOnLeading || hangsDown != cardHangsDown else { return }
        withAnimation(Self.cardMotion) {
            cardOnLeading = leading
            cardHangsDown = hangsDown
        }
        if case .confirm = state { pose(.looking(leading ? -2.4 : 2.4), Self.glance) }
        if case .acting = state, motion == .character { pose(.looking(leading ? -3.6 : 3.6), Self.glance) }
    }

    private func pose(_ pose: EyePose, _ animation: Animation) {
        withAnimation(reduceMotion ? .easeInOut(duration: 0.2) : animation) { eyes = pose }
    }

    private func press(_ arm: Arm, depth: Double) async {
        guard !reduceMotion else { return }
        withAnimation(.easeOut(duration: 0.12)) { presses[arm.rawValue] = depth }
        try? await Task.sleep(for: .milliseconds(120))
        withAnimation(.easeOut(duration: 0.16)) { presses[arm.rawValue] = 0 }
    }

    private func startBlinker() {
        blinker = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(Int.random(in: 3500...7000)))
                guard let self, !Task.isCancelled else { return }
                if case .done = state { continue }
                if case .error = state { continue }
                if eyesHidden { continue }
                withAnimation(reduceMotion ? .easeInOut(duration: 0.1) : .timingCurve(0.77, 0, 0.175, 1, duration: 0.07)) { blinking = true }
                try? await Task.sleep(for: .milliseconds(reduceMotion ? 100 : 70))
                withAnimation(reduceMotion ? .easeInOut(duration: 0.1) : .timingCurve(0.23, 1, 0.32, 1, duration: 0.13)) { blinking = false }
            }
        }
    }

    func stop() {
        loop?.cancel()
        orbTask?.cancel()
        blinker?.cancel()
    }
}
