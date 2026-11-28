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

    func screencap() async throws -> Data {
        try await run("exec:screencap -p", timeout: .seconds(20))
    }

    func setup(host: String?, promptWait: Duration) async throws -> String {
        if let host, host != defaults.string(forKey: "tv.host") {
            defaults.set(host, forKey: "tv.host")
            defaults.removeObject(forKey: "tv.service")
            defaults.removeObject(forKey: "tv.mac")
        }
        await drop()
        let session = try await connected(promptWait: promptWait)
        let banner = await session.banner
        let model = banner.firstMatch(of: #/ro\.product\.model=([^;]+)/#).map { String($0.1) }
        let address = defaults.string(forKey: "tv.host") ?? ""
        if defaults.string(forKey: "tv.service") == nil, let found = await discover(nil), found.host == address {
            defaults.set(found.service, forKey: "tv.service")
        }
        return "the Fire TV at \(address)" + (model.map { " (\($0))" } ?? "")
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
    private func run(_ service: String, timeout: Duration = .seconds(15)) async throws -> Data {
        for attempt in 0..<2 {
            let session = try await connected(promptWait: .seconds(20))
            do {
                return try await session.run(service, timeout: timeout)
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

    private func connect(promptWait: Duration) async throws -> ADBSession {
        var settings = TVSettings(defaults)
        if settings.host == nil, let found = await discover(nil) {
            remember(found)
            settings = TVSettings(defaults)
        }
        guard var host = settings.host else { throw TVError.notFound }
        let transport: ADBTransport
        do {
            transport = try await dial(host)
        } catch let error as ADBError where error == .unreachable || error == .refused {
            guard let found = await discover(settings.service), found.host != host else { throw TVError(error, host: host) }
            Self.log.notice("tv_moved")
            remember(found)
            host = found.host
            do { transport = try await dial(host) } catch { throw TVError(error, host: host) }
        } catch {
            throw TVError(error, host: host)
        }
        do {
            let session = try await ADBSession.connect(transport, key: try adbKey(), name: "remy@" + (Host.current().localizedName ?? "mac"), promptWait: promptWait)
            if settings.mac == nil, let mac = macAddress(host) { defaults.set(mac, forKey: "tv.mac") }
            return session
        } catch {
            throw TVError(error, host: host)
        }
    }

    private func remember(_ found: (host: String, service: String)) {
        defaults.set(found.host, forKey: "tv.host")
        defaults.set(found.service, forKey: "tv.service")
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

    /// The TV named \`service\`, or the only Fire TV on the network when \`service\` is nil, with its IPv4 address.
    static func find(_ service: String?, timeout: Duration = .seconds(3)) async -> (host: String, service: String)? {
        let names = await browse(timeout: timeout)
        let name = service.flatMap { names.keys.contains($0) ? $0 : nil } ?? (service == nil && names.count == 1 ? names.keys.first : nil)
        guard let name, let endpoint = names[name], let host = await address(of: endpoint) else { return nil }
        return (host, name)
    }

    private static func browse(timeout: Duration) async -> [String: NWEndpoint] {
        let browser = NWBrowser(for: .bonjour(type: type, domain: "local."), using: .tcp)
        let found = OSAllocatedUnfairLock(initialState: [String: NWEndpoint]())
        browser.browseResultsChangedHandler = { results, _ in
            found.withLock { names in
                for result in results { if case .service(let name, _, _, _) = result.endpoint { names[name] = result.endpoint } }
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
