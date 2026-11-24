import AppKit
import SwiftUI

/// What the buddy shows beside the mark.
enum BuddyCard: Equatable {
    case acting(device: String, app: String, step: String)
    case confirm(prompt: String)
    case error(String)
}

/// Drives the mark's motion for each state. It follows the brand timeline:
/// the eyes always lead, every change picks up from where the last one is,
/// and nothing runs between events at rest apart from a blink every few
/// seconds.
@MainActor
@Observable
final class BuddyModel {
    let size: CGFloat

    var state: BuddyState = .idle {
        didSet { if state != oldValue { apply(from: oldValue) } }
    }
    var level = 0.0
    private(set) var eyes = EyePose.rest
    private(set) var blinking = false
    private(set) var presses = [0.0, 0.0, 0.0, 0.0]
    private(set) var signal = false
    private(set) var card: BuddyCard?
    private(set) var lifted = false
    private(set) var shakes = 0
    private(set) var cardOnLeading = false
    private(set) var cardHangsDown = false
    var reduceMotion = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion

    @ObservationIgnored var onApprove: (() -> Void)?
    @ObservationIgnored var onDecline: (() -> Void)?
    @ObservationIgnored var onStop: (() -> Void)?
    @ObservationIgnored private var loop: Task<Void, Never>?
    @ObservationIgnored private var blinker: Task<Void, Never>?

    init(size: CGFloat) {
        self.size = size
        startBlinker()
    }

    private static let glance = Animation.timingCurve(0.77, 0, 0.175, 1, duration: 0.24)
    private static let settle = Animation.timingCurve(0.23, 1, 0.32, 1, duration: 0.2)
    private static let cardMotion = Animation.spring(duration: 0.32, bounce: 0)

    private func apply(from old: BuddyState) {
        loop?.cancel()
        loop = nil
        let nextCard: BuddyCard? = switch state {
        case let .acting(device, app, step): .acting(device: device, app: app, step: step)
        case let .confirm(prompt): .confirm(prompt: prompt)
        case let .error(message?): .error(message)
        default: nil
        }
        if nextCard != card {
            withAnimation(Self.cardMotion) { card = nextCard }
        }
        withAnimation(.easeOut(duration: state == .listening ? 0.12 : 0.3)) { signal = state == .listening }

        switch state {
        case .idle:
            pose(.rest, Self.glance)
        case .listening:
            pose(.listening, .spring(response: 0.4, dampingFraction: 0.67))
        case .thinking:
            pose(.thinking, Self.glance)
            loop = Task { [weak self] in
                while !Task.isCancelled {
                    for arm in Arm.allCases {
                        await self?.press(arm, depth: 2.4)
                        try? await Task.sleep(for: .milliseconds(140))
                    }
                    try? await Task.sleep(for: .milliseconds(420))
                }
            }
        case .acting:
            let wasActing = if case .acting = old { true } else { false }
            if !wasActing { pose(.working, Self.glance) }
            loop = Task { [weak self] in
                try? await Task.sleep(for: .milliseconds(wasActing ? 0 : 60))
                while !Task.isCancelled {
                    await self?.press(.right, depth: 3)
                    try? await Task.sleep(for: .milliseconds(1600))
                }
            }
        case .confirm:
            pose(.looking(cardOnLeading ? -2.4 : 2.4), Self.glance)
        case .done:
            pose(.done, Self.settle)
            loop = Task { [weak self] in
                try? await Task.sleep(for: .milliseconds(2400))
                if !Task.isCancelled, self?.state == .done { self?.state = .idle }
            }
        case .error:
            pose(.error, Self.settle)
            if !reduceMotion { shakes += 1 }
            loop = Task { [weak self] in
                try? await Task.sleep(for: .seconds(4))
                if !Task.isCancelled, case .error = self?.state { self?.state = .idle }
            }
        }
    }

    func setLifted(_ lifted: Bool) {
        withAnimation(reduceMotion ? nil : .spring(response: 0.25, dampingFraction: 0.7)) { self.lifted = lifted }
    }

    func setCardSide(leading: Bool, hangsDown: Bool) {
        guard leading != cardOnLeading || hangsDown != cardHangsDown else { return }
        withAnimation(Self.cardMotion) {
            cardOnLeading = leading
            cardHangsDown = hangsDown
        }
        if case .confirm = state { pose(.looking(leading ? -2.4 : 2.4), Self.glance) }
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
                withAnimation(reduceMotion ? .easeInOut(duration: 0.1) : .timingCurve(0.77, 0, 0.175, 1, duration: 0.07)) { blinking = true }
                try? await Task.sleep(for: .milliseconds(reduceMotion ? 100 : 70))
                withAnimation(reduceMotion ? .easeInOut(duration: 0.1) : .timingCurve(0.23, 1, 0.32, 1, duration: 0.13)) { blinking = false }
            }
        }
    }

    func stop() {
        loop?.cancel()
        blinker?.cancel()
    }
}
