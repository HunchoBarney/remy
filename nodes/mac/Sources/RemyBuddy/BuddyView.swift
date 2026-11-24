import BorderBeamKit
import SwiftUI

/// The mark in its own panel. The whole panel takes the mouse, so a press
/// anywhere on it starts a drag.
struct MarkView: View {
    let model: BuddyModel
    let onDrag: (_ ended: Bool) -> Void

    var body: some View {
        RemyMark(model: model)
            .modifier(MarkMotion(model: model))
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .contentShape(Rectangle())
            .pointerStyle(model.lifted ? .grabActive : .grabIdle)
            .gesture(
                DragGesture(minimumDistance: 0)
                    .onChanged { _ in onDrag(false) }
                    .onEnded { _ in onDrag(true) }
            )
            .accessibilityElement()
            .accessibilityLabel("Remy")
            .accessibilityValue(description)
    }

    private var description: String {
        switch model.state {
        case .idle: "Ready"
        case .listening: "Listening"
        case .thinking: "Thinking"
        case let .acting(device, app, step): "\(step), in \(app) on \(device)"
        case let .confirm(prompt): "Asking: \(prompt)"
        case .done: "Done"
        case let .error(message): message ?? "Something went wrong"
        }
    }
}

/// The mark's drop shadow, in its own panel under the mark that never takes
/// the mouse, so the mark's panel can stay the size of the mark.
struct MarkShadow: View {
    let model: BuddyModel

    var body: some View {
        ZStack {
            if model.motion == .glow {
                Aura(model: model)
            }
            silhouette
                .compositingGroup()
                .shadow(color: .black.opacity(model.lifted ? 0.28 : 0.18), radius: model.lifted ? 10 : 5, y: model.lifted ? 5 : 2)
                .overlay { silhouette.blendMode(.destinationOut) }
                .compositingGroup()
                .modifier(MarkMotion(model: model, isShadow: true))
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .allowsHitTesting(false)
    }

    private var silhouette: some View {
        ZStack {
            ForEach(Arm.allCases) { arm in
                ArmShape(arm: arm, press: model.presses[arm.rawValue]).fill(.black)
            }
            Circle().fill(.black).scaleEffect(0.38)
        }
    }
}

/// The lift, the lean, the error shake and the character's hop and landing,
/// shared by the mark and its shadow so the two panels move as one. The
/// shadow stays on the ground: it shrinks while the mark is in the air.
struct MarkMotion: ViewModifier {
    let model: BuddyModel
    var isShadow = false

    func body(content: Content) -> some View {
        content
            .frame(width: model.size, height: model.size)
            .scaleEffect(model.lifted ? 1.06 : 1)
            .rotationEffect(.degrees(isShadow ? 0 : model.tilt))
            .keyframeAnimator(initialValue: Bounce(), trigger: model.motion == .character ? model.hops : 0) { mark, bounce in
                mark
                    .scaleEffect(x: isShadow ? 1 - bounce.lift / 35 : 2 - bounce.stretch, y: isShadow ? 1 - bounce.lift / 35 : bounce.stretch, anchor: .bottom)
                    .offset(y: isShadow ? 0 : -bounce.lift)
            } keyframes: { _ in
                KeyframeTrack(\.lift) {
                    CubicKeyframe(4, duration: 0.17)
                    CubicKeyframe(0, duration: 0.15)
                    LinearKeyframe(0, duration: 0.3)
                }
                KeyframeTrack(\.stretch) {
                    CubicKeyframe(1.04, duration: 0.1)
                    CubicKeyframe(1, duration: 0.17)
                    CubicKeyframe(0.9, duration: 0.05)
                    SpringKeyframe(1, duration: 0.3, spring: .init(duration: 0.3, bounce: 0.35))
                }
            }
            .keyframeAnimator(initialValue: 1.0, trigger: model.landings) { mark, stretch in
                mark.scaleEffect(x: isShadow ? 1 : 2 - stretch, y: isShadow ? 1 : stretch, anchor: .bottom)
            } keyframes: { _ in
                CubicKeyframe(0.92, duration: 0.07)
                SpringKeyframe(1, duration: 0.32, spring: .init(duration: 0.32, bounce: 0.35))
            }
            .keyframeAnimator(initialValue: 0.0, trigger: model.shakes) { mark, x in
                mark.offset(x: x)
            } keyframes: { _ in
                KeyframeTrack {
                    LinearKeyframe(-3, duration: 0.06)
                    LinearKeyframe(3, duration: 0.08)
                    LinearKeyframe(-2, duration: 0.08)
                    LinearKeyframe(2, duration: 0.07)
                    SpringKeyframe(0, duration: 0.15)
                }
            }
    }
}

struct Bounce {
    var lift = 0.0
    var stretch = 1.0
}

/// The glow direction's aura: the four arm colours blurred into a halo
/// behind the mark. It swells with the voice, turns while Remy thinks or
/// works, blooms once when a task is done and flushes red on an error. At
/// rest it's gone and nothing ticks.
struct Aura: View {
    let model: BuddyModel

    private var look: (opacity: Double, scale: Double, turning: Bool) {
        switch model.state {
        case .idle, .confirm, .done: (0, 0.9, false)
        case .listening: (0.35 + 0.65 * model.shownLevel, 0.86 + 0.34 * model.shownLevel, true)
        case .thinking: (0.9, 1.02, true)
        case .acting: (0.4, 0.94, true)
        case .error: (0.75, 1, false)
        }
    }

    private var colors: [Color] {
        if case .error = model.state { return [Arm.top.color, Arm.left.color, Arm.top.color] }
        return [Arm.top.color, Arm.right.color, Arm.bottom.color, Arm.left.color, Arm.top.color]
    }

    var body: some View {
        let look = look
        let turning = look.turning && !model.reduceMotion
        ZStack {
            TimelineView(.animation(paused: !turning)) { timeline in
                let angle = turning ? timeline.date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: 6) / 6 * 360 : 0
                halo(angle: angle)
            }
            .scaleEffect(look.scale)
            .opacity(look.opacity)
            .animation(.easeOut(duration: 0.3), value: model.state)
            if !model.reduceMotion {
                halo(angle: 0)
                    .keyframeAnimator(initialValue: 0.0, trigger: model.hops) { bloom, b in
                        bloom.scaleEffect(1 + 0.6 * b).opacity(b > 0 && b < 1 ? 1 - b : 0)
                    } keyframes: { _ in
                        CubicKeyframe(1, duration: 0.7)
                    }
            }
        }
    }

    private func halo(angle: Double) -> some View {
        Circle()
            .fill(AngularGradient(colors: colors, center: .center, angle: .degrees(angle)))
            .frame(width: model.size * 0.98, height: model.size * 0.98)
            .blur(radius: model.size * 0.16)
    }
}

/// The caption or confirm card in its own panel. It reports its size so the
/// buddy can fit the panel to it and put it beside the mark, toward the room.
struct CardView: View {
    let model: BuddyModel
    let onSize: (CGSize) -> Void

    var body: some View {
        CardLayout(alignment: alignment) {
            if let card = model.card {
                cardView(card).transition(transition)
            }
        }
        .onGeometryChange(for: CGSize.self, of: \.size, action: onSize)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: alignment)
    }

    /// The corner that sits against the mark.
    private var alignment: Alignment {
        switch (model.cardOnLeading, model.cardHangsDown) {
        case (true, true): .topTrailing
        case (true, false): .bottomTrailing
        case (false, true): .topLeading
        case (false, false): .bottomLeading
        }
    }

    private var transition: AnyTransition {
        guard !model.reduceMotion else { return .opacity }
        let anchor: UnitPoint = switch (model.cardOnLeading, model.cardHangsDown) {
        case (true, true): .topTrailing
        case (true, false): .bottomTrailing
        case (false, true): .topLeading
        case (false, false): .bottomLeading
        }
        return .asymmetric(
            insertion: .opacity.combined(with: .scale(scale: 0.94, anchor: anchor)),
            removal: .opacity.animation(.easeIn(duration: 0.15))
        )
    }

    private func cardView(_ card: BuddyCard) -> some View {
        Group {
            switch card {
            case let .acting(device, app, step):
                HStack(spacing: 10) {
                    VStack(alignment: .leading, spacing: 1) {
                        Text("\(app) · \(device)")
                            .font(.system(size: 11, weight: .medium))
                            .foregroundStyle(.secondary)
                        Text(step)
                            .font(.system(size: 13, weight: .medium))
                            .lineLimit(2)
                            .contentTransition(.opacity)
                    }
                    .fixedSize(horizontal: false, vertical: true)
                    stopButton
                }
                .padding(.leading, 13)
                .padding(.trailing, 8)
                .padding(.vertical, 8)
                .glassEffect(.regular, in: .rect(cornerRadius: 17))
                .borderBeam(.sm, colorVariant: beamColors(for: app), theme: .auto, active: model.motion == .glow, borderRadius: 17)
            case let .confirm(prompt):
                VStack(alignment: .leading, spacing: 10) {
                    Text(prompt)
                        .font(.system(size: 13, weight: .semibold))
                        .lineLimit(3)
                        .fixedSize(horizontal: false, vertical: true)
                    HStack(spacing: 6) {
                        stopButton
                        Spacer(minLength: 6)
                        Button("Not now") { model.onDecline?() }
                            .buttonStyle(BuddyButtonStyle())
                        Button("Approve") { model.onApprove?() }
                            .buttonStyle(BuddyButtonStyle(prominent: true))
                    }
                }
                .padding(12)
                .frame(width: 252)
                .glassEffect(.regular, in: .rect(cornerRadius: 18))
            case let .error(message):
                Text(message)
                    .font(.system(size: 13, weight: .medium))
                    .lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, 13)
                    .padding(.vertical, 9)
                    .glassEffect(.regular, in: .rect(cornerRadius: 17))
            }
        }
    }

    /// The glow direction tints the working card's beam by the kind of app.
    private func beamColors(for app: String) -> BeamColorVariant {
        switch app.lowercased() {
        case "safari", "chrome", "google chrome", "arc", "firefox", "aside": .ocean
        case "mail", "notes", "messages", "pages", "slack": .sunset
        default: .colorful
        }
    }

    private var stopButton: some View {
        Button { model.onStop?() } label: {
            Label("Stop", systemImage: "stop.fill")
                .labelStyle(.titleAndIcon)
                .imageScale(.small)
        }
        .buttonStyle(BuddyButtonStyle())
    }
}

/// Offers each card at most 300 points of width and takes the size it asks
/// for, whatever the panel offers, so the panel can be fitted to the card.
/// During a handoff the outgoing and incoming cards share the corner.
struct CardLayout: Layout {
    let alignment: Alignment

    private static let offer = ProposedViewSize(width: 300, height: nil)

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        subviews.reduce(.zero) { size, card in
            let fit = card.sizeThatFits(Self.offer)
            return CGSize(width: max(size.width, fit.width), height: max(size.height, fit.height))
        }
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let anchor = UnitPoint(x: alignment.horizontal == .leading ? 0 : 1, y: alignment.vertical == .top ? 0 : 1)
        let corner = CGPoint(x: bounds.minX + anchor.x * bounds.width, y: bounds.minY + anchor.y * bounds.height)
        for card in subviews {
            card.place(at: corner, anchor: anchor, proposal: Self.offer)
        }
    }
}

/// The panel never becomes key, so system button styles would always draw
/// as inactive. These use the brand's ink and paper instead.
struct BuddyButtonStyle: ButtonStyle {
    var prominent = false

    func makeBody(configuration: Configuration) -> some View {
        BuddyButton(configuration: configuration, prominent: prominent)
    }
}

private struct BuddyButton: View {
    let configuration: ButtonStyleConfiguration
    let prominent: Bool

    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        let ink = Color.remyInk(dark: colorScheme == .dark)
        configuration.label
            .font(.system(size: 12, weight: .semibold))
            .lineLimit(1)
            .fixedSize()
            .foregroundStyle(prominent ? (colorScheme == .dark ? Color.black : Color.white) : ink)
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
            .background(prominent ? ink : ink.opacity(0.12), in: Capsule())
            .contentShape(Capsule())
            .opacity(configuration.isPressed ? 0.75 : 1)
            .scaleEffect(configuration.isPressed ? 0.97 : 1)
            .animation(.easeOut(duration: 0.1), value: configuration.isPressed)
    }
}
