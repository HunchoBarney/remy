import AppKit
import EventKit

/// The next event in the menu bar, the way Notion Calendar and MeetingBar do
/// it: its title and how soon it starts, with Join on Return in its menu. It
/// reads EventKit only when Remy already has full Calendar access, so it never
/// prompts, and it hides when nothing starts within the hour.
@MainActor
final class NextEventItem: NSObject {
    static let hiddenKey = "nextEvent.hidden"
    var openHome: (() -> Void)?
    var paused = false {
        didSet { if paused != oldValue { refresh() } }
    }

    /// Off keeps it hidden: Home's Settings → Next event in the menu bar, for sharing a screen.
    var on: Bool {
        get { !defaults.bool(forKey: Self.hiddenKey) }
        set {
            defaults.set(!newValue, forKey: Self.hiddenKey)
            refresh()
        }
    }

    private let defaults: UserDefaults

    private let store = EKEventStore()
    private var item: NSStatusItem?
    private var timer: Timer?
    private var observer: NSObjectProtocol?
    private var link: URL?
    private let time: DateFormatter = {
        let formatter = DateFormatter()
        formatter.dateStyle = .none
        formatter.timeStyle = .short
        return formatter
    }()

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        super.init()
    }

    func start() {
        observer = NotificationCenter.default.addObserver(forName: .EKEventStoreChanged, object: store, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.refresh() }
        }
        timer = Timer.scheduledTimer(withTimeInterval: 30, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.refresh() }
        }
        refresh()
    }

    private func refresh() {
        let now = Date()
        guard !paused, on, EKEventStore.authorizationStatus(for: .event) == .fullAccess else { return hide() }
        let midnight = Calendar.current.startOfDay(for: now).addingTimeInterval(86_400)
        let today = store.events(matching: store.predicateForEvents(withStart: now, end: midnight, calendars: nil))
            .filter { !$0.isAllDay && $0.endDate > now }
            .sorted { $0.startDate < $1.startDate }
        guard let next = today.first(where: { $0.startDate >= now.addingTimeInterval(-600) }) ?? today.first,
              next.startDate.timeIntervalSince(now) < 3600 else { return hide() }
        let minutes = Int((next.startDate.timeIntervalSince(now) / 60).rounded(.up))
        let soon = minutes <= 0 ? "now" : "in \(minutes) min"
        let title = next.title ?? "Untitled"
        link = HomeEventKit.meetingLink(in: [next.url?.absoluteString, next.location, next.notes]).flatMap(URL.init(string:))

        let item = item ?? NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        self.item = item
        item.isVisible = true
        item.button?.image = NSImage(systemSymbolName: "calendar", accessibilityDescription: nil)
        item.button?.imagePosition = .imageLeading
        item.button?.title = " \(title.count > 24 ? title.prefix(23) + "…" : title) · \(soon)"
        item.button?.setAccessibilityLabel("\(title), \(soon)")

        let menu = NSMenu()
        let when = NSMenuItem(title: "\(soon.prefix(1).uppercased() + soon.dropFirst()) · \(time.string(from: next.startDate)) – \(time.string(from: next.endDate))", action: nil, keyEquivalent: "")
        when.isEnabled = false
        menu.addItem(when)
        let name = NSMenuItem(title: title, action: #selector(open), keyEquivalent: "")
        name.attributedTitle = NSAttributedString(string: title, attributes: [.font: NSFont.boldSystemFont(ofSize: NSFont.systemFontSize)])
        name.target = self
        menu.addItem(name)
        if link != nil {
            let join = NSMenuItem(title: "Join", action: #selector(self.join), keyEquivalent: "\r")
            join.keyEquivalentModifierMask = []
            join.image = NSImage(systemSymbolName: "video", accessibilityDescription: nil)
            join.target = self
            menu.addItem(join)
        }
        let later = today.filter { $0 !== next }.prefix(5)
        if !later.isEmpty {
            menu.addItem(.separator())
            for event in later {
                let row = NSMenuItem(title: "\(time.string(from: event.startDate))   \(event.title ?? "Untitled")", action: #selector(open), keyEquivalent: "")
                row.target = self
                menu.addItem(row)
            }
        }
        menu.addItem(.separator())
        let home = NSMenuItem(title: "Open Remy", action: #selector(open), keyEquivalent: "")
        home.target = self
        menu.addItem(home)
        item.menu = menu
    }

    private func hide() {
        item?.isVisible = false
        link = nil
    }

    @objc private func join() {
        guard let link else { return }
        NSWorkspace.shared.open(link)
    }

    @objc private func open() { openHome?() }
}
