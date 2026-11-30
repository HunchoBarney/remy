import ApplicationServices
import Testing
@testable import Remy

struct WindowsMinimizeTests {
    @Test func onlyADefiniteRefusalMovesOnToTheButtonOrHiding() {
        for status: AXError in [.attributeUnsupported, .actionUnsupported, .notImplemented, .illegalArgument] {
            #expect(Windows.refused(status))
        }
        for status: AXError in [.success, .cannotComplete, .failure] {
            #expect(!Windows.refused(status))
        }
    }

    @Test func anUnconfirmedWriteTellsTheBrainNotToRunItAgain() {
        let unsure = NodeResult.unsure("I asked Capy to minimize, but couldn't confirm it did, so I didn't try again.")
        #expect(!unsure.ok && unsure.unsure)
        #expect(unsure.json["unsure"] as? Bool == true)
        #expect(NodeResult.failed("No window.").json["unsure"] == nil)
    }

    @MainActor @Test func anOlderBrainGetsMainsShapeSoItNeverRetries() {
        let unsure = NodeResult.unsure("I asked Capy to minimize, but couldn't confirm it did, so I didn't try again.")
        let current = BrainLink.wire(unsure, readsUnsure: true)
        #expect(current["ok"] as? Bool == false && current["unsure"] as? Bool == true)
        let older = BrainLink.wire(unsure, readsUnsure: false)
        #expect(older["ok"] as? Bool == true && older["unsure"] == nil)
        #expect(older["text"] as? String == unsure.error)
        let failed = BrainLink.wire(.failed("No window."), readsUnsure: false)
        #expect(failed["ok"] as? Bool == false)
    }

    @MainActor @Test func onlyAPlainSendInAMessagingAppTakesAYesFromAnywhere() {
        #expect(NodeTools.spokenSend("Send", app: "com.tinyspeck.slackmacgap"))
        #expect(NodeTools.spokenSend("Reply all", app: "com.apple.mail"))
        #expect(!NodeTools.spokenSend("Send", app: "com.apple.Safari"))
        #expect(!NodeTools.spokenSend("Send", app: "com.google.Chrome"))
        #expect(!NodeTools.spokenSend("Send", app: nil))
        #expect(!NodeTools.spokenSend("Send $20", app: "com.tinyspeck.slackmacgap"))
    }
}
