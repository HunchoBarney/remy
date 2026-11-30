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
}
