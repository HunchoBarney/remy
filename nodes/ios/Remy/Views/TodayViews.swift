import RemyKit
import SwiftUI

/// Home's To do: open tasks first by when they're due, then what's done today.
struct ToDo: View {
    @Environment(Remy.self) private var remy

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Text("To do").sectionTitle().padding(.bottom, 6)
            if shown.isEmpty {
                Text("Nothing due today").font(.subheadline).foregroundStyle(.faint).padding(.vertical, 4)
            }
            ForEach(shown) { task in
                let done = task.done == true
                HStack(spacing: 12) {
                    Button {
                        remy.complete(task, done: !done)
                    } label: {
                        Image(systemName: done ? "checkmark.circle.fill" : "circle")
                            .font(.title3)
                            .foregroundStyle(done ? Color.green : .faint)
                            .contentTransition(.symbolEffect(.replace))
                    }
                    .buttonStyle(.plain)
                    .sensoryFeedback(.success, trigger: done) { _, now in now }
                    .accessibilityLabel(done ? "Mark not done" : "Mark done")
                    Text(task.title)
                        .font(.body)
                        .foregroundStyle(done ? .faint : .ink)
                        .strikethrough(done, color: .faint)
                        .lineLimit(1)
                    Spacer(minLength: 8)
                    if let due = due(task) {
                        Text(due.text)
                            .font(.subheadline)
                            .monospacedDigit()
                            .foregroundStyle(due.late ? Color.coral : .muted)
                    }
                }
                .padding(.vertical, 8)
            }
        }
        .animation(.snappy(duration: 0.2), value: remy.tasks)
    }

    private var shown: [TaskItem] {
        let open = remy.tasks.filter { $0.done != true }.sorted { ($0.due ?? .infinity) < ($1.due ?? .infinity) }
        let done = remy.tasks.filter { $0.done == true }
        return Array((open + done).prefix(6))
    }

    private func due(_ task: TaskItem) -> (text: String, late: Bool)? {
        guard let due = task.due?.brainDate else { return nil }
        let calendar = Calendar.current
        if task.done != true, due < (task.dueAllDay == true ? calendar.startOfDay(for: .now) : .now) { return ("Overdue", true) }
        if calendar.isDateInToday(due) { return (task.dueAllDay == true ? "Today" : due.formatted(.dateTime.hour().minute()), false) }
        return (due.formatted(.dateTime.weekday(.abbreviated)), false)
    }
}

/// Today on Home's hour grid: the hours around now, each event as a block
/// in its calendar's colour, and a line at now.
struct Agenda: View {
    @Environment(Remy.self) private var remy
    private let hour: CGFloat = 52

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Today").sectionTitle()
            if remy.events.isEmpty {
                Text("Nothing on your calendar").font(.subheadline).foregroundStyle(.faint).padding(.vertical, 4)
            } else {
                TimelineView(.everyMinute) { timeline in grid(now: timeline.date) }
            }
        }
    }

    private func grid(now: Date) -> some View {
        let calendar = Calendar.current
        let top = calendar.dateInterval(of: .hour, for: now)?.start.addingTimeInterval(-3600) ?? now
        let hours = 7
        let y = { (date: Date) in CGFloat(date.timeIntervalSince(top) / 3600) * hour }
        return ZStack(alignment: .topLeading) {
            ForEach(0..<hours, id: \.self) { index in
                let at = top.addingTimeInterval(Double(index) * 3600)
                HStack(spacing: 8) {
                    Text(at, format: .dateTime.hour())
                        .font(.caption2)
                        .monospacedDigit()
                        .foregroundStyle(.faint)
                        .frame(width: 40, alignment: .trailing)
                    Rectangle().fill(.hairline).frame(height: 1)
                }
                .offset(y: CGFloat(index) * hour - 6)
            }
            ForEach(remy.events.filter { $0.end.brainDate > top && $0.start.brainDate < top.addingTimeInterval(Double(hours) * 3600) }) { event in
                let start = max(event.start.brainDate, top)
                let color = Color(hex: remy.calendarColors[event.calendar ?? ""])
                HStack(spacing: 0) {
                    Rectangle().fill(color).frame(width: 3)
                    VStack(alignment: .leading, spacing: 1) {
                        Text(event.title).font(.footnote.weight(.semibold)).foregroundStyle(.ink).lineLimit(1)
                        Text(event.start.brainDate, format: .dateTime.hour().minute())
                            .font(.caption2).foregroundStyle(.muted).monospacedDigit()
                    }
                    .padding(.horizontal, 8)
                    .padding(.vertical, 4)
                    Spacer(minLength: 0)
                }
                .frame(height: max(30, y(event.end.brainDate) - y(start) - 2), alignment: .top)
                .background(color.opacity(0.14), in: .rect(cornerRadius: 6))
                .clipShape(.rect(cornerRadius: 6))
                .padding(.leading, 52)
                .offset(y: y(start) + 1)
                .accessibilityElement(children: .combine)
            }
            HStack(spacing: 0) {
                Circle().fill(.coral).frame(width: 7, height: 7)
                Rectangle().fill(.coral).frame(height: 1.5)
            }
            .padding(.leading, 45)
            .offset(y: y(now) - 3.5)
            .accessibilityHidden(true)
        }
        .frame(height: CGFloat(hours - 1) * hour, alignment: .top)
        .clipped()
    }
}
