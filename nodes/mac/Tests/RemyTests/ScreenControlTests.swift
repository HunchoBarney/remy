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
}
