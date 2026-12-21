import Foundation
import Network
import os

/// Where Remy keeps its adb key. Live it's the Keychain; tests keep it in memory.
protocol TVKeyStore: Sendable {
    func load() -> ADBKey?
    func save(_ key: ADBKey) -> Bool
}

struct KeychainTVKeys: TVKeyStore {
    static let account = "tv.adbkey"
    func load() -> ADBKey? {
        Keychain.read(Self.account).flatMap { Data(base64Encoded: $0) }.flatMap { try? ADBKey(pkcs1: $0) }
    }
    func save(_ key: ADBKey) -> Bool { Keychain.write(Self.account, key.pkcs1.base64EncodedString()) }
}

/// The live TV: one adb connection kept open between calls. It finds the TV at its saved address, by its Bonjour name
/// when the address changed, and reconnects after the TV slept or dropped the connection.
actor TVLink: TVShell {
    static let shared = TVLink()
    private static let log = Logger(subsystem: "com.karanvirkang.remy", category: "tv")

    private let defaults: UserDefaults
    private let keys: TVKeyStore
    private let dial: @Sendable (String) async throws -> ADBTransport
    private let discover: @Sendable (_ service: String?) async -> (host: String, service: String)?
    private let wakeOnLAN: @Sendable (_ mac: String, _ host: String) -> Void
    private let macAddress: @Sendable (_ host: String) -> String?
    private var session: ADBSession?
    private var connecting: Task<ADBSession, Error>?
    private var key: ADBKey?

    init(defaults: UserDefaults = .standard, keys: TVKeyStore = KeychainTVKeys(),
         dial: @escaping @Sendable (String) async throws -> ADBTransport = { try await TCPTransport.open(host: $0) },
         discover: @escaping @Sendable (String?) async -> (host: String, service: String)? = { await TVDiscovery.find($0) },
         wakeOnLAN: @escaping @Sendable (String, String) -> Void = { WakeOnLAN.send(mac: $0, near: $1) },
         macAddress: @escaping @Sendable (String) -> String? = { WakeOnLAN.mac(of: $0) }) {
        (self.defaults, self.keys, self.dial, self.discover, self.wakeOnLAN, self.macAddress) = (defaults, keys, dial, discover, wakeOnLAN, macAddress)
    }

    func shell(_ command: String) async throws -> String {
        String(decoding: try await run("shell:" + command), as: UTF8.self)
    }

    func screenShell(_ command: String, authorize: @escaping TVScreens.Authorization) async throws -> String {
        String(decoding: try await run("shell:" + command, authorize: authorize), as: UTF8.self)
    }

    func screencap() async throws -> Data {
        try await run("exec:screencap -p", timeout: .seconds(20), limit: 48 << 20)
    }

    /// Connects to the TV at `host` (or the saved one) and remembers it. A new address is saved, with the MAC it's
    /// pinned to, only once a Fire TV there has checked Remy's key, so a wrong or failed address changes nothing.
    func setup(host: String?, promptWait: Duration, replacing: Bool = false) async throws -> String {
        try await setup(host: host, promptWait: promptWait, replacing: replacing, prompted: nil)
    }

    /// Setup, telling `prompted` when the TV at the new address shows its Allow prompt.
    private func setup(host: String?, promptWait: Duration, replacing: Bool, prompted: (@Sendable () -> Void)?, picked: TVFound? = nil) async throws -> String {
        await drop()
        let session: ADBSession
        if let host, replacing || host != defaults.string(forKey: "tv.host") {
            guard TV.cleanHost(host) == host else { throw TVError.notTheTV(host) }
            let transport: ADBTransport
            do { transport = try await dial(host) } catch { throw TVError(error, host: host) }
            let (made, mac) = try await handshake(transport, host: host, pinned: nil, promptWait: promptWait, offered: prompted)
            guard Self.model(await made.banner)?.hasPrefix("AFT") == true else {
                await made.close()
                throw TVError.notTheTV(host)
            }
            try TVPairingSlot.replace(defaults) {
                try Task.checkCancellation()
                defaults.set(host, forKey: "tv.host")
                defaults.set(TVFound.Brand.fireTV.rawValue, forKey: "tv.brand")
                defaults.set(picked?.name, forKey: "tv.name")
                defaults.set(picked?.service, forKey: "tv.service")
                defaults.set(mac, forKey: "tv.mac")
            }
            self.session = made
            session = made
        } else {
            session = try await connected(promptWait: promptWait)
        }
        let model = Self.model(await session.banner)
        let (address, revision) = TVPairingSlot.withRevision(defaults) { (defaults.string(forKey: "tv.host") ?? "", $0) }
        if defaults.string(forKey: "tv.service") == nil, let found = await discover(nil), found.host == address {
            TVPairingSlot.withRevision(defaults) { current in
                if current == revision, current != nil { defaults.set(found.service, forKey: "tv.service") }
            }
        }
        return "the Fire TV at \(address)" + (model.map { " (\($0))" } ?? "")
    }

    /// Pairs with the TV he picked in setup, which is his yes to replacing a TV pinned at that address: connects as
    /// setup does, telling `prompted` when the TV shows its Allow prompt, then remembers its Bonjour name and name.
    func pair(_ tv: TVFound, promptWait: Duration, prompted: @escaping @Sendable () -> Void) async throws {
        _ = try await setup(host: tv.host, promptWait: promptWait, replacing: true, prompted: prompted, picked: tv)
    }

    /// Closes the kept connection, as when he turns TV control off.
    func disconnect() async {
        await drop()
    }

    func wake() async throws {
        let settings = TVSettings(defaults)
        guard let host = settings.host else { throw TVError.notFound }
        guard let mac = settings.mac else { throw TVError.off(host) }
        await drop()
        for attempt in 0..<10 {
            if attempt % 3 == 0 { wakeOnLAN(mac, host) }
            do {
                _ = try await connected(promptWait: .seconds(20))
                return
            } catch TVError.off, TVError.adbOff {
                try await Task.sleep(for: .milliseconds(1500))
            }
        }
        throw TVError.off(host)
    }

    private func drop() async {
        await session?.close()
        session = nil
    }

    /// Runs one service, reconnecting once when the kept connection turns out to be dead (the TV slept or restarted).
    private func run(_ service: String, timeout: Duration = .seconds(15), limit: Int = 4 << 20,
                     authorize: TVScreens.Authorization? = nil) async throws -> Data {
        for attempt in 0..<2 {
            if let authorize { try await authorize() }
            let session = try await connected(promptWait: .seconds(20))
            do {
                return try await session.run(service, timeout: timeout, limit: limit, authorize: authorize)
            } catch let error as CancellationError {
                throw error
            } catch TVError.pairingChanged {
                throw TVError.pairingChanged
            } catch ADBError.closed where attempt == 0 {
                Self.log.notice("tv_reconnect")
                self.session = nil
            } catch {
                if self.session === session { self.session = nil }
                throw TVError(error, host: defaults.string(forKey: "tv.host") ?? "the TV")
            }
        }
        throw TVError.lost
    }

    private func connected(promptWait: Duration) async throws -> ADBSession {
        if let session, await !session.broken { return session }
        if let connecting { return try await connecting.value }
        let task = Task { try await self.connect(promptWait: promptWait) }
        connecting = task
        defer { connecting = nil }
        let made = try await task.value
        session = made
        return made
    }

    /// The TV at its saved address. When nothing answers there and its Bonjour name and MAC are known, the TV found by
    /// that name, but only if its MAC is the one pinned at setup; the new address is saved once that TV has checked Remy's key and
    /// reported a Fire TV model. With no address saved yet, the only Fire TV on the network, saved the same way.
    private func connect(promptWait: Duration) async throws -> ADBSession {
        let (settings, revision) = TVPairingSlot.withRevision(defaults) { (TVSettings(defaults), $0) }
        var host: String
        var found: (host: String, service: String)?
        if let saved = settings.host {
            guard let clean = TV.cleanHost(saved) else { throw TVError.notTheTV(saved) }
            host = clean
        } else {
            guard let only = await discover(nil), let clean = TV.cleanHost(only.host) else { throw TVError.notFound }
            (host, found) = (clean, only)
        }
        let transport: ADBTransport
        do {
            transport = try await dial(host)
        } catch let error as ADBError where settings.service != nil && settings.mac != nil && (error == .unreachable || error == .refused) {
            guard let moved = await discover(settings.service), let clean = TV.cleanHost(moved.host), clean != host else { throw TVError(error, host: host) }
            Self.log.notice("tv_moved")
            (host, found) = (clean, moved)
            do { transport = try await dial(host) } catch { throw TVError(error, host: host) }
        } catch {
            throw TVError(error, host: host)
        }
        let (session, mac) = try await handshake(transport, host: host, pinned: settings.mac, promptWait: promptWait)
        if found != nil, Self.model(await session.banner)?.hasPrefix("AFT") != true {
            await session.close()
            throw TVError.notTheTV(host)
        }
        let accepted = TVPairingSlot.withRevision(defaults) { current in
            guard current == revision else { return false }
            if let found {
                defaults.set(found.host, forKey: "tv.host")
                defaults.set(found.service, forKey: "tv.service")
            }
            if settings.mac == nil, let mac { defaults.set(mac, forKey: "tv.mac") }
            return true
        }
        guard accepted else {
            await session.close()
            throw TVError.pairingChanged
        }
        return session
    }

    /// adb's handshake with whatever answered at `host`, and that device's MAC. With a pinned MAC, a device whose MAC
    /// differs (or can't be read) is refused before Remy signs anything, so a stand-in on the Wi-Fi can't use his TV's
    /// trust in Remy's key.
    private func handshake(_ transport: ADBTransport, host: String, pinned: String?, promptWait: Duration,
                           offered: (@Sendable () -> Void)? = nil) async throws -> (ADBSession, String?) {
        let mac = macAddress(host)
        if let pinned, mac?.lowercased() != pinned.lowercased() {
            transport.close()
            Self.log.error("tv_not_pinned")
            throw TVError.notTheTV(host)
        }
        do {
            return (try await ADBSession.connect(transport, key: try adbKey(), name: "remy@" + (Host.current().localizedName ?? "mac"), promptWait: promptWait, offered: offered), mac)
        } catch {
            throw TVError(error, host: host)
        }
    }

    /// The model from an adb banner, like AFTDCT31. Every Fire TV's starts with AFT.
    static func model(_ banner: String) -> String? {
        banner.firstMatch(of: #/ro\.product\.model=([^;]+)/#).map { String($0.1) }
    }

    /// Remy's key, made once and kept, so he accepts the TV's prompt only the first time.
    private func adbKey() throws -> ADBKey {
        if let key { return key }
        let made = try keys.load() ?? {
            let fresh = try ADBKey.generate()
            if !keys.save(fresh) { Self.log.error("tv_key_not_saved") }
            return fresh
        }()
        key = made
        return made
    }
}

/// Finds Fire TVs on the Wi-Fi by their Whisperplay Bonjour service.
enum TVDiscovery {
    static let type = "_amzn-wplay._tcp"
    static let googleType = "_androidtvremote2._tcp"

    /// The TV named \`service\`, or the only Fire TV on the network when \`service\` is nil, with its IPv4 address.
    static func find(_ service: String?, timeout: Duration = .seconds(3)) async -> (host: String, service: String)? {
        let names = await browse(timeout: timeout)
        let name = service.flatMap { names.keys.contains($0) ? $0 : nil } ?? (service == nil && names.count == 1 ? names.keys.first : nil)
        guard let name, let endpoint = names[name]?.0, let host = await address(of: endpoint) else { return nil }
        return (host, name)
    }

    /// Every Fire TV and Roku on the Wi-Fi with its address and the name it shows, each told to `found` as soon as it resolves.
    static func all(timeout: Duration = .seconds(4), found: @escaping @Sendable (TVFound) -> Void) async -> [TVFound] {
        async let rokus = RokuDiscovery.all(found: found)
        async let google = devices(type: googleType, brand: .googleTV, timeout: timeout, found: found)
        async let fire = devices(type: type, brand: .fireTV, timeout: timeout, found: found)
        async let lg = LGWebOS.discover(timeout: timeout, found: found)
        async let samsung = SamsungTV.discover(timeout: timeout, found: found)
        let candidates = await fire + rokus + lg + google + samsung
        var byHost: [String: TVFound] = [:]
        for device in candidates { byHost[device.host] = device }
        return byHost.values.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
    }

    private static func devices(type: String, brand: TVFound.Brand, timeout: Duration,
                                found: @escaping @Sendable (TVFound) -> Void) async -> [TVFound] {
        let named = await browse(type: type, timeout: timeout)
        return await withTaskGroup(of: TVFound?.self) { group in
            for (service, (endpoint, shown)) in named {
                group.addTask {
                    guard let host = await address(of: endpoint).flatMap(TV.cleanHost) else { return nil }
                    let tv = TVFound(name: shown ?? service, host: host, brand: brand, service: service)
                    found(tv)
                    return tv
                }
            }
            var tvs: [TVFound] = []
            for await tv in group { if let tv { tvs.append(tv) } }
            return tvs
        }
    }

    /// The Whisperplay services by instance name, with the friendly name their TXT record gives (n=), if any.
    private static func browse(type: String = TVDiscovery.type, timeout: Duration) async -> [String: (NWEndpoint, String?)] {
        let browser = NWBrowser(for: .bonjourWithTXTRecord(type: type, domain: "local."), using: .tcp)
        let found = OSAllocatedUnfairLock(initialState: [String: (NWEndpoint, String?)]())
        browser.browseResultsChangedHandler = { results, _ in
            found.withLock { names in
                for result in results {
                    guard case .service(let name, _, _, _) = result.endpoint else { continue }
                    var shown: String?
                    if case .bonjour(let txt) = result.metadata, let n = txt["n"], !n.isEmpty { shown = n }
                    names[name] = (result.endpoint, shown)
                }
            }
        }
        browser.start(queue: .global())
        try? await Task.sleep(for: timeout)
        browser.cancel()
        return found.withLock { $0 }
    }

    /// The IPv4 address a service resolves to, from a TCP connection to it.
    private static func address(of endpoint: NWEndpoint) async -> String? {
        let parameters = NWParameters.tcp
        (parameters.defaultProtocolStack.internetProtocol as? NWProtocolIP.Options)?.version = .v4
        let connection = NWConnection(to: endpoint, using: parameters)
        let done = OSAllocatedUnfairLock(initialState: false)
        let host: String? = await withCheckedContinuation { continuation in
            let finish = { (host: String?) in
                guard done.withLock({ was in defer { was = true }; return !was }) else { return }
                continuation.resume(returning: host)
            }
            connection.stateUpdateHandler = { state in
                switch state {
                case .ready:
                    if case .hostPort(let host, _) = connection.currentPath?.remoteEndpoint, case .ipv4(let address) = host {
                        finish("\(address)".components(separatedBy: "%").first)
                    } else {
                        finish(nil)
                    }
                case .failed, .cancelled: finish(nil)
                default: break
                }
            }
            connection.start(queue: .global())
            DispatchQueue.global().asyncAfter(deadline: .now() + 3) { finish(nil) }
        }
        connection.cancel()
        return host
    }
}

/// Wake-on-LAN for a TV that went to sleep, and the MAC address it needs.
enum WakeOnLAN {
    /// The magic packet: six 0xFF bytes and the MAC sixteen times.
    static func packet(mac: String) -> Data? {
        let bytes = mac.split(separator: ":").compactMap { UInt8($0, radix: 16) }
        guard bytes.count == 6 else { return nil }
        return Data(repeating: 0xff, count: 6) + Data((0..<16).flatMap { _ in bytes })
    }

    /// Broadcasts it to the whole network and to the TV's /24.
    static func send(mac: String, near host: String) {
        guard let packet = packet(mac: mac) else { return }
        let fd = socket(AF_INET, SOCK_DGRAM, 0)
        guard fd >= 0 else { return }
        defer { close(fd) }
        var on: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_BROADCAST, &on, socklen_t(MemoryLayout<Int32>.size))
        let subnet = host.split(separator: ".").count == 4 ? host.split(separator: ".").prefix(3).joined(separator: ".") + ".255" : nil
        for target in ["255.255.255.255", subnet].compactMap({ $0 }) {
            var address = sockaddr_in()
            address.sin_family = sa_family_t(AF_INET)
            address.sin_port = in_port_t(9).bigEndian
            inet_pton(AF_INET, target, &address.sin_addr)
            _ = packet.withUnsafeBytes { bytes in
                withUnsafePointer(to: &address) {
                    $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { sendto(fd, bytes.baseAddress, packet.count, 0, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) }
                }
            }
        }
    }

    /// The MAC address the Mac's ARP table holds for \`host\`.
    static func mac(of host: String) -> String? {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/sbin/arp")
        process.arguments = ["-n", host]
        let out = Pipe()
        process.standardOutput = out
        process.standardError = FileHandle.nullDevice
        guard (try? process.run()) != nil else { return nil }
        let text = String(decoding: out.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
        process.waitUntilExit()
        return parseMAC(text)
    }

    /// "? (192.168.1.154) at 1c:93:c4:8c:a:c9 on en0" gives 1c:93:c4:8c:0a:c9.
    static func parseMAC(_ arp: String) -> String? {
        guard let match = arp.firstMatch(of: #/ at ([0-9a-fA-F]{1,2}(?::[0-9a-fA-F]{1,2}){5}) /#) else { return nil }
        return match.1.split(separator: ":").map { $0.count == 1 ? "0" + $0 : String($0) }.joined(separator: ":").lowercased()
    }
}
