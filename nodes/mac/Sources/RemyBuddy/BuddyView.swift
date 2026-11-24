import SwiftUI

/// The mark with its caption or confirm card beside it. The card opens on
/// whichever side of the screen has room and grows away from the mark.
struct BuddyView: View {
    let model: BuddyModel
    let onDrag: (_ ended: Bool) -> Void
    let onCardFrame: (CGRect?) -> Void

    var body: some View {
        RemyMark(model: model)
            .frame(width: model.size, height: model.size)
            .scaleEffect(model.lifted ? 1.06 : 1)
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
            .overlay(alignment: alignment) {
                if let card = model.card {
                    cardView(card)
                        .onGeometryChange(for: CGRect.self, of: { $0.frame(in: .global) }, action: onCardFrame)
                        .onDisappear { onCardFrame(nil) }
                        .offset(x: model.cardOnLeading ? -(model.size + 10) : model.size + 10)
                        .transition(transition)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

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
        .frame(width: 300, alignment: model.cardOnLeading ? .trailing : .leading)
        .fixedSize(horizontal: false, vertical: true)
    }

    private var stopButton: some View {
        Button { model.onStop?() } label: {
            Label("Stop", systemImage: "stop.fill")
                .labelStyle(.titleAndIcon)
                .imageScale(.small)
        }
        .buttonStyle(BuddyButtonStyle())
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
