import AppKit
import SwiftUI

/// Remy's floating character: the logo, animated for each state, which the
/// user can drag anywhere on any display. It sits on every Space and over
/// full-screen apps at the same spot, above the Dock and the menu bar, and
/// never takes focus. It is three panels that move together: the mark, which
/// always takes the mouse, its shadow, which never does, and the card, sized
/// to what it shows. No panel covers more than it draws, so a press on the
/// mark always grabs it and a click anywhere else lands on what's underneath.
/// Its position is remembered per display.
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

    public var onApprove: ((String) -> Void)? {
        get { model.onApprove }
        set { model.onApprove = newValue }
    }

    public var onDecline: ((String) -> Void)? {
        get { model.onDecline }
        set { model.onDecline = newValue }
    }

    public var onStop: ((String?) -> Void)? {
        get { model.onStop }
        set { model.onStop = newValue }
    }

    /// A press that moved the mark less than 4 points: a click, not a drag.
    public var onClick: (() -> Void)? {
        get { model.onOpenHome }
        set { model.onOpenHome = newValue }
    }

    private let model: BuddyModel
    private let defaults: UserDefaults
    private var panel: BuddyPanel?
    private var cardPanel: BuddyPanel?
    private var center = CGPoint.zero
    private var dragOffset: CGPoint?
    private var lastDrag: (x: CGFloat, time: TimeInterval)?
    private var dragVelocity = 0.0
    private var pressedAt: CGPoint?
    private var travelled: CGFloat = 0
    private var cardSize = CGSize.zero
    private var observers: [(NotificationCenter, NSObjectProtocol)] = []

    private static let shadowMargin: CGFloat = 24
    private static let cardGap: CGFloat = 10

    public init(size: CGFloat = 64, defaults: UserDefaults = .standard) {
        model = BuddyModel(size: size)
        self.defaults = defaults
    }

    /// The mark's panel is the mark with room for its lift, and all of it
    /// takes the mouse.
    private var markSide: CGFloat { (model.size * 1.125).rounded() }

    public func show() {
        model.reduceMotion = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        let panel = panel ?? makePanels()
        self.panel = panel
        restore()
        panel.orderFrontRegardless()
        guard observers.isEmpty else { return }
        observe(NotificationCenter.default, NSApplication.didChangeScreenParametersNotification) { $0.restore() }
        observe(NSWorkspace.shared.notificationCenter, NSWorkspace.accessibilityDisplayOptionsDidChangeNotification) {
            $0.model.reduceMotion = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        }
    }

    public func hide() {
        panel?.orderOut(nil)
        observers.forEach { $0.0.removeObserver($0.1) }
        observers = []
    }

    private func makePanels() -> BuddyPanel {
        let panel = BuddyPanel(size: CGSize(width: markSide, height: markSide), takesMouse: true)
        panel.contentView = host(MarkView(model: model) { [weak self] ended in self?.drag(ended: ended) })
        let margin = Self.shadowMargin
        let shadow = BuddyPanel(size: CGSize(width: markSide + 2 * margin, height: markSide + 2 * margin), takesMouse: false)
        shadow.setFrameOrigin(CGPoint(x: -margin, y: -margin))
        shadow.contentView = host(MarkShadow(model: model))
        let card = BuddyPanel(size: .zero, takesMouse: false)
        card.contentView = host(CardView(model: model) { [weak self] size in self?.resizeCard(size) })
        panel.addChildWindow(shadow, ordered: .below)
        panel.addChildWindow(card, ordered: .above)
        cardPanel = card
        return panel
    }

    private func host(_ view: some View) -> NSView {
        let host = BuddyHostingView(rootView: view)
        host.sizingOptions = []
        return host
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
        if let pressedAt { travelled = max(travelled, hypot(mouse.x - pressedAt.x, mouse.y - pressedAt.y)) }
        if ended {
            let clicked = travelled < 4
            dragOffset = nil
            lastDrag = nil
            dragVelocity = 0
            pressedAt = nil
            travelled = 0
            model.setLifted(false)
            settle()
            if clicked { onClick?() }
            return
        }
        if dragOffset == nil {
            pressedAt = mouse
            dragOffset = CGPoint(x: center.x - mouse.x, y: center.y - mouse.y)
            model.setLifted(true)
        }
        let now = ProcessInfo.processInfo.systemUptime
        if let lastDrag, now > lastDrag.time {
            dragVelocity = dragVelocity * 0.6 + Double(mouse.x - lastDrag.x) / (now - lastDrag.time) * 0.4
            model.dragged(velocityX: dragVelocity)
        }
        lastDrag = (mouse.x, now)
        guard let dragOffset else { return }
        center = CGPoint(x: mouse.x + dragOffset.x, y: mouse.y + dragOffset.y)
        panel?.setFrameOrigin(origin(for: center))
    }

    /// After a drag: keep the mark fully on the display it was dropped on,
    /// Dock and menu bar included, open the card toward the room, and
    /// remember the spot for that display.
    private func settle() {
        let screen = NSScreen.screens.first { $0.frame.contains(center) } ?? nearestScreen(to: center)
        let frame = screen.frame
        let bounds = frame.insetBy(dx: model.size / 2, dy: model.size / 2)
        let target = CGPoint(x: min(max(center.x, bounds.minX), bounds.maxX), y: min(max(center.y, bounds.minY), bounds.maxY))
        place(target, on: screen, animated: true)
        defaults.set([(target.x - frame.minX) / frame.width, (target.y - frame.minY) / frame.height], forKey: "RemyBuddy.position.\(screen.buddyID)")
        defaults.set(screen.buddyID, forKey: "RemyBuddy.display")
    }

    private func restore() {
        let lastID = defaults.string(forKey: "RemyBuddy.display")
        guard let screen = NSScreen.screens.first(where: { $0.buddyID == lastID }) ?? NSScreen.main ?? NSScreen.screens.first else { return }
        let frame = screen.frame
        let point: CGPoint
        if let saved = defaults.array(forKey: "RemyBuddy.position.\(screen.buddyID)") as? [Double], saved.count == 2 {
            point = CGPoint(x: frame.minX + saved[0] * frame.width, y: frame.minY + saved[1] * frame.height)
        } else {
            let visible = screen.visibleFrame
            let inset = model.size / 2 + 24
            point = CGPoint(x: visible.maxX - inset, y: visible.minY + inset)
        }
        place(point, on: screen, animated: false)
    }

    private func place(_ point: CGPoint, on screen: NSScreen, animated: Bool) {
        center = point
        model.setCardSide(leading: point.x > screen.frame.midX, hangsDown: point.y > screen.frame.midY)
        placeCard()
        guard let panel else { return }
        let frame = NSRect(origin: origin(for: point), size: panel.frame.size)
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
        CGPoint(x: (center.x - markSide / 2).rounded(), y: (center.y - markSide / 2).rounded())
    }

    private func nearestScreen(to point: CGPoint) -> NSScreen {
        NSScreen.screens.min { distance($0.frame, point) < distance($1.frame, point) } ?? NSScreen.screens[0]
    }

    private func distance(_ frame: CGRect, _ point: CGPoint) -> CGFloat {
        hypot(max(frame.minX - point.x, 0, point.x - frame.maxX), max(frame.minY - point.y, 0, point.y - frame.maxY))
    }

    // MARK: The card

    private func resizeCard(_ size: CGSize) {
        cardSize = CGSize(width: size.width.rounded(.up), height: size.height.rounded(.up))
        placeCard()
    }

    /// Puts the card's panel beside the mark where it is now, level with its
    /// bottom, or its top when the card hangs down. As a child of the mark's
    /// panel it then moves with the mark. With no card it lets every click
    /// through.
    private func placeCard() {
        guard let panel, let cardPanel else { return }
        let empty = cardSize.width < 1 || cardSize.height < 1
        if cardPanel.ignoresMouseEvents != empty { cardPanel.ignoresMouseEvents = empty }
        guard !empty else { return }
        let inset = (markSide - model.size) / 2
        let mark = panel.frame.insetBy(dx: inset, dy: inset)
        let x = model.cardOnLeading ? mark.minX - Self.cardGap - cardSize.width : mark.maxX + Self.cardGap
        let y = model.cardHangsDown ? mark.maxY - cardSize.height : mark.minY
        cardPanel.setFrame(NSRect(origin: CGPoint(x: x.rounded(), y: y.rounded()), size: cardSize), display: true)
    }
}

final class BuddyPanel: NSPanel {
    init(size: CGSize, takesMouse: Bool) {
        super.init(contentRect: NSRect(origin: .zero, size: size), styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        isFloatingPanel = true
        level = .statusBar
        collectionBehavior = [.canJoinAllSpaces, .stationary, .fullScreenAuxiliary, .ignoresCycle]
        backgroundColor = .clear
        isOpaque = false
        hasShadow = false
        hidesOnDeactivate = false
        isMovable = false
        acceptsMouseMovedEvents = takesMouse
        animationBehavior = .none
        isReleasedWhenClosed = false
        ignoresMouseEvents = !takesMouse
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
