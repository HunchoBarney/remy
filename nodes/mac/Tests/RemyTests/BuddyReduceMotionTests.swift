import Testing
@testable import RemyBuddy

@MainActor
struct BuddyReduceMotionTests {
    @Test func blinksOnlyWithoutReduceMotion() {
        let model = BuddyModel(size: 40)
        model.reduceMotion = false
        #expect(model.blinker != nil)
        model.reduceMotion = true
        #expect(model.blinker == nil)
        #expect(!model.blinking)
        model.reduceMotion = false
        #expect(model.blinker != nil)
        model.stop()
    }
}
