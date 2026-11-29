import Testing
import UserNotifications
@testable import Remy

@MainActor
struct TimersCancellationTests {
    @Test func grantingNotificationPermissionDoesNotScheduleACancelledTimer() async {
        let timer = Task {
            var scheduled = false
            let result = await TimersTool.scheduleWhenAuthorized(status: { .notDetermined }, request: {
                withUnsafeCurrentTask { $0?.cancel() }
                return true
            }, schedule: {
                scheduled = true
                return NodeResult(text: "Timer set.")
            })
            return (result.error, scheduled)
        }

        let (error, scheduled) = await timer.value
        #expect(error == "This request was stopped.")
        #expect(!scheduled)
    }
}
