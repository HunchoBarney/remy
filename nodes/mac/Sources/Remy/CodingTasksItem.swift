import AppKit
import RemyBuddy

/// Coding tasks at work, in the menu bar: they go on after Home's window
/// closes, so this is where they show and can be stopped. Hidden when none runs.
@MainActor
final class CodingTasksItem: NSObject {
    var open: () -> Void = {}
    var stop: () -> Void = {}
    private(set) var item: NSStatusItem?

    func show(_ tasks: [String]) {
        guard !tasks.isEmpty else {
            item?.isVisible = false
            item?.menu = nil
            return
        }
        let item = item ?? NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        self.item = item
        item.isVisible = true
        let count = tasks.count == 1 ? "1 coding task running" : "\(tasks.count) coding tasks running"
        item.button?.image = RemyMenuIcon.make()
        item.button?.imagePosition = .imageLeading
        item.button?.title = " \(tasks.count)"
        item.button?.toolTip = count
        item.button?.setAccessibilityLabel("Remy, \(count)")

        let menu = NSMenu()
        let heading = NSMenuItem(title: count, action: nil, keyEquivalent: "")
        heading.isEnabled = false
        menu.addItem(heading)
        for title in tasks.prefix(8) { menu.addItem(row(title.count > 48 ? title.prefix(47) + "…" : title, #selector(openRemy))) }
        menu.addItem(.separator())
        menu.addItem(row("Open Remy", #selector(openRemy)))
        menu.addItem(row(tasks.count == 1 ? "Stop Task" : "Stop All Tasks", #selector(stopTasks)))
        item.menu = menu
    }

    private func row(_ title: String, _ action: Selector) -> NSMenuItem {
        let row = NSMenuItem(title: title, action: action, keyEquivalent: "")
        row.target = self
        return row
    }

    @objc private func openRemy() { open() }
    @objc private func stopTasks() { stop() }
}
