import Testing
@testable import Remy

struct AddressedTests {
    private func heard(_ parts: [(String, Int, Int)]) -> [LiveTranscriptDelta] {
        parts.map { LiveTranscriptDelta(text: $0.0, startMs: $0.1, endMs: $0.2) }
    }

    /// From the owner's requests.jsonl (Nov 24 08:27): the tail of a phone call went to the brain as the request.
    @Test func aPhoneCallBeforeHeyRemyIsAnAsideNotTheRequest() {
        let call = heard([("Thank you.", 0, 700), (" Yo, I honestly didn't mean to call you, it's an accident.", 1500, 4200),
                          (" I didn't mean to lie Heck.", 4600, 6000), (" Hey Remy, pause the music.", 6800, 8600)])
        let split = Addressed.split(call, offsetMs: 9100, liveSpoke: [])
        #expect(split.request == "pause the music.")
        #expect(!split.request.lowercased().contains("call you"))
        #expect(split.aside == "Thank you. Yo, I honestly didn't mean to call you, it's an accident. I didn't mean to lie Heck.")
    }

    @Test func speechBeforeRemyLastSpokeOrALongPauseIsAnAside() {
        let room = heard([("Pretty fire, huh", 0, 1200), (" What do you think of it, bro", 1400, 2800), (" Pause the music", 7400, 8500)])
        #expect(Addressed.split(room, offsetMs: 9000, liveSpoke: []) == ("Pause the music", "Pretty fire, huh What do you think of it, bro"))
        let afterRemy = heard([("is she coming tonight", 0, 1500), (" and turn the lights down", 2600, 4000)])
        #expect(Addressed.split(afterRemy, offsetMs: 4500, liveSpoke: [2400]) == ("and turn the lights down", "is she coming tonight"))
    }

    @Test func wordsBegunWhileRemyWasStillTalkingStayInTheRequest() {
        let interrupted = heard([("is she coming", 0, 900), (" Open", 1800, 2200), (" Safari", 2200, 2600)])
        #expect(Addressed.split(interrupted, offsetMs: 3000, liveSpoke: [1200, 2000]) == ("Open Safari", "is she coming"))
    }

    /// KAR-353 (06:40Z): "Minimize" said as Remy finished talking went to the aside, so the brain got only "Cappy" and opened Capy.
    @Test func aCommandVerbCutJustBeforeAnAppNameStaysWithIt() {
        let said = heard([("we were talking about the game", 0, 1600), (" Minimize", 2200, 2700), (" Cappy.", 3000, 3400)])
        #expect(Addressed.split(said, offsetMs: 3800, liveSpoke: [2900]) == ("Minimize Cappy.", "we were talking about the game"))
        #expect(LaneCommand.match("Minimize Cappy.", scrolling: false) { AppNames.match($0, among: ["Capy", "Safari"]) == .one("Capy") ? "Capy" : nil }
            == .window(action: "minimize", app: "Capy"))
        let apart = heard([("Minimize", 0, 500), (" Cappy", 5000, 5400)])
        #expect(Addressed.split(apart, offsetMs: 5800, liveSpoke: []) == ("Cappy", "Minimize"))
        let longer = heard([("Minimize", 0, 500), (" the game is on tonight", 1800, 3000)])
        #expect(Addressed.split(longer, offsetMs: 3400, liveSpoke: [1000]) == ("the game is on tonight", "Minimize"))
        let refused = heard([("don't close", 0, 800), (" Safari", 2200, 2600)])
        #expect(Addressed.split(refused, offsetMs: 3000, liveSpoke: [2000]).request == "Safari", "a refusal is never turned into the command")
        let never = heard([("don't ever close", 0, 800), (" Safari", 1200, 1600)])
        #expect(Addressed.split(never, offsetMs: 2000, liveSpoke: [1000]).request == "Safari")
        let split = heard([("never", 0, 300), (" minimize", 400, 800), (" Safari", 1200, 1600)])
        #expect(Addressed.split(split, offsetMs: 2000, liveSpoke: [1000]).request == "Safari", "a refusal in its own fragment")
        let even = heard([("don't even", 0, 400), (" minimize", 500, 900), (" Safari", 1200, 1600)])
        #expect(Addressed.split(even, offsetMs: 2000, liveSpoke: [1000]).request == "Safari", "a refusal a word back")
        let avoid = heard([("avoid", 0, 300), (" open", 400, 700), (" Safari", 1200, 1600)])
        #expect(Addressed.split(avoid, offsetMs: 2000, liveSpoke: [1000]).request == "Safari")
        let ever = heard([("never, ever", 0, 400), (" minimize", 500, 900), (" Safari", 1200, 1600)])
        #expect(Addressed.split(ever, offsetMs: 2000, liveSpoke: [1000]).request == "Safari", "a refusal with a comma")
        for refusal in ["you shouldn't", "you shouldn\u{2019}t", "we can't", "I wouldnt", "you cannot"] {
            let contraction = heard([(refusal, 0, 400), (" minimize", 500, 900), (" Safari", 1200, 1600)])
            #expect(Addressed.split(contraction, offsetMs: 2000, liveSpoke: [1000]).request == "Safari", "any n't refusal: \(refusal)")
        }
        let far = heard([("don't for any reason", 0, 600), (" minimize", 700, 1000), (" Safari", 1200, 1600)])
        #expect(Addressed.split(far, offsetMs: 2000, liveSpoke: [1000]).request == "Safari", "a refusal anywhere in the clause")
        let earlier = heard([("No! Okay", 0, 600), (" minimize", 700, 1000), (" Safari", 1200, 1600)])
        #expect(Addressed.split(earlier, offsetMs: 2000, liveSpoke: [1000]).request == "minimize Safari", "a refusal in an earlier sentence doesn't count")
        let period = heard([("No. Okay", 0, 600), (" minimize", 700, 1000), (" Safari", 1200, 1600)])
        #expect(Addressed.split(period, offsetMs: 2000, liveSpoke: [1000]).request == "Safari", "a period may sit inside a name, so it never ends the clause")
        for title in ["Don't, Dr. Lee,", "Don't, Mr. J. Lee,", "Don't do it, e.g. Lee", "No, St. Louis!", "Don't, Cmdr. Lee,", "Don't, Lee Jr. and co."] {
            let named = heard([(title, 0, 600), (" minimize", 700, 1000), (" Safari.", 1200, 1600)])
            #expect(Addressed.split(named, offsetMs: 2000, liveSpoke: [1000]).request == "Safari.", "a period inside a name isn't a clause boundary: \(title)")
        }
        let quit = heard([("I said", 0, 500), (" quit", 600, 900), (" Safari", 1200, 1600)])
        #expect(Addressed.split(quit, offsetMs: 2000, liveSpoke: [1000]).request == "Safari", "room speech never supplies a quit")
    }

    @Test func aRequestAcrossAShortPauseStaysWholeAndLaterSpeechWaits() {
        let request = heard([("Open Safari", 0, 900), (" and search for flights to Denver", 2600, 4800), (" mom, one sec", 5600, 6400)])
        #expect(Addressed.split(request, offsetMs: 5200, liveSpoke: [9000]) == ("Open Safari and search for flights to Denver", ""))
    }

    @Test func theRequestStartsAtItsFirstFragmentAfterTheCut() {
        let room = heard([("we should get going", 0, 900), (" yes", 6000, 6300)])
        #expect(Addressed.request(room, offsetMs: 10_000, liveSpoke: []).startMs == 6000, "after a pause")
        let spoken = heard([("uh huh", 0, 300), (" yes", 1500, 1800)])
        #expect(Addressed.request(spoken, offsetMs: 10_000, liveSpoke: [1000]).startMs == 1500, "after Live spoke")
        #expect(Addressed.request(heard([("yes", 200, 400)]), offsetMs: 10_000, liveSpoke: []).startMs == 200)
        #expect(Addressed.request([], offsetMs: 10_000, liveSpoke: []).startMs == nil)
        let named = heard([("okay", 0, 300), (" Hey Remy, yes", 1200, 2000)])
        #expect(Addressed.request(named, offsetMs: 10_000, liveSpoke: []).startMs == 1200, "past the wake phrase, as the dispatched words are")
        let apart = heard([("okay", 0, 300), (" Hey Remy,", 1200, 1700), (" yes", 1800, 2000)])
        #expect(Addressed.request(apart, offsetMs: 10_000, liveSpoke: []) == ("yes", "okay", 1800))
        let joined = heard([("Minimize", 0, 500), (" Cappy", 1200, 1600)])
        #expect(Addressed.request(joined, offsetMs: 2000, liveSpoke: [1000]) == ("Minimize Cappy", "", 0), "a verb taken back starts it")
    }

    /// #297 review: consent binds to the first words the settled request kept, a fragment that arrived after the delegation
    /// included, and to no question when Remy never saw those words heard.
    @Test func consentBindsToTheSettledRequestsFirstWords() {
        let late = VoiceRequest(id: "late", offsetMs: 1000, fragments: heard([("yes", 1100, 1300)]), spokenThrough: [], readyAt: .now)
        #expect(late.openAtStart([1100: ["card"]], delegated: ["card"]) == ["card"], "a first fragment that arrived after the delegation")
        #expect(late.openAtStart([1100: ["card"]], delegated: []).isEmpty, "a card opened after Live delegated it")
        #expect(late.openAtStart([:], delegated: ["card"]).isEmpty, "no snapshot, no question")
        let none = VoiceRequest(id: "none", offsetMs: 1000, fragments: [], spokenThrough: [], readyAt: .now)
        #expect(none.openAtStart([1000: ["card"]], delegated: ["card"]).isEmpty)
        let recut = VoiceRequest(id: "recut", offsetMs: 3000, fragments: heard([("okay", 0, 300), (" yes", 2000, 2300)]), spokenThrough: [1500], readyAt: .now)
        #expect(recut.openAtStart([0: [], 2000: ["card"]], delegated: ["card"]) == ["card"], "the yes after Live spoke, not the room's okay before the card")
        let named = VoiceRequest(id: "named", offsetMs: 3000, fragments: heard([("okay", 0, 300), (" Hey Remy, yes", 1200, 2000)]), spokenThrough: [], readyAt: .now)
        #expect(named.openAtStart([0: [], 1200: ["card"]], delegated: ["card"]) == ["card"], "the yes after the wake phrase, not the room's okay")
        let early = VoiceRequest(id: "early", offsetMs: 3000, fragments: heard([("yes", 0, 300), (" send it", 600, 900)]), spokenThrough: [], readyAt: .now)
        #expect(early.openAtStart([0: [], 600: ["card"]], delegated: ["card"]).isEmpty, "a yes begun before the card stays bound to before it")
    }

    @Test func nothingLeftAfterTheCutKeepsEverything() {
        let said = heard([("text Sam I'm late", 0, 1500), (" hey Remy.", 1700, 2200)])
        #expect(Addressed.split(said, offsetMs: 2600, liveSpoke: []) == ("text Sam I'm late hey Remy.", ""))
        #expect(Addressed.split([], offsetMs: 100, liveSpoke: []) == ("", ""))
    }

    @Test func remyNamedInsideARequestIsntACut() {
        let said = heard([("tell Sam that Remy booked it", 0, 2000)])
        #expect(Addressed.split(said, offsetMs: 2500, liveSpoke: []).request == "tell Sam that Remy booked it")
    }

    @MainActor @Test func stopPreventsQueuedVoiceDispatchAndDiscardsItsTail() {
        let queue = VoiceRequestQueue()
        let now = ContinuousClock.now
        let deadline = now + .milliseconds(600)
        let yes = heard([("yes", 100, 200)])
        let tail = heard([(", send it", 200, 400)])[0]
        var sent: [String] = []
        let send: (VoiceRequest, String, String, Bool) -> Void = { _, text, _, _ in sent.append(text) }

        queue.append(VoiceRequest(id: "first", offsetMs: 500, fragments: yes, spokenThrough: [], readyAt: deadline))
        queue.dispatch("first", at: now, send)
        #expect(sent.isEmpty)
        #expect(queue.cancel("first"))
        #expect(queue.consume(tail))
        queue.dispatch("first", at: deadline, send)
        #expect(sent.isEmpty)
        #expect(queue.consume(tail))

        queue.append(VoiceRequest(id: "second", offsetMs: 2000, fragments: heard([("hello", 1500, 1600)]), spokenThrough: [], readyAt: deadline))
        queue.dispatch("second", at: deadline, send)
        queue.dispatch("second", at: deadline, send)
        #expect(sent == ["hello"])

        queue.append(VoiceRequest(id: "third", offsetMs: 3000, fragments: heard([("run git status", 2500, 2900)]), spokenThrough: [], readyAt: deadline))
        queue.dispatchEarly("third") { _, _ in }
        #expect(queue.reset() == ["third"])
        queue.dispatch("third", at: deadline, send)
        #expect(sent == ["hello"])
    }

    @MainActor @Test func aPossibleRestoreWaitsForTheFullLiveTranscript() {
        let queue = VoiceRequestQueue()
        let deadline = ContinuousClock.now + .milliseconds(600)
        for (index, example) in [("Restore it", " on desktop two", false), ("Actually, can", " you pull it back up?", true)].enumerated() {
            let offset = index * 2000
            let id = String(index)
            queue.append(VoiceRequest(id: id, offsetMs: offset + 1000, fragments: heard([(example.0, offset + 100, offset + 300)]),
                                      spokenThrough: [], readyAt: deadline))
            queue.dispatchEarly(id, deferIf: LaneCommand.couldRestoreMinimized) { _, _ in Issue.record("Restore was dispatched early") }
            #expect(queue.consume(heard([(example.1, offset + 350, offset + 500)])[0]))
            queue.dispatchEarly(id, deferIf: LaneCommand.couldRestoreMinimized) { _, _ in Issue.record("Restore tail was dispatched early") }
            var final: LaneCommand?
            var spoke = false
            queue.dispatch(id, at: deadline) { _, text, _, alreadySent in
                #expect(!alreadySent)
                final = LaneCommand.match(text, scrolling: false, canRestoreMinimized: true)
                spoke = true
            }
            #expect(spoke)
            #expect((final == .restoreMinimized) == example.2)
        }
    }

    @MainActor @Test func ordinarySpeechDispatchesImmediatelyButApprovalSpeechWaits() {
        let queue = VoiceRequestQueue()
        let now = ContinuousClock.now
        let deadline = now + .milliseconds(600)
        var early: [String] = []
        var late: [String] = []
        var settleOnly: [String] = []
        let sendEarly: (String, String) -> Void = { text, _ in early.append(text) }
        let sendFinal: (VoiceRequest, String, String, Bool) -> Void = { _, text, _, alreadySent in
            if alreadySent { settleOnly.append(text) } else { late.append(text) }
        }

        queue.append(VoiceRequest(id: "ordinary", offsetMs: 1000, fragments: heard([("open Safari", 100, 300)]), spokenThrough: [], readyAt: deadline))
        queue.dispatchEarly("ordinary", sendEarly)
        queue.dispatch("ordinary", at: now, sendFinal)
        #expect(early == ["open Safari"])
        #expect(late.isEmpty)
        #expect(settleOnly.isEmpty)
        queue.dispatch("ordinary", at: deadline, sendFinal)
        #expect(settleOnly == ["open Safari"])
        #expect(late.isEmpty)

        queue.append(VoiceRequest(id: "approval", offsetMs: 2400, fragments: heard([("go", 1800, 2000)]), spokenThrough: [], readyAt: deadline))
        queue.dispatchEarly("approval", sendEarly)
        #expect(early == ["open Safari"])
        #expect(queue.consume(heard([(" ahead", 2100, 2300)])[0]))
        queue.dispatch("approval", at: deadline, sendFinal)
        #expect(late == ["go ahead"])

        queue.append(VoiceRequest(id: "trailing", offsetMs: 4000, fragments: [], spokenThrough: [], readyAt: deadline))
        queue.dispatchEarly("trailing", sendEarly)
        #expect(early == ["open Safari"])
        #expect(queue.consume(heard([("open", 3200, 3300)])[0]))
        #expect(queue.consume(heard([(" Mail", 3400, 3600)])[0]))
        queue.dispatchEarly("trailing", fragments: 1, sendEarly)
        #expect(early == ["open Safari"])
        queue.dispatchEarly("trailing", fragments: 2, sendEarly)
        #expect(early == ["open Safari", "open Mail"])
    }
}
