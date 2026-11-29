import Testing
@testable import Remy

@MainActor
struct MissionControlCancellationTests {
    @Test func cancelledSwitchDoesNotTryAnotherWayToCloseMissionControl() async {
        let close = Task {
            var attempts = 0
            let closed = await MissionControl.close(isOpen: { true }, settle: {
                withUnsafeCurrentTask { $0?.cancel() }
                return false
            }, attempts: [{ attempts += 1; return true }, { attempts += 1; return true }])
            return (closed, attempts)
        }

        let (closed, attempts) = await close.value
        #expect(!closed)
        #expect(attempts == 1)
    }
}
