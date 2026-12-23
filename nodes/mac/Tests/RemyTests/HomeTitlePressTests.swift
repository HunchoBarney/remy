import Testing
@testable import Remy

struct HomeTitlePressTests {
    typealias Press = HomeWindow.TitlePress

    @Test func onePressMovesTheWindow() {
        for choice in [nil, "Maximize", "Minimize", "None"] { #expect(Press(clicks: 1, doubleClick: choice) == .drag) }
    }

    @Test func aDoubleClickFollowsHisChoiceAndZoomsWithoutOne() {
        #expect(Press(clicks: 2, doubleClick: nil) == .zoom)
        #expect(Press(clicks: 2, doubleClick: "Maximize") == .zoom)
        #expect(Press(clicks: 2, doubleClick: "Fill") == .zoom)
        #expect(Press(clicks: 2, doubleClick: "Minimize") == .minimize)
        #expect(Press(clicks: 2, doubleClick: "None") == .nothing)
    }

    @Test func aThirdPressMovesItAgain() {
        #expect(Press(clicks: 3, doubleClick: nil) == .drag)
    }
}
