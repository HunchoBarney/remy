import SwiftUI

/// What first run offers to keep an eye on (KAR-503): only what Remy for Mac
/// 0.1.8 can back with a suggestion rule or kind, each tile the rule ids it
/// mutes when unchecked. Leave-by isn't a setting: it follows location.
/// People waiting on you and Promises aren't offered: mail replies come
/// through gmail.next and promises are feed items, so no setting hides them.
enum WatchTopic: String, CaseIterable, Identifiable {
    case trips, bills, deliveries, appointments, brief

    var id: Self { self }

    var title: String {
        switch self {
        case .trips: "Trips & tickets"
        case .bills: "Bills & renewals"
        case .deliveries: "Deliveries"
        case .appointments: "Appointments & invites"
        case .brief: "Morning brief"
        }
    }

    var detail: String {
        switch self {
        case .trips: "Flights, hotels and events"
        case .bills: "Reminders only, never pays"
        case .deliveries: "Where your packages are"
        case .appointments: "Bookings and invites"
        case .brief: "Your day, each morning"
        }
    }

    var symbol: String {
        switch self {
        case .trips: "airplane"
        case .bills: "creditcard"
        case .deliveries: "shippingbox"
        case .appointments: "calendar"
        case .brief: "sun.horizon"
        }
    }

    /// The brain's suggestion rules this tile covers (suggest.ts RULES, mail-actions.ts MAIL_RULES).
    var rules: [String] {
        switch self {
        case .trips: ["gmail.travel", "gmail.event"]
        case .bills: ["gmail.bill", "gmail.renewal"]
        case .deliveries: ["gmail.delivery"]
        case .appointments: ["gmail.appointment", "calendar.rsvp", "calendar.connect"]
        case .brief: []
        }
    }

    /// The scan's `foundBy` types that show this tile has a real example.
    var found: [String] {
        switch self {
        case .trips: ["travel", "event"]
        case .bills: ["bill", "renewal"]
        case .deliveries: ["delivery"]
        case .appointments: ["appointment", "invite"]
        case .brief: []
        }
    }

    static func found(in counts: [String: Int]) -> Set<WatchTopic> {
        Set(allCases.filter { topic in topic.found.contains { (counts[$0] ?? 0) > 0 } })
    }
}

/// The picks, all on by default. Only what the person changed is written,
/// over the same suggestions.settings message as Home's Settings: an
/// unchecked tile mutes its rules (the brief turns its kind off), and one
/// checked again unmutes them.
@MainActor
@Observable
final class WatchPicks {
    static let prefix = "onboarding-watch"

    private(set) var off: Set<WatchTopic> = []
    @ObservationIgnored private(set) var touched: Set<WatchTopic> = []
    private enum Write: Equatable { case saved, editing, sending(String), retry }
    @ObservationIgnored private var write = Write.saved
    var unsaved: Bool { write != .saved }
    @ObservationIgnored var send: (_ message: [String: Any], _ failed: @escaping () -> Void) -> Void = { _, failed in failed() }
    @ObservationIgnored private var count = 0

    func reset() {
        write = .saved
        off.removeAll()
        touched.removeAll()
    }

    func isOn(_ topic: WatchTopic) -> Bool { !off.contains(topic) }

    func set(_ topic: WatchTopic, on: Bool) {
        if on { off.remove(topic) } else { off.insert(topic) }
        touched.insert(topic)
        write = .editing
    }

    /// The settings change for the picks, or nil when nothing changed.
    static func message(id: String, off: Set<WatchTopic>, touched: Set<WatchTopic>) -> [String: Any]? {
        guard !touched.isEmpty else { return nil }
        var message: [String: Any] = ["type": "suggestions.settings", "id": id]
        let changed = WatchTopic.allCases.filter(touched.contains)
        let mute = changed.filter(off.contains).flatMap(\.rules)
        let unmute = changed.filter { !off.contains($0) }.flatMap(\.rules)
        if !mute.isEmpty { message["mute"] = mute }
        if !unmute.isEmpty { message["unmute"] = unmute }
        if touched.contains(.brief) { message["kinds"] = ["brief": !off.contains(.brief)] }
        return message
    }

    /// Writes what changed; a send that can't go out waits for the next connection.
    func save() {
        count += 1
        let id = "\(Self.prefix)-\(count)"
        guard unsaved, let message = Self.message(id: id, off: off, touched: touched) else { return }
        write = .sending(id)
        send(message) { [weak self] in self?.failed(id) }
    }

    /// Retry submitted picks on a new connection. Drafts still wait for the person to leave the picker.
    func connected() {
        switch write {
        case .sending, .retry: save()
        case .saved, .editing: break
        }
    }

    /// The brain's answer. Returns true when it answers the picks alone; the settings themselves go on to Home.
    @discardableResult
    func fromBrain(_ message: [String: Any]) -> Bool {
        guard let id = message["id"] as? String, id.hasPrefix(Self.prefix) else { return false }
        switch message["type"] as? String {
        case "suggestions.settings" where write == .sending(id):
            write = .saved
            return false
        case "error":
            failed(id)
            return true
        default:
            return false
        }
    }

    private func failed(_ id: String) {
        if write == .sending(id) { write = .retry }
    }
}

/// The picker: a tile per topic that turns on and off at once, a Leave-by
/// tile that follows location, and the never-without-asking line under them.
struct WatchStage: View {
    static let width: CGFloat = 456

    let picks: WatchPicks
    let found: Set<WatchTopic>
    let locationShared: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            LazyVGrid(columns: [GridItem(.flexible(), spacing: 8), GridItem(.flexible(), spacing: 8)], spacing: 8) {
                ForEach(WatchTopic.allCases) { topic in
                    Toggle(isOn: Binding(get: { picks.isOn(topic) }, set: { picks.set(topic, on: $0) })) {
                        WatchTileLabel(title: topic.title, detail: found.contains(topic) ? "Found in your mail" : topic.detail,
                                       symbol: topic.symbol, highlight: found.contains(topic))
                    }
                    .toggleStyle(WatchTileStyle())
                }
                leaveBy
            }
            Label("Remy never sends, pays, deletes or changes your calendar without asking.", systemImage: "hand.raised")
                .font(.system(size: 12))
                .foregroundStyle(.secondary)
                .padding(.leading, 4)
        }
        .frame(width: Self.width)
    }

    private var leaveBy: some View {
        HStack(spacing: 10) {
            WatchTileLabel(title: "Leave-by", detail: locationShared ? "When to head out" : "Needs your location",
                           symbol: "car", highlight: false)
            Image(systemName: locationShared ? "checkmark.circle.fill" : "location.slash")
                .font(.system(size: 15))
                .foregroundStyle(locationShared ? AnyShapeStyle(Color.accentColor) : AnyShapeStyle(.tertiary))
        }
        .modifier(WatchTile(on: locationShared))
        .opacity(locationShared ? 1 : 0.7)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(locationShared ? "Leave-by, on with your location" : "Leave-by, off. Needs your location")
    }
}

private struct WatchTileLabel: View {
    let title: String
    let detail: String
    let symbol: String
    let highlight: Bool

    var body: some View {
        HStack(spacing: 10) {
            Image(systemName: symbol)
                .font(.system(size: 14))
                .foregroundStyle(.secondary)
                .frame(width: 20)
            VStack(alignment: .leading, spacing: 1) {
                Text(title).font(.system(size: 12, weight: .semibold)).lineLimit(1).minimumScaleFactor(0.85)
                Text(detail).font(.system(size: 10.5)).lineLimit(1).minimumScaleFactor(0.85)
                    .foregroundStyle(highlight ? AnyShapeStyle(AgentColor.blue) : AnyShapeStyle(.secondary))
            }
            Spacer(minLength: 0)
        }
    }
}

/// A tile that is the whole toggle: press anywhere, and the check answers at once.
private struct WatchTileStyle: ToggleStyle {
    func makeBody(configuration: Configuration) -> some View {
        Button { configuration.isOn.toggle() } label: {
            HStack(spacing: 10) {
                configuration.label
                Image(systemName: configuration.isOn ? "checkmark.circle.fill" : "circle")
                    .font(.system(size: 15))
                    .foregroundStyle(configuration.isOn ? AnyShapeStyle(Color.accentColor) : AnyShapeStyle(.tertiary))
            }
            .modifier(WatchTile(on: configuration.isOn))
            .contentShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isToggle)
        .accessibilityValue(configuration.isOn ? "On" : "Off")
    }
}

private struct WatchTile: ViewModifier {
    let on: Bool

    func body(content: Content) -> some View {
        content
            .padding(.horizontal, 10)
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .background(Color(nsColor: .windowBackgroundColor), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous)
                .strokeBorder(on ? Color.accentColor.opacity(0.45) : Color.primary.opacity(0.1)))
            .shadow(color: .black.opacity(0.06), radius: 6, y: 2)
    }
}
