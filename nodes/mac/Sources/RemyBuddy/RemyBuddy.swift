import AppKit
import SwiftUI

/// Remy's floating character: the logo, animated for each state, in a small
/// panel the user can drag anywhere. It sits on every Space and over
/// full-screen apps at the same spot, never takes focus, and lets clicks
/// through everywhere except on the mark and its card. Its position is
/// remembered per display.
@MainActor
public final class RemyBuddy {
    public var state: BuddyState {
        get { model.state }
        set { model.state = newValue }
    }

    /// The voice level, 0 to 1, shown while listening.
    public var level: Double {
        get { model.level }
        set { model.level = min(max(newValue, 0), 1) }
    }

    public var onApprove: (() -> Void)? {
        get { model.onApprove }
        set { model.onApprove = newValue }
    }

    public var onDecline: (() -> Void)? {
        get { model.onDecline }
        set { model.onDecline = newValue }
    }

    public var onStop: (() -> Void)? {
        get { model.onStop }
        set { model.onStop = newValue }
    }

    private let model: BuddyModel
    private let defaults: UserDefaults
    private var panel: BuddyPanel?
    private var center = CGPoint.zero
    private var dragOffset: CGPoint?
    private var cardFrame: CGRect?
    private var monitors: [Any] = []
    private var observers: [(NotificationCenter, NSObjectProtocol)] = []

    private static let panelSize = CGSize(width: 640, height: 300)

    public init(size: CGFloat = 64, defaults: UserDefaults = .standard) {
        model = BuddyModel(size: size)
        self.defaults = defaults
    }

    public func show() {
        let panel = panel ?? makePanel()
        self.panel = panel
        restore()
        panel.orderFrontRegardless()
        guard monitors.isEmpty else { return }
        let track: (NSEvent) -> Void = { [weak self] _ in MainActor.assumeIsolated { self?.updateHitTesting() } }
        if let global = NSEvent.addGlobalMonitorForEvents(matching: [.mouseMoved, .leftMouseDragged], handler: track) {
            monitors.append(global)
        }
        if let local = NSEvent.addLocalMonitorForEvents(matching: [.mouseMoved], handler: { track($0); return $0 }) {
            monitors.append(local)
        }
        observe(NotificationCenter.default, NSApplication.didChangeScreenParametersNotification) { $0.restore() }
        observe(NSWorkspace.shared.notificationCenter, NSWorkspace.accessibilityDisplayOptionsDidChangeNotification) {
            $0.model.reduceMotion = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        }
        updateHitTesting()
    }

    public func hide() {
        panel?.orderOut(nil)
        monitors.forEach(NSEvent.removeMonitor)
        monitors = []
        observers.forEach { $0.0.removeObserver($0.1) }
        observers = []
    }

    private func makePanel() -> BuddyPanel {
        let panel = BuddyPanel(contentRect: NSRect(origin: .zero, size: Self.panelSize))
        let view = BuddyView(
            model: model,
            onDrag: { [weak self] ended in self?.drag(ended: ended) },
            onCardFrame: { [weak self] frame in
                self?.cardFrame = frame
                self?.updateHitTesting()
            }
        )
        let host = BuddyHostingView(rootView: view)
        host.sizingOptions = []
        panel.contentView = host
        return panel
    }

    private func observe(_ center: NotificationCenter, _ name: Notification.Name, _ action: @escaping @MainActor (RemyBuddy) -> Void) {
        let token = center.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { if let self { action(self) } }
        }
        observers.append((center, token))
    }

    // MARK: Dragging and placement

    private func drag(ended: Bool) {
        let mouse = NSEvent.mouseLocation
        if ended {
            dragOffset = nil
            model.setLifted(false)
            settle()
            return
        }
        if dragOffset == nil {
            dragOffset = CGPoint(x: center.x - mouse.x, y: center.y - mouse.y)
            model.setLifted(true)
        }
        guard let dragOffset else { return }
        center = CGPoint(x: mouse.x + dragOffset.x, y: mouse.y + dragOffset.y)
        panel?.setFrameOrigin(origin(for: center))
    }

    /// After a drag: keep the mark fully on the display it was dropped on,
    /// open the card toward the room, and remember the spot for that display.
    private func settle() {
        let screen = NSScreen.screens.first { $0.frame.contains(center) } ?? nearestScreen(to: center)
        let bounds = screen.visibleFrame.insetBy(dx: model.size / 2 + 8, dy: model.size / 2 + 8)
        let target = CGPoint(x: min(max(center.x, bounds.minX), bounds.maxX), y: min(max(center.y, bounds.minY), bounds.maxY))
        place(target, on: screen, animated: true)
        let visible = screen.visibleFrame
        defaults.set([(target.x - visible.minX) / visible.width, (target.y - visible.minY) / visible.height], forKey: "RemyBuddy.position.\(screen.buddyID)")
        defaults.set(screen.buddyID, forKey: "RemyBuddy.display")
    }

    private func restore() {
        let lastID = defaults.string(forKey: "RemyBuddy.display")
        guard let screen = NSScreen.screens.first(where: { $0.buddyID == lastID }) ?? NSScreen.main ?? NSScreen.screens.first else { return }
        let visible = screen.visibleFrame
        let saved = defaults.array(forKey: "RemyBuddy.position.\(screen.buddyID)") as? [Double]
        let inset = (model.size / 2 + 24)
        let fraction = saved.map { CGPoint(x: $0[0], y: $0[1]) }
            ?? CGPoint(x: (visible.width - inset) / visible.width, y: inset / visible.height)
        place(CGPoint(x: visible.minX + fraction.x * visible.width, y: visible.minY + fraction.y * visible.height), on: screen, animated: false)
    }

    private func place(_ point: CGPoint, on screen: NSScreen, animated: Bool) {
        center = point
        model.setCardSide(leading: point.x > screen.visibleFrame.midX, hangsDown: point.y > screen.visibleFrame.midY)
        guard let panel else { return }
        let frame = NSRect(origin: origin(for: point), size: Self.panelSize)
        guard animated, !model.reduceMotion else {
            panel.setFrame(frame, display: true)
            return
        }
        NSAnimationContext.runAnimationGroup { context in
            context.duration = 0.28
            context.timingFunction = CAMediaTimingFunction(controlPoints: 0.23, 1, 0.32, 1)
            panel.animator().setFrame(frame, display: true)
        }
    }

    private func origin(for center: CGPoint) -> CGPoint {
        CGPoint(x: (center.x - Self.panelSize.width / 2).rounded(), y: (center.y - Self.panelSize.height / 2).rounded())
    }

    private func nearestScreen(to point: CGPoint) -> NSScreen {
        NSScreen.screens.min { distance($0.frame, point) < distance($1.frame, point) } ?? NSScreen.screens[0]
    }

    private func distance(_ frame: CGRect, _ point: CGPoint) -> CGFloat {
        hypot(max(frame.minX - point.x, 0, point.x - frame.maxX), max(frame.minY - point.y, 0, point.y - frame.maxY))
    }

    // MARK: Click-through

    /// The panel is larger than what it draws, so it only takes the mouse
    /// over the mark and the card and lets every other click through.
    private func updateHitTesting() {
        guard let panel else { return }
        let mouse = NSEvent.mouseLocation
        let half = model.size / 2 + 4
        var hit = dragOffset != nil || CGRect(x: center.x - half, y: center.y - half, width: half * 2, height: half * 2).contains(mouse)
        if !hit, let cardFrame {
            let frame = panel.frame
            hit = CGRect(x: frame.minX + cardFrame.minX, y: frame.maxY - cardFrame.maxY, width: cardFrame.width, height: cardFrame.height).contains(mouse)
        }
        if panel.ignoresMouseEvents == hit { panel.ignoresMouseEvents = !hit }
    }
}

final class BuddyPanel: NSPanel {
    init(contentRect: NSRect) {
        super.init(contentRect: contentRect, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        isFloatingPanel = true
        level = .floating
        collectionBehavior = [.canJoinAllSpaces, .stationary, .fullScreenAuxiliary, .ignoresCycle]
        backgroundColor = .clear
        isOpaque = false
        hasShadow = false
        hidesOnDeactivate = false
        isMovable = false
        acceptsMouseMovedEvents = true
        animationBehavior = .none
        isReleasedWhenClosed = false
        ignoresMouseEvents = true
    }

    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

final class BuddyHostingView<Content: View>: NSHostingView<Content> {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}

extension NSScreen {
    var buddyID: String {
        let number = (deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value ?? 0
        guard let uuid = CGDisplayCreateUUIDFromDisplayID(number)?.takeRetainedValue() else { return String(number) }
        return CFUUIDCreateString(nil, uuid) as String
    }
}
