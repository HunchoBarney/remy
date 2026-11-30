import AppKit
import ApplicationServices
import OSLog

enum HandsFreeTouchKind: String, Codable {
    case keyboard, click, pointer, scroll, gesture
}

enum HandsFreeTouchOrigin: Equatable {
    case physical, synthetic, unknown

    private static let remyTag: Int64 = 0x5245_4D59_544F_5543

    init(pid: Int64?, tag: Int64?) {
        if tag == Self.remyTag { self = .synthetic }
        else if let pid { self = pid == 0 ? .physical : .synthetic }
        else { self = .unknown }
    }

    static func stamp(_ event: CGEvent) {
        event.setIntegerValueField(.eventSourceUserData, value: remyTag)
    }
}

struct HandsFreeTouch: Codable, Sendable {
    let kind: HandsFreeTouchKind
    let at: Date
    let app: String?
    let request: String?
    let action: String?
}

struct HandsFreeTouchWindow {
    var live = false
    var wakeUntil: TimeInterval = 0
    private var lastBurst: [HandsFreeTouchKind: TimeInterval] = [:]
    private(set) var request: String?
    private(set) var action: String?

    func observes(_ now: TimeInterval) -> Bool { live || now < wakeUntil }

    mutating func startRequest(_ id: String) {
        guard request != id else { return }
        request = id
        action = nil
    }

    mutating func completeAction(_ name: String, for id: String?) {
        guard let id, request == id, !name.isEmpty, name.utf8.count <= 64,
              name.utf8.allSatisfy({ (97...122).contains($0) || (48...57).contains($0) || $0 == 95 }) else { return }
        action = name
    }

    static func completedTool(_ tool: String, computerKind: String?, systemKind: String? = nil, result: NodeResult) -> String? {
        guard result.ok, !result.unsure, result.consent == nil else { return nil }
        switch tool {
        case "computer":
            guard let computerKind, ["click", "double_click", "type", "keypress", "scroll", "drag"].contains(computerKind) else { return nil }
            return "computer_\(computerKind)"
        case "system":
            guard let kind = systemKind?.lowercased(), ["volume", "volume_up", "volume_down", "mute", "unmute",
                  "brightness", "brightness_up", "brightness_down", "wifi", "lock", "sleep_display"].contains(kind) else { return nil }
            return "system_\(kind)"
        case "scroll_until": return result.didScroll ? tool : nil
        case "click", "right_click", "double_click", "type_text", "type_focused", "set_value", "press_key", "hotkey",
             "scroll", "scroll_page", "invoke_menu", "set_window_frame", "clipboard_write",
             "launch_app", "open_app", "open_url", "new_note", "new_event", "set_timer", "spotify_play", "media",
             "dark_mode", "switch_desktop", "mission_control", "window":
            return tool
        default: return nil
        }
    }

    mutating func counts(_ kind: HandsFreeTouchKind, at time: TimeInterval, burst: Bool) -> Bool {
        guard observes(time) else { return false }
        guard burst else { return true }
        let previous = lastBurst.updateValue(time, forKey: kind)
        return previous.map { time - $0 >= 0.35 } ?? true
    }

    mutating func resetBursts() { lastBurst.removeAll() }
}

@MainActor
final class HandsFreeTouchMonitor {
    private static let log = Logger(subsystem: "com.karanvirkang.remy", category: "hands-free-touch")
    private static let mask: NSEvent.EventTypeMask = [
        .keyDown, .flagsChanged, .leftMouseDown, .rightMouseDown, .otherMouseDown, .mouseMoved, .scrollWheel,
        .magnify, .rotate, .swipe, .smartMagnify,
    ]

    private let store = HandsFreeTouchStore()
    private let wakeSeconds: TimeInterval
    private var window = HandsFreeTouchWindow()
    private var global: Any?
    private var local: Any?
    private var ticker: Task<Void, Never>?
    private var checkpoint: TimeInterval?
    private var monitorBegan: TimeInterval = 0
    private var unavailableReported = false
    private var modifiers: NSEvent.ModifierFlags = []

    init(wakeSeconds: TimeInterval = 180) { self.wakeSeconds = wakeSeconds }

    func pruneOldFiles() { store.pruneOldFiles() }

    func confirmedWake() {
        let now = ProcessInfo.processInfo.systemUptime
        refresh(at: now)
        window.wakeUntil = now + wakeSeconds
        refresh(at: now)
    }

    func live(_ active: Bool) {
        let now = ProcessInfo.processInfo.systemUptime
        if window.live && !active { save(through: now) }
        window.live = active
        refresh(at: now)
    }

    func request(_ id: String) { window.startRequest(id) }
    func action(_ name: String, for id: String?) { window.completeAction(name, for: id) }

    func stop() {
        save(through: coverageEnd(at: ProcessInfo.processInfo.systemUptime))
        remove()
        window = HandsFreeTouchWindow()
        unavailableReported = false
    }

    func terminate() {
        stop()
        store.drain()
    }

    private func coverageEnd(at now: TimeInterval) -> TimeInterval {
        window.live ? now : min(now, window.wakeUntil)
    }

    private func refresh(at now: TimeInterval) {
        guard !RequestLog.underTest, window.observes(now), AXIsProcessTrusted() else {
            save(through: coverageEnd(at: now))
            remove()
            return
        }
        guard global == nil else {
            if let checkpoint, now - checkpoint >= 15 { save(through: now) }
            return
        }
        guard let monitor = NSEvent.addGlobalMonitorForEvents(matching: Self.mask, handler: { [weak self] event in
            MainActor.assumeIsolated { self?.receive(event) }
        }) else {
            if !unavailableReported {
                Self.log.notice("Hands-free touch monitor unavailable under existing Accessibility trust")
                unavailableReported = true
            }
            return
        }
        global = monitor
        local = NSEvent.addLocalMonitorForEvents(matching: Self.mask) { [weak self] event in
            MainActor.assumeIsolated { self?.receive(event) }
            return event
        }
        guard local != nil else {
            remove()
            return
        }
        checkpoint = now
        monitorBegan = now
        modifiers = NSEvent.modifierFlags.intersection(.deviceIndependentFlagsMask)
        ticker = Task { [weak self] in
            while !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(1)) } catch { return }
                guard let self else { return }
                self.refresh(at: ProcessInfo.processInfo.systemUptime)
            }
        }
    }

    private func remove() {
        if let global { NSEvent.removeMonitor(global) }
        if let local { NSEvent.removeMonitor(local) }
        global = nil
        local = nil
        ticker?.cancel()
        ticker = nil
        checkpoint = nil
        modifiers = []
        window.resetBursts()
    }

    private func save(through end: TimeInterval) {
        guard let checkpoint, end >= checkpoint else { return }
        let wallEnd = Date().addingTimeInterval(end - ProcessInfo.processInfo.systemUptime)
        store.checkpoint(ending: wallEnd, seconds: end - checkpoint)
        self.checkpoint = end
    }

    private func receive(_ event: NSEvent) {
        let now = ProcessInfo.processInfo.systemUptime
        let time = event.timestamp
        guard global != nil, window.observes(now), time >= monitorBegan else { return }
        let source = event.cgEvent
        let origin = HandsFreeTouchOrigin(pid: source?.getIntegerValueField(.eventSourceUnixProcessID),
                                          tag: source?.getIntegerValueField(.eventSourceUserData))
        guard origin != .synthetic else { return }
        guard AXIsProcessTrusted() else {
            refresh(at: now)
            return
        }
        let kind: HandsFreeTouchKind
        let burst: Bool
        switch event.type {
        case .keyDown:
            guard !event.isARepeat else { return }
            kind = .keyboard; burst = false
        case .flagsChanged:
            let next = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
            let pressed = !next.subtracting(modifiers).isEmpty
                || next.symmetricDifference(modifiers).contains(.capsLock)
            if origin == .physical { modifiers = next }
            guard pressed else { return }
            kind = .keyboard; burst = false
        case .leftMouseDown, .rightMouseDown, .otherMouseDown:
            kind = .click; burst = false
        case .mouseMoved:
            kind = .pointer; burst = true
        case .scrollWheel:
            guard event.momentumPhase.isEmpty else { return }
            let phase = event.phase
            guard phase.isEmpty || phase.contains(.began) else { return }
            kind = .scroll; burst = phase.isEmpty
        case .swipe, .smartMagnify:
            kind = .gesture; burst = false
        case .magnify, .rotate:
            let phase = event.phase
            guard phase.isEmpty || phase.contains(.began) else { return }
            kind = .gesture; burst = phase.isEmpty
        default: return
        }
        let at = Date().addingTimeInterval(time - now)
        switch origin {
        case .synthetic: return
        case .unknown: store.unknown(at: at)
        case .physical:
            guard window.counts(kind, at: time, burst: burst) else { return }
            store.record(HandsFreeTouch(kind: kind, at: at, app: NSWorkspace.shared.frontmostApplication?.bundleIdentifier,
                                       request: window.request, action: window.action))
        }
    }
}
