import RemyKit
import SwiftUI

/// What needs him, as the Mac Home shows it: the step Remy holds for his
/// yes, the replies Remy drafted, then one line for everything else. "For
/// you" and "Waiting on" split what he owes from what others owe him.
struct NeedsYou: View {
    @Environment(Remy.self) private var remy
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Binding var opened: String?
    let cards: Namespace.ID
    @State private var waitingOn = false

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text("Needs you").sectionTitle()
                Spacer()
                if !forYou.isEmpty || !owed.isEmpty || remy.confirm != nil { split }
            }
            if let confirm = remy.confirm, !waitingOn {
                ConfirmCard(confirm: confirm)
                    .transition(.opacity.combined(with: .scale(scale: 0.98, anchor: .top)))
            }
            if !remy.feedLoaded {
                ForEach(0..<3, id: \.self) { _ in FeedLine(item: nil) }
            } else if items.isEmpty, remy.confirm == nil || waitingOn {
                Text(waitingOn ? "Nobody owes you a reply" : "Nothing needs you")
                    .font(.subheadline)
                    .foregroundStyle(.faint)
                    .padding(.vertical, 4)
            }
            ForEach(items.filter { $0.draft != nil && $0.answerable }) { item in
                DraftCard(item: item, open: { open(item) })
                    .matchedGeometryEffect(id: opened == item.id ? item.id + "#row" : item.id, in: cards)
                    .opacity(opened == item.id ? 0 : 1)
            }
            VStack(spacing: 0) {
                ForEach(items.filter { !($0.draft != nil && $0.answerable) }) { item in
                    Button { open(item) } label: { FeedLine(item: item) }
                        .buttonStyle(.plain)
                        .matchedGeometryEffect(id: opened == item.id ? item.id + "#row" : item.id, in: cards)
                        .opacity(opened == item.id ? 0 : 1)
                        .contextMenu {
                            Button("Done", systemImage: "checkmark") { remy.done(item) }
                            Button("Later", systemImage: "clock") { remy.snooze(item) }
                        }
                }
            }
        }
        .animation(.snappy(duration: 0.25), value: remy.feed)
        .animation(.snappy(duration: 0.25), value: remy.confirm)
    }

    private var forYou: [FeedItem] { remy.feed.filter { $0.kind != .waiting && $0.kind != .promised } }
    private var owed: [FeedItem] { remy.feed.filter { $0.kind == .waiting || $0.kind == .promised } }
    private var items: [FeedItem] { waitingOn ? owed : forYou }

    private func open(_ item: FeedItem) {
        withAnimation(reduceMotion ? .easeOut(duration: 0.2) : .spring(duration: 0.4, bounce: 0.12)) { opened = item.id }
    }

    /// Home's two-way split, with each side's count.
    private var split: some View {
        HStack(spacing: 0) {
            segment("For you", count: forYou.count + (remy.confirm == nil ? 0 : 1), on: !waitingOn) { waitingOn = false }
            segment("Waiting on", count: owed.count, on: waitingOn) { waitingOn = true }
        }
        .padding(2)
        .background(.well, in: .capsule)
    }

    private func segment(_ title: String, count: Int, on: Bool, pick: @escaping () -> Void) -> some View {
        Button {
            withAnimation(.snappy(duration: 0.2)) { pick() }
        } label: {
            HStack(spacing: 4) {
                Text(title).foregroundStyle(on ? .ink : .muted)
                Text("\(count)").foregroundStyle(.faint).monospacedDigit()
            }
            .font(.footnote.weight(.medium))
            .padding(.horizontal, 10)
            .frame(height: 26)
            .background(on ? Color.card : .clear, in: .capsule)
            .shadow(color: .black.opacity(on ? 0.06 : 0), radius: 2, y: 1)
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(on ? .isSelected : [])
    }
}

/// A reply Remy drafted: who and what, the draft itself in the grey well,
/// and Not now, Edit and Send. Send is his yes for that send.
struct DraftCard: View {
    @Environment(Remy.self) private var remy
    let item: FeedItem
    let open: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Avatar(person: item.from, app: item.app, size: 26)
                Text(item.from?.name ?? appName(item.app))
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(.ink)
                    .lineLimit(1)
                Spacer(minLength: 6)
                if let chip = item.chip {
                    Text(chip).font(.footnote).monospacedDigit().foregroundStyle(.muted).lineLimit(1)
                }
            }
            Text(item.title)
                .font(.body.weight(.medium))
                .foregroundStyle(.ink)
                .lineLimit(2)
            if let draft = item.draft {
                Text(draft)
                    .font(.subheadline)
                    .foregroundStyle(.ink)
                    .padding(12)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(.well, in: .rect(cornerRadius: 10))
            }
            HStack(spacing: 6) {
                Spacer()
                Button("Not now") { remy.snooze(item) }
                    .buttonStyle(QuietButtonStyle())
                    .foregroundStyle(.muted)
                Button("Edit", action: open)
                    .buttonStyle(PillButtonStyle())
                Button {
                    remy.send(item, text: item.draft ?? "")
                } label: {
                    if remy.sending.contains(item.id) { ProgressView().controlSize(.small) } else { Text("Send") }
                }
                .buttonStyle(RaisedButtonStyle())
                .disabled(remy.sending.contains(item.id))
            }
        }
        .padding(14)
        .homeCard()
        .contentShape(.rect)
        .onTapGesture(perform: open)
    }
}

/// Everything else on one line: who, what, and its one piece of evidence.
struct FeedLine: View {
    let item: FeedItem?

    var body: some View {
        HStack(spacing: 10) {
            Avatar(person: item?.from, app: item?.app ?? "", size: 26)
            Text(item.map { $0.from?.name ?? appName($0.app) } ?? "Someone waiting")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(.ink)
                .lineLimit(1)
                .layoutPriority(1)
            Text(item?.title ?? "A message about something")
                .font(.subheadline)
                .foregroundStyle(.muted)
                .lineLimit(1)
            Spacer(minLength: 6)
            if let item {
                Text(evidence(item))
                    .font(.footnote)
                    .monospacedDigit()
                    .foregroundStyle(urgent(item) ? Color.coral : .faint)
                    .lineLimit(1)
            }
        }
        .padding(.vertical, 9)
        .contentShape(.rect)
        .redacted(reason: item == nil ? .placeholder : [])
        .accessibilityElement(children: .combine)
    }

    private func evidence(_ item: FeedItem) -> String {
        if let chip = item.chip { return chip }
        if let due = item.dueAt { return due.brainDate.formatted(.relative(presentation: .named, unitsStyle: .abbreviated)) }
        return item.at.brainDate.formatted(.relative(presentation: .named, unitsStyle: .abbreviated))
    }

    private func urgent(_ item: FeedItem) -> Bool {
        item.dueAt.map { $0.brainDate.timeIntervalSinceNow < 86_400 } ?? false
    }
}

/// A person's photo, or their initial on the well.
struct Avatar: View {
    let person: Person?
    let app: String
    var size: CGFloat = 36

    var body: some View {
        ZStack {
            Circle().fill(.well)
            if let avatar = person?.avatar, let url = URL(string: avatar) {
                AsyncImage(url: url) { $0.resizable().scaledToFill() } placeholder: { initial }
                    .clipShape(.circle)
            } else {
                initial
            }
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }

    private var initial: some View {
        Text(String((person?.name ?? appName(app)).prefix(1)).uppercased())
            .font(.system(size: size * 0.42, weight: .semibold))
            .foregroundStyle(.muted)
    }
}

func appName(_ slug: String) -> String {
    let names = ["gmail": "Gmail", "slack": "Slack", "googlecalendar": "Google Calendar", "outlook": "Outlook", "github": "GitHub",
                 "linear": "Linear", "notion": "Notion", "imessage": "Messages", "whatsapp": "WhatsApp"]
    return names[slug] ?? slug.capitalized
}
