import Foundation
import Testing
@testable import Remy

@MainActor
struct MacPlaceTests {
    @Test(arguments: ["What's the weather tomorrow?", "What’s the forecast tomorrow?", "Weather tomorrow", "Will it rain in the morning?",
                      "Will it rain at 5 pm?", "Weather at noon", "Find coffee near me", "What's my time zone?"])
    func usesDevicePlace(_ text: String) {
        #expect(MacPlace.usesLocation(text))
    }

    @Test(arguments: ["What's the weather in Tokyo?", "Weather Paris", "What time is it in London?",
                      "Will it rain in Tokyo at 5 pm?", "Will it rain at 94110?", "What's the temperature of my Mac?", "Play rain sounds", "Open the weather app"])
    func doesNotStartLocationForOtherRequests(_ text: String) {
        #expect(!MacPlace.usesLocation(text))
    }

    @Test func onlyRoundedCoordinatesGoToTheBrain() {
        let coordinate = CoarsePlace.coordinate(37.80445, -122.27624)
        let place = CoarsePlace(city: "Oakland", region: "California", country: "US", tz: "America/Los_Angeles",
                               lat: coordinate.latitude, lon: coordinate.longitude)
        #expect(place.json["lat"] as? Double == 37.80)
        #expect(place.json["lon"] as? Double == -122.28)
        #expect(place.json["region"] as? String == "California")
    }

    @Test func onlyAnUnmonitoredFixExpiresWithAge() {
        let now = ContinuousClock.now
        #expect(!MacPlace.fixExpired(nil, monitoring: false, now: now))
        #expect(!MacPlace.fixExpired(now - .seconds(1799), monitoring: false, now: now))
        #expect(MacPlace.fixExpired(now - .seconds(1800), monitoring: false, now: now))
        #expect(!MacPlace.fixExpired(now - .seconds(1800), monitoring: true, now: now))
    }

    @Test func liveSendsAnExplicitWeatherDelegationRuleInItsSession() {
        let instructions = LiveSessionConfig(instructions: Voice.instructions).brokerBody(sdp: "offer")["instructions"] as? String ?? ""
        let delegate = instructions.components(separatedBy: "Delegate to the backend when:").last?
            .components(separatedBy: "Do not delegate when:").first ?? ""
        #expect(delegate.contains("What's the weather tomorrow?"))
        #expect(delegate.contains("Always delegate these"))
        #expect(instructions.contains("plain conversation or a stable fact"))
    }

    @Test func aLiveWeatherDelegationForwardsTheQuestionOnce() throws {
        let event = Data(#"{"type":"session.delegation.created","offset_ms":1500,"delegation":{"id":"weather","target":"client"}}"#.utf8)
        guard case .delegation(let delegation) = try LiveSessionEvent.decode(event) else {
            Issue.record("Live didn't decode the client delegation")
            return
        }
        let queue = VoiceRequestQueue()
        let said = "What's the weather tomorrow?"
        let fragment = LiveTranscriptDelta(text: "Hey Remy, " + said, startMs: 0, endMs: 1300)
        let now = ContinuousClock.now
        let readyAt = now + .milliseconds(600)
        queue.append(VoiceRequest(id: delegation.id, offsetMs: delegation.offsetMs, fragments: [fragment], spokenThrough: [], readyAt: readyAt))
        var requests: [String] = []
        let send: (VoiceRequest, String, String) -> Void = { _, text, _ in requests.append(text) }
        queue.dispatch(delegation.id, at: now, send)
        #expect(requests.isEmpty)
        queue.dispatch(delegation.id, at: readyAt, send)
        queue.dispatch(delegation.id, at: readyAt, send)
        #expect(requests == [said])
        #expect(MacPlace.usesLocation(said))
    }
}
