import ApplicationServices
import CoreGraphics
import Foundation

/// The scroll areas of a window, read through accessibility, so a scroll
/// goes to the pane the person means (a sidebar, a conversation list) and
/// not whatever sits at the window's centre.
enum Panes {
    struct Area { var element: AXUIElement; var frame: CGRect }
    struct Hit { var label: String; var frame: CGRect }

    /// The scroll area `pane` names in the window at `frame`: "left" or
    /// "sidebar" is the leftmost tall one, "right" or "main" the largest
    /// right of it, anything else (or nothing) the largest.
    static func area(pid: Int32, window frame: CGRect, pane: String?) -> Area? {
        guard let window = window(pid: pid, frame: frame) else { return nil }
        let areas = descendants(of: window, limit: 3000) { role($0) == kAXScrollAreaRole as String }
            .compactMap { element in self.frame(of: element).map { Area(element: element, frame: $0) } }
            .filter { $0.frame.width > 80 && $0.frame.height > 80 && $0.frame.intersects(frame) }
        guard !areas.isEmpty else { return nil }
        let largest = { (list: [Area]) in list.max { $0.frame.width * $0.frame.height < $1.frame.width * $1.frame.height } }
        let tall = areas.filter { $0.frame.height > frame.height * 0.4 }
        switch pane?.lowercased() ?? "" {
        case "left", "sidebar", "list", "left list", "left pane", "sidebar list":
            return tall.min { ($0.frame.minX, $0.frame.width) < ($1.frame.minX, $1.frame.width) } ?? largest(areas)
        case "right", "main", "content", "right pane", "detail":
            guard let left = tall.min(by: { $0.frame.minX < $1.frame.minX }) else { return largest(areas) }
            return largest(areas.filter { $0.frame.minX > left.frame.minX + 10 }) ?? largest(areas)
        default:
            return largest(areas)
        }
    }

    static func focusedArea<Node>(from focus: Node?, parent: (Node) -> Node?, role: (Node) -> String?,
                                  isTargetWindow: (Node) -> Bool) -> Node? {
        var node = focus
        var area: Node?
        for _ in 0..<32 {
            guard let current = node, let kind = role(current) else { return nil }
            if kind == "AXWindow" { return isTargetWindow(current) ? area : nil }
            if area == nil, kind == "AXScrollArea" || kind == "AXWebArea" { area = current }
            node = parent(current)
        }
        return nil
    }

    /// The first element under `root` whose title, value or description
    /// contains `text` and that shows inside `visible`.
    static func find(_ text: String, under root: AXUIElement, visible: CGRect?) -> Hit? {
        let needle = text.lowercased()
        var hit: Hit?
        _ = descendants(of: root, limit: 5000) { element in
            guard hit == nil, let label = label(of: element), label.lowercased().contains(needle),
                  let frame = frame(of: element) else { return false }
            if let visible, !visible.contains(CGPoint(x: frame.midX, y: frame.midY)) { return false }
            hit = Hit(label: label, frame: frame)
            return false
        }
        return hit
    }

    static func verticalPosition(of area: AXUIElement) -> Double? {
        var bar: CFTypeRef?
        guard AXUIElementCopyAttributeValue(area, kAXVerticalScrollBarAttribute as CFString, &bar) == .success,
              let bar = axElement(bar) else { return nil }
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(bar, kAXValueAttribute as CFString, &value) == .success else { return nil }
        return (value as? NSNumber)?.doubleValue
    }

    /// Where a scroll area is scrolled to: its vertical scroll bar's value,
    /// else the labels and positions of its first elements.
    static func position(of area: AXUIElement) -> String {
        if let value = verticalPosition(of: area) { return "bar:\(value)" }
        return descendants(of: area, limit: 400) { label(of: $0) != nil }.prefix(40)
            .map { "\(label(of: $0) ?? ""):\(Int(frame(of: $0)?.minY ?? 0))" }.joined(separator: "|")
    }

    static func window(pid: Int32, frame: CGRect) -> AXUIElement? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(AXUIElementCreateApplication(pid), kAXWindowsAttribute as CFString, &value) == .success,
              let windows = value as? [AXUIElement] else { return nil }
        return windows.min { distance(self.frame(of: $0), frame) < distance(self.frame(of: $1), frame) }
    }

    private static func distance(_ a: CGRect?, _ b: CGRect) -> CGFloat {
        guard let a else { return .infinity }
        return abs(a.minX - b.minX) + abs(a.minY - b.minY) + abs(a.width - b.width) + abs(a.height - b.height)
    }

    /// Breadth-first, at most `limit` elements, the ones `keep` accepts.
    private static func descendants(of root: AXUIElement, limit: Int, keep: (AXUIElement) -> Bool) -> [AXUIElement] {
        var queue = [root], kept: [AXUIElement] = [], seen = 0
        while !queue.isEmpty, seen < limit {
            let element = queue.removeFirst()
            seen += 1
            if element != root, keep(element) { kept.append(element) }
            var children: CFTypeRef?
            if AXUIElementCopyAttributeValue(element, kAXChildrenAttribute as CFString, &children) == .success,
               let list = children as? [AXUIElement] { queue += list }
        }
        return kept
    }

    private static func role(_ element: AXUIElement) -> String? { string(element, kAXRoleAttribute) }

    private static func label(of element: AXUIElement) -> String? {
        for attribute in [kAXTitleAttribute, kAXValueAttribute, kAXDescriptionAttribute] {
            if let text = string(element, attribute)?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty { return text }
        }
        return nil
    }

    private static func string(_ element: AXUIElement, _ attribute: String) -> String? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, attribute as CFString, &value) == .success else { return nil }
        return value as? String
    }

    static func frame(of element: AXUIElement) -> CGRect? {
        var position: CFTypeRef?, size: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, kAXPositionAttribute as CFString, &position) == .success,
              AXUIElementCopyAttributeValue(element, kAXSizeAttribute as CFString, &size) == .success else { return nil }
        var point = CGPoint.zero, extent = CGSize.zero
        guard let position = axValue(position), let size = axValue(size),
              AXValueGetValue(position, .cgPoint, &point),
              AXValueGetValue(size, .cgSize, &extent) else { return nil }
        return CGRect(origin: point, size: extent)
    }
}
