import RemyKit
import SwiftUI
import UIKit

/// The sections the sidebar opens, in the Mac sidebar's order with Devices
/// added (nodes/mac/Home/src/shell.tsx).
enum Page: String, CaseIterable, Identifiable {
    case home, calendar, tasks, inbox, chat, devices, memory, activity, settings

    var id: String { rawValue }

    var title: String {
        switch self {
        case .home: "Home"
        case .calendar: "Calendar"
        case .tasks: "Tasks"
        case .inbox: "Inbox"
        case .chat: "Chat"
        case .devices: "Devices"
        case .memory: "Memory"
        case .activity: "Activity"
        case .settings: "Settings"
        }
    }

    /// The SF Symbol closest to each lucide icon on the Mac.
    var symbol: String {
        switch self {
        case .home: "house"
        case .calendar: "calendar"
        case .tasks: "checklist"
        case .inbox: "tray"
        case .chat: "message"
        case .devices: "macbook.and.iphone"
        case .memory: "book.closed"
        case .activity: "clock.arrow.circlepath"
        case .settings: "slider.horizontal.3"
        }
    }
}

/// What a running animation has actually drawn, so a drag that starts
/// mid-flight picks the sidebar up where it is.
final class Presented {
    var x: CGFloat = 0
}

/// The shell's state: the page, how far the sidebar is out, and the card
/// opened over everything.
@MainActor @Observable
final class Chrome {
    enum Opened: Equatable {
        case item(String)
        case device(String)
    }

    var page: Page = .home
    /// How far the sidebar is out, from 0 (closed) to its width (open).
    var x: CGFloat = 0
    var width: CGFloat = 304
    var opened: Opened?
    var reduceMotion = false
    @ObservationIgnored let presented = Presented()

    var isOpen: Bool { x > 0.5 }

    func go(_ page: Page) {
        self.page = page
        close()
    }

    func toggle() { isOpen ? close() : open() }

    func open() { settle(to: width, velocity: 0) }

    func close() { settle(to: 0, velocity: 0) }

    /// Release: a flick decides, otherwise whichever side of halfway it's on.
    func release(velocity: CGFloat) {
        let open = velocity > 300 || (velocity > -300 && x > width / 2)
        settle(to: open ? width : 0, velocity: velocity)
    }

    private func settle(to target: CGFloat, velocity: CGFloat) {
        let distance = target - x
        let animation: Animation = reduceMotion
            ? .easeOut(duration: 0.2)
            : .interpolatingSpring(duration: 0.42, bounce: 0, initialVelocity: distance == 0 ? 0 : velocity / distance)
        withAnimation(animation) { x = target }
    }

    /// The finger has it: follow it exactly, from where the sidebar is drawn now.
    func grab() -> CGFloat {
        let from = presented.x
        var transaction = Transaction()
        transaction.disablesAnimations = true
        withTransaction(transaction) { x = from }
        return from
    }

    func drag(from start: CGFloat, by translation: CGFloat) {
        var next = start + translation
        if next > width { next = width + (next - width) * 0.2 }
        var transaction = Transaction()
        transaction.disablesAnimations = true
        withTransaction(transaction) { x = max(0, next) }
    }

    func open(_ card: Opened) {
        withAnimation(reduceMotion ? .easeOut(duration: 0.2) : .spring(duration: 0.4, bounce: 0.12)) { opened = card }
    }

    func closeCard() {
        withAnimation(reduceMotion ? .easeOut(duration: 0.2) : .spring(duration: 0.3, bounce: 0)) { opened = nil }
    }
}

/// The content and the sidebar move together by x, and the content's
/// modifier records each drawn frame.
private struct Push: ViewModifier, Animatable {
    var x: CGFloat
    let presented: Presented?

    var animatableData: CGFloat {
        get { x }
        set { x = newValue }
    }

    func body(content: Content) -> some View {
        presented?.x = x
        return content.offset(x: x)
    }
}

/// A UIKit pan for the sidebar: from the screen's left edge while it's
/// closed, and anywhere sideways while it's open. Vertical drags stay with
/// the scroll view.
private struct SidePan: UIGestureRecognizerRepresentable {
    let edge: Bool
    let enabled: () -> Bool
    let action: (UIGestureRecognizer.State, CGFloat, CGFloat) -> Void

    func makeCoordinator(converter: CoordinateSpaceConverter) -> Coordinator { Coordinator(edge: edge, enabled: enabled) }

    func makeUIGestureRecognizer(context: Context) -> UIPanGestureRecognizer {
        let recognizer: UIPanGestureRecognizer
        if edge {
            let screenEdge = UIScreenEdgePanGestureRecognizer()
            screenEdge.edges = .left
            recognizer = screenEdge
        } else {
            recognizer = UIPanGestureRecognizer()
        }
        recognizer.delegate = context.coordinator
        return recognizer
    }

    func updateUIGestureRecognizer(_ recognizer: UIPanGestureRecognizer, context: Context) {
        context.coordinator.enabled = enabled
    }

    func handleUIGestureRecognizerAction(_ recognizer: UIPanGestureRecognizer, context: Context) {
        action(recognizer.state, recognizer.translation(in: recognizer.view).x, recognizer.velocity(in: recognizer.view).x)
    }

    final class Coordinator: NSObject, UIGestureRecognizerDelegate {
        let edge: Bool
        var enabled: () -> Bool

        init(edge: Bool, enabled: @escaping () -> Bool) {
            self.edge = edge
            self.enabled = enabled
        }

        func gestureRecognizerShouldBegin(_ recognizer: UIGestureRecognizer) -> Bool {
            guard enabled() else { return false }
            guard !edge, let pan = recognizer as? UIPanGestureRecognizer else { return true }
            let velocity = pan.velocity(in: pan.view)
            return abs(velocity.x) > abs(velocity.y)
        }
    }
}

/// The app once signed in: a page, the sidebar that pushes it aside, the
/// top bar's two buttons, a card opened over everything, and talking.
struct Shell: View {
    @Environment(Remy.self) private var remy
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var chrome = Chrome()
    @State private var dragStart: CGFloat?

    var body: some View {
        GeometryReader { geometry in
            let width = typeSize.isAccessibilitySize ? geometry.size.width - 56 : min(304, geometry.size.width - 72)
            ZStack(alignment: .topLeading) {
                Sidebar()
                    .frame(width: width)
                    .frame(maxHeight: .infinity)
                    .modifier(Push(x: chrome.x - width, presented: nil))
                    .accessibilityHidden(!chrome.isOpen)
                ZStack {
                    page
                    Color.black
                        .opacity(0.18 * min(1, chrome.x / width))
                        .ignoresSafeArea()
                        .allowsHitTesting(chrome.isOpen)
                        .onTapGesture { chrome.close() }
                        .accessibilityHidden(true)
                }
                .modifier(Push(x: chrome.x, presented: chrome.presented))
                .accessibilityHidden(chrome.isOpen)
            }
            .gesture(SidePan(edge: true, enabled: { !chrome.isOpen && chrome.opened == nil }, action: pan))
            .gesture(SidePan(edge: false, enabled: { chrome.isOpen }, action: pan))
            .accessibilityAction(.escape) { if chrome.isOpen { chrome.close() } }
            .onAppear {
                chrome.width = width
                #if DEBUG
                Self.previewChrome(chrome)
                #endif
            }
            .onChange(of: width) { _, width in chrome.width = width }
        }
        .overlay { card }
        .overlay { if talking { TalkView().transition(.opacity) } }
        .animation(reduceMotion ? .easeOut(duration: 0.2) : .spring(duration: 0.35, bounce: 0), value: talking)
        .sensoryFeedback(.impact(weight: .light), trigger: chrome.isOpen)
        .environment(chrome)
        .onAppear { chrome.reduceMotion = reduceMotion }
        .onChange(of: reduceMotion) { _, reduce in chrome.reduceMotion = reduce }
        .onChange(of: remy.talkNow, initial: true) { _, now in
            guard now else { return }
            remy.talkNow = false
            if !remy.voice.isOpen { remy.voice.toggle() }
        }
        .onChange(of: remy.feed) { _, feed in
            if case .item(let id) = chrome.opened, !feed.contains(where: { $0.id == id }) { chrome.closeCard() }
        }
        .alert(remy.notice ?? "", isPresented: Binding(get: { remy.notice != nil }, set: { if !$0 { remy.notice = nil } })) {
            Button("OK", role: .cancel) {}
        }
    }

    private var talking: Bool {
        let state = remy.previewVoice ?? remy.voice.state
        return state != .idle || remy.voice.isOpen
    }

    private func pan(_ state: UIGestureRecognizer.State, _ translation: CGFloat, _ velocity: CGFloat) {
        switch state {
        case .began:
            dragStart = chrome.grab()
        case .changed:
            guard let dragStart else { return }
            chrome.drag(from: dragStart, by: translation)
        default:
            guard dragStart != nil else { return }
            dragStart = nil
            chrome.release(velocity: velocity)
        }
    }

    @ViewBuilder private var page: some View {
        switch chrome.page {
        case .home: HomeView()
        case .calendar: CalendarPage()
        case .tasks: TasksPage()
        case .inbox: InboxPage()
        case .chat: ChatPage()
        case .devices: DevicesPage()
        case .memory: MemoryPage()
        case .activity: ActivityPage()
        case .settings: SettingsPage()
        }
    }

    @ViewBuilder private var card: some View {
        if let opened = chrome.opened {
            ZStack {
                Color.black.opacity(0.32)
                    .ignoresSafeArea()
                    .onTapGesture { chrome.closeCard() }
                    .accessibilityAddTraits(.isButton)
                    .accessibilityLabel("Close")
                switch opened {
                case .item(let id):
                    if let item = remy.feed.first(where: { $0.id == id }) {
                        ItemCard(item: item, close: chrome.closeCard)
                            .padding(16)
                            .transition(.scale(scale: 0.96).combined(with: .opacity))
                    }
                case .device(let id):
                    if let device = remy.devices.first(where: { $0.id == id }) {
                        DeviceCard(device: device, runs: remy.runs(on: device), status: remy.status(device), close: chrome.closeCard)
                            .padding(16)
                            .transition(.scale(scale: 0.96).combined(with: .opacity))
                    }
                }
            }
            .transition(.opacity)
            .environment(chrome)
        }
    }
}

/// The Mac's sidebar at phone size: the mark, the sections with their
/// counts, and Remy's status at the foot, which also starts a talk.
struct Sidebar: View {
    @Environment(Remy.self) private var remy
    @Environment(Chrome.self) private var chrome

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 10) {
                RemyCharacter().frame(width: 28, height: 28)
                Text("Remy").font(.runde(20, .semibold, relativeTo: .title3)).foregroundStyle(.ink)
            }
            .padding(.horizontal, 12)
            .frame(minHeight: 48)
            .padding(.bottom, 8)
            .accessibilityElement(children: .combine)
            .accessibilityAddTraits(.isHeader)
            ScrollView {
                VStack(spacing: 2) {
                    ForEach(Page.allCases) { page in row(page) }
                }
            }
            .scrollBounceBehavior(.basedOnSize)
            Button { remy.voice.toggle() } label: {
                HStack(spacing: 12) {
                    RemyCharacter(mood: status.listening ? .listening : .idle).frame(width: 30, height: 30)
                    VStack(alignment: .leading, spacing: 1) {
                        Text(status.title).font(.runde(16, .semibold, relativeTo: .callout)).foregroundStyle(.ink)
                        Text(status.place).font(.runde(14, relativeTo: .subheadline)).foregroundStyle(.muted)
                    }
                    Spacer(minLength: 0)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 10)
                .contentShape(.rect)
            }
            .buttonStyle(PressScale())
            .accessibilityLabel("\(status.title), \(status.place)")
            .accessibilityHint("Talk to Remy")
        }
        .padding(.horizontal, 12)
        .padding(.top, 8)
        .padding(.bottom, 4)
        .dynamicTypeSize(...DynamicTypeSize.accessibility2)
        .background(Color.sidebar.ignoresSafeArea())
        .overlay(alignment: .trailing) { Rectangle().fill(.hairline).frame(width: 1).ignoresSafeArea() }
    }

    private var status: (title: String, place: String, listening: Bool) {
        let mac = remy.devices.first { ($0.kind ?? "mac") == "mac" && $0.this != true }?.name ?? "Your Mac"
        switch remy.connection {
        case .online: return ("Listening for you", mac, true)
        case .connecting: return ("Connecting…", mac, false)
        case .offline, .signedOut: return ("Offline", mac, false)
        }
    }

    private func row(_ page: Page) -> some View {
        let on = chrome.page == page
        let count = count(page)
        return Button { chrome.go(page) } label: {
            HStack(spacing: 14) {
                Image(systemName: page.symbol)
                    .font(.system(size: 19, weight: .regular))
                    .frame(width: 26)
                Text(page.title).font(.runde(17, .medium)).lineLimit(1).minimumScaleFactor(0.75)
                Spacer(minLength: 8)
                if let count {
                    Text(count.text)
                        .font(.runde(15, relativeTo: .subheadline))
                        .monospacedDigit()
                        .foregroundStyle(count.bad ? Color.destructive : .muted)
                        .fixedSize()
                }
            }
            .foregroundStyle(on ? Color.ink : Color.ink.opacity(0.8))
            .padding(.horizontal, 12)
            .frame(minHeight: 46)
            .background(on ? Color.sidebarAccent : .clear, in: .rect(cornerRadius: 12))
            .contentShape(.rect)
        }
        .buttonStyle(PressScale())
        .accessibilityLabel(count.map { "\(page.title), \($0.text)" } ?? page.title)
        .accessibilityAddTraits(on ? .isSelected : [])
    }

    private func count(_ page: Page) -> (text: String, bad: Bool)? {
        switch page {
        case .tasks:
            let open = remy.tasks.filter { $0.done != true }.count
            return open > 0 ? (capped(open), false) : nil
        case .inbox:
            let forYou = remy.forYou.count
            return forYou > 0 ? (capped(forYou), false) : nil
        case .devices:
            let stuck = remy.working.values.filter { $0.stuck != nil }.count
            return stuck > 0 ? ("\(stuck) stuck", true) : nil
        default:
            return nil
        }
    }
}

/// A count as Home shows it: past 99 it's 99+.
func capped(_ count: Int) -> String { count > 99 ? "99+" : "\(count)" }

/// The top bar on every page: the sidebar at the left, Remy at the right,
/// and the page's title once its own heading has scrolled away.
struct TopBar: View {
    let title: String
    let showsTitle: Bool
    @Environment(Chrome.self) private var chrome

    var body: some View {
        HStack(spacing: 8) {
            Button { chrome.toggle() } label: {
                Image(systemName: "sidebar.left")
                    .font(.system(size: 19, weight: .medium))
                    .foregroundStyle(.ink)
                    .frame(width: 44, height: 44)
                    .contentShape(.circle)
            }
            .glassEffect(.regular.interactive(), in: .circle)
            .accessibilityLabel(chrome.isOpen ? "Hide sidebar" : "Show sidebar")
            Spacer(minLength: 0)
            Text(title)
                .font(.runde(17, .semibold, relativeTo: .headline))
                .foregroundStyle(.ink)
                .lineLimit(1)
                .opacity(showsTitle ? 1 : 0)
                .offset(y: showsTitle ? 0 : 4)
                .animation(.easeOut(duration: 0.2), value: showsTitle)
                .accessibilityHidden(!showsTitle)
            Spacer(minLength: 0)
            TalkButton()
        }
        .padding(.horizontal, 14)
        .frame(height: 52)
    }
}

/// Remy's mark in the top bar is the talk control: one tap opens Live.
struct TalkButton: View {
    @Environment(Remy.self) private var remy

    var body: some View {
        Button { remy.voice.toggle() } label: {
            RemyCharacter()
                .frame(width: 28, height: 28)
                .frame(width: 44, height: 44)
                .contentShape(.circle)
        }
        .glassEffect(.regular.interactive(), in: .circle)
        .sensoryFeedback(.impact(weight: .medium), trigger: remy.voice.isOpen)
        .accessibilityLabel("Talk to Remy")
    }
}

/// A page's scroll view, with the top bar over it and, on Home, the dither band.
struct PageScroll<Content: View>: View {
    let page: Page
    var band = false
    @ViewBuilder var content: Content
    @Environment(Remy.self) private var remy
    @State private var y: CGFloat = 0

    var body: some View {
        ZStack(alignment: .top) {
            Color.page.ignoresSafeArea()
            if band {
                DitherBand()
                    .offset(y: -max(y, 0))
                    .ignoresSafeArea(edges: .top)
            }
            ScrollView {
                content
                    .padding(.horizontal, 24)
                    .padding(.bottom, 32)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .onScrollGeometryChange(for: CGFloat.self) { $0.contentOffset.y + $0.contentInsets.top } action: { _, value in y = value }
            .refreshable { remy.load() }
            .safeAreaBar(edge: .top) { TopBar(title: page == .home ? "Today" : page.title, showsTitle: y > 48) }
            #if DEBUG
            .defaultScrollAnchor(ProcessInfo.processInfo.arguments.contains("-end") ? .bottom : .top)
            .onScrollGeometryChange(for: CGSize.self) { $0.contentSize } action: { _, size in
                if ProcessInfo.processInfo.arguments.contains("-measure") { print("measure \(page.rawValue) content \(Int(size.height))") }
            }
            #endif
        }
    }
}

/// A page's own heading, the size of the website's h2.
struct PageTitle: View {
    let text: String

    var body: some View {
        Text(text)
            .font(.runde(32, .semibold, relativeTo: .largeTitle))
            .tracking(-0.96)
            .foregroundStyle(.ink)
            .accessibilityAddTraits(.isHeader)
    }
}

#if DEBUG
extension Shell {
    /// `-page inbox` and `-side open|mid` at launch, for simulator stills.
    static func previewChrome(_ chrome: Chrome) {
        let arguments = ProcessInfo.processInfo.arguments
        func value(_ flag: String) -> String? {
            guard let at = arguments.firstIndex(of: flag), arguments.indices.contains(at + 1) else { return nil }
            return arguments[at + 1]
        }
        if let page = value("-page").flatMap(Page.init(rawValue:)) { chrome.page = page }
        if Remy.previewScene == "devices" { chrome.page = .devices }
        switch value("-side") {
        case "open": chrome.x = chrome.width
        case "mid": chrome.x = (chrome.width * 0.55).rounded()
        default: break
        }
    }
}
#endif
