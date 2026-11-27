import AppKit
import SwiftUI

/// What the gaze marks show, in the overlay's own top-left points.
@MainActor
final class GazeMarksModel: ObservableObject {
    /// The target his gaze snapped to while Remy listens.
    @Published var highlight: CGRect?
    /// The numbered targets when his gaze fell between a few, in number order.
    @Published var badges: [CGRect] = []
    /// The badge "next" stepped to.
    @Published var current: Int?

    init(highlight: CGRect? = nil, badges: [CGRect] = [], current: Int? = nil) {
        self.highlight = highlight
        self.badges = badges
        self.current = current
    }
}

/// A quiet ring on the snapped target and numbered badges when it's unclear.
/// Gaze moves many times a second, so the ring jumps without easing; only the
/// badges, which appear once per question, fade in.
struct GazeMarks: View {
    @ObservedObject var model: GazeMarksModel
    var reduceMotion: Bool

    var body: some View {
        ZStack(alignment: .topLeading) {
            if let rect = model.highlight { Ring(rect: rect, strong: true) }
            ForEach(Array(model.badges.enumerated()), id: \.offset) { index, rect in
                Ring(rect: rect, strong: model.current == index)
                Badge(number: index + 1, current: model.current == index)
                    .position(x: max(rect.minX, 11), y: max(rect.minY, 11))
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .animation(reduceMotion ? nil : .easeOut(duration: 0.15), value: model.badges)
        .allowsHitTesting(false)
    }

    private struct Ring: View {
        var rect: CGRect
        var strong: Bool
        var body: some View {
            let outer = rect.insetBy(dx: -3, dy: -3)
            RoundedRectangle(cornerRadius: min(8, outer.height / 3), style: .continuous)
                .fill(Color.accentColor.opacity(strong ? 0.10 : 0))
                .strokeBorder(Color.accentColor.opacity(strong ? 0.9 : 0.45), lineWidth: strong ? 2 : 1.5)
                .frame(width: outer.width, height: outer.height)
                .position(x: outer.midX, y: outer.midY)
                .transition(.opacity)
        }
    }

    private struct Badge: View {
        var number: Int
        var current: Bool
        var body: some View {
            Text("\(number)")
                .font(.system(size: 12, weight: .bold, design: .rounded))
                .monospacedDigit()
                .foregroundStyle(.white)
                .frame(width: 20, height: 20)
                .background(Circle().fill(Color.accentColor))
                .overlay(Circle().strokeBorder(.white.opacity(current ? 0.95 : 0.6), lineWidth: current ? 2 : 1))
                .shadow(color: .black.opacity(0.25), radius: 2, y: 1)
                .transition(.opacity)
                .accessibilityLabel("Target \(number)")
        }
    }
}

/// The marks' click-through panel over one display. It's ordered out
/// whenever there's nothing to show.
@MainActor
final class GazeOverlay {
    let model = GazeMarksModel()
    private var panel: NSPanel?
    private var display: CGDirectDisplayID?

    /// Frames come in global top-left points; the panel covers the display.
    func show(highlight: CGRect?, badges: [CGRect] = [], current: Int? = nil, on display: CGDirectDisplayID) {
        let origin = CGDisplayBounds(display).origin
        let local = { (r: CGRect) in r.offsetBy(dx: -origin.x, dy: -origin.y) }
        let highlight = highlight.map(local), badges = badges.map(local)
        if model.highlight != highlight { model.highlight = highlight }
        if model.badges != badges { model.badges = badges }
        if model.current != current { model.current = current }
        guard highlight != nil || !badges.isEmpty else {
            panel?.orderOut(nil)
            return
        }
        guard let screen = NSScreen.screens.first(where: { ($0.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? CGDirectDisplayID) == display }) else { return }
        if panel == nil || self.display != display {
            panel?.close()
            panel = makePanel(screen)
            self.display = display
        }
        panel?.orderFrontRegardless()
    }

    func hide() { show(highlight: nil, on: display ?? CGMainDisplayID()) }

    private func makePanel(_ screen: NSScreen) -> NSPanel {
        let panel = NSPanel(contentRect: screen.frame, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = false
        panel.ignoresMouseEvents = true
        panel.isReleasedWhenClosed = false
        panel.level = .floating
        panel.collectionBehavior = [.canJoinAllSpaces, .stationary, .ignoresCycle, .fullScreenAuxiliary]
        panel.contentView = NSHostingView(rootView: GazeMarks(model: model, reduceMotion: NSWorkspace.shared.accessibilityDisplayShouldReduceMotion))
        panel.setFrame(screen.frame, display: false)
        return panel
    }
}
