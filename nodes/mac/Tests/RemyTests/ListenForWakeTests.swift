import Foundation
import Testing
@testable import Remy

struct ListenForWakeTests {
    @Test func onUntilTurnedOffOnThisMac() {
        let defaults = UserDefaults(suiteName: "remy.wake.tests.\(UUID().uuidString)")!
        let wake = ListenForWake(defaults: defaults)
        #expect(wake.on)
        wake.on = false
        #expect(!ListenForWake(defaults: defaults).on)
        wake.on = true
        #expect(ListenForWake(defaults: defaults).on)
    }
}
