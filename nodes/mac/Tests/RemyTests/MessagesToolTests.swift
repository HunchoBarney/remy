import Testing
@testable import Remy

@MainActor
struct MessagesToolTests {
    @Test func aPhoneNumberMatchesHoweverItIsWritten() {
        #expect(MessagesTool.sameHandle("+15035550100", "(503) 555-0100"))
        #expect(MessagesTool.sameHandle("503.555.0100", "1 503 555 0100"))
        #expect(MessagesTool.sameHandle("Sam@iCloud.com", "sam@icloud.com"))
        #expect(!MessagesTool.sameHandle("+15035550100", "+15035550101"))
        #expect(!MessagesTool.sameHandle("sam@icloud.com", "+15035550100"))
        #expect(!MessagesTool.sameHandle("12345", "12345"))
        #expect(!MessagesTool.sameHandle("+442079460958", "+12079460958"))
        #expect(MessagesTool.sameHandle("020 7946 0958", "+442079460958"))
    }

    @Test func theOneOnOneChatIsFoundByTheContactsNumberAndIMessageWins() {
        let ids = ["any;+;chat123456789", "SMS;-;+15035550100", "any;-;+15035550100", "any;-;+19715550199", "any;-;sam@icloud.com"]
        #expect(MessagesTool.directChat(for: ["(503) 555-0100"], among: ids) == "any;-;+15035550100")
        #expect(MessagesTool.directChat(for: ["Sam@iCloud.com"], among: ids) == "any;-;sam@icloud.com")
        #expect(MessagesTool.directChat(for: ["503 555 0100"], among: ["SMS;-;+15035550100", " any;+;chat1"]) == "SMS;-;+15035550100")
        #expect(MessagesTool.directChat(for: ["+15035550111"], among: ids) == nil)
        #expect(MessagesTool.directChat(for: ["+44 20 7946 0958"], among: ["any;-;+12079460958"]) == nil)
    }

    @Test func aGroupIsNeverTakenForAPersonsChat() {
        #expect(MessagesTool.directChat(for: ["chat123456789"], among: ["any;+;chat123456789"]) == nil)
    }

    @Test func aNewChatIsAddressedTheWayMessagesExpects() {
        #expect(MessagesTool.participantHandle("(503) 555-0100") == "+15035550100")
        #expect(MessagesTool.participantHandle("1 503 555 0100") == "+15035550100")
        #expect(MessagesTool.participantHandle("+44 20 7946 0958") == "+442079460958")
        #expect(MessagesTool.participantHandle("sam@icloud.com") == "sam@icloud.com")
    }
}
