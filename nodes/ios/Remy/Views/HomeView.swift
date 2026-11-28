import RemyKit
import SwiftUI

/// Home: the Mac Home's information in about one screen. The day and the
/// weather, the step Remy holds for a yes, the next event, what Remy is
/// working on, the top of what needs him, and what's left of today. Every
/// pile shows its top and a count; its page has the rest.
struct HomeView: View {
    @Environment(Remy.self) private var remy
    @Environment(Chrome.self) private var chrome
    @Environment(\.openURL) private var openURL
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var unfolded: String?
    @State private var waitingOn = false

    var body: some View {
        PageScroll(page: .home, band: true) {
            VStack(alignment: .leading, spacing: 0) {
                header
                if let confirm = remy.confirm {
                    ConfirmCard(confirm: confirm)
                        .padding(.top, 14)
                        .transition(.opacity.combined(with: .scale(scale: 0.98, anchor: .top)))
                }
                if let next = remy.nextEvent { nextRow(next).padding(.top, 14) }
                if !remy.working.isEmpty { workingOn.padding(.top, 22) }
                needsYou.padding(.top, 22)
                laterToday.padding(.top, 22)
            }
            .animation(.snappy(duration: 0.25), value: remy.confirm)
        }
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(kicker)
                .font(.runde(15, .medium, relativeTo: .subheadline))
                .foregroundStyle(.muted)
                .monospacedDigit()
            PageTitle(text: "Today")
        }
        .padding(.top, 4)
        .accessibilityElement(children: .combine)
    }

    private var kicker: String {
        var parts = [Date.now.formatted(.dateTime.weekday(.wide).month(.wide).day())]
        if let weather = remy.weather {
            parts.append("\(Int(weather.now.temp.rounded()))°")
            parts.append(weather.now.text)
        }
        return parts.joined(separator: " · ")
    }

    // MARK: next

    private func nextRow(_ event: CalEvent) -> some View {
        let join = event.joinURL
        return AdaptiveRow {
            HStack(spacing: 14) {
                AppMark(app: "googlecalendar")
                VStack(alignment: .leading, spacing: 2) {
                    Text(event.title).font(.runde(17, .medium)).foregroundStyle(.ink).lineLimit(2)
                    Text(event.subtitle).font(.runde(14, relativeTo: .subheadline)).foregroundStyle(.muted).monospacedDigit().lineLimit(2)
                }
                .accessibilityElement(children: .combine)
            }
            if let join {
                Spacer(minLength: 8)
                Button("Join") { openURL(join) }
                    .buttonStyle(ActionStyle(raised: remy.confirm == nil))
                    .accessibilityLabel("Join \(event.title)")
            }
        }
        .padding(.vertical, 10)
    }

    // MARK: working on

    private var workingOn: some View {
        let works = remy.sortedWork
        return VStack(alignment: .leading, spacing: 0) {
            SectionHead(title: "Working on", count: works.count)
            ForEach(Array(works.prefix(3).enumerated()), id: \.element.id) { index, run in
                if index > 0 { Hairline() }
                WorkLine(id: run.id, work: run.work, unfolded: $unfolded)
            }
            if works.count > 3 {
                Hairline()
                MoreButton(title: "\(works.count - 3) more") { chrome.go(.activity) }
            }
        }
    }

    // MARK: needs you

    private var needsYou: some View {
        let forYou = remy.forYou, owed = remy.owed
        let items = (waitingOn || forYou.isEmpty) && !owed.isEmpty ? owed : forYou
        return VStack(alignment: .leading, spacing: 0) {
            if !remy.feedLoaded {
                ForEach(0..<2, id: \.self) { _ in FeedRow(item: nil, unfolded: $unfolded) }
            } else if forYou.isEmpty, owed.isEmpty {
                SectionHead(title: "Needs you")
                Text("Nothing needs you").font(.runde(16, relativeTo: .callout)).foregroundStyle(.faint).padding(.vertical, 8)
            } else {
                PileTabs(forYou: forYou.count, owed: owed.count, waitingOn: $waitingOn)
                ForEach(Array(items.prefix(2).enumerated()), id: \.element.id) { index, item in
                    if index > 0 { Hairline() }
                    FeedRow(item: item, unfolded: $unfolded)
                }
                Hairline()
                MoreButton(title: items.count > 2 ? "\(capped(items.count - 2)) more" : "Open Inbox") { chrome.go(.inbox) }
            }
        }
        .animation(.snappy(duration: 0.2), value: waitingOn)
    }

    // MARK: later today

    private var laterToday: some View {
        let overdue = remy.overdueTasks
        let later = remy.laterToday
        return VStack(alignment: .leading, spacing: 0) {
            SectionHead(title: "Later today")
            if let first = overdue.first {
                TaskLine(task: first, trailing: overdue.count > 1 ? "\(overdue.count) overdue" : "Overdue", late: true)
            }
            if later.isEmpty, overdue.isEmpty {
                Text("Nothing else today").font(.runde(16, relativeTo: .callout)).foregroundStyle(.faint).padding(.vertical, 8)
            } else {
                NowLine()
                ForEach(Array(later.prefix(3).enumerated()), id: \.element.id) { index, entry in
                    if index > 0 { Hairline(inset: typeSize.isAccessibilitySize ? 0 : 76) }
                    AgendaLine(entry: entry)
                }
                if later.count > 3 {
                    Hairline()
                    MoreButton(title: "\(later.count - 3) more today") { chrome.go(.calendar) }
                }
            }
        }
    }
}

// MARK: - rows Home and the pages share

/// A section's name, muted, with its count at the right.
struct SectionHead: View {
    let title: String
    var count: Int?

    var body: some View {
        HStack(alignment: .firstTextBaseline) {
            Text(title).font(.runde(15, .medium, relativeTo: .subheadline)).foregroundStyle(.muted)
            Spacer()
            if let count { Text(capped(count)).font(.runde(14, .medium, relativeTo: .footnote)).foregroundStyle(.faint).monospacedDigit() }
        }
        .padding(.bottom, 4)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }
}

/// The hairline between rows, inset to the text.
struct Hairline: View {
    var inset: CGFloat = 46

    var body: some View {
        Rectangle().fill(.hairline).frame(height: 1).padding(.leading, inset).accessibilityHidden(true)
    }
}

/// "6 more": the rest of a pile is on its page.
struct MoreButton: View {
    let title: String
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Text(title)
                .font(.runde(15, .medium, relativeTo: .subheadline))
                .foregroundStyle(.muted)
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                .padding(.leading, 46)
                .contentShape(.rect)
        }
        .buttonStyle(PressScale())
    }
}

/// A row that lays its parts out side by side, or stacked at the
/// accessibility text sizes so nothing is squeezed.
struct AdaptiveRow<Content: View>: View {
    @ViewBuilder var content: Content
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        let layout = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 10)) : AnyLayout(HStackLayout(spacing: 0))
        layout { content }
    }
}

/// An app's own mark on a white tile, or Remy's.
struct AppMark: View {
    let app: String
    var size: CGFloat = 32

    var body: some View {
        RoundedRectangle(cornerRadius: size * 0.28)
            .fill(.card)
            .overlay(RoundedRectangle(cornerRadius: size * 0.28).strokeBorder(.hairline))
            .overlay { glyph }
            .frame(width: size, height: size)
            .accessibilityHidden(true)
    }

    @ViewBuilder private var glyph: some View {
        if app == "remy" {
            RemyCharacter().padding(size * 0.14)
        } else if let brand = Self.brand(app) {
            Image(brand.asset).renderingMode(.template).resizable().scaledToFit().foregroundStyle(brand.color).padding(size * 0.22)
        } else {
            Image(systemName: "app.dashed").font(.system(size: size * 0.45)).foregroundStyle(.muted)
        }
    }

    static func brand(_ app: String) -> (asset: String, color: Color)? {
        switch app {
        case "gmail": ("gmail", Color(hex: "#EA4335"))
        case "github": ("github", .ink)
        case "googlecalendar", "calendar": ("googlecalendar", Color(hex: "#4285F4"))
        case "figma": ("figma", Color(hex: "#F24E1E"))
        case "slack": ("slack", .ink)
        case "linear": ("linear", Color(hex: "#5E6AD2"))
        case "vercel": ("vercel", .ink)
        default: nil
        }
    }
}

/// For you and Waiting on, each with its count; an empty pile hides.
struct PileTabs: View {
    let forYou: Int
    let owed: Int
    @Binding var waitingOn: Bool

    var body: some View {
        ScrollView(.horizontal) {
            HStack(spacing: 6) {
                if forYou > 0 { tab("For you", forYou, on: !waitingOn || owed == 0) { waitingOn = false } }
                if owed > 0 { tab("Waiting on", owed, on: waitingOn || forYou == 0) { waitingOn = true } }
            }
            .padding(.horizontal, 24)
        }
        .scrollIndicators(.hidden)
        .padding(.horizontal, -24)
        .padding(.bottom, 4)
    }

    private func tab(_ title: String, _ count: Int, on: Bool, pick: @escaping () -> Void) -> some View {
        Button(action: pick) {
            HStack(spacing: 4) {
                Text(title).foregroundStyle(on ? .ink : .muted)
                Text(capped(count)).foregroundStyle(.faint).monospacedDigit()
            }
            .font(.runde(15, .semibold, relativeTo: .subheadline))
            .padding(.horizontal, 12)
            .frame(minHeight: 34)
            .background(on ? Color.well : .clear, in: .capsule)
            .contentShape(.capsule)
        }
        .buttonStyle(PressScale())
        .accessibilityLabel("\(title), \(count)")
        .accessibilityAddTraits(on ? .isSelected : [])
    }
}

/// One thing that needs him: the app, who, the evidence, and what. A reply
/// Remy drafted unfolds in place to Send, Edit and Not now; anything else
/// opens as a card.
struct FeedRow: View {
    @Environment(Remy.self) private var remy
    @Environment(Chrome.self) private var chrome
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dynamicTypeSize) private var typeSize
    let item: FeedItem?
    @Binding var unfolded: String?
    var lead = false

    var body: some View {
        let open = item.map { unfolded == $0.id || lead } ?? false
        VStack(alignment: .leading, spacing: 0) {
            Button(action: tap) {
                HStack(alignment: .top, spacing: 14) {
                    AppMark(app: item?.app ?? "gmail")
                    VStack(alignment: .leading, spacing: 2) {
                        let byline = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 2)) : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: 8))
                        byline {
                            Text(item.map { $0.from?.name ?? appName($0.app) } ?? "Someone waiting")
                                .font(.runde(14, .semibold, relativeTo: .subheadline)).foregroundStyle(.ink).lineLimit(1)
                            if !typeSize.isAccessibilitySize { Spacer(minLength: 0) }
                            if let item {
                                Text(item.evidence).font(.runde(14, relativeTo: .subheadline)).monospacedDigit()
                                    .foregroundStyle(item.urgent ? Color.coral : .muted).lineLimit(1).layoutPriority(1)
                            }
                        }
                        Text(item?.title ?? "A message about something")
                            .font(.runde(16, .medium, relativeTo: .callout)).foregroundStyle(.ink)
                            .lineLimit(open ? 4 : 2).multilineTextAlignment(.leading)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                .padding(.vertical, 11)
                .contentShape(.rect)
            }
            .buttonStyle(PressScale())
            .accessibilityElement(children: .combine)
            .accessibilityHint(item?.foldsDraft == true ? "Shows Remy's draft" : "Opens it")
            if open, let item, let draft = item.draft, item.answerable {
                VStack(alignment: .leading, spacing: 10) {
                    Text(draft)
                        .font(.runde(15, relativeTo: .subheadline))
                        .fixedSize(horizontal: false, vertical: true)
                        .foregroundStyle(.ink)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 10)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(.well, in: .rect(cornerRadius: 10))
                    HStack(spacing: 6) {
                        Button { remy.send(item, text: draft) } label: {
                            if remy.sending.contains(item.id) { ProgressView().controlSize(.small) } else { Text("Send") }
                        }
                        .buttonStyle(ActionStyle(raised: false))
                        .disabled(remy.sending.contains(item.id))
                        .accessibilityLabel("Send the draft to \(item.from?.name ?? appName(item.app))")
                        Button("Edit") { chrome.open(.item(item.id)) }.buttonStyle(QuietButtonStyle()).foregroundStyle(.muted)
                        Button("Not now") { remy.snooze(item) }.buttonStyle(QuietButtonStyle()).foregroundStyle(.muted)
                    }
                }
                .padding(.leading, 46)
                .padding(.bottom, 12)
                .transition(.opacity)
            }
        }
        .redacted(reason: item == nil ? .placeholder : [])
        .disabled(item == nil)
    }

    private func tap() {
        guard let item else { return }
        guard item.foldsDraft, !lead else { return chrome.open(.item(item.id)) }
        withAnimation(reduceMotion ? nil : .snappy(duration: 0.28)) { unfolded = unfolded == item.id ? nil : item.id }
    }
}

/// One run: Remy, what it's doing, and why it's stuck on a second line in
/// coral. A tap unfolds where it runs and Stop.
struct WorkLine: View {
    @Environment(Remy.self) private var remy
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dynamicTypeSize) private var typeSize
    let id: String
    let work: Remy.Work
    @Binding var unfolded: String?

    var body: some View {
        let open = unfolded == id
        VStack(alignment: .leading, spacing: 0) {
            Button {
                withAnimation(reduceMotion ? nil : .snappy(duration: 0.28)) { unfolded = open ? nil : id }
            } label: {
                HStack(spacing: 14) {
                    RemyCharacter(mood: work.stuck == nil ? .thinking : .idle)
                        .frame(width: 22, height: 22)
                        .frame(width: 32)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(work.step).font(.runde(16, .medium, relativeTo: .callout)).foregroundStyle(.ink)
                            .lineLimit(open || work.remote || typeSize.isAccessibilitySize ? 3 : 1).multilineTextAlignment(.leading)
                        if let stuck = work.stuck {
                            Text("Stuck · " + Remy.Work.reason(stuck)).font(.runde(14, relativeTo: .subheadline)).foregroundStyle(.coral)
                                .lineLimit(open || typeSize.isAccessibilitySize ? 4 : 1).multilineTextAlignment(.leading)
                        }
                    }
                    Spacer(minLength: 8)
                    if work.stopRequested {
                        Text("Stop requested").font(.runde(15, relativeTo: .subheadline)).foregroundStyle(.muted)
                    } else if work.stuck == nil {
                        Text(work.since).font(.runde(15, relativeTo: .subheadline)).monospacedDigit().foregroundStyle(.muted)
                    }
                }
                .padding(.vertical, 11)
                .contentShape(.rect)
            }
            .buttonStyle(PressScale())
            .accessibilityElement(children: .combine)
            .accessibilityHint(open ? "Hides Stop" : "Shows Stop")
            if open {
                HStack(spacing: 6) {
                    Text(work.remote ? "Started on another device" : "On your \(Remy.deviceLabel(work.device ?? "mac")) · \(work.since)")
                        .font(.runde(14, relativeTo: .subheadline)).foregroundStyle(.muted)
                    Spacer(minLength: 6)
                    Button { remy.stop(run: id) } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "stop.fill").font(.system(size: 8))
                            Text("Stop")
                        }
                    }
                    .buttonStyle(QuietButtonStyle())
                    .foregroundStyle(.muted)
                    .accessibilityLabel("Stop \(work.step)")
                }
                .padding(.leading, 46)
                .padding(.bottom, 10)
                .transition(.opacity)
            }
        }
    }
}

/// A task with its checkbox, and when it's due.
struct TaskLine: View {
    @Environment(Remy.self) private var remy
    let task: TaskItem
    var trailing: String?
    var late = false

    var body: some View {
        let done = task.done == true
        HStack(spacing: 14) {
            Check(done: done) { remy.complete(task, done: !done) }
                .frame(width: 32)
            Text(task.title)
                .font(.runde(16, .medium, relativeTo: .callout))
                .foregroundStyle(done ? .faint : .ink)
                .strikethrough(done, color: .faint)
                .lineLimit(2)
            Spacer(minLength: 8)
            if let trailing {
                Text(trailing).font(.runde(15, relativeTo: .subheadline)).monospacedDigit().foregroundStyle(late ? Color.coral : .muted)
            }
        }
        .padding(.vertical, 10)
        .accessibilityElement(children: .combine)
        .accessibilityAction(named: done ? "Mark not done" : "Mark done") { remy.complete(task, done: !done) }
    }
}

/// A task's round checkbox.
struct Check: View {
    let done: Bool
    let toggle: () -> Void

    var body: some View {
        Button(action: toggle) {
            ZStack {
                Circle().strokeBorder(done ? Color.clear : Color.ink.opacity(0.16), lineWidth: 1.5)
                Circle().fill(done ? Color.ink : .clear)
                Image(systemName: "checkmark").font(.system(size: 11, weight: .bold)).foregroundStyle(.page).opacity(done ? 1 : 0)
            }
            .frame(width: 22, height: 22)
            .frame(width: 44, height: 44)
            .contentShape(.circle)
        }
        .buttonStyle(.plain)
        .sensoryFeedback(.success, trigger: done) { _, now in now }
        .accessibilityLabel(done ? "Mark not done" : "Mark done")
    }
}

/// The red line at now.
struct NowLine: View {
    @Environment(\.dynamicTypeSize) private var typeSize

    /// "1:51": the time without its AM or PM.
    static func clock(_ date: Date) -> String {
        let parts = Calendar.current.dateComponents([.hour, .minute], from: date)
        let hour = (parts.hour ?? 0) % 12
        return "\(hour == 0 ? 12 : hour):" + String(format: "%02d", parts.minute ?? 0)
    }

    var body: some View {
        TimelineView(.everyMinute) { timeline in
            HStack(spacing: 0) {
                Text(Self.clock(timeline.date))
                    .font(.runde(12, .semibold, relativeTo: .caption))
                    .monospacedDigit()
                    .foregroundStyle(.destructive)
                    .frame(width: typeSize.isAccessibilitySize ? nil : 72, alignment: .leading)
                    .padding(.trailing, typeSize.isAccessibilitySize ? 8 : 0)
                Circle().fill(.destructive).frame(width: 8, height: 8)
                Rectangle().fill(.destructive).frame(height: 2)
            }
            .padding(.vertical, 8)
        }
        .accessibilityElement()
        .accessibilityLabel("Now")
    }
}

/// One thing later today: its time, then an event's dot or a task's box.
struct AgendaLine: View {
    @Environment(Remy.self) private var remy
    @Environment(\.dynamicTypeSize) private var typeSize
    let entry: Remy.DayEntry

    var body: some View {
        let layout = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 2)) : AnyLayout(HStackLayout(spacing: 0))
        layout {
            Text(entry.at, format: .dateTime.hour().minute())
                .font(.runde(14, relativeTo: .subheadline))
                .monospacedDigit()
                .foregroundStyle(.muted)
                .frame(width: typeSize.isAccessibilitySize ? nil : 64, alignment: .leading)
                .padding(.trailing, typeSize.isAccessibilitySize ? 0 : 12)
            HStack(spacing: 12) {
                switch entry.kind {
                case .event(let event):
                    Circle().fill(Color(hex: remy.calendarColors[event.calendar ?? ""])).frame(width: 8, height: 8).frame(width: 22)
                    Text(event.title).font(.runde(16, .semibold, relativeTo: .callout)).foregroundStyle(.ink).lineLimit(2)
                case .task(let task):
                    Check(done: task.done == true) { remy.complete(task, done: task.done != true) }
                        .frame(width: 22, height: 22)
                    Text(task.title).font(.runde(16, .medium, relativeTo: .callout)).foregroundStyle(.ink).lineLimit(2)
                }
                Spacer(minLength: 0)
            }
        }
        .padding(.vertical, 9)
        .opacity(entry.past ? 0.5 : 1)
        .accessibilityElement(children: .combine)
    }
}

// MARK: - what Home and the pages read

extension Remy {
    /// One run, by its id.
    struct Run: Identifiable {
        let id: String
        let work: Work
    }

    /// A timed event or task today.
    struct DayEntry: Identifiable {
        enum Kind {
            case event(CalEvent)
            case task(TaskItem)
        }

        let id: String
        let at: Date
        let kind: Kind
        var past: Bool {
            if case .event = kind { return at < .now }
            return false
        }
    }

    var forYou: [FeedItem] { feed.filter { $0.kind != .waiting && $0.kind != .promised } }
    var owed: [FeedItem] { feed.filter { $0.kind == .waiting || $0.kind == .promised } }

    /// Stuck runs first, then the oldest.
    var sortedWork: [Run] {
        working.map { Run(id: $0.key, work: $0.value) }
            .sorted { ($0.work.stuck == nil ? 1 : 0, $0.work.startedAt) < ($1.work.stuck == nil ? 1 : 0, $1.work.startedAt) }
    }

    /// The event on now, or the next one.
    var nextEvent: CalEvent? { events.first { $0.end.brainDate > .now && $0.start.brainDate < .now.addingTimeInterval(12 * 3600) } }

    var overdueTasks: [TaskItem] {
        let today = Calendar.current.startOfDay(for: .now)
        return tasks.filter { task in
            guard task.done != true, let due = task.due?.brainDate else { return false }
            return due < (task.dueAllDay == true ? today : .now)
        }
    }

    /// Today's timed tasks.
    private var timedToday: [DayEntry] {
        tasks.compactMap { task in
            guard task.done != true, task.dueAllDay != true, let due = task.due?.brainDate, Calendar.current.isDateInToday(due) else { return nil }
            return DayEntry(id: "t:" + task.id, at: due, kind: .task(task))
        }
    }

    /// What's left of today after Next: events and timed tasks, by time.
    var laterToday: [DayEntry] {
        let next = nextEvent?.id
        let events = events.filter { $0.id != next && $0.start.brainDate > .now }.map { DayEntry(id: "e:" + $0.id, at: $0.start.brainDate, kind: .event($0)) }
        return (events + timedToday.filter { $0.at > .now }).sorted { $0.at < $1.at }
    }

    /// All of today, for the Calendar page.
    var wholeDay: [DayEntry] {
        let events = events.map { DayEntry(id: "e:" + $0.id, at: $0.start.brainDate, kind: .event($0)) }
        return (events + timedToday).sorted { $0.at < $1.at }
    }
}

extension Remy.Work {
    /// "Stuck on the OpenTable sign-in" as its reason alone: "OpenTable sign-in".
    static func reason(_ stuck: String) -> String {
        let trimmed = stuck.replacing(#/^(?i)stuck(\s+on)?(\s+the)?:?\s*/#, with: "")
        return trimmed.isEmpty ? stuck : trimmed
    }

    /// How long it's been going: "now", "4 min", "2 h".
    var since: String {
        let minutes = Int(Date.now.timeIntervalSince(startedAt) / 60)
        return minutes < 1 ? "now" : minutes < 60 ? "\(minutes) min" : "\(minutes / 60) h"
    }
}

extension FeedItem {
    /// The one piece of evidence a row shows: its chip, when it's due, or when it came.
    var evidence: String {
        if let chip { return chip }
        if let dueAt { return dueAt.brainDate.formatted(.relative(presentation: .named, unitsStyle: .abbreviated)) }
        return at.brainDate.formatted(.relative(presentation: .named, unitsStyle: .abbreviated))
    }

    var urgent: Bool { dueAt.map { $0.brainDate.timeIntervalSinceNow < 86_400 } ?? false }

    /// A reply Remy drafted, which unfolds in place.
    var foldsDraft: Bool { draft != nil && answerable }
}

extension CalEvent {
    /// The meeting's link, or its place when that's a link.
    var joinURL: URL? {
        [link, place].lazy.compactMap { $0 }.filter { $0.hasPrefix("https://") }.compactMap(URL.init(string:)).first
    }

    /// "2:00 PM · Zoom · in 9 min".
    var subtitle: String {
        let start = start.brainDate
        var parts = [start.formatted(.dateTime.hour().minute())]
        if let host = joinURL?.host() {
            parts.append(host.contains("zoom") ? "Zoom" : host.contains("meet.google") ? "Meet" : host.contains("teams") ? "Teams" : host)
        } else if let place, !place.isEmpty {
            parts.append(place)
        }
        let minutes = Int(start.timeIntervalSinceNow / 60)
        parts.append(minutes <= 0 ? "now" : minutes < 60 ? "in \(minutes) min" : "in \(minutes / 60) h")
        return parts.joined(separator: " · ")
    }
}
