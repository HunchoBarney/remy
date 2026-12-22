import AppKit
import Network

/// Why the link was told to connect now instead of waiting out its backoff.
enum ReconnectCause: String { case asked = "try_again", wake, network }

/// Tells the link when a wait has become pointless: the Mac woke, or the network came back.
@MainActor
final class ConnectionWatch {
    private let reconnect: (ReconnectCause) -> Void
    private let center: NotificationCenter
    private var wake: (any NSObjectProtocol)?
    private var monitor: NWPathMonitor?
    private var usable: Bool?

    init(center: NotificationCenter = NSWorkspace.shared.notificationCenter, reconnect: @escaping (ReconnectCause) -> Void) {
        self.center = center
        self.reconnect = reconnect
    }

    func start(watchingNetwork: Bool = true) {
        guard wake == nil else { return }
        wake = center.addObserver(forName: NSWorkspace.didWakeNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.reconnect(.wake) }
        }
        guard watchingNetwork else { return }
        let monitor = NWPathMonitor()
        monitor.pathUpdateHandler = { [weak self] path in
            let usable = path.status == .satisfied
            MainActor.assumeIsolated { self?.network(usable: usable) }
        }
        monitor.start(queue: .main)
        self.monitor = monitor
    }

    /// The monitor's first report says how things are, not that anything came back.
    func network(usable: Bool) {
        let returned = usable && self.usable == false
        self.usable = usable
        if returned { reconnect(.network) }
    }
}
