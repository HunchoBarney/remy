import Testing
@testable import Remy

@MainActor
struct NativeActionCancellationTests {
    @Test func cancelledPermissionGrantDoesNotRunTheCalendarOrReminderWrite() async {
        let task = Task {
            var wrote = false
            let result = await AppIntegrations.withWriteAccess({
                withUnsafeCurrentTask { $0?.cancel() }
                return true
            }) { _ in
                wrote = true
                return .saved
            }
            return (result, wrote)
        }

        let (result, wrote) = await task.value
        #expect(result == .failed)
        #expect(!wrote)
    }

    @Test func cancelledSpotifyStateReadDoesNotPressPlay() async {
        let task = Task {
            var pressed = false
            do {
                _ = try await NodeTools.pressSpotifyResult(state: {
                    withUnsafeCurrentTask { $0?.cancel() }
                    return nil
                }, press: { pressed = true })
                return (false, pressed)
            } catch {
                return (error is CancellationError, pressed)
            }
        }

        let (cancelled, pressed) = await task.value
        #expect(cancelled)
        #expect(!pressed)
    }
}
