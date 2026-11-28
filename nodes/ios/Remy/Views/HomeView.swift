import RemyKit
import SwiftUI

/// Home on the phone: the Mac Home's own page, in its order. The date,
/// weather and next event; Ask Remy; what Remy is working on and where; what
/// needs him; To do; and today's calendar. The dither runs across the top and
/// Remy waits at the bottom to talk.
struct HomeView: View {
    @Environment(Remy.self) private var remy
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var opened: String?
    @State private var settings = false
    @State private var asking = ""
    @State private var scrolled: CGFloat = 0
    @FocusState private var typing: Bool
    @Namespace private var cards

    var body: some View {
        ZStack(alignment: .top) {
            Color.page.ignoresSafeArea()
            DitherBand()
                .offset(y: -max(scrolled, 0))
                .ignoresSafeArea(edges: .top)
            ScrollView {
                VStack(alignment: .leading, spacing: 28) {
                    header
                    today
                    ask
                    if !remy.working.isEmpty { workingOn }
                    NeedsYou(opened: $opened, cards: cards)
                    ToDo()
                    Agenda()
                }
                .padding(.horizontal, 20)
                .padding(.bottom, 24)
            }
            .scrollDismissesKeyboard(.interactively)
            .onScrollGeometryChange(for: CGFloat.self) { $0.contentOffset.y + $0.contentInsets.top } action: { _, y in scrolled = y }
            .refreshable { remy.load() }
            .safeAreaBar(edge: .bottom) { TalkBar() }
            if let id = opened, let item = remy.feed.first(where: { $0.id == id }) {
                Color.black.opacity(0.32)
                    .ignoresSafeArea()
                    .onTapGesture { close() }
                    .transition(.opacity)
                ItemCard(item: item, close: close)
                    .matchedGeometryEffect(id: id, in: cards)
                    .padding(16)
                    .frame(maxHeight: .infinity)
                    .transition(.opacity)
                    .zIndex(1)
            }
        }
        .toolbarVisibility(opened == nil ? .automatic : .hidden, for: .tabBar)
        .sheet(isPresented: $settings) { SettingsView() }
        .alert(remy.notice ?? "", isPresented: Binding(get: { remy.notice != nil }, set: { if !$0 { remy.notice = nil } })) {
            Button("OK", role: .cancel) {}
        }
        .onChange(of: remy.feed) { _, feed in if let id = opened, !feed.contains(where: { $0.id == id }) { close() } }
    }

    private func close() {
        withAnimation(reduceMotion ? .easeOut(duration: 0.2) : .spring(duration: 0.35, bounce: 0.12)) { opened = nil }
    }

    private var header: some View {
        HStack(spacing: 10) {
            RemyCharacter()
                .frame(width: 30, height: 30)
            Text("Remy")
                .font(.title3.weight(.semibold))
                .foregroundStyle(.ink)
            if remy.connection != .online {
                HStack(spacing: 5) {
                    Circle().fill(remy.connection == .connecting ? Color.orange : .faint).frame(width: 6, height: 6)
                    Text(remy.connection == .connecting ? "Connecting" : "Offline")
                }
                .font(.footnote)
                .foregroundStyle(.muted)
            }
            Spacer()
            Button { settings = true } label: {
                Image(systemName: "gearshape")
                    .font(.body.weight(.medium))
                    .foregroundStyle(.ink)
                    .frame(width: 40, height: 40)
            }
            .glassEffect(.regular.interactive(), in: .circle)
            .accessibilityLabel("Settings")
        }
        .padding(.top, 4)
    }

    private var today: some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(Date.now, format: .dateTime.weekday(.wide))
                .font(.subheadline)
                .foregroundStyle(.muted)
            Text(Date.now, format: .dateTime.month(.wide).day())
                .font(.system(size: 34, weight: .bold))
                .tracking(-0.7)
                .foregroundStyle(.ink)
            if let weather = remy.weather {
                HStack(spacing: 6) {
                    Image(systemName: Self.symbol(weather.now.code))
                        .symbolRenderingMode(.multicolor)
                    Text("\(Int(weather.now.temp.rounded()))°")
                        .fontWeight(.semibold)
                        .foregroundStyle(.ink)
                    Text("High \(Int(weather.today.high.rounded()))°, low \(Int(weather.today.low.rounded()))°")
                        .foregroundStyle(.muted)
                }
                .font(.subheadline)
                .padding(.top, 10)
                .accessibilityElement(children: .combine)
            }
            if let next = remy.events.first(where: { $0.end.brainDate > .now }) {
                HStack(spacing: 8) {
                    Text("Next").foregroundStyle(.muted)
                    RoundedRectangle(cornerRadius: 1.5)
                        .fill(Color(hex: remy.calendarColors[next.calendar ?? ""]))
                        .frame(width: 3, height: 16)
                    Text(next.title)
                        .fontWeight(.medium)
                        .foregroundStyle(.ink)
                        .lineLimit(1)
                    Spacer(minLength: 8)
                    Text(next.start.brainDate, format: .dateTime.hour().minute())
                        .monospacedDigit()
                        .foregroundStyle(.muted)
                }
                .font(.subheadline)
                .padding(.top, 10)
                .accessibilityElement(children: .combine)
            }
        }
    }

    private var ask: some View {
        HStack(spacing: 10) {
            TextField("Ask Remy", text: $asking)
                .font(.body)
                .foregroundStyle(.ink)
                .focused($typing)
                .submitLabel(.send)
                .onSubmit(send)
            Button(action: send) {
                Image(systemName: "arrow.up")
                    .font(.subheadline.weight(.bold))
                    .foregroundStyle(.page)
                    .frame(width: 32, height: 32)
                    .background(asking.trimmingCharacters(in: .whitespaces).isEmpty ? Color.faint : .ink, in: .circle)
            }
            .disabled(asking.trimmingCharacters(in: .whitespaces).isEmpty)
            .accessibilityLabel("Send")
        }
        .padding(.leading, 18)
        .padding(.trailing, 10)
        .frame(height: 52)
        .homeCard(radius: 26)
        .disabled(remy.connection != .online)
    }

    private func send() {
        let text = asking.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        remy.type(text)
        asking = ""
        typing = false
    }

    private var workingOn: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text("Working on").sectionTitle()
                Spacer()
                if remy.working.count > 1 {
                    Button("Stop all") { remy.stop() }
                        .font(.footnote.weight(.medium))
                        .foregroundStyle(.muted)
                }
            }
            ForEach(remy.working.sorted { $0.value.startedAt < $1.value.startedAt }, id: \.key) { id, work in
                WorkRow(id: id, work: work)
            }
        }
    }

    /// SF Symbols for the WMO weather codes the brain sends.
    static func symbol(_ code: Int) -> String {
        switch code {
        case 0: "sun.max.fill"
        case 1, 2: "cloud.sun.fill"
        case 3: "cloud.fill"
        case 45, 48: "cloud.fog.fill"
        case 51...67: "cloud.rain.fill"
        case 71...77, 85, 86: "cloud.snow.fill"
        case 80...82: "cloud.heavyrain.fill"
        case 95...99: "cloud.bolt.rain.fill"
        default: "cloud.fill"
        }
    }
}

/// One task Remy is on: its tag, what it's doing, the device it's on, and Stop.
struct WorkRow: View {
    @Environment(Remy.self) private var remy
    let id: String
    let work: Remy.Work

    var body: some View {
        HStack(spacing: 10) {
            RemyCharacter()
                .frame(width: 22, height: 22)
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                    if let label = work.label {
                        Text(label)
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(tag.text)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 2)
                            .background(tag.fill, in: .capsule)
                    }
                    Text(work.step)
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(.ink)
                        .lineLimit(work.remote ? 2 : 1)
                }
                if !work.remote {
                    HStack(spacing: 4) {
                        Text(Remy.deviceLabel(work.device ?? "mac"))
                        if let stuck = work.stuck {
                            Text("·")
                            Text(stuck).foregroundStyle(.coral).lineLimit(1)
                        }
                    }
                    .font(.footnote)
                    .foregroundStyle(.muted)
                }
            }
            Spacer(minLength: 8)
            Button { remy.stop(run: id) } label: {
                HStack(spacing: 4) {
                    Image(systemName: "stop.fill").font(.system(size: 8))
                    Text("Stop")
                }
            }
            .buttonStyle(QuietButtonStyle())
            .foregroundStyle(.muted)
        }
        .padding(.vertical, 10)
        .padding(.horizontal, 12)
        .homeCard()
        .accessibilityElement(children: .contain)
    }

    /// Each running task's tag colour, by its slot, as on the Mac.
    private var tag: (fill: Color, text: Color) {
        switch (work.slot ?? 0) % 4 {
        case 0: (.lime, Color(white: 0.1))
        case 1: (.remyBlue, .white)
        case 2: (.remyPink, Color(white: 0.1))
        default: (.coral, .white)
        }
    }
}
