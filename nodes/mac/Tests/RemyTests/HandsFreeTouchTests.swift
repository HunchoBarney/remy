import CoreGraphics
import Foundation
import Testing
@testable import Remy

struct HandsFreeTouchTests {
    @Test func observesOnlyLiveOrTheConfirmedWakeWindow() {
        var state = HandsFreeTouchWindow()
        let beforeWake = state.counts(.keyboard, at: 10, burst: false)
        #expect(!beforeWake)
        state.wakeUntil = 190
        let duringWake = state.counts(.keyboard, at: 10, burst: false)
        #expect(duringWake)
        let justBeforeExpiry = state.counts(.keyboard, at: 189.9, burst: false)
        #expect(justBeforeExpiry)
        let atExpiry = state.counts(.keyboard, at: 190, burst: false)
        #expect(!atExpiry)
        state.live = true
        let duringLive = state.counts(.keyboard, at: 200, burst: false)
        #expect(duringLive)
        state.live = false
        let afterLive = state.counts(.keyboard, at: 201, burst: false)
        #expect(!afterLive)
    }

    @Test func coalescesMovementAndWheelBurstsButNotDiscreteTouches() {
        var state = HandsFreeTouchWindow()
        state.live = true
        let firstMove = state.counts(.pointer, at: 1, burst: true)
        #expect(firstMove)
        let secondMove = state.counts(.pointer, at: 1.1, burst: true)
        #expect(!secondMove)
        let thirdMove = state.counts(.pointer, at: 1.4, burst: true)
        #expect(!thirdMove)
        let scroll = state.counts(.scroll, at: 1.5, burst: true)
        #expect(scroll)
        let click = state.counts(.click, at: 1.5, burst: false)
        #expect(click)
        let firstKey = state.counts(.keyboard, at: 1.51, burst: false)
        #expect(firstKey)
        let secondKey = state.counts(.keyboard, at: 1.52, burst: false)
        #expect(secondKey)
        let nextBurst = state.counts(.pointer, at: 1.8, burst: true)
        #expect(nextBurst)
        state.resetBursts()
        let afterReset = state.counts(.pointer, at: 1.81, burst: true)
        #expect(afterReset)
    }

    @Test func recognizesHardwareMissingOriginAndTheTwoSyntheticMarkers() throws {
        #expect(HandsFreeTouchOrigin(pid: 0, tag: nil) == .physical)
        #expect(HandsFreeTouchOrigin(pid: 824, tag: nil) == .synthetic)
        #expect(HandsFreeTouchOrigin(pid: nil, tag: nil) == .unknown)
        let event = try #require(CGEvent(source: nil))
        HandsFreeTouchOrigin.stamp(event)
        #expect(HandsFreeTouchOrigin(pid: 0, tag: event.getIntegerValueField(.eventSourceUserData)) == .synthetic)
    }

    @Test func keepsOnlyTheMatchingRequestAndContentFreeActionName() {
        var state = HandsFreeTouchWindow()
        state.startRequest("voice-1")
        state.completeAction("open_app", for: "voice-1")
        state.startRequest("voice-1")
        #expect(state.action == "open_app")
        state.completeAction("type_text", for: "older")
        state.completeAction("a private sentence", for: "voice-1")
        #expect(state.action == "open_app")
        state.startRequest("voice-2")
        #expect(state.request == "voice-2")
        #expect(state.action == nil)
        state.completeAction("scroll_page", for: "voice-2")
        #expect(state.action == "scroll_page")
    }

    @Test func recordsCompletedEffectsNotReadsAttemptsOrConsent() {
        #expect(HandsFreeTouchWindow.completedTool("computer", computerKind: "click", result: NodeResult()) == "computer_click")
        #expect(HandsFreeTouchWindow.completedTool("hotkey", computerKind: nil, result: NodeResult()) == "hotkey")
        for kind in ["screenshot", "wait", "private_payload"] {
            #expect(HandsFreeTouchWindow.completedTool("computer", computerKind: kind, result: NodeResult()) == nil)
        }
        #expect(HandsFreeTouchWindow.completedTool("clipboard_read", computerKind: nil, result: NodeResult()) == nil)
        #expect(HandsFreeTouchWindow.completedTool("click", computerKind: nil, result: .failed("Denied")) == nil)
        #expect(HandsFreeTouchWindow.completedTool("click", computerKind: nil, result: .unsure("Uncertain")) == nil)
        #expect(HandsFreeTouchWindow.completedTool("click", computerKind: nil, result: NodeResult(consent: "Approve?")) == nil)
        for read in ["status", "battery"] {
            #expect(HandsFreeTouchWindow.completedTool("system", computerKind: nil, systemKind: read, result: NodeResult()) == nil)
        }
        #expect(HandsFreeTouchWindow.completedTool("system", computerKind: nil, systemKind: "volume_up", result: NodeResult()) == "system_volume_up")
        #expect(HandsFreeTouchWindow.completedTool("scroll_until", computerKind: nil, result: NodeResult()) == nil)
        #expect(HandsFreeTouchWindow.completedTool("scroll_until", computerKind: nil, result: NodeResult(didScroll: true)) == "scroll_until")
    }

    @Test func splitsAtMidnightAndStoresOnlyMetadata() throws {
        let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString, directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: folder) }
        let zone = try #require(TimeZone(secondsFromGMT: 0))
        let end = try #require(ISO8601DateFormatter().date(from: "2026-12-01T00:00:30Z"))
        let store = HandsFreeTouchStore(folder: folder, timeZone: zone)
        store.record(HandsFreeTouch(kind: .click, at: end, app: "com.apple.finder", request: "voice-2", action: "open_app"))
        store.unknown(at: end)
        store.checkpoint(ending: end, seconds: 60)
        store.drain()

        func summary(_ day: String) throws -> HandsFreeDailySummary {
            try JSONDecoder().decode(HandsFreeDailySummary.self, from: Data(contentsOf: folder.appending(path: "summary-\(day).json")))
        }
        let before = try summary("2026-11-30")
        let today = try summary("2026-12-01")
        #expect(before.sessionMinutes == 0.5)
        #expect(before.touches == 0)
        #expect(today.sessionMinutes == 0.5)
        #expect(today.touches == 1)
        #expect(today.touchesPer30Minutes == 60)
        #expect(today.unknownOrigin == 1)
        let row = try #require(JSONSerialization.jsonObject(with: Data(contentsOf: folder.appending(path: "touches-2026-12-01.jsonl"))) as? [String: Any])
        #expect(Set(row.keys) == ["kind", "at", "app", "request", "action"])
        #expect(row["app"] as? String == "com.apple.finder")
    }

    @Test func prunesAtStartupWithoutARecordingSession() throws {
        let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString, directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: folder) }
        let expired = folder.appending(path: "touches-2026-10-01.jsonl")
        let retained = folder.appending(path: "summary-2026-11-30.json")
        let unrelated = folder.appending(path: "keep.txt")
        for file in [expired, retained, unrelated] { try Data().write(to: file) }
        let now = try #require(ISO8601DateFormatter().date(from: "2026-12-01T00:00:30Z"))
        let store = HandsFreeTouchStore(folder: folder, timeZone: try #require(TimeZone(secondsFromGMT: 0)))
        store.pruneOldFiles(at: now)
        store.drain()
        #expect(!FileManager.default.fileExists(atPath: expired.path))
        #expect(FileManager.default.fileExists(atPath: retained.path))
        #expect(FileManager.default.fileExists(atPath: unrelated.path))
    }

    @Test func monitorDoesNotReadKeyOrPointerContent() throws {
        let mac = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let source = try String(contentsOf: mac.appending(path: "Sources/Remy/HandsFreeTouch.swift"), encoding: .utf8)
        let pattern = #/\bevent\.([A-Za-z][A-Za-z0-9]*)/#
        let fields = Set(source.matches(of: pattern).map { String($0.1) })
        #expect(fields.isSubset(of: ["type", "timestamp", "isARepeat", "modifierFlags", "phase", "momentumPhase", "cgEvent", "setIntegerValueField"]))
        let quartzFields = Set(source.matches(of: #/getIntegerValueField\(\.([A-Za-z][A-Za-z0-9]*)\)/#).map { String($0.1) })
        #expect(quartzFields == ["eventSourceUnixProcessID", "eventSourceUserData"])
        #expect(!source.contains("CGRequestListenEventAccess"))
        #expect(!source.contains("CGEvent.tapCreate"))
        #expect(!source.contains(".leftMouseDragged"))
        #expect(!source.contains(".beginGesture"))
    }
}
