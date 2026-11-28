import AppKit
import LiveKitWebRTC
import SwiftUI

@MainActor
@Observable
final class Screens {
    struct Device: Identifiable, Equatable {
        let id: String
        let name: String
        let key: String
        let paired: Bool
        let canView: Bool
        let canSend: Bool
        let online: Bool

        var fingerprint: String { DeviceKey.fingerprint(of: key) }

        init?(_ value: JSONValue) {
            guard let id = value["id"]?.string, ScreenProof.deviceID(id), let key = value["key"]?.string,
                  ScreenProof.publicKey(key) != nil else { return nil }
            self.id = id
            self.key = key
            name = String((value["name"]?.string ?? "Device").prefix(80))
            paired = value["paired"]?.bool == true
            canView = value["can_view"]?.bool == true
            canSend = value["can_send"]?.bool == true
            online = value["online"]?.bool == true
        }
    }

    struct Ask {
        let session: String
        let viewer: String
        let name: String
        let expires: Date
    }

    private struct Pin: Codable {
        let key: String
        var mayView: Bool
    }

    private struct Session {
        let id: String
        let device: String
        let peer: ScreenPeer
        let sending: Bool
    }

    var send: (([String: Any], @escaping () -> Void) -> Void)?
    private(set) var devices: [Device] = []
    private(set) var ask: Ask?
    private(set) var note: String?
    private(set) var identityCode: String?
    private var pins: [String: Pin] = [:]
    private var session: Session?
    private var approved: Ask?
    private var deadline: Task<Void, Never>?
    private var prompt: NSPanel?
    private var panel: NSWindow?
    private var viewer: NSWindow?
    private var renderer: LKRTCMTLNSVideoView?
    private var remoteTrack: LKRTCVideoTrack?
    private var indicator: NSStatusItem?
    private var wakeObservers: [NSObjectProtocol] = []
    private var lockObserver: NSObjectProtocol?
    private var unlockObserver: NSObjectProtocol?
    private var viewerClose: NSObjectProtocol?
    private var pending: (id: String, device: String)?
    private var locked = false
    private var connected = false
    private var requestedSize = "full"

    init() {
        guard Services.screensStaging else { return }
        if let data = UserDefaults.standard.data(forKey: "screens.peer-pins") {
            pins = (try? JSONDecoder().decode([String: Pin].self, from: data)) ?? [:]
        }
        let workspace = NSWorkspace.shared.notificationCenter
        for name in [NSWorkspace.willSleepNotification, NSWorkspace.screensDidSleepNotification, NSWorkspace.sessionDidResignActiveNotification] {
            wakeObservers.append(workspace.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.stop() }
            })
        }
        let distributed = DistributedNotificationCenter.default()
        lockObserver = distributed.addObserver(forName: Notification.Name("com.apple.screenIsLocked"), object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated {
                self?.locked = true
                self?.stop()
            }
        }
        unlockObserver = distributed.addObserver(forName: Notification.Name("com.apple.screenIsUnlocked"), object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.locked = false }
        }
    }

    func connection(_ up: Bool) {
        connected = up
        if !up {
            stop(notify: false)
            pending = nil
            devices = []
        }
    }

    func open() {
        guard Services.screensStaging else { return }
        identityCode = DeviceKey.fingerprint()
        if panel == nil {
            panel = window(title: "Screens", width: 460, height: 390, content: ScreensPanel(screens: self))
        }
        NSApp.activate()
        panel?.makeKeyAndOrderFront(nil)
        refresh()
    }

    func refresh() {
        note = nil
        guard connected else {
            note = "This Mac isn’t connected to staging."
            return
        }
        transmit(["type": "screen.devices.get", "id": nextID()])
    }

    func verified(_ device: Device) -> Bool { pins[device.id]?.key == device.key }

    func trust(_ device: Device, code: String, event: NSEvent, share: Bool) {
        let normalized = code.uppercased().filter { !$0.isWhitespace && $0 != "-" }
        guard HardwareTap.isPhysical(event), connected, devices.contains(device), normalized == device.fingerprint.replacingOccurrences(of: "-", with: "") else {
            note = "The codes don’t match. Check the code on the other device."
            return
        }
        guard pins[device.id] == nil || verified(device) else {
            note = "This device’s key changed. Remove trust before checking its new code."
            return
        }
        guard !share || device.canView else { return }
        pins[device.id] = Pin(key: device.key, mayView: pins[device.id]?.mayView == true)
        savePins()
        if share {
            let id = nextID()
            pending = (id, device.id)
            transmit(["type": "screen.pair", "id": id, "device": device.id])
        } else {
            note = "Verified \(device.name)."
        }
    }

    func forget(_ device: Device) {
        pins[device.id] = nil
        savePins()
        if session?.device == device.id || ask?.viewer == device.id || approved?.viewer == device.id { stop() }
        if connected { transmit(["type": "screen.unpair", "id": nextID(), "device": device.id]) }
    }

    func watch(_ device: Device) {
        guard connected, device.canSend, device.online, verified(device), session == nil else { return }
        note = "Waiting for \(device.name) to allow sharing."
        transmit(["type": "screen.request", "id": nextID(), "device": device.id])
    }

    func answer(yes: Bool, event: NSEvent? = nil) {
        guard let ask else { return }
        if yes {
            guard HardwareTap.isPhysical(event), canCapture, ask.expires > Date(), pins[ask.viewer]?.mayView == true else { return }
            approved = ask
            expire(ask.session, at: ask.expires.addingTimeInterval(45))
        } else {
            deadline?.cancel()
        }
        self.ask = nil
        prompt?.close()
        prompt = nil
        transmit(["type": "screen.answer", "session": ask.session, "yes": yes])
    }

    func fromBrain(_ message: JSONValue) -> Bool {
        guard let type = message["type"]?.string else { return false }
        let id = message["id"]?.string ?? ""
        if type == "error", id.hasPrefix("mac-screens-"), Services.screensStaging {
            if pending?.id == id { pending = nil }
            note = message["detail"]?.string ?? "Screens couldn’t complete that request."
            return true
        }
        guard type.hasPrefix("screen.") else { return false }
        guard Services.screensStaging, connected else { return true }
        switch type {
        case "screen.devices":
            guard id.hasPrefix("mac-screens-") else { break }
            devices = (message["devices"]?.array ?? []).compactMap(Device.init)
        case "screen.paired":
            guard let pending, pending.id == id, let device = message["device"],
                  device["id"]?.string == pending.device, let key = device["key"]?.string,
                  var pin = pins[pending.device], key == pin.key else { break }
            self.pending = nil
            pin.mayView = true
            pins[pending.device] = pin
            savePins()
            refresh()
        case "screen.unpaired":
            refresh()
        case "screen.requested":
            note = message["detail"]?.string
        default:
            guard let id = message["session"]?.string, ScreenProof.sessionID(id) else { break }
            switch type {
            case "screen.ask": prepare(id, message)
            case "screen.start": start(id, message, sending: true)
            case "screen.view": start(id, message, sending: false)
            case "screen.signal":
                guard let session, session.id == id else { break }
                Task { await session.peer.receive(message) }
            case "screen.layout":
                guard let session, session.id == id, !session.sending else { break }
                layout(message["size"]?.string, corner: message["corner"]?.string)
                transmit(["type": "screen.state", "session": id, "state": requestedSize])
            case "screen.ended":
                if session?.id == id || ask?.session == id || approved?.session == id {
                    stop(notify: false)
                    note = message["reason"]?.string == "proof_invalid" ? "The other device couldn’t be verified." : "Screen sharing ended."
                }
            default: break
            }
        }
        return true
    }

    @objc func stopButton() { stop() }

    func stop(notify: Bool = true, reason: String? = nil) {
        let id = session?.id ?? ask?.session ?? approved?.session
        session?.peer.close()
        session = nil
        approved = nil
        ask = nil
        deadline?.cancel()
        deadline = nil
        prompt?.close()
        prompt = nil
        if let remoteTrack, let renderer { remoteTrack.remove(renderer) }
        remoteTrack = nil
        renderer = nil
        if let viewerClose { NotificationCenter.default.removeObserver(viewerClose) }
        viewerClose = nil
        viewer?.close()
        viewer = nil
        if let indicator { NSStatusBar.system.removeStatusItem(indicator) }
        indicator = nil
        guard notify, let id else { return }
        if let reason {
            transmit(["type": "screen.state", "session": id, "state": "ended", "reason": reason])
        } else {
            transmit(["type": "screen.stop", "session": id])
        }
    }

    private var canCapture: Bool { !locked && ScreenCapture.locallyAvailable }

    private func prepare(_ id: String, _ message: JSONValue) {
        guard ask?.session != id, approved?.session != id, session?.id != id else { return }
        guard session == nil, ask == nil, approved == nil, canCapture,
              let device = message["viewer"], let viewer = device["id"]?.string,
              pins[viewer]?.mayView == true, let expires = expiry(message, max: 60) else {
            transmit(["type": "screen.answer", "session": id, "yes": false])
            return
        }
        ask = Ask(session: id, viewer: viewer, name: String((device["name"]?.string ?? "Device").prefix(80)), expires: expires)
        expire(id, at: expires)
        let panel = NSPanel(contentRect: NSRect(x: 0, y: 0, width: 396, height: 160), styleMask: [.titled],
                            backing: .buffered, defer: false)
        panel.title = "Screen sharing"
        panel.level = .floating
        panel.isReleasedWhenClosed = false
        panel.sharingType = .none
        panel.contentView = NSHostingView(rootView: ScreenPrompt(screens: self))
        panel.center()
        prompt = panel
        NSApp.activate()
        panel.makeKeyAndOrderFront(nil)
    }

    private func start(_ id: String, _ message: JSONValue, sending: Bool) {
        guard session?.id != id else { return }
        func reject(_ reason: String) {
            if approved?.session == id || ask?.session == id { stop(notify: false) }
            transmit(["type": "screen.state", "session": id, "state": "ended", "reason": reason])
        }
        guard session == nil, ask == nil, !locked else { return reject("busy") }
        guard let other = message[sending ? "viewer" : "sender"], let device = other["id"]?.string,
              let pin = pins[device], other["key"]?.string == pin.key,
              sending ? canCapture && pin.mayView && approved?.session == id && approved?.viewer == device : approved == nil,
              let expires = expiry(message, max: 14_400) else { return reject("proof_invalid") }
        guard let peer = ScreenPeer(session: id, key: pin.key, sending: sending, servers: message["ice_servers"]?.array ?? [], signal: { [weak self] data in
            guard let self, session?.id == id else { return }
            transmit(data.merging(["type": "screen.signal", "session": id]) { _, new in new })
        }, failed: { [weak self] reason in
            guard let self, session?.id == id else { return }
            stop(reason: reason)
            note = reason == "proof_invalid" ? "The other device couldn’t be verified." : "The screen connection ended."
        }, received: { [weak self] track in
            guard let self, session?.id == id else { return }
            display(track, title: String((other["name"]?.string ?? "Screen").prefix(80)))
        }, connected: { [weak self] in
            guard let self, session?.id == id else { return }
            expire(id, at: expires)
        }) else { return reject("setup_failed") }
        session = Session(id: id, device: device, peer: peer, sending: sending)
        approved = nil
        expire(id, at: min(expires, Date().addingTimeInterval(40)))
        requestedSize = message["size"]?.string == "small" ? "small" : "full"
        if sending {
            indicator = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
            indicator?.button?.title = "Stop sharing"
            indicator?.button?.target = self
            indicator?.button?.action = #selector(stopButton)
            Task { await peer.offer() }
        } else {
            note = "Opening the screen…"
        }
    }

    private func display(_ track: LKRTCVideoTrack, title: String) {
        guard viewer == nil else { return }
        let view = LKRTCMTLNSVideoView(frame: .zero)
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 960, height: 600),
                              styleMask: [.titled, .closable, .resizable, .miniaturizable], backing: .buffered, defer: false)
        window.title = title
        window.isReleasedWhenClosed = false
        window.sharingType = .none
        window.contentView = view
        window.center()
        window.minSize = NSSize(width: 250, height: 155)
        renderer = view
        viewer = window
        remoteTrack = track
        track.add(view)
        viewerClose = NotificationCenter.default.addObserver(forName: NSWindow.willCloseNotification, object: window, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated {
                self?.viewer = nil
                self?.stop()
            }
        }
        layout(requestedSize, corner: nil)
        NSApp.activate()
        window.makeKeyAndOrderFront(nil)
        note = nil
    }

    private func layout(_ size: String?, corner: String?) {
        if let size { requestedSize = size == "small" ? "small" : "full" }
        guard let viewer, let screen = viewer.screen ?? NSScreen.main else { return }
        let area = screen.visibleFrame.insetBy(dx: 12, dy: 12)
        let small = requestedSize == "small"
        let width = small ? min(420, area.width) : area.width
        let height = small ? min(274, area.height) : area.height
        let x = small && corner?.hasSuffix("left") != true ? area.maxX - width : area.minX
        let y = small && corner?.hasPrefix("top") == true ? area.maxY - height : area.minY
        viewer.level = small ? .floating : .normal
        viewer.setFrame(NSRect(x: x, y: y, width: width, height: height), display: true)
    }

    private func expiry(_ message: JSONValue, max: TimeInterval) -> Date? {
        guard let millis = message["expires"]?.integer else { return nil }
        let now = Date()
        let expires = Date(timeIntervalSince1970: Double(millis) / 1_000)
        return expires > now ? min(expires, now.addingTimeInterval(max)) : nil
    }

    private func expire(_ id: String, at time: Date) {
        deadline?.cancel()
        deadline = Task { [weak self] in
            try? await Task.sleep(for: .seconds(max(0, time.timeIntervalSinceNow)))
            guard !Task.isCancelled, let self, session?.id == id || approved?.session == id || ask?.session == id else { return }
            stop()
        }
    }

    private func savePins() {
        UserDefaults.standard.set(try? JSONEncoder().encode(pins), forKey: "screens.peer-pins")
    }

    private func nextID() -> String { "mac-screens-" + UUID().uuidString }

    private func transmit(_ message: [String: Any]) {
        send?(message) { [weak self] in
            self?.connection(false)
            self?.note = "The staging connection ended."
        }
    }

    private func window(title: String, width: CGFloat, height: CGFloat, content: some View) -> NSWindow {
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: width, height: height),
                              styleMask: [.titled, .closable, .resizable], backing: .buffered, defer: false)
        window.title = title
        window.sharingType = .none
        window.isReleasedWhenClosed = false
        window.contentView = NSHostingView(rootView: content)
        window.center()
        return window
    }
}

private struct ScreenPrompt: View {
    let screens: Screens

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if let ask = screens.ask {
                Text("Share this Mac with \(ask.name)?").font(.headline).lineLimit(2)
                Text("They can see your screen, but can’t hear or control it.").foregroundStyle(.secondary)
                HStack {
                    Spacer()
                    Button("Don’t share") { screens.answer(yes: false) }.keyboardShortcut(.cancelAction)
                    ScreenPhysicalButton(title: "Share screen") { screens.answer(yes: true, event: $0) }
                }
            }
        }
        .padding(20)
        .frame(width: 396, alignment: .leading)
    }
}

private struct ScreensPanel: View {
    let screens: Screens
    @State private var selected: Screens.Device?
    @State private var allowViewing = false
    @State private var code = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text("Your devices").font(.headline)
                Spacer()
                Button("Refresh") { screens.refresh() }
            }
            if let identity = screens.identityCode {
                Text("This Mac’s code: \(identity)").font(.callout.monospaced()).textSelection(.enabled)
            }
            List(screens.devices) { device in
                HStack {
                    VStack(alignment: .leading) {
                        Text(device.name).lineLimit(1)
                        Text(device.online ? "Online" : "Offline").font(.caption).foregroundStyle(.secondary)
                    }
                    Spacer()
                    if screens.verified(device) {
                        if device.canSend && device.online {
                            Button("View") { screens.watch(device) }
                        }
                        if device.canView && !device.paired {
                            Button("Allow viewing…") { select(device, share: true) }
                        }
                        Button("Remove trust") { screens.forget(device) }
                    } else {
                        Button("Verify…") { select(device) }
                    }
                }
                .buttonStyle(.borderless)
            }
            if let selected {
                Text("Enter the code shown on \(selected.name).").font(.callout).lineLimit(2)
                HStack {
                    TextField("Device code", text: $code).font(.body.monospaced())
                    Button("Cancel") { self.selected = nil }
                    ScreenPhysicalButton(title: allowViewing ? "Allow viewing" : "Verify") { event in
                        screens.trust(selected, code: code, event: event, share: allowViewing)
                        if screens.verified(selected) { self.selected = nil }
                    }
                }
            }
            if let note = screens.note { Text(note).font(.callout).foregroundStyle(.secondary) }
        }
        .padding(16)
        .frame(minWidth: 440, minHeight: 310)
    }

    private func select(_ device: Screens.Device, share: Bool = false) {
        code = ""
        selected = device
        allowViewing = share
    }
}

private struct ScreenPhysicalButton: NSViewRepresentable {
    let title: String
    let action: (NSEvent) -> Void

    func makeNSView(context: Context) -> DeviceJoinAllowButton {
        let button = DeviceJoinAllowButton(frame: .zero)
        button.bezelStyle = .rounded
        return button
    }

    func updateNSView(_ button: DeviceJoinAllowButton, context: Context) {
        button.title = title
        button.onAllow = action
    }

    func sizeThatFits(_ proposal: ProposedViewSize, nsView: DeviceJoinAllowButton, context: Context) -> CGSize? {
        nsView.intrinsicContentSize
    }
}
