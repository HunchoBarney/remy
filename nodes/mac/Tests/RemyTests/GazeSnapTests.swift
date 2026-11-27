import Foundation
import Testing
@testable import Remy

struct GazeSnapTests {
    /// A Mail-like toolbar: 32×28 pt buttons, 8 pt apart.
    private let toolbar = ["Reply", "Reply All", "Forward", "Archive", "Trash"].enumerated().map { i, name in
        GazeTarget(token: "s1:\(i)", role: "button", label: name, frame: CGRect(x: 400 + Double(i) * 40, y: 100, width: 32, height: 28))
    }
    private let tight = CGSize(width: 10, height: 10)

    @Test func aSteadyLookOnOneButtonSnapsToIt() {
        let points = (0..<10).map { _ in CGPoint(x: 536, y: 114) }
        #expect(GazeSnapper.snap(toolbar, points: points, sigma: tight).snap == .one(toolbar[3], confidence: 1))
    }

    @Test func aLookBetweenButtonsNumbersTheCloseOnesInReadingOrder() {
        let points = (0..<10).map { _ in CGPoint(x: 512, y: 114) }
        guard case .several(let close) = GazeSnapper.snap(toolbar, points: points, sigma: CGSize(width: 30, height: 20)).snap else {
            Issue.record("expected badges")
            return
        }
        #expect(close.count >= 2 && close.count <= GazeSnapper.badges)
        #expect(close.contains(toolbar[2]) && close.contains(toolbar[3]))
        #expect(close == GazeSnapper.readingOrder(close))
    }

    @Test func aLookFarFromEveryTargetFindsNothing() {
        let points = (0..<10).map { _ in CGPoint(x: 900, y: 700) }
        #expect(GazeSnapper.snap(toolbar, points: points, sigma: tight).snap == .none)
    }

    @Test func hisWordsPickTheNamedTargetNearHisGaze() {
        let points = (0..<10).map { _ in CGPoint(x: 512, y: 114) }
        let (snap, named) = GazeSnapper.snap(toolbar, points: points, sigma: CGSize(width: 30, height: 20), said: "click archive")
        #expect(named)
        #expect(snap == .one(toolbar[3], confidence: 0.9))
        let far = GazeSnapper.snap(toolbar, points: (0..<10).map { _ in CGPoint(x: 900, y: 700) }, sigma: tight, said: "click archive")
        #expect(!far.named && far.snap == .none)
    }

    /// The calibration's floor is 5% of the display's height, 72 pt on a
    /// 1440 pt display: wider than a toolbar button is tall.
    @Test func aLooseCalibrationStillLandsOnSmallButtons() {
        let points = (0..<10).map { _ in CGPoint(x: 536, y: 114) }
        guard case .one(let target, _) = GazeSnapper.snap(toolbar, points: points, sigma: CGSize(width: 12, height: 72)).snap else {
            Issue.record("expected one winner")
            return
        }
        #expect(target == toolbar[3])
        let loose = CGSize(width: 58, height: 72)
        let (snap, named) = GazeSnapper.snap(toolbar, points: points, sigma: loose, said: "click archive")
        #expect(named && snap == .one(toolbar[3], confidence: 0.9))
    }

    @Test func aSmallButtonInsideABigGroupWinsItsOwnArea() {
        let group = GazeTarget(token: "s1:9", role: "cell", label: "Row", frame: CGRect(x: 380, y: 90, width: 300, height: 50))
        let points = (0..<10).map { _ in CGPoint(x: 456, y: 114) }
        guard case .one(let target, _) = GazeSnapper.snap(toolbar + [group], points: points, sigma: tight).snap else {
            Issue.record("expected one winner")
            return
        }
        #expect(target == toolbar[1])
    }

    @Test func aWindowReadKeepsOnlyPressableElementsWithFrames() throws {
        let json = """
        {"snapshot_id": "s7", "window_bounds": {"x": 0, "y": 0, "width": 1000, "height": 800}, "elements": [
          {"element_token": "s7:1", "role": "AXButton", "title": "Send", "frame": {"x": 10, "y": 10, "w": 60, "h": 24}},
          {"element_token": "s7:2", "role": "AXStaticText", "value": "Hello", "frame": {"x": 10, "y": 40, "w": 60, "h": 24}},
          {"element_token": "s7:3", "role": "AXLink", "description": "Docs", "frame": {"x": 10, "y": 70, "w": 2, "h": 2}},
          {"element_token": "s7:4", "role": "AXTextArea", "frame": {"x": 0, "y": 0, "w": 1000, "h": 800}},
          {"element_token": "s7:5", "role": "link", "label": "Docs", "frame": {"x": 100, "y": 70, "w": 40, "h": 18}},
          {"role": "AXButton", "title": "No token", "frame": {"x": 200, "y": 70, "w": 40, "h": 18}}
        ]}
        """
        let state = try JSONDecoder().decode(JSONValue.self, from: Data(json.utf8))
        #expect(GazeSnapper.targets(in: state) == [
            GazeTarget(token: "s7:1", role: "button", label: "Send", frame: CGRect(x: 10, y: 10, width: 60, height: 24)),
            GazeTarget(token: "s7:5", role: "link", label: "Docs", frame: CGRect(x: 100, y: 70, width: 40, height: 18)),
        ])
    }

    @Test func hisAnswerToTheBadges() {
        #expect(GazeSnapper.answer("two") == .number(2))
        #expect(GazeSnapper.answer("Number 3.") == .number(3))
        #expect(GazeSnapper.answer("the second one") == .number(2))
        #expect(GazeSnapper.answer("click the first one") == .number(1))
        #expect(GazeSnapper.answer("one") == .number(1))
        #expect(GazeSnapper.answer("to") == .number(2))
        #expect(GazeSnapper.answer("next") == .next)
        #expect(GazeSnapper.answer("next one") == .next)
        #expect(GazeSnapper.answer("this one") == nil)
        #expect(GazeSnapper.answer("next page") == nil)
        #expect(GazeSnapper.answer("play the next song") == nil)
        #expect(GazeSnapper.answer("send it to two people at the office now") == nil)
    }

    @Test func anOrdinaryRequestWhileTheBadgesAreUpIsNoAnswer() {
        #expect(GazeSnapper.answer("set a timer for 3 minutes") == nil)
        #expect(GazeSnapper.answer("open two new tabs") == nil)
        #expect(GazeSnapper.answer("what's next on my calendar") == nil)
        #expect(GazeSnapper.answer("go to the next tab") == nil)
        #expect(GazeSnapper.answer("press number two please") == .number(2))
        #expect(GazeSnapper.answer("don't click the second one") == nil)
    }

    @Test func pointingWords() {
        #expect(GazeSnapper.points("click this"))
        #expect(GazeSnapper.points("what's that"))
        #expect(!GazeSnapper.points("thistle"))
        #expect(!GazeSnapper.points("click send"))
        #expect(GazeSnapper.pointsAlone("this one"))
        #expect(GazeSnapper.pointsAlone("click that"))
        #expect(!GazeSnapper.pointsAlone("close that window"))
        #expect(!GazeSnapper.pointsAlone("one"))
    }
}
