import Foundation

/// The one item a delete acts on, read from the screen at the press (KAR-455). A "Delete" label, a selector, a title
/// or a pixel isn't proof of what goes. A press on a control inside a list row deletes that row. A key, a menu item or
/// a toolbar button deletes what its list has selected, read from the list itself, so a focused row never hides a
/// wider selection. A drag takes the selection along when it starts on a selected item. With nothing selected, only an
/// object the app itself says is open counts: a document's file, or a web page whose address is one message or
/// document (Gmail, Outlook, Google Docs). Anything else (a pixel nothing answers at, several items, a list or
/// folder) stops before dispatch. Each item carries an identity beyond its name (its place in its list, its address),
/// so a yes to one never releases another with the same name.
enum DestructiveTarget {
    struct Target: Equatable {
        var name: String
        var id: String
    }

    enum Item: Equatable {
        case one(Target)
        /// The single object the window has open: a document, a message or document page.
        case open(Target)
        case many([String])
        case unknown
    }

    static let rowRoles: Set<String> = ["AXRow"]
    /// Where a row's own name is written, and the controls inside it whose labels aren't its name.
    private static let textRoles: Set<String> = ["AXStaticText", "AXTextField"]
    private static let controlRoles: Set<String> = ["AXButton", "AXMenuButton", "AXPopUpButton", "AXCheckBox", "AXRadioButton", "AXLink"]
    /// A menu that hangs from one of these acts on the selection. Any other menu is a context menu, which acts on the
    /// item that was right-clicked, and AX doesn't say which one that was.
    private static let menuOwners: Set<String> = ["AXMenuBar", "AXMenuBarItem", "AXMenuButton", "AXPopUpButton"]

    /// `pressed`: the element under a pointer press or where a drag starts. `byPoint`: the press lands on a point, so
    /// a point nothing answers at is unknown rather than whatever is selected. `drag`: the press picks things up.
    /// `id`: where a row sits (its index and frame). `page`: for a web area, its open object (name and address)
    /// when its address is one. `opened`: the document the window itself has open.
    static func item<Node>(pressed: Node?, byPoint: Bool, drag: Bool = false, focused: Node?, opened: Target? = nil,
                           parent: (Node) -> Node?, children: (Node) -> [Node], role: (Node) -> String?, label: (Node) -> String?,
                           selected: (Node) -> [Node], id: (Node) -> String, page: (Node) -> Target?) -> Item {
        func up(from start: Node, levels: Int, _ found: (Node) -> Bool) -> Node? {
            var node: Node? = start
            for _ in 0..<levels {
                guard let current = node else { return nil }
                if found(current) { return current }
                node = parent(current)
            }
            return nil
        }
        func name(of row: Node) -> String? {
            if let own = label(row)?.trimmingCharacters(in: .whitespacesAndNewlines), !own.isEmpty { return own }
            var queue = children(row), seen = 0, texts: [String] = []
            while !queue.isEmpty, seen < 40, texts.count < 3 {
                let node = queue.removeFirst()
                seen += 1
                let kind = role(node) ?? ""
                if textRoles.contains(kind) {
                    if let text = label(node)?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty, !texts.contains(text) { texts.append(text) }
                } else if !controlRoles.contains(kind) {
                    queue += children(node)
                }
            }
            return texts.isEmpty ? nil : texts.joined(separator: ", ")
        }
        /// Every text the row shows (sender, date, snippet, size), so a different record that reuses the row's element,
        /// slot and name still reads as another item.
        func fingerprint(of row: Node) -> String {
            var queue = [row], seen = 0, texts: [String] = []
            while !queue.isEmpty, seen < 200 {
                let node = queue.removeFirst()
                seen += 1
                if textRoles.contains(role(node) ?? ""), let text = label(node) { texts.append(text) }
                queue += children(node)
            }
            return texts.joined(separator: "\u{1F}")
        }
        func picked(_ nodes: [Node]) -> Item {
            let names = nodes.compactMap(name(of:))
            guard names.count == nodes.count, !names.isEmpty else { return .unknown }
            return names.count == 1 ? .one(Target(name: names[0], id: id(nodes[0]) + "|" + fingerprint(of: nodes[0]))) : .many(names)
        }
        func selection(around node: Node) -> [Node]? {
            up(from: node, levels: 8, { !selected($0).isEmpty }).map(selected)
        }
        func openPage(around node: Node) -> Item? {
            guard let area = up(from: node, levels: 20, { role($0) == "AXWebArea" }) else { return nil }
            return page(area).map(Item.open) ?? .unknown
        }
        if byPoint {
            guard let pressed else { return .unknown }
            if let row = up(from: pressed, levels: 10, { rowRoles.contains(role($0) ?? "") }) {
                guard drag, let chosen = selection(around: row), chosen.contains(where: { id($0) == id(row) }) else { return picked([row]) }
                return picked(chosen)
            }
            if let page = openPage(around: pressed) { return page }
            if drag { return .unknown }
            if let menu = up(from: pressed, levels: 4, { role($0) == "AXMenu" }), up(from: menu, levels: 4, { menuOwners.contains(role($0) ?? "") }) == nil {
                return .unknown
            }
        }
        if let focused {
            if let chosen = selection(around: focused) {
                if let row = up(from: focused, levels: 10, { rowRoles.contains(role($0) ?? "") }), !chosen.contains(where: { id($0) == id(row) }) { return .unknown }
                return picked(chosen)
            }
            if rowRoles.contains(role(focused) ?? "") { return .unknown }
            if let page = openPage(around: focused) { return page }
        }
        return opened.map(Item.open) ?? .unknown
    }

    /// Whether a web address is one open message or document, not a list: a Gmail message (#label/<id>), an Outlook
    /// message (/id/<id>), or a Google Docs, Sheets or Slides document (/d/<id>).
    static func singleObject(_ url: URL) -> Bool {
        let host = url.host()?.lowercased() ?? "", path = url.path()
        if host == "mail.google.com" {
            let parts = (url.fragment() ?? "").split(separator: "/")
            guard parts.count >= 2, let id = parts.last, id.count >= 16 else { return false }
            return id.allSatisfy { $0.isLetter || $0.isNumber }
        }
        if host.hasPrefix("outlook.") { return path.range(of: #"/id/[^/]{16,}"#, options: .regularExpression) != nil }
        if host == "docs.google.com" { return path.range(of: #"^/(document|spreadsheets|presentation)/d/[^/]{16,}"#, options: .regularExpression) != nil }
        return false
    }

    /// Whether the person's words name nothing in particular ("delete this email"), so there's nothing to compare.
    static func pointsOnly(_ said: String?) -> Bool {
        guard let said else { return true }
        return Set(words(said)).subtracting(pointing).isEmpty
    }

    /// Whether the person's words name the item: all of its words when it has one or two, else at least half. File
    /// extensions don't count.
    static func named(_ item: String, in said: String?) -> Bool {
        guard let said else { return false }
        var stem = item
        if let dot = stem.lastIndex(of: "."), stem.distance(from: dot, to: stem.endIndex) <= 5, dot != stem.startIndex { stem = String(stem[..<dot]) }
        let wanted = Set(words(stem)), heard = Set(words(said))
        guard !wanted.isEmpty else { return false }
        let found = wanted.intersection(heard).count
        return wanted.count <= 2 ? found == wanted.count : found * 2 >= wanted.count
    }

    private static func words(_ text: String) -> [String] {
        text.lowercased().split { !$0.isLetter && !$0.isNumber }.map(String.init).filter { $0.count >= 2 }
    }

    private static let pointing: Set<String> = [
        "hey", "remy", "please", "can", "could", "you", "just", "now", "for", "me", "delete", "trash", "remove", "erase", "bin", "get",
        "rid", "of", "throw", "away", "this", "that", "it", "the", "my", "one", "item", "email", "mail", "message", "note", "file",
        "document", "doc", "page", "conversation", "thread", "open", "current", "selected", "to", "move", "put", "in",
    ]

    /// The step his yes releases: the press, and the exact item with its identity and everything it showed when asked.
    static func step(_ press: String, _ target: Target, open: Bool) -> String {
        [press, open ? "open" : "item", target.name, target.id].joined(separator: "|")
    }

    /// What he hears before a delete: the control and the exact item.
    static func question(control: String, item: String, open: Bool = false) -> String {
        let lead = control.isEmpty ? "That" : "\u{201C}\(control)\u{201D}"
        let note = open ? ", the item open in that window" : ""
        return "\(lead) would delete \u{201C}\(item)\u{201D}\(note). Do you want me to delete it? Say \u{201C}yes\u{201D}, or \u{201C}not yet\u{201D}."
    }
}
