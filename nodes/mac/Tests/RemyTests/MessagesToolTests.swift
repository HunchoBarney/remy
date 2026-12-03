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
        #expect(!MessagesTool.sameHandle("020 7946 0958", "+442079460958"), "a local number without its country code never matches")
        #expect(!MessagesTool.sameHandle("5035550100", "+445035550100"), "JARA-116: never the last ten digits alone")
        #expect(!MessagesTool.sameHandle("+15035550100", "+4415035550100"))
    }

    @Test(arguments: ["acknowledged", "failed", "timed-out"])
    func aScriptAttemptWithoutReadbackIsUnknownAndDoesNotFallThrough(_ reply: String) async {
        let person = MessagesTool.Recipient.person(name: "Quinn Fixture", names: ["Quinn Fixture"], handles: ["+15035550194"])
        let body = "Save me a seat at the café."
        var questions: [String] = []
        var posts: [[String]] = []
        let result = await MessagesTool.scripted(body, to: person, scriptable: { true }, live: { true },
                                                  strictOutcome: true, confirm: { prompt, _ in questions.append(prompt); return nil },
                                                  script: { source, args in
            if source == MessagesTool.chatIDsScript { return .done("any;-;+15035550194") }
            posts.append(args)
            switch reply {
            case "acknowledged": return .done("sent")
            case "failed": return .failed
            default: return .timedOut
            }
        })
        #expect(questions == ["Send “Save me a seat at the café.” to Quinn Fixture, one-on-one, in Messages?"])
        #expect(posts == [[body, "chat", "any;-;+15035550194"]])
        #expect(result?.ok == false)
        #expect(result?.unsure == true)
        #expect(result?.messagesOutcome == .unconfirmed)
    }

    @Test(arguments: [false, true])
    func returnIsUnconfirmedAfterOneAttemptEvenWhenItsResultIsLost(_ lost: Bool) async throws {
        enum Lost: Error { case result }
        var posts = 0
        let result = try await MessagesTool.postReturn(strictOutcome: true) {
            posts += 1
            if lost { throw Lost.result }
        }
        #expect(posts == 1)
        #expect(result?.ok == false)
        #expect(result?.unsure == true)
        #expect(result?.messagesOutcome == .unconfirmed)
    }

    @Test func legacyReturnStillLeavesReadbackToItsCaller() async throws {
        let result = try await MessagesTool.postReturn(strictOutcome: false) {}
        #expect(result == nil)
    }

    @Test func theOneOnOneChatIsFoundByTheContactsNumberAndIMessageWins() {
        let ids = ["any;+;chat123456789", "SMS;-;+15035550100", "any;-;+15035550100", "any;-;+19715550199", "any;-;sam@icloud.com"]
        #expect(MessagesTool.directChat(for: ["(503) 555-0100"], among: ids) == "any;-;+15035550100")
        #expect(MessagesTool.directChat(for: ["Sam@iCloud.com"], among: ids) == "any;-;sam@icloud.com")
        #expect(MessagesTool.directChat(for: ["503 555 0100"], among: ["SMS;-;+15035550100", " any;+;chat1"]) == "SMS;-;+15035550100")
        #expect(MessagesTool.directChat(for: ["+15035550111"], among: ids) == nil)
        #expect(MessagesTool.directChat(for: ["+44 20 7946 0958"], among: ["any;-;+12079460958"]) == nil)
        #expect(MessagesTool.directChat(for: ["(503) 555-0100"], among: ["any;-;+445035550100", "any;-;+5035550100"]) == nil, "a suffix match never picks the chat")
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

    /// #297 review: a script that refused the send falls to the window, which asks. His yes to that question replays the
    /// send, and the replay goes straight to the window instead of asking the script's question again.
    @Test func aSendTheScriptRefusedGoesStraightToTheWindowNextTime() async {
        let sam = MessagesTool.Recipient.person(name: "Sam", names: ["Sam"], handles: ["+15035550142"])
        var sends = 0, questions = 0
        let script = { (source: String, _: [String]) async -> AppIntegrations.ScriptOutcome in
            if source == MessagesTool.chatIDsScript { return .done("") }
            sends += 1
            return .failed
        }
        let first = await MessagesTool.scripted("on my way 4291", to: sam, scriptable: { true }, live: { true },
                                                confirm: { _, _ in nil }, script: script)
        #expect(first == nil && sends == 1, "the script refused, so the window takes it")
        let replay = await MessagesTool.scripted("on my way 4291", to: sam, scriptable: { true }, live: { true },
                                                 confirm: { _, _ in questions += 1; return .failed("asked") }, script: script)
        #expect(replay == nil && sends == 1 && questions == 0, "no second script question")
        let blocked = await MessagesTool.scripted("running late 4291", to: sam, scriptable: { false }, live: { true },
                                                  confirm: { _, _ in nil }, script: script)
        let granted = await MessagesTool.scripted("running late 4291", to: sam, scriptable: { true }, live: { true },
                                                  confirm: { _, _ in questions += 1; return .failed("asked") }, script: script)
        #expect(blocked == nil && granted == nil && questions == 0, "automation granted after the window asked")
        var steps: [String] = []
        for chats in ["", "any;-;+15035550142"] {
            _ = await MessagesTool.scripted("see you soon 4291", to: sam, scriptable: { true }, live: { true },
                                            confirm: { _, step in steps.append(step); return .failed("asked") },
                                            script: { source, _ in source == MessagesTool.chatIDsScript ? .done(chats) : .failed })
        }
        #expect(steps.count == 2 && steps[0] == steps[1], "a chat list that fills in keeps one question")
        var target: [String] = []
        _ = await MessagesTool.scripted("hi 4291", to: sam, scriptable: { true }, live: { true }, confirm: { _, _ in nil },
                                        script: { source, arguments in
                                            if source == MessagesTool.chatIDsScript { return .done("any;-;+445035550142") }
                                            target = Array(arguments.dropFirst())
                                            return .done("sent")
                                        })
        #expect(target == ["participant", "+15035550142"], "a chat whose number only ends the same never reaches the send script")
        var sent: [String] = []
        let approved = await MessagesTool.scripted("be there at 8 4291", to: sam, scriptable: { true }, live: { true }, confirm: { _, _ in nil },
                                                   script: { source, arguments in
                                                       if source == MessagesTool.chatIDsScript { return .failed }
                                                       sent = arguments
                                                       return .done("sent")
                                                   })
        #expect(approved?.ok == true && sent == ["be there at 8 4291", "participant", "+15035550142"], "an unreadable chat list still sends on his yes")
    }
}
