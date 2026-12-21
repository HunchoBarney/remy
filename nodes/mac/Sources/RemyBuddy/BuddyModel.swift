import AppKit
import SwiftUI

/// What the buddy shows beside the mark.
enum BuddyCard: Equatable {
    case acting(device: String, app: String, step: String)
    case confirm(prompt: String, id: String)
    case error(String)
}

/// Drives the mark's motion for each state. It follows the brand timeline:
/// the eyes always lead, every change picks up from where the last one is,
/// and nothing runs between events at rest apart from a blink every few
/// seconds and a glance now and then. Reduce Motion stops both.
@MainActor
@Observable
final class BuddyModel {
    let size: CGFloat

    var state: BuddyState = .idle {
        didSet { if state != oldValue { apply(from: oldValue) } }
    }
    var level = 0.0 {
        didSet {
            let rising = level > shownLevel
            withAnimation(reduceMotion ? nil : .spring(response: rising ? 0.08 : 0.28, dampingFraction: 1)) { shownLevel = level }
        }
    }
    /// The voice level with a fast attack and a slower release, as drawn.
    private(set) var shownLevel = 0.0
    private(set) var eyes = EyePose.rest
    private(set) var blinking = false
    private(set) var presses = [0.0, 0.0, 0.0, 0.0]
    private(set) var signal = false
    private(set) var listening = 0.0
    private(set) var waving = 0.0
    private(set) var card: BuddyCard?
    private(set) var appIcon: NSImage?
    private(set) var lifted = false
    private(set) var tilt = 0.0
    private(set) var shakes = 0
    private(set) var hops = 0
    private(set) var landings = 0
    private(set) var cardOnLeading = false
    private(set) var cardHangsDown = false
    var reduceMotion = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
        didSet {
            guard reduceMotion != oldValue else { return }
            startBlinker()
            waving = state == .thinking && !reduceMotion ? 1 : 0
            if reduceMotion {
                presses = [0, 0, 0, 0]
                tilt = 0
            }
            switch state {
            case .idle:
                loop?.cancel()
                loop = nil
                pose(.rest, Self.glance)
                glanceNowAndThen()
            case .acting:
                loop?.cancel()
                loop = nil
                actNowAndThen(delay: 60)
            default: break
            }
        }
    }

    @ObservationIgnored var onApprove: ((String) -> Void)?
    @ObservationIgnored var onDecline: ((String) -> Void)?
    @ObservationIgnored var onStop: ((String?) -> Void)?
    @ObservationIgnored var onOpenHome: (() -> Void)?
    @ObservationIgnored private var loop: Task<Void, Never>?
    @ObservationIgnored private(set) var blinker: Task<Void, Never>?

    init(size: CGFloat) {
        self.size = size
        startBlinker()
        apply(from: .idle)
    }

    private static let glance = Animation.timingCurve(0.77, 0, 0.175, 1, duration: 0.24)
    private static let settle = Animation.timingCurve(0.23, 1, 0.32, 1, duration: 0.2)
    private static let cardMotion = Animation.spring(duration: 0.32, bounce: 0)

    private func apply(from old: BuddyState) {
        loop?.cancel()
        loop = nil
        if presses != [0, 0, 0, 0] {
            withAnimation(reduceMotion ? nil : .spring(duration: 0.4, bounce: 0)) { presses = [0, 0, 0, 0] }
        }
        let nextCard: BuddyCard? = switch state {
        case let .acting(device, app, step): .acting(device: device, app: app, step: step)
        case let .confirm(prompt, id): .confirm(prompt: prompt, id: id)
        case let .error(message?): .error(message)
        default: nil
        }
        if nextCard != card {
            withAnimation(reduceMotion ? .easeOut(duration: 0.15) : Self.cardMotion) { card = nextCard }
        }
        if case let .acting(_, app, _) = state {
            let icon = Self.icon(for: app)
            if icon !== appIcon {
                withAnimation(reduceMotion ? .easeOut(duration: 0.15) : .spring(duration: 0.3, bounce: 0.2)) { appIcon = icon }
            }
        } else if appIcon != nil {
            withAnimation(.easeOut(duration: 0.15)) { appIcon = nil }
        }
        withAnimation(.easeOut(duration: state == .listening ? 0.12 : 0.3)) {
            signal = state == .listening
            listening = state == .listening ? 1 : 0
            waving = state == .thinking && !reduceMotion ? 1 : 0
        }

        switch state {
        case .idle:
            pose(.rest, Self.glance)
            glanceNowAndThen()
        case .listening:
            pose(.listening, .spring(response: 0.4, dampingFraction: 0.67))
        case .thinking:
            pose(.thinking, Self.glance)
            loop = Task { [weak self] in
                do { try await Task.sleep(for: .seconds(45)) } catch { return }
                if self?.state == .thinking { self?.state = .idle }
            }
        case .acting:
            let wasActing = if case .acting = old { true } else { false }
            if !wasActing {
                pose(.working(leading: cardOnLeading), Self.glance)
            }
            actNowAndThen(delay: wasActing ? 0 : 60)
        case .confirm:
            pose(.looking(cardOnLeading ? -2.4 : 2.4), Self.glance)
        case .done:
            pose(.done, Self.settle)
            if !reduceMotion { hops += 1 }
            loop = Task { [weak self] in
                try? await Task.sleep(for: .milliseconds(2400))
                if !Task.isCancelled, self?.state == .done { self?.state = .idle }
            }
        case .error:
            pose(.error, Self.settle)
            if !reduceMotion {
                shakes += 1
                withAnimation(.easeOut(duration: 0.25)) { presses = [1.4, 1.4, 1.4, 1.4] }
            }
            loop = Task { [weak self] in
                try? await Task.sleep(for: .seconds(4))
                if !Task.isCancelled, case .error = self?.state { self?.state = .idle }
            }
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

    /// At rest the mark looks around now and then, rarely enough to
    /// read as alive rather than restless.
    private func glanceNowAndThen() {
        guard !reduceMotion else { return }
        loop = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(Int.random(in: 9000...16000)))
                guard !Task.isCancelled, let self, !self.reduceMotion else { return }
                self.pose(.looking(Bool.random() ? -2.6 : 2.6), Self.glance)
                try? await Task.sleep(for: .milliseconds(Int.random(in: 600...1100)))
                guard !Task.isCancelled, !self.reduceMotion else { return }
                self.pose(.rest, Self.glance)
            }
        }
    }

    private func actNowAndThen(delay: Int) {
        guard !reduceMotion else { return }
        let arm: Arm = cardOnLeading ? .left : .right
        loop = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(delay))
            while !Task.isCancelled {
                guard let self, !self.reduceMotion else { return }
                await self.press(arm, depth: 3)
                try? await Task.sleep(for: .milliseconds(1600))
            }
        }
    }

    func setLifted(_ lifted: Bool) {
        withAnimation(reduceMotion ? nil : .spring(response: 0.25, dampingFraction: 0.7)) { self.lifted = lifted }
        if !lifted {
            if !reduceMotion { landings += 1 }
            withAnimation(.spring(response: 0.35, dampingFraction: 0.55)) { tilt = 0 }
            if state == .idle { pose(.rest, Self.glance) }
        }
    }

    /// While dragged, the mark leans into the motion and looks where
    /// it's going.
    func dragged(velocityX: Double) {
        guard !reduceMotion else { return }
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
        if case .acting = state { pose(.working(leading: leading), Self.glance) }
    }

    private func pose(_ pose: EyePose, _ animation: Animation) {
        withAnimation(reduceMotion ? .easeInOut(duration: 0.2) : animation) { eyes = pose }
    }

    private func press(_ arm: Arm, depth: Double) async {
        guard !reduceMotion, !Task.isCancelled else { return }
        withAnimation(.easeOut(duration: 0.12)) { presses[arm.rawValue] = depth }
        do { try await Task.sleep(for: .milliseconds(120)) } catch { return }
        guard !reduceMotion, !Task.isCancelled else { return }
        withAnimation(.easeOut(duration: 0.16)) { presses[arm.rawValue] = 0 }
    }

    /// Blinks every few seconds, as Home's character does; none under Reduce Motion.
    private func startBlinker() {
        blinker?.cancel()
        blinker = nil
        blinking = false
        guard !reduceMotion else { return }
        blinker = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(Int.random(in: 3500...7000)))
                guard let self, !Task.isCancelled, !reduceMotion else { return }
                if case .done = state { continue }
                if case .error = state { continue }
                withAnimation(.timingCurve(0.77, 0, 0.175, 1, duration: 0.07)) { blinking = true }
                try? await Task.sleep(for: .milliseconds(70))
                withAnimation(.timingCurve(0.23, 1, 0.32, 1, duration: 0.13)) { blinking = false }
            }
        }
    }

    func stop() {
        loop?.cancel()
        blinker?.cancel()
    }
}
