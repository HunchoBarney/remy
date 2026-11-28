import RemyKit
import SwiftUI

/// Home on the phone: the question Remy holds a step on, what's running, the
/// drafts ready to send and what needs him, with the talk bar under them.
struct HomeView: View {
    @Environment(Remy.self) private var remy
    @State private var opened: FeedItem?
    @State private var settings = false
    @Namespace private var rows

    var body: some View {
        NavigationStack {
            List {
                if let confirm = remy.confirm {
                    Section { ConfirmCard(confirm: confirm) }
                }
                if !remy.working.isEmpty {
                    Section("Working on") {
                        ForEach(remy.working.sorted(by: { $0.key < $1.key }), id: \.key) { _, step in
                            Label { Text(step).lineLimit(2) } icon: { ProgressView() }
                        }
                    }
                }
                if !drafts.isEmpty {
                    Section("Drafts") { ForEach(drafts) { row($0) } }
                }
                Section("Needs you") {
                    if !remy.feedLoaded {
                        ForEach(0..<4, id: \.self) { _ in FeedRow(item: nil) }
                    } else if needs.isEmpty {
                        Text("Nothing needs you").foregroundStyle(.secondary)
                    } else {
                        ForEach(needs) { row($0) }
                    }
                }
            }
            .listStyle(.insetGrouped)
            .animation(.snappy, value: remy.feed)
            .animation(.snappy, value: remy.confirm)
            .navigationTitle(greeting)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Settings", systemImage: "gearshape") { settings = true }
                }
                if remy.connection != .online {
                    ToolbarItem(placement: .topBarLeading) {
                        Text(remy.connection == .connecting ? "Connecting" : "Offline")
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                    }
                }
            }
            .refreshable { remy.load() }
            .safeAreaInset(edge: .bottom) { TalkBar() }
            .sheet(item: $opened) { item in
                ItemSheet(id: item.id)
                    .navigationTransition(.zoom(sourceID: item.id, in: rows))
            }
            .sheet(isPresented: $settings) { SettingsView() }
            .alert(remy.notice ?? "", isPresented: Binding(get: { remy.notice != nil }, set: { if !$0 { remy.notice = nil } })) {
                Button("OK", role: .cancel) {}
            }
        }
    }

    private var drafts: [FeedItem] { remy.feed.filter { $0.draft != nil && $0.answerable } }
    private var needs: [FeedItem] { remy.feed.filter { !($0.draft != nil && $0.answerable) } }

    private func row(_ item: FeedItem) -> some View {
        Button { opened = item } label: { FeedRow(item: item) }
            .buttonStyle(.plain)
            .matchedTransitionSource(id: item.id, in: rows)
            .swipeActions(edge: .trailing) {
                Button("Done", systemImage: "checkmark") { remy.done(item) }.tint(.green)
                Button("Later", systemImage: "clock") { remy.snooze(item) }.tint(.orange)
            }
    }

    private var greeting: String {
        switch Calendar.current.component(.hour, from: .now) {
        case 5..<12: "Good morning"
        case 12..<17: "Good afternoon"
        default: "Good evening"
        }
    }
}

/// One item: who, what, and its one piece of evidence (the chip or the due time).
struct FeedRow: View {
    let item: FeedItem?

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            Avatar(person: item?.from, app: item?.app ?? "")
            VStack(alignment: .leading, spacing: 3) {
                HStack(alignment: .firstTextBaseline) {
                    Text(item.map { $0.from?.name ?? appName($0.app) } ?? "Someone waiting")
                        .font(.body.weight(.semibold))
                        .lineLimit(1)
                    Spacer(minLength: 8)
                    if let item {
                        Text(when(item))
                            .font(.subheadline)
                            .monospacedDigit()
                            .foregroundStyle(urgent(item) ? AnyShapeStyle(.coral) : AnyShapeStyle(.secondary))
                    }
                }
                Text(item?.title ?? "A message about something")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .lineLimit(2)
            }
        }
        .padding(.vertical, 2)
        .contentShape(.rect)
        .redacted(reason: item == nil ? .placeholder : [])
        .accessibilityElement(children: .combine)
    }

    private func when(_ item: FeedItem) -> String {
        if let chip = item.chip { return chip }
        if let due = item.dueAt { return due.brainDate.formatted(.relative(presentation: .named, unitsStyle: .abbreviated)) }
        return item.at.brainDate.formatted(.relative(presentation: .named, unitsStyle: .abbreviated))
    }

    private func urgent(_ item: FeedItem) -> Bool {
        item.kind == .waiting || (item.dueAt.map { $0.brainDate.timeIntervalSinceNow < 86_400 } ?? false)
    }
}

struct Avatar: View {
    let person: Person?
    let app: String

    var body: some View {
        ZStack {
            Circle().fill(.fill.secondary)
            if let avatar = person?.avatar, let url = URL(string: avatar) {
                AsyncImage(url: url) { $0.resizable().scaledToFill() } placeholder: { initials }
                    .clipShape(.circle)
            } else {
                initials
            }
        }
        .frame(width: 36, height: 36)
        .accessibilityHidden(true)
    }

    private var initials: some View {
        Text(String((person?.name ?? appName(app)).prefix(1)).uppercased())
            .font(.subheadline.weight(.semibold))
            .foregroundStyle(.secondary)
    }
}

func appName(_ slug: String) -> String {
    let names = ["gmail": "Gmail", "slack": "Slack", "googlecalendar": "Google Calendar", "outlook": "Outlook", "github": "GitHub",
                 "linear": "Linear", "notion": "Notion", "imessage": "Messages", "whatsapp": "WhatsApp"]
    return names[slug] ?? slug.capitalized
}
