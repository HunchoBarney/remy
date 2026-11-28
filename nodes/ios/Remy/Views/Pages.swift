import RemyKit
import SwiftUI

/// Inbox: everything that needs him, For you and Waiting on, each row
/// swipeable to Done or Later.
struct InboxPage: View {
    @Environment(Remy.self) private var remy
    @Environment(Chrome.self) private var chrome
    @State private var waitingOn = false
    @State private var unfolded: String?
    @State private var y: CGFloat = 0

    var body: some View {
        let forYou = remy.forYou, owed = remy.owed
        let items = (waitingOn || forYou.isEmpty) && !owed.isEmpty ? owed : forYou
        List {
            Group {
                PageTitle(text: "Inbox").padding(.top, 4).padding(.bottom, 10)
                if forYou.isEmpty, owed.isEmpty {
                    Text(remy.feedLoaded ? "Nothing needs you" : "Loading").font(.runde(16, relativeTo: .callout)).foregroundStyle(.faint)
                } else {
                    PileTabs(forYou: forYou.count, owed: owed.count, waitingOn: $waitingOn)
                }
            }
            .listRowSeparator(.hidden)
            .listRowInsets(EdgeInsets(top: 0, leading: 24, bottom: 0, trailing: 24))
            .listRowBackground(Color.page)
            ForEach(Array(items.enumerated()), id: \.element.id) { index, item in
                FeedRow(item: item, unfolded: $unfolded, lead: index == 0 && item.foldsDraft)
                    .alignmentGuide(.listRowSeparatorLeading) { _ in 46 }
                    .swipeActions(edge: .leading, allowsFullSwipe: false) {
                        if item.foldsDraft, let draft = item.draft {
                            Button("Send") { remy.send(item, text: draft) }.tint(.remyBlue)
                        } else {
                            Button("Done") { remy.done(item) }.tint(.remyBlue)
                        }
                    }
                    .swipeActions(edge: .trailing) {
                        Button("Later") { remy.snooze(item) }.tint(.muted)
                    }
            }
            .listRowSeparatorTint(.hairline)
            .listRowInsets(EdgeInsets(top: 0, leading: 24, bottom: 0, trailing: 24))
            .listRowBackground(Color.page)
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .environment(\.defaultMinListRowHeight, 0)
        .background(Color.page.ignoresSafeArea())
        .onScrollGeometryChange(for: CGFloat.self) { $0.contentOffset.y + $0.contentInsets.top } action: { _, value in y = value }
        .refreshable { remy.load() }
        .safeAreaBar(edge: .top) { TopBar(title: "Inbox", showsTitle: y > 48) }
        .animation(.snappy(duration: 0.25), value: remy.feed)
    }
}

/// Tasks: what's open by when it's due, then what's done today.
struct TasksPage: View {
    @Environment(Remy.self) private var remy

    var body: some View {
        let open = remy.tasks.filter { $0.done != true }.sorted { ($0.due ?? .infinity) < ($1.due ?? .infinity) }
        let done = remy.tasks.filter { $0.done == true }
        PageScroll(page: .tasks) {
            VStack(alignment: .leading, spacing: 0) {
                PageTitle(text: "Tasks").padding(.top, 4).padding(.bottom, 14)
                if open.isEmpty, done.isEmpty {
                    Text("Nothing to do").font(.runde(16, relativeTo: .callout)).foregroundStyle(.faint)
                }
                ForEach(Array(open.enumerated()), id: \.element.id) { index, task in
                    if index > 0 { Hairline() }
                    TaskLine(task: task, trailing: Self.due(task)?.text, late: Self.due(task)?.late ?? false)
                }
                if !done.isEmpty {
                    SectionHead(title: "Done").padding(.top, 22)
                    ForEach(Array(done.enumerated()), id: \.element.id) { index, task in
                        if index > 0 { Hairline() }
                        TaskLine(task: task, trailing: Self.due(task)?.text)
                    }
                }
            }
            .animation(.snappy(duration: 0.2), value: remy.tasks)
        }
    }

    static func due(_ task: TaskItem) -> (text: String, late: Bool)? {
        guard let due = task.due?.brainDate else { return nil }
        let calendar = Calendar.current
        if task.done != true, due < (task.dueAllDay == true ? calendar.startOfDay(for: .now) : .now) { return ("Overdue", true) }
        if calendar.isDateInToday(due) { return (task.dueAllDay == true ? "Today" : due.formatted(.dateTime.hour().minute()), false) }
        return (due.formatted(.dateTime.weekday(.abbreviated)), false)
    }
}

/// Calendar: today as an agenda, overdue tasks on top and the line at now.
struct CalendarPage: View {
    @Environment(Remy.self) private var remy
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        let day = remy.wholeDay
        let before = day.filter { $0.at <= .now }, after = day.filter { $0.at > .now }
        PageScroll(page: .calendar) {
            VStack(alignment: .leading, spacing: 0) {
                PageTitle(text: "Calendar").padding(.top, 4)
                Text(Date.now, format: .dateTime.weekday(.wide).month(.wide).day())
                    .font(.runde(15, .medium, relativeTo: .subheadline)).foregroundStyle(.muted).padding(.bottom, 14)
                ForEach(remy.overdueTasks) { task in TaskLine(task: task, trailing: "Overdue", late: true) }
                if day.isEmpty {
                    Text("Nothing on your calendar today").font(.runde(16, relativeTo: .callout)).foregroundStyle(.faint).padding(.vertical, 8)
                } else {
                    ForEach(Array(before.enumerated()), id: \.element.id) { index, entry in
                        if index > 0 { Hairline(inset: typeSize.isAccessibilitySize ? 0 : 76) }
                        AgendaLine(entry: entry)
                    }
                    NowLine()
                    ForEach(Array(after.enumerated()), id: \.element.id) { index, entry in
                        if index > 0 { Hairline(inset: typeSize.isAccessibilitySize ? 0 : 76) }
                        AgendaLine(entry: entry)
                    }
                }
            }
        }
    }
}

/// Chat: the conversation so far, and a line to type to Remy.
struct ChatPage: View {
    @Environment(Remy.self) private var remy
    @State private var asking = ""
    @FocusState private var typing: Bool

    var body: some View {
        PageScroll(page: .chat) {
            VStack(alignment: .leading, spacing: 10) {
                PageTitle(text: "Chat").padding(.top, 4).padding(.bottom, 6)
                if remy.lines.isEmpty {
                    Text("No conversation yet").font(.runde(16, relativeTo: .callout)).foregroundStyle(.faint)
                }
                ForEach(remy.lines) { line in
                    Text(line.text)
                        .font(.runde(17))
                        .foregroundStyle(.ink)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 10)
                        .background(line.who == .you ? Color.well : .card, in: .rect(cornerRadius: 20))
                        .overlay { if line.who == .remy { RoundedRectangle(cornerRadius: 20).strokeBorder(.hairline) } }
                        .frame(maxWidth: 300, alignment: line.who == .you ? .trailing : .leading)
                        .frame(maxWidth: .infinity, alignment: line.who == .you ? .trailing : .leading)
                        .accessibilityLabel((line.who == .you ? "You: " : "Remy: ") + line.text)
                }
                ForEach(remy.sortedWork.filter { !$0.work.remote }) { run in
                    HStack(spacing: 8) {
                        RemyCharacter(mood: .thinking).frame(width: 20, height: 20)
                        Text(run.work.step).font(.runde(15, relativeTo: .subheadline)).foregroundStyle(.muted)
                    }
                }
            }
        }
        .safeAreaBar(edge: .bottom) { ask }
    }

    private var ask: some View {
        HStack(spacing: 10) {
            TextField("Ask Remy", text: $asking)
                .font(.runde(17))
                .foregroundStyle(.ink)
                .focused($typing)
                .submitLabel(.send)
                .onSubmit(send)
            Button(action: send) {
                Image(systemName: "arrow.up")
                    .font(.system(size: 15, weight: .bold))
                    .foregroundStyle(.page)
                    .frame(width: 34, height: 34)
                    .background(empty ? Color.faint : .ink, in: .circle)
            }
            .disabled(empty)
            .accessibilityLabel("Send")
        }
        .padding(.leading, 18)
        .padding(.trailing, 8)
        .frame(minHeight: 52)
        .glassEffect(.regular, in: .capsule)
        .padding(.horizontal, 16)
        .padding(.bottom, 8)
        .disabled(remy.connection != .online)
    }

    private var empty: Bool { asking.trimmingCharacters(in: .whitespaces).isEmpty }

    private func send() {
        guard !empty else { return }
        remy.type(asking)
        asking = ""
        typing = false
    }
}

/// Activity: every run Remy has going, stuck first.
struct ActivityPage: View {
    @Environment(Remy.self) private var remy
    @State private var unfolded: String?

    var body: some View {
        let works = remy.sortedWork
        PageScroll(page: .activity) {
            VStack(alignment: .leading, spacing: 0) {
                PageTitle(text: "Activity").padding(.top, 4).padding(.bottom, 14)
                SectionHead(title: "Working on", count: works.isEmpty ? nil : works.count)
                if works.isEmpty {
                    Text("Nothing running").font(.runde(16, relativeTo: .callout)).foregroundStyle(.faint).padding(.vertical, 8)
                }
                ForEach(Array(works.enumerated()), id: \.element.id) { index, run in
                    if index > 0 { Hairline() }
                    WorkLine(id: run.id, work: run.work, unfolded: $unfolded)
                }
            }
        }
    }
}

/// Memory lives on the Mac for now.
struct MemoryPage: View {
    var body: some View {
        PageScroll(page: .memory) {
            VStack(alignment: .leading, spacing: 8) {
                PageTitle(text: "Memory").padding(.top, 4).padding(.bottom, 6)
                Text("What Remy remembers is on your Mac.").font(.runde(16, relativeTo: .callout)).foregroundStyle(.faint)
            }
        }
    }
}

/// Settings: the home this iPhone is in, its link, and its ID.
struct SettingsPage: View {
    @Environment(Remy.self) private var remy
    @State private var installID = ""

    var body: some View {
        PageScroll(page: .settings) {
            VStack(alignment: .leading, spacing: 0) {
                PageTitle(text: "Settings").padding(.top, 4).padding(.bottom, 14)
                row("Home", remy.account.map { $0.name ?? ($0.id == "owner" ? "Owner" : "Invited") } ?? "—")
                Hairline(inset: 0)
                row("Status", status)
                Hairline(inset: 0)
                row("This iPhone", installID.isEmpty ? "—" : String(installID.prefix(12)) + "…", mono: true)
                    .contextMenu { Button("Copy", systemImage: "doc.on.doc") { UIPasteboard.general.string = installID } }
                Hairline(inset: 0)
                row("Version", Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "")
            }
        }
        .task { installID = (try? await Services.installID()) ?? "" }
    }

    private func row(_ label: String, _ value: String, mono: Bool = false) -> some View {
        AdaptiveRow {
            Text(label).font(.runde(17, .medium)).foregroundStyle(.ink)
            Spacer(minLength: 12)
            Text(value).font(mono ? .body.monospaced() : .runde(17)).foregroundStyle(.muted).lineLimit(1)
        }
        .padding(.vertical, 14)
        .accessibilityElement(children: .combine)
    }

    private var status: String {
        switch remy.connection {
        case .online: "Connected"
        case .connecting: "Connecting"
        case .offline: "Offline"
        case .signedOut: "Signed out"
        }
    }
}

/// Talking: the website's dither at full strength, Remy large, the last
/// thing he said and Remy's answer, and Done.
struct TalkView: View {
    @Environment(Remy.self) private var remy

    var body: some View {
        let state = remy.previewVoice ?? remy.voice.state
        ZStack {
            Color.page.ignoresSafeArea()
            DitherBand(height: 900, full: true).ignoresSafeArea()
            VStack(spacing: 0) {
                Spacer()
                RemyCharacter(mood: mood(state)).frame(width: 112, height: 112)
                if let you = remy.lines.last(where: { $0.who == .you }) {
                    Text(you.text).font(.runde(17)).foregroundStyle(.muted).multilineTextAlignment(.center).padding(.top, 28)
                }
                if !remy.voice.partial.isEmpty {
                    Text(remy.voice.partial).font(.runde(17)).foregroundStyle(.faint).multilineTextAlignment(.center).padding(.top, 8)
                }
                if let reply = remy.lines.last, reply.who == .remy {
                    Text(reply.text)
                        .font(.runde(30, .semibold, relativeTo: .title))
                        .tracking(-0.9)
                        .foregroundStyle(.ink)
                        .multilineTextAlignment(.center)
                        .padding(.top, 10)
                }
                if let error = remy.voice.error {
                    Text(error).font(.runde(15, relativeTo: .subheadline)).foregroundStyle(.destructive).padding(.top, 10)
                }
                Spacer()
                Button("Done") { remy.voice.end() }
                    .buttonStyle(RaisedButtonStyle(wide: true))
                    .padding(.horizontal, 40)
                    .padding(.bottom, 28)
            }
            .padding(.horizontal, 28)
            .background {
                RadialGradient(colors: [.page, .page.opacity(0.8), .page.opacity(0)], center: .center, startRadius: 60, endRadius: 260)
                    .ignoresSafeArea()
                    .accessibilityHidden(true)
            }
        }
        .accessibilityAddTraits(.isModal)
        .accessibilityAction(.escape) { remy.voice.end() }
    }

    private func mood(_ state: PhoneVoice.State) -> RemyCharacter.Mood {
        switch state {
        case .listening: .listening
        case .speaking: .speaking
        case .connecting, .thinking: .thinking
        case .idle: remy.voice.error != nil ? .error : .idle
        }
    }
}
