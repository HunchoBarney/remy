import Testing
@testable import Remy

/// KAR-455: a delete is bound to the one item it acts on, read at the press. Same-name controls, a pixel nothing
/// answers at, a web control outside a row, no selection or several selected items never stand in for it.
struct DestructiveTargetTests {
    final class Node {
        let role: String
        let label: String?
        var parent: Node?
        var children: [Node] = []
        var selected: [Node] = []

        init(_ role: String, _ label: String? = nil, _ children: [Node] = []) {
            self.role = role
            self.label = label
            self.children = children
            children.forEach { $0.parent = self }
        }
    }

    private func item(pressed: Node?, byPoint: Bool = true, focused: Node? = nil, opened: String? = nil) -> DestructiveTarget.Item {
        DestructiveTarget.item(pressed: pressed, byPoint: byPoint, focused: focused, opened: opened, parent: { $0.parent }, children: { $0.children },
                               role: { $0.role }, label: { $0.label }, selected: { $0.selected })
    }

    private func row(_ texts: String...) -> Node { Node("AXRow", nil, [Node("AXCell", nil, texts.map { Node("AXStaticText", $0) })]) }

    @Test func aDeleteInsideARowActsOnThatRowNotAnotherWithTheSameButton() {
        let first = row("Q3 report.pdf", "Yesterday"), second = row("Q3 report copy.pdf", "Today")
        let trashOne = Node("AXButton", "Delete"), trashTwo = Node("AXButton", "Delete")
        first.children.append(trashOne); trashOne.parent = first
        second.children.append(trashTwo); trashTwo.parent = second
        let table = Node("AXTable", nil, [first, second])
        table.selected = [second]
        _ = Node("AXWindow", "Files", [table])
        #expect(item(pressed: trashOne, focused: table) == .one("Q3 report.pdf, Yesterday"))
        #expect(item(pressed: trashTwo, focused: table) == .one("Q3 report copy.pdf, Today"))
    }

    @Test func aKeyOrMenuDeleteActsOnTheFocusedListsOneSelection() {
        let a = row("Groceries"), b = row("Trip plan")
        let list = Node("AXOutline", nil, [a, b])
        _ = Node("AXWindow", "Notes", [Node("AXScrollArea", nil, [list])])
        list.selected = [b]
        #expect(item(pressed: nil, byPoint: false, focused: list) == .one("Trip plan"))
        list.selected = [a, b]
        #expect(item(pressed: nil, byPoint: false, focused: list) == .many(["Groceries", "Trip plan"]))
        list.selected = []
        #expect(item(pressed: nil, byPoint: false, focused: list) == .unknown)
        #expect(item(pressed: nil, byPoint: false, focused: a) == .one("Groceries"))
    }

    @Test func aNativeToolbarDeleteActsOnTheSelectionButAWebOneOnAListPageIsUnknown() {
        let mail = row("Bob", "Lunch Friday")
        let table = Node("AXTable", nil, [mail])
        table.selected = [mail]
        let toolbarDelete = Node("AXButton", "Delete")
        _ = Node("AXWindow", "Inbox", [Node("AXToolbar", nil, [toolbarDelete]), table])
        #expect(item(pressed: toolbarDelete, focused: table) == .one("Bob, Lunch Friday"))
        let webDelete = Node("AXButton", "Delete")
        _ = Node("AXWindow", "Gmail", [Node("AXWebArea", "Inbox", [Node("AXGroup", nil, [webDelete])])])
        #expect(item(pressed: webDelete, focused: table) == .unknown)
    }

    @Test func aDeleteOutsideAnyRowActsOnTheOneItemTheWindowHasOpen() {
        let trash = Node("AXButton", "Trash")
        _ = Node("AXWindow", "Gmail", [Node("AXWebArea", "Lunch Friday - bob@gmail.com - Gmail", [Node("AXGroup", nil, [trash])])])
        #expect(item(pressed: trash) == .open("Lunch Friday - bob@gmail.com - Gmail"))
        let key = Node("AXTextArea", "Message body")
        _ = Node("AXWebArea", "Lunch Friday - bob@gmail.com - Gmail", [key])
        #expect(item(pressed: nil, byPoint: false, focused: key) == .open("Lunch Friday - bob@gmail.com - Gmail"), "a key with focus on the open email")
        let delete = Node("AXButton", "Delete")
        _ = Node("AXWindow", "Q3 report.pdf", [Node("AXToolbar", nil, [delete])])
        #expect(item(pressed: delete, focused: nil, opened: "Q3 report.pdf") == .open("Q3 report.pdf"), "a document's own Delete")
        #expect(item(pressed: nil, byPoint: false, focused: nil, opened: "Trip plan") == .open("Trip plan"))
    }

    @Test func aListFolderOrNothingOpenIsNoSingleItem() {
        for title in ["Inbox (3) - bob@gmail.com - Gmail", "Inbox - bob@gmail.com - Gmail", "Trash – 12 messages", "Downloads", "Search results - Gmail", "Starred | Outlook"] {
            let trash = Node("AXButton", "Trash")
            _ = Node("AXWebArea", title, [trash])
            #expect(item(pressed: trash) == .unknown, "\(title)")
            #expect(item(pressed: nil, byPoint: false, opened: title) == .unknown, "\(title)")
        }
        #expect(item(pressed: nil, byPoint: false, focused: nil, opened: nil) == .unknown)
        let rows = [row("A"), row("B")]
        let table = Node("AXTable", nil, rows)
        table.selected = rows
        #expect(item(pressed: nil, byPoint: false, focused: table, opened: "Lunch Friday") == .many(["A", "B"]), "several selected wins over the open item")
    }

    @Test func aPixelNothingAnswersAtIsUnknownWhateverIsSelected() {
        let only = row("Draft")
        let table = Node("AXTable", nil, [only])
        table.selected = [only]
        #expect(item(pressed: nil, byPoint: true, focused: table) == .unknown)
        #expect(item(pressed: nil, byPoint: false, focused: nil) == .unknown)
    }

    @Test func aRowWithNoReadableNameIsUnknown() {
        let blank = Node("AXRow", nil, [Node("AXImage")])
        let table = Node("AXTable", nil, [blank])
        table.selected = [blank]
        #expect(item(pressed: nil, byPoint: false, focused: table) == .unknown)
    }

    @Test func theQuestionSaysWhetherTheItemIsTheOneHeNamed() {
        #expect(DestructiveTarget.named("Q3 report.pdf", in: "delete the Q3 report"))
        #expect(!DestructiveTarget.named("Q4 report.pdf", in: "delete the Q3 report"))
        #expect(!DestructiveTarget.named("Trip plan", in: "delete my grocery note"))
        #expect(DestructiveTarget.named("Bob, Lunch Friday, 9:41 AM", in: "trash Bob's lunch friday email"))
        #expect(!DestructiveTarget.named("Trip plan", in: nil))
        #expect(DestructiveTarget.named("Lunch Friday - bob@gmail.com - Gmail", in: "Hey Remy, delete this email"), "pointing names nothing to contradict")
        #expect(DestructiveTarget.question(control: "Delete", item: "Trip plan", named: false)
            == "\u{201C}Delete\u{201D} would delete \u{201C}Trip plan\u{201D}, which isn't the item you named. Do you want me to delete it? Say \u{201C}yes\u{201D}, or \u{201C}not yet\u{201D}.")
        #expect(DestructiveTarget.question(control: "", item: "Trip plan", named: true).hasPrefix("That would delete \u{201C}Trip plan\u{201D}. Do you"))
        #expect(DestructiveTarget.question(control: "Trash", item: "Lunch Friday - bob@gmail.com - Gmail", open: true, named: true)
            .hasPrefix("\u{201C}Trash\u{201D} would delete \u{201C}Lunch Friday - bob@gmail.com - Gmail\u{201D}, the item open in that window. Do you"))
    }
}
