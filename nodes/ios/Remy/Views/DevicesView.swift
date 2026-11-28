import RemyKit
import SwiftUI

/// Devices: every device in the home drawn as itself with its state. A
/// device opens as a centred card with what Remy is doing there, Stop, and
/// Remove for any device but this one.
struct DevicesPage: View {
    @Environment(Remy.self) private var remy
    @Environment(Chrome.self) private var chrome

    var body: some View {
        PageScroll(page: .devices) {
            VStack(alignment: .leading, spacing: 0) {
                PageTitle(text: "Devices").padding(.top, 4).padding(.bottom, 14)
                if remy.devices.isEmpty {
                    Text(remy.connection == .online ? "No devices" : "Offline").font(.runde(16, relativeTo: .callout)).foregroundStyle(.faint)
                }
                ForEach(Array(devices.enumerated()), id: \.element.id) { index, device in
                    if index > 0 { Hairline(inset: 72) }
                    Button { chrome.open(.device(device.id)) } label: { row(device) }
                        .buttonStyle(PressScale())
                }
            }
        }
    }

    /// The Mac first, then the rest by name, this iPhone last.
    private var devices: [Device] {
        remy.devices.sorted { (rank($0), $0.name) < (rank($1), $1.name) }
    }

    private func rank(_ device: Device) -> Int {
        if device.this == true { return 2 }
        return (device.kind ?? "mac") == "mac" ? 0 : 1
    }

    private func row(_ device: Device) -> some View {
        let status = remy.status(device)
        let stuck = remy.runs(on: device).contains { $0.work.stuck != nil }
        return HStack(spacing: 14) {
            DeviceArt(kind: device.kind ?? "mac", working: !remy.runs(on: device).isEmpty, online: device.online)
                .frame(width: 58)
            VStack(alignment: .leading, spacing: 2) {
                Text(device.name).font(.runde(17, .semibold, relativeTo: .body)).foregroundStyle(.ink).lineLimit(2)
                Text(status).font(.runde(15, relativeTo: .subheadline)).foregroundStyle(stuck ? Color.coral : .muted).lineLimit(2)
            }
            Spacer(minLength: 0)
        }
        .padding(.vertical, 12)
        .contentShape(.rect)
        .accessibilityElement(children: .combine)
        .accessibilityHint("Opens it")
    }
}

extension Remy {
    /// The runs this iPhone asked for that act on the device.
    func runs(on device: Device) -> [Run] {
        let prefix = Self.prefix(device.kind)
        return sortedWork.filter { $0.work.device == prefix }
    }

    /// The Mac Devices tab's status strings (nodes/mac/Home/src/lib/devices.ts).
    func status(_ device: Device) -> String {
        if device.this == true { return "This iPhone" }
        if connection != .online { return "Can't check" }
        let on = runs(on: device)
        let stuck = on.filter { $0.work.stuck != nil }
        if on.count == 1, let one = stuck.first { return "Stuck · " + (one.work.label ?? Work.reason(one.work.stuck ?? "")) }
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
    let runs: [Remy.Run]
    let status: String
    let close: () -> Void
    @State private var removing = false
    @State private var unfolded: String?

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
                        .frame(width: 44, height: 44)
                        .contentShape(.circle)
                }
                .accessibilityLabel("Close")
            }
            VStack(alignment: .leading, spacing: 2) {
                Text(device.name).font(.runde(24, .semibold, relativeTo: .title2)).tracking(-0.7).foregroundStyle(.ink)
                Text(status).font(.runde(17)).foregroundStyle(.muted)
            }
            if !runs.isEmpty {
                VStack(alignment: .leading, spacing: 0) {
                    SectionHead(title: "Working on")
                    ForEach(Array(runs.enumerated()), id: \.element.id) { index, run in
                        if index > 0 { Hairline() }
                        WorkLine(id: run.id, work: run.work, unfolded: $unfolded)
                    }
                }
            }
            if device.this != true {
                if removing {
                    HStack(spacing: 6) {
                        Text("Remove \(device.name)?").font(.runde(15, .medium, relativeTo: .subheadline)).foregroundStyle(.ink).lineLimit(2)
                        Spacer(minLength: 6)
                        Button("Cancel") { withAnimation(.snappy(duration: 0.2)) { removing = false } }
                            .buttonStyle(QuietButtonStyle())
                        Button("Remove") { if remy.remove(device) { close() } }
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
        .padding(22)
        .background(.card, in: .rect(cornerRadius: 24))
        .overlay(RoundedRectangle(cornerRadius: 24).strokeBorder(.hairline))
        .shadow(color: .black.opacity(0.2), radius: 30, y: 14)
    }
}
