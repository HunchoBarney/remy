import Testing
@testable import Remy

@MainActor
struct HomeCloseTests {
    @Test func repeatedCloseFlushesOnceAndARepairedDraftCanCloseLater() async {
        let gate = HomeClose()
        var events: [String] = []
        func request(saved: Bool) {
            _ = gate.request(flush: { events.append("flush"); return saved },
                             confirmDiscard: { events.append("keep"); return false },
                             close: { events.append("close") })
        }
        request(saved: false)
        request(saved: true)
        await gate.pending?.value
        #expect(events == ["flush", "keep"])
        request(saved: true)
        await gate.pending?.value
        #expect(events == ["flush", "keep", "flush", "close"])
    }

    @Test func failedSaveOnlyClosesAfterExplicitDiscard() async {
        let gate = HomeClose()
        var events: [String] = []
        _ = gate.request(flush: { events.append("flush"); return false },
                         confirmDiscard: { events.append("discard"); return true },
                         close: { events.append("close") })
        await gate.pending?.value
        #expect(events == ["flush", "discard", "close"])
    }

    @Test(arguments: [false, true])
    func quitJoinsPendingCloseAndAnswersOnceWithoutClosingTheWindow(discard: Bool) async {
        let gate = HomeClose()
        var replies: [Bool] = []
        var flushes = 0
        var closes = 0
        func request(quit: ((Bool) -> Void)? = nil) -> Bool {
            gate.request(quit: quit, flush: { flushes += 1; return false },
                         confirmDiscard: { discard }, close: { closes += 1 })
        }
        #expect(request())
        let accepted = request(quit: { answer in
            replies.append(answer)
            #expect(!request(quit: { replies.append($0) }))
        })
        #expect(accepted)
        #expect(!request(quit: { replies.append($0) }))
        #expect(replies.isEmpty)
        await gate.pending?.value
        #expect(flushes == 1)
        #expect(closes == 0)
        #expect(replies == [discard])
    }

    @Test(arguments: zip([false, true, true], [true, true, false]))
    func quitStopsCodeOnlyAfterNotesAllowItAndAnswersWithTheStop(saved: Bool, stopped: Bool) async {
        let gate = HomeClose()
        var events: [String] = []
        let (answered, answer) = AsyncStream.makeStream(of: Bool.self)
        _ = gate.request(quit: { allowed in
            HomeClose.quit(after: allowed, stopping: { events.append("stop"); return stopped }) {
                events.append("reply")
                answer.yield($0)
            }
        }, flush: { events.append("flush"); return saved },
           confirmDiscard: { events.append("keep"); return false }, close: { events.append("close") })
        var replies: [Bool] = []
        for await reply in answered {
            replies.append(reply)
            break
        }
        #expect(events == (saved ? ["flush", "stop", "reply"] : ["flush", "keep", "reply"]))
        #expect(replies == [saved && stopped])
    }

    @Test func quitWithoutCodeAnswersAtOnce() {
        var replies: [Bool] = []
        HomeClose.quit(after: true, stopping: nil) { replies.append($0) }
        HomeClose.quit(after: false, stopping: nil) { replies.append($0) }
        #expect(replies == [true, false])
    }

    @Test func aSaveThatNeverAnswersFallsBackToTheDiscardPrompt() async {
        let gate = HomeClose()
        gate.flushLimit = .milliseconds(20)
        var events: [String] = []
        _ = gate.request(flush: {
            events.append("flush")
            try? await Task.sleep(for: .seconds(3600))
            return true
        }, confirmDiscard: { events.append("discard"); return true }, close: { events.append("close") })
        await gate.pending?.value
        #expect(events == ["flush", "discard", "close"])
    }

    @Test func retiringThePageDuringSaveDoesNotPromptOrClose() async {
        let gate = HomeClose()
        _ = gate.request(flush: { gate.cancel(); return false },
                         confirmDiscard: { Issue.record("Retired page asked about a draft"); return true },
                         close: { Issue.record("Retired page closed its replacement") })
        await gate.pending?.value
        #expect(gate.pending == nil)
    }

    @Test(arguments: ["keep", "reset", "save", "discard"])
    func removalWaitsForSaveOrExplicitDiscard(_ choice: String) async {
        let gate = HomeClose()
        var events: [String] = []
        let accepted = gate.request(quit: { allowed in
            if allowed { events.append("remove") }
        }, flush: {
            events.append("save")
            return choice == "save"
        }, confirmDiscard: {
            events.append("confirm")
            if choice == "reset" { gate.cancel() }
            return choice != "keep"
        }, close: { Issue.record("The decision callback owns removal") })
        #expect(accepted)
        #expect(events.isEmpty)
        await gate.pending?.value
        switch choice {
        case "save": #expect(events == ["save", "remove"])
        case "discard": #expect(events == ["save", "confirm", "remove"])
        default: #expect(events == ["save", "confirm"])
        }
    }

    @Test func retiringThePageCancelsQuitAndIgnoresTheOldSheetAnswer() async {
        let gate = HomeClose()
        var replies: [Bool] = []
        _ = gate.request(quit: { replies.append($0) }, flush: { false }, confirmDiscard: {
            gate.cancel()
            _ = gate.request(quit: { replies.append($0) }, flush: { true },
                             confirmDiscard: { Issue.record("Unexpected discard prompt"); return false },
                             close: { Issue.record("Quit must not close the window") })
            return true
        }, close: { Issue.record("Retired window was closed again") })
        let retired = gate.pending
        await retired?.value
        await gate.pending?.value
        #expect(replies == [false, true])
    }
}
