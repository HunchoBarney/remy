import Foundation
import Testing
@testable import Remy

@MainActor
struct HomeMailFilesTests {
    private func file(_ id: String, _ bytes: Data = Data("abc".utf8)) -> [String: Any] {
        ["type": "mail.attach", "id": id, "account": "work", "name": "a.txt", "mime": "text/plain", "data": bytes.base64EncodedString()]
    }

    @Test func asksTheBrainWhereAFileGoesAndNeverForOneOverTheLimit() {
        let files = HomeMailFiles()
        let request = files.take(file("one"))
        #expect(request?["type"] as? String == "mail.upload")
        #expect(request?["md5"] as? String == "900150983cd24fb0d6963f7d28e17f72")
        #expect(request?["size"] as? Int == 3)
        #expect(request?["data"] == nil)
        #expect(files.take(file("one")) == nil)
        #expect(files.take(file("big", Data(count: HomeMailFiles.limit + 1))) == nil)
    }

    @Test func forwardsOnlyTheDraftSourceForAReplacement() {
        let files = HomeMailFiles()
        var message = file("one")
        message["source"] = ["thread": "a", "draft": "d1", "opened": "v1", "extra": "unused"]
        let request = files.take(message)
        #expect(request?["source"] as? [String: String] == ["thread": "a", "draft": "d1", "opened": "v1"])
        #expect(request?["data"] == nil)
        message["id"] = "two"
        message["source"] = ["thread": "a", "draft": "d1"]
        #expect(files.take(message)?["source"] == nil)
    }

    @Test func sendsOnlyToAnHttpsAddressAndTakesNoAnswerItDidNotAskFor() {
        let files = HomeMailFiles()
        var said: [String] = []
        files.say = { said.append($0["type"] as? String ?? "") }
        let answer: [String: Any] = ["type": "mail.upload", "id": "one", "key": "k", "url": "http://files.example.com/put"]
        #expect(!files.answered(answer))
        _ = files.take(file("one"))
        #expect(files.answered(answer))
        #expect(said == ["error"])
        #expect(!files.answered(answer))
        _ = files.take(file("two"))
        #expect(!files.answered(["type": "error", "id": "two", "error": "No"]))
    }
}
