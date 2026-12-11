import Foundation
import Testing
@testable import Remy

@MainActor
struct SpokenConfirmationTests {
    @MainActor
    final class Mac {
        let link = BrainLink(tools: NodeTools(consent: LocalConsent()))
        var now: TimeInterval = 10
        var frames: [[String: Any]] = []
        var errors: [String] = []

        init(_ features: [String] = ["voice.confirmation.v1"]) {
            link.voiceNow = { [unowned self] in now }
            link.frames = { [unowned self] in frames.append($0) }
            link.onReply = { [unowned self] id, _, state, _, _, _ in
                if state == "error" { errors.append(id) }
            }
            open(features)
        }

        func open(_ features: [String]) {
            link.handle(.object(["type": .string("ready")]))
            link.handle(.object(["type": .string("features"), "types": .array(features.map(JSONValue.string))]))
        }

        func ask(_ id: String, remote: Bool = false, lifetime: TimeInterval = 300) {
            link.handle(.object(["type": .string("confirm"), "id": .string(id), "prompt": .string("Send?"),
                                 "remote": .bool(remote), "expires_at": .number((Date.now.addingTimeInterval(lifetime).timeIntervalSince1970 * 1000).rounded())]))
        }

        func say(_ text: String, began: TimeInterval?, id: String = "answer", quiet: Bool = true) {
            link.recordRequest(id)
            link.submitVoice(id, text: text, quiet: quiet, confirmation: link.captureConfirmation(began: began))
        }
    }

    @Test(arguments: ["unchanged", "declined", "expired", "none", "ambiguous"])
    func aSettlingAnswerOnlyAppliesToTheOriginalQuestion(change: String) throws {
        let mac = Mac()
        if change != "none" { mac.ask("ada", lifetime: change == "expired" ? 2 : 300) }
        var heard = SpeechTimeline()
        heard.heard(from: 11, to: 11.2)
        let began = heard.requestStart(capture: 1, previous: 9, firstHeard: 11.3)
        mac.now = 11.3
        let captured = mac.link.captureConfirmation(began: began)
        #expect(captured?.id == (change == "none" ? nil : "ada"))
        let queue = VoiceRequestQueue()
        let instant = ContinuousClock.now
        let ready = instant + .milliseconds(600)
        let words = LiveTranscriptDelta(text: "Yes, send it.", startMs: 1000, endMs: 1200)
        queue.append(VoiceRequest(id: "answer", offsetMs: 1200, fragments: [words], spokenThrough: [], readyAt: ready, confirmation: captured))
        #expect(queue.dispatch("answer", at: instant) { _, _, _ in Issue.record("early dispatch") } == ready)

        mac.now = 13
        if change == "declined" {
            mac.link.handle(.object(["type": .string("confirm.cleared"), "id": .string("ada"), "outcome": .string("no")]))
        }
        if change != "unchanged" { mac.ask("bea") }
        mac.now = 14
        queue.dispatch("answer", at: ready) { request, text, _ in
            mac.link.recordRequest(request.id)
            mac.link.submitVoice(request.id, text: text, quiet: true, confirmation: request.confirmation)
        }
        if change == "unchanged" {
            #expect(mac.frames.count == 1)
            let frame = try #require(mac.frames.first)
            #expect(frame["type"] as? String == "request")
            #expect(frame["voice_confirmation"] as? String == "ada")
            #expect(frame["via"] as? String == "voice")
            #expect(frame["final"] as? Bool == true)
            #expect(frame["text"] as? String == "Yes, send it.")
            #expect(mac.errors.isEmpty)
        } else {
            #expect(mac.frames.isEmpty)
            #expect(mac.errors == ["answer"])
            mac.say("I approve", began: 13.5, id: "fresh")
            if change == "ambiguous" {
                #expect(mac.frames.isEmpty)
            } else {
                #expect(mac.frames.count == 1)
                #expect(mac.frames.first?["voice_confirmation"] as? String == "bea")
            }
        }
    }

    @Test func anOldPeerNeverReceivesAnUnboundYesOrCarriesItIntoANewSession() {
        let mac = Mac([])
        mac.ask("ada")
        mac.now = 12
        let beforeCutover = mac.link.captureConfirmation(began: 11)
        #expect(beforeCutover == nil)
        mac.say("sure", began: 11)
        #expect(mac.frames.isEmpty)
        #expect(mac.errors == ["answer"])
        mac.say("Type yes in the draft", began: nil, id: "dictation")
        #expect(mac.frames.first?["text"] as? String == "Type yes in the draft")
        mac.link.disconnect(message: "lost", reconnecting: true)
        mac.frames.removeAll()
        mac.now = 14
        mac.open(["voice.confirmation.v1"])
        mac.ask("bea")
        mac.now = 16
        mac.link.recordRequest("old-speech")
        mac.link.submitVoice("old-speech", text: "go ahead", quiet: true, confirmation: beforeCutover)
        mac.say("yes", began: 12, id: "old-audio")
        #expect(mac.frames.isEmpty)
        mac.say("go ahead", began: 15, id: "new-speech", quiet: false)
        #expect(mac.frames.count == 1)
        #expect(mac.frames.first?["voice_confirmation"] as? String == "bea")
        #expect(mac.frames.first?["quiet"] as? Bool == false)
    }

    @Test func anEarlierMicrophoneRunWinsOverLateTranscriptAndLaterSound() {
        var heard = SpeechTimeline()
        heard.heard(from: 5, to: 5.25)
        heard.heard(from: 7, to: 7.25)
        #expect(heard.requestStart(capture: 1, previous: 4, firstHeard: 7.5) == 5)
        #expect(heard.requestStart(capture: 1, previous: 6, firstHeard: 6.5) == nil)
        #expect(heard.requestStart(capture: 1, previous: nil, firstHeard: 6.5) == 1)
        #expect(heard.requestStart(capture: nil, previous: 4, firstHeard: 7.5) == nil)
        let mac = Mac()
        mac.ask("bea")
        mac.now = 12
        mac.say("yes", began: nil)
        mac.say("yes", began: 5, id: "late")
        mac.ask("remote", remote: true)
        mac.now = 14
        mac.say("yes", began: 13, id: "remote")
        #expect(mac.frames.isEmpty)
        #expect(mac.errors == ["answer", "late", "remote"])
    }

    @Test func reservationMustStillHaveTheSameQuestion() throws {
        let mac = Mac(["voice.confirmation.v1", BrainLink.receiptsCapability])
        mac.ask("ada")
        mac.now = 12
        mac.say("yes", began: 11)
        let request = try #require(mac.frames.first?["request"] as? String)
        mac.link.handle(.object(["type": .string("confirm.cleared"), "id": .string("ada"), "outcome": .string("no")]))
        mac.ask("bea")
        mac.link.handle(.object(["type": .string("request.receipt"), "request": .string(request), "state": .string("reserved")]))
        #expect(mac.frames.compactMap { $0["type"] as? String } == ["request.reserve"])
        #expect(mac.errors == ["answer"])
    }

    @Test(arguments: ["expiry", "reconnect", "downgrade", "remote"])
    func onlyTheOriginalLiveSocketAndQuestionCanUseACapture(change: String) {
        let mac = Mac()
        mac.ask("ada", remote: change == "remote", lifetime: change == "expiry" ? 2 : 300)
        mac.now = 11.5
        let original = mac.link.captureConfirmation(began: 11)
        #expect((original == nil) == (change == "remote"))
        if change == "reconnect" || change == "downgrade" {
            mac.link.disconnect(message: "lost", reconnecting: true)
            mac.open(change == "reconnect" ? ["voice.confirmation.v1"] : [])
            mac.ask("ada")
        }
        mac.now = 14
        mac.link.recordRequest("old")
        mac.link.submitVoice("old", text: "yes", quiet: true, confirmation: original)
        #expect(mac.frames.isEmpty)
        #expect(mac.errors == ["old"])
    }

    @Test func aPipelinedApprovalStaysVoiceAndReconcilesWithoutReplay() throws {
        let features = ["voice.confirmation.v1", BrainLink.receiptsCapability, BrainLink.pipelineCapability]
        let mac = Mac(features)
        mac.ask("plan")
        mac.now = 12
        mac.say("Go ahead and archive those", began: 11)
        let frame = try #require(mac.frames.first)
        let id = try #require(frame["id"] as? String)
        #expect(frame["voice_confirmation"] as? String == "plan")
        #expect(frame["reserve"] as? Bool == true)
        #expect(frame["via"] as? String == "voice")
        mac.link.disconnect(message: "lost", reconnecting: true)
        mac.open(features)
        #expect(mac.frames.compactMap { $0["type"] as? String } == ["request", "request.status"])
        #expect(mac.frames.last?["request"] as? String == id)
    }
}
