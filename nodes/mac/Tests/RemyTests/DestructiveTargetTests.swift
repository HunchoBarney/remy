import Foundation
import Testing
@testable import Remy

/// KAR-455: a delete is bound to the one item it acts on, read at the press. Same-name items, a focused row inside a
/// wider selection, a pixel nothing answers at, a list or folder title, or several selected items never stand in for it.
struct DestructiveTargetTests {
    final class Node {
        let role: String
        let label: String?
        let key: String
        var url: URL?
        var parent: Node?
        var children: [Node] = []
        var selected: [Node] = []

        init(_ role: String, _ label: String? = nil, _ children: [Node] = [], url: String? = nil) {
            self.role = role
            self.label = label
            self.key = "\(role)#\(UUID().uuidString)"
            self.url = url.flatMap(URL.init(string:))
            self.children = children
            children.forEach { $0.parent = self }
        }
    }

    private func item(pressed: Node?, byPoint: Bool = true, drag: Bool = false, focused: Node? = nil,
                      opened: DestructiveTarget.Target? = nil) -> DestructiveTarget.Item {
        DestructiveTarget.item(pressed: pressed, byPoint: byPoint, drag: drag, focused: focused, opened: opened, parent: { $0.parent },
                               children: { $0.children }, role: { $0.role }, label: { $0.label }, selected: { $0.selected }, id: { $0.key },
                               page: { area in area.url.flatMap { DestructiveTarget.singleObject($0) ? DestructiveTarget.Target(name: area.label ?? "", id: $0.absoluteString) : nil } })
    }

    private func row(_ texts: String...) -> Node { Node("AXRow", nil, [Node("AXCell", nil, texts.map { Node("AXStaticText", $0) })]) }

    private func named(_ item: DestructiveTarget.Item) -> String? {
        switch item {
        case .one(let target), .open(let target): target.name
        case .many, .unknown: nil
        }
    }

    @Test func aDeleteInsideARowActsOnThatRow() {
        let first = row("Q3 report.pdf", "Yesterday"), second = row("Q3 report copy.pdf", "Today")
        let trashOne = Node("AXButton", "Delete"), trashTwo = Node("AXButton", "Delete")
        first.children.append(trashOne); trashOne.parent = first
        second.children.append(trashTwo); trashTwo.parent = second
        let table = Node("AXTable", nil, [first, second])
        table.selected = [second]
        _ = Node("AXWindow", "Files", [table])
        #expect(item(pressed: trashOne, focused: table) == .one(.init(name: "Q3 report.pdf, Yesterday", id: first.key + "|Q3 report.pdf\u{1F}Yesterday")))
        #expect(item(pressed: trashTwo, focused: table) == .one(.init(name: "Q3 report copy.pdf, Today", id: second.key + "|Q3 report copy.pdf\u{1F}Today")))
    }

    /// Captain's condition (KAR-455): a different record that reuses the row's element, slot and name, but shows any
    /// other text, is another item, so his yes to the first doesn't release it and nothing is pressed.
    @MainActor @Test func aRecordSwappedIntoTheSameElementSlotAndNameIsAskedAboutAgain() {
        let asked = row("Standup", "Weekly sync", "Room 4", "Mon 9:00")
        let list = Node("AXOutline", nil, [asked])
        list.selected = [asked]
        let reused = { (_: Node) in "ax 42 row 0@10,10,300x20" }
        func read() -> DestructiveTarget.Item {
            DestructiveTarget.item(pressed: nil, byPoint: false, focused: list, parent: { $0.parent }, children: { $0.children }, role: { $0.role },
                                   label: { $0.label }, selected: { $0.selected }, id: reused, page: { _ in nil })
        }
        guard case .one(let first) = read() else { Issue.record("no item"); return }
        let swapped = row("Standup", "Weekly sync", "Room 4", "Tue 9:00")
        list.children = [swapped]
        swapped.parent = list
        list.selected = [swapped]
        guard case .one(let second) = read() else { Issue.record("no item"); return }
        #expect(first.name == second.name)
        #expect(first != second)
        let press = NodeTools.pressStep("press_key", ["key": .string("delete"), "modifiers": .array([.string("cmd")])], pid: 42, label: "\u{2318}Delete")
        #expect(DestructiveTarget.step(press, first, open: false) != DestructiveTarget.step(press, second, open: false), "the yes for Monday's never releases Tuesday's")
        list.selected = [swapped]
        guard case .one(let again) = read() else { Issue.record("no item"); return }
        #expect(DestructiveTarget.step(press, second, open: false) == DestructiveTarget.step(press, again, open: false), "an unchanged row keeps its yes")
    }

    @Test func twoRecordsWithTheSameNameAreTwoIdentities() {
        let a = row("Standup"), b = row("Standup")
        let list = Node("AXOutline", nil, [a, b])
        list.selected = [a]
        let first = item(pressed: nil, byPoint: false, focused: list)
        list.selected = [b]
        let second = item(pressed: nil, byPoint: false, focused: list)
        #expect(named(first) == "Standup" && named(second) == "Standup")
        #expect(first != second, "a yes bound to one never matches the other")
    }

    @Test func aKeyOrMenuDeleteReadsTheListsWholeSelectionEvenFromAFocusedRow() {
        let a = row("Groceries"), b = row("Trip plan")
        let list = Node("AXOutline", nil, [a, b])
        _ = Node("AXWindow", "Notes", [Node("AXScrollArea", nil, [list])])
        list.selected = [b]
        #expect(named(item(pressed: nil, byPoint: false, focused: list)) == "Trip plan")
        #expect(named(item(pressed: nil, byPoint: false, focused: b)) == "Trip plan")
        list.selected = [a, b]
        #expect(item(pressed: nil, byPoint: false, focused: a) == .many(["Groceries", "Trip plan"]), "a focused row doesn't hide the selection")
        #expect(item(pressed: nil, byPoint: false, focused: list) == .many(["Groceries", "Trip plan"]))
        list.selected = []
        #expect(item(pressed: nil, byPoint: false, focused: list) == .unknown)
        #expect(item(pressed: nil, byPoint: false, focused: a) == .unknown, "a focused row with no selection isn't proof")
    }

    /// A key sent with an element_token goes to that element (cua-driver focuses it first), so a row that isn't the
    /// selection never borrows the selection's name.
    @Test func aKeyAimedAtARowOutsideTheSelectionIsUnknown() {
        let a = row("Groceries"), b = row("Trip plan")
        let list = Node("AXOutline", nil, [a, b])
        list.selected = [a]
        #expect(item(pressed: nil, byPoint: false, focused: b) == .unknown)
        #expect(item(pressed: nil, byPoint: false, focused: b.children[0].children[0]) == .unknown)
        #expect(named(item(pressed: nil, byPoint: false, focused: a)) == "Groceries")
        #expect(named(item(pressed: nil, byPoint: false, focused: list)) == "Groceries")
    }

    /// A context menu acts on the row that was right-clicked, which AX doesn't name, so its Delete is unknown; a menu-bar
    /// or pop-up button menu acts on the selection.
    @Test func aContextMenuDeleteIsUnknownButAMenuBarDeleteActsOnTheSelection() {
        let a = row("a.txt"), b = row("b.txt")
        let table = Node("AXTable", nil, [a, b])
        table.selected = [a]
        _ = Node("AXWindow", "Files", [table])
        let context = Node("AXMenuItem", "Move to Trash")
        _ = Node("AXApplication", "Finder", [Node("AXMenu", nil, [context])])
        #expect(item(pressed: context, focused: table) == .unknown, "the right-clicked row may be b.txt")
        let fromBar = Node("AXMenuItem", "Move to Trash")
        _ = Node("AXMenuBar", nil, [Node("AXMenuBarItem", "File", [Node("AXMenu", nil, [fromBar])])])
        #expect(named(item(pressed: fromBar, focused: table)) == "a.txt")
        let fromButton = Node("AXMenuItem", "Delete")
        _ = Node("AXPopUpButton", "Action", [Node("AXMenu", nil, [fromButton])])
        #expect(named(item(pressed: fromButton, focused: table)) == "a.txt")
    }

    @Test func aDragTakesTheSelectionAlongWhenItStartsOnASelectedItem() {
        let a = row("a.txt"), b = row("b.txt"), c = row("c.txt")
        let list = Node("AXOutline", nil, [a, b, c])
        list.selected = [a, b]
        #expect(item(pressed: a, drag: true) == .many(["a.txt", "b.txt"]))
        #expect(named(item(pressed: c, drag: true)) == "c.txt", "dragging an unselected item takes only it")
        let icon = Node("AXImage", "photo.jpg")
        _ = Node("AXGroup", nil, [icon])
        #expect(item(pressed: icon, drag: true) == .unknown)
    }

    @Test func aToolbarDeleteActsOnTheSelectionAndWebDeletesNeedAnAddressThatIsOneObject() {
        let mail = row("Bob", "Lunch Friday")
        let table = Node("AXTable", nil, [mail])
        table.selected = [mail]
        let toolbarDelete = Node("AXButton", "Delete")
        _ = Node("AXWindow", "Inbox", [Node("AXToolbar", nil, [toolbarDelete]), table])
        #expect(named(item(pressed: toolbarDelete, focused: table)) == "Bob, Lunch Friday")

        let message = "https://mail.google.com/mail/u/0/#inbox/FMfcgzQXJWDsKmTpLqrwZvNbHgXcVbNm"
        let trash = Node("AXButton", "Trash")
        _ = Node("AXWebArea", "Lunch Friday - bob@gmail.com - Gmail", [Node("AXGroup", nil, [trash])], url: message)
        #expect(item(pressed: trash) == .open(.init(name: "Lunch Friday - bob@gmail.com - Gmail", id: message)))
        let field = Node("AXTextArea", "Reply")
        _ = Node("AXWebArea", "Lunch Friday - bob@gmail.com - Gmail", [field], url: message)
        #expect(named(item(pressed: nil, byPoint: false, focused: field)) == "Lunch Friday - bob@gmail.com - Gmail", "a key with focus in the open email")

        for (title, url) in [("Inbox (3) - bob@gmail.com - Gmail", "https://mail.google.com/mail/u/0/#inbox"),
                             ("Clients 2026 - bob@gmail.com - Gmail", "https://mail.google.com/mail/u/0/#label/Clients+2026"),
                             ("Lunch Friday", "https://example.com/mail/lunch")] {
            let button = Node("AXButton", "Trash")
            _ = Node("AXWebArea", title, [button], url: url)
            #expect(item(pressed: button) == .unknown, "\(title): a title isn't proof of one object")
        }
    }

    @Test func onlyAnOpenDocumentFileCountsWhenNothingIsSelected() {
        let delete = Node("AXButton", "Move to Trash")
        _ = Node("AXWindow", "Q3 report.pdf", [Node("AXToolbar", nil, [delete])])
        let doc = DestructiveTarget.Target(name: "Q3 report.pdf", id: "document:q3-report")
        #expect(item(pressed: delete, opened: doc) == .open(doc))
        #expect(item(pressed: delete) == .unknown, "a window title alone isn't proof")
        let rows = [row("A"), row("B")]
        let table = Node("AXTable", nil, rows)
        table.selected = rows
        #expect(item(pressed: nil, byPoint: false, focused: table, opened: doc) == .many(["A", "B"]), "a selection wins over the open document")
    }

    @Test func aPixelNothingAnswersAtOrAnUnnamedRowIsUnknown() {
        let only = row("Draft")
        let table = Node("AXTable", nil, [only])
        table.selected = [only]
        #expect(item(pressed: nil, byPoint: true, focused: table) == .unknown)
        #expect(item(pressed: nil, byPoint: false, focused: nil) == .unknown)
        let blank = Node("AXRow", nil, [Node("AXImage")])
        let other = Node("AXTable", nil, [blank])
        other.selected = [blank]
        #expect(item(pressed: nil, byPoint: false, focused: other) == .unknown)
    }

    @Test func singleObjectAddressesAreMessagesAndDocumentsNotLists() {
        #expect(DestructiveTarget.singleObject(URL(string: "https://mail.google.com/mail/u/0/#inbox/FMfcgzQXJWDsKmTpLqrwZvNbHgXcVbNm")!))
        #expect(!DestructiveTarget.singleObject(URL(string: "https://mail.google.com/mail/u/0/#inbox")!))
        #expect(!DestructiveTarget.singleObject(URL(string: "https://mail.google.com/mail/u/0/#search/lunch")!))
        #expect(DestructiveTarget.singleObject(URL(string: "https://outlook.live.com/mail/0/inbox/id/AQQkADAwATM0MDAAMS1hZGI5LTA")!))
        #expect(!DestructiveTarget.singleObject(URL(string: "https://outlook.live.com/mail/0/inbox")!))
        #expect(DestructiveTarget.singleObject(URL(string: "https://docs.google.com/document/d/1AbCdEfGhIjKlMnOpQrStUv/edit")!))
        #expect(!DestructiveTarget.singleObject(URL(string: "https://drive.google.com/drive/my-drive")!))
    }

    /// F4: cua-driver presses or focuses a token's stored element, which can be another row once the list moved, so a
    /// delete by token is only pressed by Remy on the control at the token's place now, and a key or double-click by token stops.
    @MainActor @Test func aDeleteByElementTokenStopsUnlessTheControlAtItsPlaceIsStillTheOneRead() {
        let tools = NodeTools(consent: LocalConsent())
        let frame: JSONValue = .object(["x": .number(40), "y": .number(120), "w": .number(60), "h": .number(20)])
        tools.remember(.object(["snapshot_id": .string("d9"), "elements": .array([
            .object(["element_token": .string("d9:1"), "title": .string("Delete"), "frame": frame]),
        ])]), pid: 999_994, window: 44)
        let check = { (tool: String, args: [String: JSONValue]) in
            tools.deleteCheck(tool, args.merging(["element_token": .string("d9:1"), "window_id": .number(44)]) { $1 }, label: "Delete",
                              pid: 999_994, approval: nil, pressed: nil, batched: false)?.error ?? ""
        }
        #expect(check("hotkey", ["keys": .array([.string("cmd"), .string("delete")])]).contains("element token"))
        #expect(check("press_key", ["key": .string("return")]).contains("element token"))
        #expect(check("double_click", [:]).contains("double-click"))
        #expect(check("click", [:]).contains("isn't the control the last read showed there"), "no app answers at its place: nothing is pressed")
        let batched = tools.deleteCheck("drag", ["from_x": .number(70), "from_y": .number(130), "to_x": .number(900), "to_y": .number(700)],
                                        label: "Trash", pid: 999_994, approval: nil, pressed: nil, batched: true)?.error ?? ""
        #expect(batched.contains("inside a batch"), "a drag to the Trash inside run_steps stops before any item is read or approved")
    }

    @Test func whatHeSaidEitherPointsOrMustNameTheItem() {
        #expect(DestructiveTarget.pointsOnly("Hey Remy, delete this email"))
        #expect(DestructiveTarget.pointsOnly(nil))
        #expect(!DestructiveTarget.pointsOnly("delete the Q3 report"))
        #expect(DestructiveTarget.named("Q3 report.pdf", in: "delete the Q3 report"))
        #expect(!DestructiveTarget.named("Q4 report.pdf", in: "delete the Q3 report"))
        #expect(!DestructiveTarget.named("Trip plan", in: "delete my grocery note"))
        #expect(DestructiveTarget.named("Bob, Lunch Friday, 9:41 AM", in: "trash Bob's lunch friday email"))
        #expect(DestructiveTarget.question(control: "Delete", item: "Trip plan")
            == "\u{201C}Delete\u{201D} would delete \u{201C}Trip plan\u{201D}. Do you want me to delete it? Say \u{201C}yes\u{201D}, or \u{201C}not yet\u{201D}.")
        #expect(DestructiveTarget.question(control: "Trash", item: "Lunch Friday - bob@gmail.com - Gmail", open: true)
            .hasPrefix("\u{201C}Trash\u{201D} would delete \u{201C}Lunch Friday - bob@gmail.com - Gmail\u{201D}, the item open in that window. Do you"))
    }
}
