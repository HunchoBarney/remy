import Foundation
import Testing
@testable import Remy

@MainActor
struct MailToolTests {
    private final class Sent: @unchecked Sendable { var arguments: [String]?; var approved: String? }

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
