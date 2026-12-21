import AppKit
import RemyBuddy

/// The menu bar item that is there exactly while the microphone waits for "Hey Remy" (`AppVoice`), with its off switch, so
/// he can see and stop it with Remy's window closed.
@MainActor
final class ListeningMenu: NSObject {
    private var item: NSStatusItem?
    private let open: () -> Void
    private let stop: () -> Void

    init(open: @escaping () -> Void, stop: @escaping () -> Void) {
        self.open = open
        self.stop = stop
    }

    var shown: Bool { item != nil }

    func show(_ on: Bool) {
        guard on != shown else { return }
        if let item {
            NSStatusBar.system.removeStatusItem(item)
            self.item = nil
            return
        }
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        item.button?.image = RemyMenuIcon.make()
        item.button?.setAccessibilityLabel("Remy is listening for “Hey Remy”")
        let menu = NSMenu()
        let title = NSMenuItem(title: "Listening for “Hey Remy”", action: nil, keyEquivalent: "")
        title.isEnabled = false
        menu.addItem(title)
        for (name, action) in [("Stop Listening", #selector(stopListening)), ("Open Remy", #selector(openRemy))] {
            let row = NSMenuItem(title: name, action: action, keyEquivalent: "")
            row.target = self
            menu.addItem(row)
        }
        item.menu = menu
        self.item = item
    }

    @objc private func stopListening() { stop() }
    @objc private func openRemy() { open() }
}
