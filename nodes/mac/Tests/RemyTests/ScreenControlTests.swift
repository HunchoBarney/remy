import Foundation
import Testing
@testable import Remy

@MainActor
struct ScreenControlTests {
    private func person(_ name: String) -> ContactsLookup.Person {
        ContactsLookup.Person(display: name, names: [name], phones: ["+15035550100"], emails: [])
    }

    @Test func aMisheardNameReachesTheOneContactItSoundsLike() {
        let people = ["Jaskarn Lally", "Jaspreet Lal", "Eknoor", "Ekam Singh", "Jason Smith", "Tom Lee"].map(person)
        #expect(ContactsLookup.likely("Jascar and Lolly", among: people, recent: []).map(\.display) == ["Jaskarn Lally"])
        #expect(ContactsLookup.likely("Iknoor", among: people, recent: []).map(\.display) == ["Eknoor"])
        #expect(ContactsLookup.likely("Ek Noor", among: people, recent: []).map(\.display) == ["Eknoor"])
        #expect(ContactsLookup.likely("Mom", among: people, recent: []).isEmpty)
    }

    @Test func aSoundAlikeWithNoNumberOrEmailGivesWayToOneThatHasThem() {
        let unreachable = ContactsLookup.Person(display: "Eknoor", names: ["Eknoor"], phones: [], emails: [])
        let people = [unreachable, person("Eknur Gill"), person("Tom Lee")]
        let textable: (ContactsLookup.Person) -> Bool = { !($0.phones + $0.emails).isEmpty }
        #expect(ContactsLookup.match("Iknoor", among: people, recent: []).map(\.display).contains("Eknoor"))
        #expect(ContactsLookup.match("Iknoor", among: people, recent: [], reachable: textable).map(\.display) == ["Eknur Gill"])
        #expect(ContactsLookup.match("Tom Lee", among: people, recent: [], reachable: textable).map(\.display) == ["Tom Lee"])
    }

    @Test func twoNamesTooCloseToCallComeBackAsAChoiceAndARecentChatBreaksATie() {
        let people = ["Harman Gill", "Harmon Sidhu"].map(person)
        #expect(ContactsLookup.likely("Harmin", among: people, recent: []).count == 2)
        #expect(ContactsLookup.likely("Harmin", among: people, recent: ["Someone Else", "Harmon Sidhu"]).map(\.display) == ["Harmon Sidhu"])
    }

    @Test func aPageOnTheSameSiteOpensInTheTabHeIsOn() {
        let watch = URL(string: "https://www.youtube.com/watch?v=X5FuYnLtB6k")!
        #expect(ScriptableBrowser.sameSite(URL(string: "https://youtube.com/"), watch))
        #expect(!ScriptableBrowser.samePage(URL(string: "https://www.youtube.com/"), watch))
        #expect(!ScriptableBrowser.sameSite(URL(string: "https://www.google.com/"), watch))
    }

    @Test func aSearchOnTheSiteHesOnIsntMistakenForSomethingOnScreen() {
        #expect(ScriptableBrowser.isSearch(URL(string: "https://www.google.com/search?q=weather+today")!))
        #expect(ScriptableBrowser.isSearch(URL(string: "https://www.youtube.com/results?search_query=lofi")!))
        #expect(!ScriptableBrowser.isSearch(URL(string: "https://www.youtube.com/watch?v=X5FuYnLtB6k")!))
    }

    @Test func aForegroundAskRunsInTheBackgroundInsteadOfFailing() {
        let args: [String: JSONValue] = ["pid": .number(1), "key": .string("f"), "delivery_mode": .string("foreground"),
                                         "foreground_fallback": .bool(true),
                                         "steps": .array([.object(["tool": .string("press_key"), "args": .object(["key": .string("c"), "delivery_mode": .string("foreground")])])])]
        let background = NodeTools.inBackground(args)
        #expect(background["delivery_mode"] == nil)
        #expect(background["foreground_fallback"] == nil)
        #expect(background["steps"]?.array?.first?["args"]?["delivery_mode"] == nil)
        #expect(background["key"]?.string == "f")
    }

    @Test func shorthandClicksStayInTheBackgroundLikeLonghandClicks() {
        let point: [String: JSONValue] = ["pid": .number(123), "window_id": .number(456), "x": .number(10), "y": .number(20)]
        var foreground = point
        foreground["delivery_mode"] = .string("foreground")
        let check = JSONValue.object(["role": .string("button"), "name": .string("Blue square")])
        let steps: [JSONValue] = [
            .object(["tool": .string("click"), "args": .object(foreground)]),
            .object(["click": .object(foreground), "wait_for": check, "timeout_ms": .number(250)]),
            .object(["press": .object(foreground), "expect": .array([check])]),
        ]
        let background = NodeTools.inBackground(["steps": .array(steps), "foreground_fallback": .bool(true)])
        #expect(background == ["steps": .array([
            .object(["tool": .string("click"), "args": .object(point)]),
            .object(["click": .object(point), "wait_for": check, "timeout_ms": .number(250)]),
            .object(["press": .object(point), "expect": .array([check])]),
        ])])
    }

    @Test func theDriversLegacyDispatchAndMixedCaseCannotRequestForegroundInput() {
        let key: JSONValue = .object(["key": .string("c"), "delivery_mode": .string("Foreground"), "dispatch": .string("FOREGROUND")])
        let text: JSONValue = .object(["text": .string("foreground"), "delivery_mode": .string("background")])
        let background = NodeTools.inBackground([
            "dispatch": .string("foreground"),
            "steps": .array([.object(["key": key]), .object(["type": text])]),
        ])
        #expect(background == ["steps": .array([.object(["key": .object(["key": .string("c")])]), .object(["type": text])])])
        #expect(NodeTools.inBackground(["delivery_mode": .string("FoReGrOuNd")]).isEmpty)
    }
}
