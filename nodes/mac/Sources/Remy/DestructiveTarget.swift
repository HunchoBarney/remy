import Foundation

/// The one item a delete acts on, read from the screen at the press (KAR-455). A "Delete" label, a selector or a
/// pixel isn't proof of what goes: a press inside a list row deletes that row; a key, a menu item or a native toolbar
/// button deletes what the focused list has selected; with nothing selected, it deletes the one item the window has
/// open (an email or note on a web page, a document). A pixel nothing answers at, several selected items, or a window
/// that shows a list or folder rather than one open item aren't one known item, so the press stops before dispatch.
enum DestructiveTarget {
    enum Item: Equatable {
        case one(String)
        /// The single item the window has open: a page's title, a document's name.
        case open(String)
        case many([String])
        case unknown
    }

    static let rowRoles: Set<String> = ["AXRow"]
    /// Where a row's own name is written, and the controls inside it whose labels aren't its name.
    private static let textRoles: Set<String> = ["AXStaticText", "AXTextField"]
    private static let controlRoles: Set<String> = ["AXButton", "AXMenuButton", "AXPopUpButton", "AXCheckBox", "AXRadioButton", "AXLink"]

    /// `pressed`: the element under a pointer press. `byPoint`: the press lands on a point, so a point nothing
    /// answers at is unknown rather than whatever is selected.
    /// `opened`: the document the window has open (its file, or its title when that names one item), nil when it doesn't say.
    static func item<Node>(pressed: Node?, byPoint: Bool, focused: Node?, opened: String? = nil, parent: (Node) -> Node?, children: (Node) -> [Node],
                           role: (Node) -> String?, label: (Node) -> String?, selected: (Node) -> [Node]) -> Item {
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
        func picked(_ nodes: [Node]) -> Item {
            let names = nodes.compactMap(name(of:))
            guard names.count == nodes.count, !names.isEmpty else { return .unknown }
            return names.count == 1 ? .one(names[0]) : .many(names)
        }
        func page(around node: Node) -> Item? {
            guard let area = up(from: node, levels: 20, { role($0) == "AXWebArea" }) else { return nil }
            return label(area).flatMap(openItem).map(Item.open) ?? .unknown
        }
        if byPoint {
            guard let pressed else { return .unknown }
            if let row = up(from: pressed, levels: 10, { rowRoles.contains(role($0) ?? "") }) { return picked([row]) }
            if let page = page(around: pressed) { return page }
        }
        if let focused {
            if rowRoles.contains(role(focused) ?? "") { return picked([focused]) }
            if let list = up(from: focused, levels: 6, { !selected($0).isEmpty }) { return picked(selected(list)) }
            if let page = page(around: focused) { return page }
        }
        return opened.flatMap(openItem).map(Item.open) ?? .unknown
    }

    /// A window or page title that names one open item, trimmed; nil for a list, folder or mailbox ("Inbox (3) - Gmail",
    /// "Downloads", "Trash – 12 messages"), whose delete control would act on whatever is selected in it.
    static func openItem(_ title: String) -> String? {
        let text = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return nil }
        let first = text.components(separatedBy: CharacterSet(charactersIn: "-–—|")).first?.trimmingCharacters(in: .whitespaces).lowercased() ?? ""
        let bare = first.replacingOccurrences(of: #"\s*\(\d+\)$"#, with: "", options: .regularExpression)
        if lists.contains(bare) || text.range(of: #"(?i)\(\d+\)|\b\d+ (messages?|items?|conversations?|files?|notes?)\b"#, options: .regularExpression) != nil { return nil }
        return text
    }

    private static let lists: Set<String> = [
        "inbox", "sent", "sent mail", "sent items", "drafts", "trash", "bin", "deleted items", "recently deleted", "archive", "all mail",
        "starred", "spam", "junk", "important", "snoozed", "scheduled", "search results", "recents", "documents", "downloads", "desktop",
        "applications", "home", "my drive", "shared with me", "notes", "all icloud", "files", "photos", "library", "albums", "reminders", "today",
    ]

    /// Whether the person's words name the item: all of its words when it has one or two, else at least half. File
    /// extensions don't count. Words that name nothing ("delete this email") can't contradict it.
    static func named(_ item: String, in said: String?) -> Bool {
        guard let said else { return false }
        let pointing: Set<String> = ["hey", "remy", "please", "can", "could", "you", "just", "now", "for", "me", "delete", "trash", "remove", "erase",
                                     "bin", "get", "rid", "of", "throw", "away", "this", "that", "it", "the", "my", "one", "item", "email", "mail",
                                     "message", "note", "file", "document", "page", "conversation", "thread", "open", "current"]
        func words(_ text: String) -> [String] {
            text.lowercased().split { !$0.isLetter && !$0.isNumber }.map(String.init).filter { $0.count >= 2 }
        }
        var stem = item
        if let dot = stem.lastIndex(of: "."), stem.distance(from: dot, to: stem.endIndex) <= 5, dot != stem.startIndex { stem = String(stem[..<dot]) }
        let wanted = Set(words(stem)), heard = Set(words(said))
        if heard.subtracting(pointing).isEmpty { return true }
        guard !wanted.isEmpty else { return false }
        let found = wanted.intersection(heard).count
        return wanted.count <= 2 ? found == wanted.count : found * 2 >= wanted.count
    }

    /// What he hears before a delete: the control, the exact item, and whether it's the one he named.
    static func question(control: String, item: String, open: Bool = false, named: Bool) -> String {
        let lead = control.isEmpty ? "That" : "\u{201C}\(control)\u{201D}"
        let note = (open ? ", the item open in that window" : "") + (named ? "" : ", which isn't the item you named")
        return "\(lead) would delete \u{201C}\(item)\u{201D}\(note). Do you want me to delete it? Say \u{201C}yes\u{201D}, or \u{201C}not yet\u{201D}."
    }
}
