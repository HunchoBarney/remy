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

    @Test func aRequestAcrossAShortPauseStaysWholeAndLaterSpeechWaits() {
        let request = heard([("Open Safari", 0, 900), (" and search for flights to Denver", 2600, 4800), (" mom, one sec", 5600, 6400)])
        #expect(Addressed.split(request, offsetMs: 5200, liveSpoke: [9000]) == ("Open Safari and search for flights to Denver", ""))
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
}
