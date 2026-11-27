import AppKit
import SwiftUI

/// The calibration overlay's state: which dot shows and how long it has held.
@MainActor
final class CalibrationModel: ObservableObject {
    enum Phase: Equatable { case dot(Int), done, failed }

    @Published var phase: Phase = .dot(0)
    /// 0 when a dot lands, 1 when its hold ends; drives the ring.
    @Published var held: Double = 0
    @Published var holdSeconds: Double = 1.3
    let reduceMotion: Bool
    var onClose: (() -> Void)?
    var onRetry: (() -> Void)?

    init(reduceMotion: Bool, phase: Phase = .dot(0), held: Double = 0) {
        self.reduceMotion = reduceMotion
        self.phase = phase
        self.held = held
    }

    func show(_ index: Int) {
        held = 0
        if reduceMotion { phase = .dot(index) } else { withAnimation(.spring(duration: 0.45, bounce: 0.12)) { phase = .dot(index) } }
    }

    func hold(for seconds: Double) {
        holdSeconds = seconds
        if reduceMotion { held = 1 } else { withAnimation(.linear(duration: seconds)) { held = 1 } }
    }
}

struct CalibrationView: View {
    @ObservedObject var model: CalibrationModel
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        GeometryReader { geo in
            ZStack {
                (scheme == .dark ? Color(white: 0.1) : Color(white: 0.965)).opacity(0.97)
                switch model.phase {
                case .dot(let index):
                    Text("Look at each dot")
                        .font(.system(size: 15, weight: .medium))
                        .foregroundStyle(.secondary)
                        .position(x: geo.size.width / 2, y: geo.size.height / 2 + 54)
                    dot
                        .position(x: Eyes.targets[index].x * geo.size.width, y: Eyes.targets[index].y * geo.size.height)
                        .id(model.reduceMotion ? index : 0)
                        .transition(.opacity.animation(.easeOut(duration: 0.18)))
                case .done:
                    Image(systemName: "checkmark")
                        .font(.system(size: 26, weight: .semibold))
                        .foregroundStyle(Color.accentColor)
                        .transition(.opacity)
                case .failed:
                    VStack(spacing: 16) {
                        Text("Couldn't see your eyes")
                            .font(.system(size: 17, weight: .semibold))
                        HStack(spacing: 10) {
                            Button("Not now") { model.onClose?() }
                                .keyboardShortcut(.cancelAction)
                            Button("Try again") { model.onRetry?() }
                                .keyboardShortcut(.defaultAction)
                        }
                        .controlSize(.large)
                    }
                }
            }
        }
        .ignoresSafeArea()
    }

    private var dot: some View {
        ZStack {
            if !model.reduceMotion {
                Circle()
                    .trim(from: 0, to: 1 - model.held)
                    .stroke(Color.accentColor.opacity(0.45), style: StrokeStyle(lineWidth: 2, lineCap: .round))
                    .rotationEffect(.degrees(-90))
                    .frame(width: 38, height: 38)
            }
            Circle()
                .fill(Color.accentColor)
                .frame(width: 14, height: 14)
        }
        .accessibilityLabel("Calibration dot")
    }
}

/// A borderless window over the whole screen. Esc closes it.
final class CalibrationWindow: NSWindow {
    private let model: CalibrationModel

    init(screen: NSScreen, model: CalibrationModel) {
        self.model = model
        super.init(contentRect: screen.frame, styleMask: [.borderless], backing: .buffered, defer: false)
        isOpaque = false
        backgroundColor = .clear
        level = .screenSaver
        collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        isReleasedWhenClosed = false
        contentView = NSHostingView(rootView: CalibrationView(model: model))
        setFrame(screen.frame, display: false)
    }

    override var canBecomeKey: Bool { true }

    func show() {
        alphaValue = 0
        makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        NSAnimationContext.runAnimationGroup { context in
            context.duration = 0.2
            animator().alphaValue = 1
        }
    }

    override func cancelOperation(_ sender: Any?) { model.onClose?() }

    override func keyDown(with event: NSEvent) {
        if event.keyCode == 53 { model.onClose?() } else { super.keyDown(with: event) }
    }
}
