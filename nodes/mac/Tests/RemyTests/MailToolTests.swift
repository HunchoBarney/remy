import Foundation
import Testing
@testable import Remy

@MainActor
struct MailToolTests {
    private final class Sent: @unchecked Sendable { var arguments: [String]?; var approved: String? }

    private func alex(_ emails: String...) -> ContactsLookup.Person {
        ContactsLookup.Person(display: "Alex", names: ["Alex"], phones: ["555-0100"], emails: emails)
    }

    private func drafting(_ sent: Sent, _ people: [ContactsLookup.Person]) -> ChatTools {
        let tools = ChatTools(consent: LocalConsent())
        tools.contactsRefused = { false }
        tools.mailContacts = { $0(people) }
        tools.mailAccess = { .notAsked }
        let describe = MailTool.describeScript
        tools.script = { source, arguments, _ in
            sent.arguments = arguments
            if source == AppIntegrations.mailDraftScript { return .done("7") }
            if source == describe { return .done("alex@home.example\u{1F}Lunch\u{1F}Noon?") }
            Issue.record("Unexpected script")
            return .failed
        }
        return tools
    }

    @Test func sameNameAsksBeforeMailAccessAndTheAddressSurvivesReordering() async {
        let work = alex("alex@work.example"), home = alex("alex@home.example")
        let sent = Sent()
        let tools = drafting(sent, [work, home])
        let args: [String: JSONValue] = ["to": .string("Alex")]
        let first = await tools.run("mail_draft", args, run: "first")
        #expect(first.error == "Which full email address should I use?")
        tools.mailContacts = { $0([home, work]) }
        let again = await tools.run("mail_draft", args, run: "again")
        #expect(again.error == first.error)
        #expect(sent.arguments == nil)

        tools.contactsRefused = { true }
        tools.mailContacts = { _ in Issue.record("An address needs no lookup"); return [] }
        let chosen: [String: JSONValue] = ["to": .string("alex@home.example"), "subject": .string("Lunch"), "body": .string("Noon?")]
        let draft = await tools.run("mail_draft", chosen, run: "chosen")
        #expect(draft.ok)
        #expect(sent.arguments == ["Lunch", "Noon?", "alex@home.example"])
        let send = await tools.run("mail_send", ["draft_id": .number(7)], run: "send")
        #expect(!send.ok && send.consent?.contains("alex@home.example") == true)
        #expect(send.consentTier == LocalConsent.Tier.tap.rawValue)
    }

    @Test func onePersonWithTwoAddressesOnTheSameDomainNeedsAChoice() async {
        let sent = Sent()
        let tools = drafting(sent, [alex("alex.work@example.test", "alex.home@example.test")])
        let result = await tools.run("mail_draft", ["to": .string("Alex")], run: "r")
        #expect(result.error == "Which full email address should I use?")
        #expect(sent.arguments == nil)
    }

    @Test func onlyOneDistinctAddressDraftsWithoutAQuestion() async {
        let sent = Sent()
        let tools = drafting(sent, [alex(" ", " alex+tag@example.test ", "alex+tag@example.test")])
        let result = await tools.run("mail_draft", ["to": .string("Alex")], run: "r")
        #expect(result.ok)
        #expect(sent.arguments == ["", "", "alex+tag@example.test"])
    }

    @Test func oneDestinationAcrossAllFuzzyMatchesIsStillUsable() async {
        let people = ["Alex Chen", "Alex Wang", "Alex Hall", "Alex Bell"].map {
            ContactsLookup.Person(display: $0, names: [$0], phones: [], emails: ["shared@example.test"])
        }
        #expect(ContactsLookup.match("Alec", among: people, recent: []).count == 3)
        #expect(ContactsLookup.match("Alec", among: people, recent: [], shortlist: false).count == 4)
        let sent = Sent()
        let result = await drafting(sent, people).run("mail_draft", ["to": .string("Alec")], run: "r")
        #expect(result.ok)
        #expect(sent.arguments == ["", "", "shared@example.test"])
    }

    @Test func exactAddressWinsOverAShorterNameInEitherOrder() async {
        let exact = ContactsLookup.Person(display: "Alex Chen", names: ["Alex Chen"], phones: [], emails: ["chen@example.test"])
        let other = alex("other@example.test")
        for people in [[exact, other], [other, exact]] {
            let sent = Sent()
            let result = await drafting(sent, people).run("mail_draft", ["to": .string("Alex Chen")], run: "r")
            #expect(result.ok)
            #expect(sent.arguments == ["", "", "chen@example.test"])
        }
    }

    @Test func missingOrIndistinguishableAddressesNeverPickOne() async {
        let sent = Sent()
        let contacts = [alex(""), alex("alex@example.test,other@example.test"),
                        alex("a@one.example", "b@two.example", "c@three.example", "d@four.example"),
                        alex("alex.long.name.home+list@example.test", "alex.long.name.work+list@example.test")]
        for person in contacts {
            let result = await drafting(sent, [person]).run("mail_draft", ["to": .string("Alex")], run: "r")
            #expect(!result.ok && result.error?.contains("address") == true)
            #expect(result.error?.contains(" or ") == false)
        }
        #expect(sent.arguments == nil)
    }

    /// JARA-116: the send script gets the draft as he approved it and sends only if it still reads the same. The draft
    /// goes in a private file, not argv, so a long body still fits, and the file is gone once the send answers.
    @Test func theSendScriptChecksTheApprovedDraftInTheSameRun() async throws {
        let whole = "Sam <sam@example.com>\u{1F}Plans\u{1F}" + String(repeating: "See you at 6. ", count: 40_000) + "\u{1F}\u{1F}"
        let sent = Sent()
        let describe = MailTool.describeScript, send = MailTool.sendScript
        let integrations = AppIntegrations(
            script: { source, arguments in
                if source == describe { return whole }
                if source == send {
                    sent.arguments = arguments
                    sent.approved = arguments.count == 2 ? try? String(contentsOfFile: arguments[1], encoding: .utf8) : nil
                    return "changed"
                }
                return nil
            },
            openInFront: { _, _ in 0 }, addEvent: { _ in .failed }, addReminder: { _, _, _ in .failed })
        let result = await MailTool.run("mail_send", ["draft_id": .number(7)], integrations) { _, _ in nil }
        let arguments = try #require(sent.arguments)
        #expect(arguments.count == 2 && arguments[0] == "7" && arguments[1].utf8.count < 1_000)
        #expect(sent.approved == whole)
        #expect(!FileManager.default.fileExists(atPath: arguments[1]))
        #expect(MailTool.sendScript.contains("set approved to read (POSIX file (item 3 of argv)) as «class utf8»"))
        #expect(!result.ok && result.error?.contains("changed after you approved") == true)
    }

    /// JARA-116: attachments are compared as an ordered list with its count, each name on its own, so two files and one
    /// file whose name holds the same text read differently.
    @Test func attachmentsAreReadAsACountedListOfNames() async {
        for source in [MailTool.describeScript, MailTool.sendScript] {
            #expect(source.contains("set attached to ((count of files) as text) & (character id 30) & (files as text)"))
            #expect(source.contains("set AppleScript's text item delimiters to (character id 30)"))
        }
        let two = "Sam <sam@example.com>\u{1F}Plans\u{1F}See you\u{1F}\u{1F}\u{1F}\u{1F}2\u{1E}a.pdf\u{1E}b.pdf"
        let asked = Asked()
        let integrations = AppIntegrations(
            script: { _, _ in two }, openInFront: { _, _ in 0 }, addEvent: { _ in .failed }, addReminder: { _, _, _ in .failed })
        _ = await MailTool.run("mail_send", ["draft_id": .number(7)], integrations) { question, _ in asked.question = question; return .failed("asked") }
        #expect(asked.question?.contains("attaching a.pdf, b.pdf") == true)
    }

    private final class Asked: @unchecked Sendable { var question: String? }
}
