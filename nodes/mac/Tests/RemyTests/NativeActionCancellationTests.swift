import Testing
@testable import Remy

@MainActor
struct NativeActionCancellationTests {
    @Test nonisolated func cancelledPermissionGrantDoesNotRunTheCalendarOrReminderWrite() async {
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

    @Test func cancelledSpotifyPreparationDoesNotPlayTrack() async {
        let task = Task {
            var played = false
            do {
                _ = try await NodeTools.playSpotifyTrack("spotify:track:0123456789AbCdEfGhIjKl", prepare: {
                    withUnsafeCurrentTask { $0?.cancel() }
                }, play: { _ in
                    played = true
                    return nil
                })
                return (false, played)
            } catch {
                return (error is CancellationError, played)
            }
        }

        let (cancelled, played) = await task.value
        #expect(cancelled)
        #expect(!played)
    }

    @Test(arguments: ["move_event", "delete_event"])
    func calendarEditCancelledDuringStoreLoadIsStopped(_ tool: String) async {
        let task = Task {
            await CalendarTool.run(tool, [:], loadStore: {
                withUnsafeCurrentTask { $0?.cancel() }
                return nil
            }, confirm: { _ in
                Issue.record("A cancelled Calendar request reached consent.")
                return nil
            })
        }

        let result = await task.value
        #expect(result.error == "This request was stopped.")
    }

    @Test func reminderCompletionCancelledDuringStoreLoadIsStopped() async {
        let task = Task {
            await RemindersTool.run("complete_reminder", [:], .live, loadStore: {
                withUnsafeCurrentTask { $0?.cancel() }
                return nil
            })
        }

        let result = await task.value
        #expect(result.error == "This request was stopped.")
    }
}
