import Foundation
import Testing
@testable import Remy

@MainActor
struct MailToolTests {
    private final class Sent: @unchecked Sendable { var arguments: [String]? }

    /// JARA-116: the send script gets the draft as he approved it and sends only if it still reads the same.
    @Test func theSendScriptChecksTheApprovedDraftInTheSameRun() async {
        let whole = "Sam <sam@example.com>\u{1F}Plans\u{1F}See you at 6\u{1F}\u{1F}"
        let sent = Sent()
        let describe = MailTool.describeScript, send = MailTool.sendScript
        let integrations = AppIntegrations(
            script: { source, arguments in
                if source == describe { return whole }
                if source == send { sent.arguments = arguments; return "changed" }
                return nil
            },
            openInFront: { _, _ in 0 }, addEvent: { _ in .failed }, addReminder: { _, _, _ in .failed })
        let result = await MailTool.run("mail_send", ["draft_id": .number(7)], integrations) { _, _ in nil }
        #expect(sent.arguments == ["7", whole])
        #expect(!result.ok && result.error?.contains("changed after you approved") == true)
    }
}
