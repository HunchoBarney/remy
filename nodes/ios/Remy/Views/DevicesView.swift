import RemyKit
import SwiftUI

/// Devices, the Mac Home's tab on the phone: every device in the home drawn
/// as itself with its state. A device opens as a centred card with what
/// Remy is doing there, Stop, and Remove for any device but this one.
struct DevicesView: View {
    @Environment(Remy.self) private var remy
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var opened: String?
    @Namespace private var cards

    var body: some View {
        ZStack(alignment: .top) {
            Color.page.ignoresSafeArea()
            DitherBand().ignoresSafeArea(edges: .top)
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    HStack(spacing: 10) {
                        RemyCharacter().frame(width: 30, height: 30)
                        Text("Remy").font(.title3.weight(.semibold)).foregroundStyle(.ink)
                    }
                    .padding(.top, 4)
                    .padding(.bottom, 14)
                    Text("Devices")
                        .font(.system(size: 34, weight: .bold))
                        .tracking(-0.7)
                        .foregroundStyle(.ink)
                        .padding(.bottom, 8)
                    if remy.devices.isEmpty {
                        Text(remy.connection == .online ? "No devices" : "Offline").font(.subheadline).foregroundStyle(.faint)
                    }
                    ForEach(devices) { device in
                        Button { open(device) } label: { row(device) }
                            .buttonStyle(PressScale())
                            .matchedGeometryEffect(id: opened == device.id ? device.id + "#row" : device.id, in: cards)
                            .opacity(opened == device.id ? 0 : 1)
                    }
                }
                .padding(.horizontal, 20)
                .padding(.bottom, 24)
            }
            .refreshable { remy.load() }
            .safeAreaBar(edge: .bottom) { TalkBar() }
            if let id = opened, let device = remy.devices.first(where: { $0.id == id }) {
                Color.black.opacity(0.32)
                    .ignoresSafeArea()
                    .onTapGesture { close() }
                    .transition(.opacity)
                DeviceCard(device: device, runs: runs(on: device), status: status(device), close: close)
                    .matchedGeometryEffect(id: id, in: cards)
                    .padding(16)
                    .frame(maxHeight: .infinity)
                    .transition(.opacity)
                    .zIndex(1)
            }
        }
        .toolbarVisibility(opened == nil ? .automatic : .hidden, for: .tabBar)
    }

    /// This device first, then the rest by name.
    private var devices: [Device] {
        remy.devices.sorted { ($0.this == true ? 0 : 1, $0.name) < ($1.this == true ? 0 : 1, $1.name) }
    }

    private func open(_ device: Device) {
        withAnimation(reduceMotion ? .easeOut(duration: 0.2) : .spring(duration: 0.4, bounce: 0.12)) { opened = device.id }
    }

    private func close() {
        withAnimation(reduceMotion ? .easeOut(duration: 0.2) : .spring(duration: 0.35, bounce: 0.12)) { opened = nil }
    }

    private func row(_ device: Device) -> some View {
        HStack(spacing: 14) {
            DeviceArt(kind: device.kind ?? "mac", working: !runs(on: device).isEmpty, online: device.online)
                .frame(width: 72)
            VStack(alignment: .leading, spacing: 2) {
                Text(device.name).font(.body.weight(.semibold)).foregroundStyle(.ink).lineLimit(1)
                Text(status(device)).font(.subheadline).foregroundStyle(.muted).lineLimit(1)
            }
            Spacer(minLength: 0)
        }
        .padding(14)
        .homeCard()
        .contentShape(.rect)
        .accessibilityElement(children: .combine)
    }

    /// The runs this iPhone asked for that act on the device.
    private func runs(on device: Device) -> [(id: String, work: Remy.Work)] {
        let prefix = Self.prefix(device.kind)
        return remy.working.filter { $0.value.device == prefix }.map { ($0.key, $0.value) }.sorted { $0.work.startedAt < $1.work.startedAt }
    }

    /// The Mac Devices tab's status strings (nodes/mac/Home/src/lib/devices.ts).
    private func status(_ device: Device) -> String {
        if device.this == true { return "This iPhone" }
        if remy.connection != .online { return "Can't check" }
        let on = runs(on: device)
        let stuck = on.filter { $0.work.stuck != nil }
        if on.count == 1, let one = stuck.first { return "Stuck · " + (one.work.label ?? one.work.step) }
        if !on.isEmpty { return stuck.isEmpty ? "\(on.count) working" : "\(on.count) working · \(stuck.count) stuck" }
        guard device.online else {
            guard let seen = device.seenAt?.brainDate else { return "Asleep" }
            let minutes = max(1, Int(Date.now.timeIntervalSince(seen) / 60))
            let ago = minutes < 60 ? "\(minutes) min" : minutes < 1440 ? "\(minutes / 60) h" : "\(minutes / 1440) d"
            return "Asleep · \(ago) ago"
        }
        return "Online"
    }

    /// A device's kind as the prefix a run's status names it by.
    static func prefix(_ kind: String?) -> String {
        switch kind {
        case "windows", "pc": "pc"
        case "ios", "iphone": "iphone"
        case "tv": "tv"
        default: "mac"
        }
    }
}

/// One device opened: drawn large, its state, what Remy is doing there with
/// Stop, and Remove, confirmed in place.
struct DeviceCard: View {
    @Environment(Remy.self) private var remy
    let device: Device
    let runs: [(id: String, work: Remy.Work)]
    let status: String
    let close: () -> Void
    @State private var removing = false

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            HStack(alignment: .top) {
                DeviceArt(kind: device.kind ?? "mac", working: !runs.isEmpty, online: device.online)
                    .frame(width: 120)
                Spacer()
                Button(action: close) {
                    Image(systemName: "xmark")
                        .font(.footnote.weight(.bold))
                        .foregroundStyle(.muted)
                        .frame(width: 30, height: 30)
                        .background(.well, in: .circle)
                }
                .accessibilityLabel("Close")
            }
            VStack(alignment: .leading, spacing: 2) {
                Text(device.name).font(.title3.weight(.semibold)).foregroundStyle(.ink)
                Text(status).font(.subheadline).foregroundStyle(.muted)
            }
            if !runs.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    Text("Working on").sectionTitle()
                    ForEach(runs, id: \.id) { run in WorkRow(id: run.id, work: run.work) }
                }
            }
            if device.this != true {
                if removing {
                    HStack(spacing: 6) {
                        Text("Remove \(device.name)?").font(.subheadline.weight(.medium)).foregroundStyle(.ink).lineLimit(1)
                        Spacer(minLength: 6)
                        Button("Cancel") { withAnimation(.snappy(duration: 0.2)) { removing = false } }
                            .buttonStyle(QuietButtonStyle())
                        Button("Remove") { remy.remove(device); close() }
                            .buttonStyle(RaisedButtonStyle())
                    }
                    .transition(.opacity)
                } else {
                    Button("Remove…") { withAnimation(.snappy(duration: 0.2)) { removing = true } }
                        .buttonStyle(QuietButtonStyle())
                        .foregroundStyle(.destructive)
                }
            }
        }
        .padding(18)
        .background(.card, in: .rect(cornerRadius: 16))
        .overlay(RoundedRectangle(cornerRadius: 16).strokeBorder(.hairline))
        .shadow(color: .black.opacity(0.2), radius: 30, y: 14)
    }
}
