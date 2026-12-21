import AppKit
import CoreImage.CIFilterBuiltins
import SwiftUI

/// First run's "Your devices" step and its model, over the brain's device
/// link (JARA-165): devices.link mints a 6-character code and a link page
/// for the QR, and the brain pushes the device list whenever one joins, so
/// each row ticks itself off. A code is renewed before it expires.
@MainActor
@Observable
final class DeviceLinks {
    enum Kind: String { case mac, windows, ios, tv }

    struct Device: Identifiable, Equatable {
        let id: String
        let kind: Kind?
        let name: String
        let this: Bool
    }

    struct Link: Equatable {
        let code: String
        let url: URL
        let expires: Date

        /// The code as people read it: two groups of three.
        var shown: String { code.count == 6 ? "\(code.prefix(3))-\(code.suffix(3))" : code }
    }

    enum Row: String, CaseIterable, Identifiable {
        case mac, iphone, computer, tv
        var id: String { rawValue }
    }

    static let prefix = "onboarding-devices"

    private(set) var devices: [Device] = []
    private(set) var link: Link?
    /// Why there's no code right now, in one quiet line.
    private(set) var note: String?
    var selected = Row.iphone

    @ObservationIgnored var send: (_ message: [String: Any], _ failed: @escaping () -> Void) -> Void = { _, failed in failed() }
    @ObservationIgnored var now: () -> Date = Date.init
    @ObservationIgnored var patience: Duration = .seconds(12)
    @ObservationIgnored private var asked: String?
    @ObservationIgnored private var renew: Task<Void, Never>?
    @ObservationIgnored private var answerWait: Task<Void, Never>?
    @ObservationIgnored private var count = 0

    /// Asks for the device list and a fresh code.
    func start() {
        send(["type": "devices.list", "id": Self.prefix + "-list"]) {}
        mint()
    }

    func stop(clearLink: Bool = false) {
        renew?.cancel()
        renew = nil
        answerWait?.cancel()
        answerWait = nil
        asked = nil
        if clearLink { link = nil }
    }

    func mint() {
        guard asked == nil else { return }
        renew?.cancel()
        renew = nil
        count += 1
        let id = "\(Self.prefix)-link-\(count)"
        asked = id
        note = nil
        answerWait = Task { [weak self] in
            try? await Task.sleep(for: self?.patience ?? .seconds(12))
            guard !Task.isCancelled, let self, self.asked == id else { return }
            self.noCode("Codes aren't available right now. Add devices later in Home.")
        }
        send(["type": "devices.link", "id": id]) { [weak self] in
            guard let self, self.asked == id else { return }
            self.noCode("Remy can't reach its home.")
        }
    }

    /// The asked-for code isn't coming: take down the last one, which is about to run out, and say why.
    private func noCode(_ why: String) {
        asked = nil
        answerWait?.cancel()
        link = nil
        note = why
    }

    /// Whether a device already covers the row.
    func added(_ row: Row) -> Bool {
        switch row {
        case .mac: true
        case .iphone: devices.contains { $0.kind == .ios }
        case .computer: devices.contains { !$0.this && ($0.kind == .windows || $0.kind == .mac) }
        case .tv: false
        }
    }

    /// Whether any device besides this Mac was added during the step.
    func anyAdded(tv: TVPairing) -> Bool {
        if case .connected = tv.state { return true }
        return added(.iphone) || added(.computer)
    }

    /// The newest device on the row, by name.
    func name(_ row: Row) -> String? {
        switch row {
        case .mac: devices.first { $0.this }?.name
        case .iphone: devices.last { $0.kind == .ios }?.name
        case .computer: devices.last { !$0.this && ($0.kind == .windows || $0.kind == .mac) }?.name
        case .tv: nil
        }
    }

    /// A brain message. Returns true when it answers this step alone.
    @discardableResult
    func fromBrain(_ message: [String: Any]) -> Bool {
        let id = message["id"] as? String
        switch message["type"] as? String {
        case "devices":
            devices = (message["devices"] as? [[String: Any]] ?? []).compactMap { entry in
                guard let id = entry["id"] as? String else { return nil }
                return Device(id: id, kind: (entry["kind"] as? String).flatMap(Kind.init(rawValue:)), name: entry["name"] as? String ?? "New device",
                              this: entry["this"] as? Bool ?? false)
            }
        case "devices.link":
            guard let id, id == asked else { break }
            if let code = message["code"] as? String, let page = (message["url"] as? String).flatMap(URL.init(string:)), page.scheme == "https", page.host?.isEmpty == false {
                asked = nil
                answerWait?.cancel()
                let expires = (message["expires_at"] as? Double).map { Date(timeIntervalSince1970: $0 / 1000) } ?? now().addingTimeInterval(600)
                link = Link(code: code, url: page, expires: expires)
                note = nil
                schedule(expires)
            } else {
                let why = switch message["error"] as? String {
                case "rate_limited": "Too many codes requested. Try again later."
                case "no_account": "Sign in first, then add your devices."
                default: "Codes aren't available right now. Add devices later in Home."
                }
                noCode(why)
            }
        case "error":
            guard let id, id == asked else { break }
            noCode("Codes aren't available right now. Add devices later in Home.")
        default:
            break
        }
        return id?.hasPrefix(Self.prefix) == true
    }

    /// A fresh code 15 s before this one runs out.
    private func schedule(_ expires: Date) {
        renew?.cancel()
        let wait = max(expires.timeIntervalSince(now()) - 15, 5)
        renew = Task { [weak self] in
            try? await Task.sleep(for: .seconds(wait))
            guard !Task.isCancelled else { return }
            self?.mint()
        }
    }
}

/// Whether the event being handled came from a person's own mouse or
/// keyboard. An event another process posts carries that process's id.
enum HardwareTap {
    static func isPhysical(_ event: NSEvent?) -> Bool {
        guard let event, [.leftMouseDown, .leftMouseUp, .keyDown].contains(event.type),
              let source = event.cgEvent else { return false }
        return source.getIntegerValueField(.eventSourceUnixProcessID) == 0
    }
}

enum QRCode {
    static func image(_ text: String) -> CGImage? {
        let filter = CIFilter.qrCodeGenerator()
        filter.message = Data(text.utf8)
        filter.correctionLevel = "M"
        guard let output = filter.outputImage else { return nil }
        return CIContext().createCGImage(output, from: output.extent)
    }
}

/// The step's panel: the devices on the left, ticking themselves off, and
/// what to do for the selected one on the right. Home's Add a device panel
/// shows the same.
struct DevicesStage: View {
    static let width: CGFloat = 456
    /// The iPhone row, where the demo cursor presses.
    static let target = CGPoint(x: 80, y: 86)

    @Bindable var links: DeviceLinks
    let tv: TVPairing
    let tvEnabled: Bool
    /// How far the demo cursor has pressed the iPhone row.
    let press: Double

    var body: some View {
        HStack(alignment: .top, spacing: 8) {
            VStack(spacing: 6) {
                ForEach(rows) { row in rowView(row) }
            }
            .frame(width: 196)
            panel
                .padding(14)
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
                .modifier(DeviceTile())
        }
        .frame(width: Self.width, height: 226)
    }

    private var rows: [DeviceLinks.Row] {
        DeviceLinks.Row.allCases.filter { $0 != .tv || tvEnabled }
    }

    private func done(_ row: DeviceLinks.Row) -> Bool {
        if row == .tv, case .connected = tv.state { return true }
        return links.added(row)
    }

    private func rowView(_ row: DeviceLinks.Row) -> some View {
        let selected = links.selected == row
        return Button {
            links.selected = row
            if row == .tv, tv.state == .idle { tv.start() }
        } label: {
            HStack(spacing: 9) {
                Image(systemName: symbol(row))
                    .font(.system(size: 15))
                    .frame(width: 22)
                VStack(alignment: .leading, spacing: 1) {
                    Text(title(row)).font(.system(size: 12, weight: .semibold)).lineLimit(1)
                    Text(subtitle(row)).font(.system(size: 10.5)).foregroundStyle(.secondary).lineLimit(1)
                }
                Spacer(minLength: 0)
                if done(row) {
                    Image(systemName: "checkmark").font(.system(size: 11, weight: .semibold)).foregroundStyle(.green)
                }
            }
            .padding(.horizontal, 10)
            .frame(height: 52)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .background(row == .iphone && press > 0 ? Color.primary.opacity(0.06 * min(press, 1)) : .clear, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .modifier(DeviceTile())
        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Color.accentColor, lineWidth: selected ? 2 : 0))
        .accessibilityLabel("\(title(row)), \(subtitle(row))")
    }

    private func symbol(_ row: DeviceLinks.Row) -> String {
        switch row {
        case .mac: "laptopcomputer"
        case .iphone: "iphone"
        case .computer: "desktopcomputer"
        case .tv: "tv"
        }
    }

    private func title(_ row: DeviceLinks.Row) -> String {
        switch row {
        case .mac: "This Mac"
        case .iphone: "iPhone"
        case .computer: "PC or another Mac"
        case .tv: "TV"
        }
    }

    private func subtitle(_ row: DeviceLinks.Row) -> String {
        switch row {
        case .mac: links.name(.mac) ?? Host.current().localizedName ?? "Ready"
        case .iphone: links.name(.iphone) ?? "Scan a code"
        case .computer: links.name(.computer) ?? "Type a code"
        case .tv:
            switch tv.state {
            case .connected(let found), .needsDebugging(let found), .needsCode(let found, _), .waitingForAllow(let found): found.name
            default: "Finds it on your Wi-Fi"
            }
        }
    }

    @ViewBuilder private var panel: some View {
        rowPanel
    }

    @ViewBuilder private var rowPanel: some View {
        switch links.selected {
        case .mac:
            heading("This Mac", "Remy works here already.", done: true)
        case .iphone:
            if let name = links.name(.iphone) {
                heading("\(name) added", "It joined your home. Remy works there now.", done: true)
            } else {
                VStack(alignment: .leading, spacing: 8) {
                    heading("Add your iPhone", "Point the iPhone’s camera here, then tap Open in Remy. The code fills itself in.")
                    code(size: 96, showCode: false)
                }
            }
        case .computer:
            if let name = links.name(.computer) {
                heading("\(name) added", "It joined your home. Remy works there now.", done: true)
            } else {
                VStack(alignment: .leading, spacing: 8) {
                    heading("Add a PC or another Mac", "Open Remy on it and type this where it asks for a code.")
                    HStack(spacing: 12) {
                        code(size: 64, showCode: true)
                    }
                }
            }
        case .tv:
            TVPanel(tv: tv) {
                links.selected = rows.first { !done($0) } ?? .mac
            }
        }
    }

    @ViewBuilder private func code(size: CGFloat, showCode: Bool) -> some View {
        if let link = links.link {
            HStack(alignment: .center, spacing: 12) {
                if let image = QRCode.image(link.url.absoluteString) {
                    Image(decorative: image, scale: 1)
                        .interpolation(.none)
                        .resizable()
                        .frame(width: size, height: size)
                        .padding(5)
                        .background(.white, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                        .accessibilityLabel("Code for your iPhone")
                }
                if showCode {
                    VStack(alignment: .leading, spacing: 5) {
                        Text(link.shown)
                            .font(.system(size: 20, weight: .semibold, design: .monospaced))
                            .tracking(2)
                            .textSelection(.enabled)
                        Text("Good for 10 minutes.").font(.system(size: 10.5)).foregroundStyle(.secondary)
                    }
                }
            }
        } else if let note = links.note {
            VStack(alignment: .leading, spacing: 6) {
                Text(note).font(.system(size: 11)).foregroundStyle(.secondary)
                Button("Get a new code") { links.mint() }.controlSize(.small)
            }
        } else {
            ProgressView().controlSize(.small)
        }
    }

    private func heading(_ title: String, _ line: String, done: Bool = false) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 5) {
                Text(title).font(.system(size: 13, weight: .semibold)).lineLimit(1).truncationMode(.middle)
                if done { Image(systemName: "checkmark").font(.system(size: 11, weight: .semibold)).foregroundStyle(.green) }
            }
            Text(line).font(.system(size: 11)).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
        }
    }
}

/// The TV row's panel, rendering TVPairing's state in JARA-128's words:
/// text only, each one-time step numbered with its menu path in bold, and a
/// live line saying what Remy is waiting for.
private struct TVPanel: View {
    let tv: TVPairing
    let done: () -> Void
    @State private var address = ""
    @State private var code = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            switch tv.state {
            case .idle, .searching:
                title("TV")
                waiting("Looking on your Wi-Fi…")
            case .found(let tvs):
                title("Which TV?")
                ForEach(tvs) { found in
                    Button(found.name) { tv.pick(found) }.controlSize(.small)
                }
            case .connecting(let found):
                title(found.name)
                waiting("Connecting…")
            case .needsDebugging(let found):
                title(found.name)
                steps(tv.steps(found, "needsDebugging"))
                waiting(found.brand == .roku ? "Waiting for Control by mobile apps…" : "Waiting for ADB debugging…")
            case .needsCode(let found, let length):
                title(found.name)
                steps(tv.steps(found, "needsCode"))
                HStack(spacing: 6) {
                    TextField(String(repeating: "0", count: length), text: $code)
                        .textFieldStyle(.roundedBorder)
                        .font(.system(size: 11, design: .monospaced))
                        .frame(width: 90)
                        .onSubmit { tv.enter(code: code) }
                    Button("Connect") { tv.enter(code: code) }
                        .controlSize(.small)
                        .disabled(code.count != length)
                }
            case .waitingForAllow(let found):
                title(found.name)
                steps(tv.steps(found, "waitingForAllow"))
                waiting("Waiting for OK on the TV…")
            case .connected(let found):
                HStack(spacing: 5) {
                    title(found.name)
                    Image(systemName: "checkmark").font(.system(size: 11, weight: .semibold)).foregroundStyle(.green)
                }
                Button("Done", action: done).controlSize(.small)
            case .notFound, .failed(nil, _):
                title("No TV found")
                Button("Search again") { tv.start() }.controlSize(.small)
                addressField
                if case .failed(nil, let why) = tv.state {
                    Text(why).font(.system(size: 11)).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                }
            case .failed(let found?, let why):
                title(found.name)
                Text(why).font(.system(size: 11)).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                HStack {
                    Button("Try again") { tv.pick(found) }
                    Button("Search again") { tv.start() }
                }
                .controlSize(.small)
            }
        }
    }

    private func title(_ text: String) -> some View {
        Text(text).font(.system(size: 13, weight: .semibold)).lineLimit(1).truncationMode(.middle)
    }

    private func steps(_ lines: [String]) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            ForEach(Array(lines.enumerated()), id: \.offset) { index, line in
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text("\(index + 1).").monospacedDigit().foregroundStyle(.secondary)
                    Text((try? AttributedString(markdown: line)) ?? AttributedString(line))
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
        .font(.system(size: 11))
    }

    private func waiting(_ text: String) -> some View {
        HStack(spacing: 6) {
            ProgressView().controlSize(.mini)
            Text(text)
        }
        .font(.system(size: 11))
        .foregroundStyle(.secondary)
        .accessibilityElement(children: .combine)
    }

    private var addressField: some View {
        HStack(spacing: 6) {
            Text("Address").font(.system(size: 11)).foregroundStyle(.secondary)
            TextField("192.168.1.20", text: $address)
                .accessibilityLabel("TV address")
                .textFieldStyle(.roundedBorder)
                .font(.system(size: 11, design: .monospaced))
                .frame(width: 120)
                .onSubmit { tv.pick(address: address) }
            Button("Connect") { tv.pick(address: address) }
                .controlSize(.small)
                .disabled(address.isEmpty)
        }
    }
}

private struct DeviceTile: ViewModifier {
    func body(content: Content) -> some View {
        content
            .background(Color(nsColor: .windowBackgroundColor), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Color.primary.opacity(0.1)))
            .shadow(color: .black.opacity(0.06), radius: 6, y: 2)
    }
}
