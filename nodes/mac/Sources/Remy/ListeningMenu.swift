import AppKit
import RemyBuddy

/// The menu bar item that is there exactly while this Mac waits for "Hey Remy" (`AppVoice`), with its off switch, so
/// he can see and stop it with Remy's window closed. It says so when the microphone isn't ready.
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

    func show(_ waiting: AppVoice.Waiting) {
        if let item { NSStatusBar.system.removeStatusItem(item) }
        item = nil
        guard waiting != .off else { return }
        let says = waiting == .on ? "Listening for “Hey Remy”" : "Not listening yet. Starting the microphone"
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        item.button?.image = RemyMenuIcon.make()
        item.button?.setAccessibilityLabel(says)
        let menu = NSMenu()
        let title = NSMenuItem(title: says, action: nil, keyEquivalent: "")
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
