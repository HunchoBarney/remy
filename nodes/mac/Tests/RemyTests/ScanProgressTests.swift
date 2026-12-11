import Testing
@testable import Remy

@MainActor
struct ScanProgressTests {
    private func frame(_ scan: String, _ state: String, started: Int = 1_000, id: String? = nil, speak: String? = nil, retry: Bool = false) -> JSONValue {
        var object: [String: JSONValue] = ["type": .string("scan"), "scan": .string(scan), "source": .string("gmail"), "state": .string(state),
            "read": .number(12), "found": .number(3), "window_days": .number(14), "started_at": .number(Double(started)),
            "connected_at": .number(900), "deadline_at": .number(61_000)]
        if let id { object["id"] = .string(id) }
        if let speak { object["speak"] = .object(["mode": .string("count"), "text": .string(speak)]) }
        if retry { object["retry"] = .bool(true) }
        return .object(object)
    }

    @Test func pushedTerminalFrameSpeaksOnceAndStatusRepliesNever() {
        let store = ScanProgress()
        var spoken: [String] = []
        store.onSpeak = { spoken.append($0) }
        #expect(store.fromBrain(frame("a", "running")))
        #expect(store.latest?.state == .running)
        #expect(store.fromBrain(frame("a", "done", id: "status-1", speak: "I found 3 things.")))
        #expect(spoken.isEmpty)
        store.fromBrain(frame("a", "done", speak: "I found 3 things."))
        store.fromBrain(frame("a", "done", speak: "I found 3 things."))
        #expect(spoken == ["I found 3 things."])
        #expect(store.latest?.found == 3 && store.latest?.windowDays == 14)
    }

    @Test func settledFrameCarriesCountsByTypeForThePicker() {
        let store = ScanProgress()
        store.fromBrain(frame("a", "running"))
        #expect(store.latest?.foundBy == [:])
        guard case .object(var done) = frame("a", "done") else { return }
        done["found_by"] = .object(["travel": .number(2), "invite": .number(1), "bill": .number(0)])
        store.fromBrain(.object(done))
        #expect(store.latest?.foundBy == ["travel": 2, "invite": 1])
    }

    @Test func olderScanCannotReplaceANewerOneAndOtherFramesPass() {
        let store = ScanProgress()
        store.fromBrain(frame("new", "running", started: 2_000))
        #expect(store.fromBrain(frame("old", "failed", started: 1_000)))
        #expect(store.latest?.id == "new")
        #expect(!store.fromBrain(.object(["type": .string("suggestions")])))
        #expect(!store.fromBrain(.object(["type": .string("scan"), "scan": .string("x")])))
    }

    @Test func retrySendsOnlyForARetryableScan() {
        let store = ScanProgress()
        var sent: [[String: Any]] = []
        store.send = { sent.append($0) }
        store.retry()
        store.fromBrain(frame("a", "done"))
        store.retry()
        #expect(sent.isEmpty)
        store.fromBrain(frame("a", "partial", retry: true))
        store.retry()
        #expect(sent.count == 1 && sent[0]["type"] as? String == "scan.retry" && sent[0]["scan"] as? String == "a")
        store.reset()
        #expect(store.latest == nil)
    }
}
