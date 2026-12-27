import Foundation
import XCTest
@testable import Remy

/// The talk button (`AppVoice`) with a stand-in for the microphone and Live, over the real brain link and window bridge.
@MainActor
final class AppVoiceTests: XCTestCase {
    private final class Engine: TalkEngine {
        var wakes = true
        var instructions = ""
        var inApp = false
        var armed = false
        let relay = LiveInputRelay(sampleRate: 1000)
        var hearsWake = true
        var onHearsWake: (() -> Void)?
        var hears = true
        var onRequest: ((String, String, String, SpeechTrust) -> Void)?
        var onState: ((RemyState) -> Void)?
        var onHeard: ((LiveTranscriptDelta, Bool) -> Void)?
        var onSpoke: ((LiveTranscriptDelta) -> Void)?
        var onDelegated: (() -> Void)?
        var fails = false
        var said: [String] = []

        func arm(allowSpeechAuthorization: Bool) throws {
            if fails { throw VoiceError("fixture") }
            armed = true
            relay.beginInput(at: 0)
        }
        func listenNow() -> Bool {
            guard armed, hears else { return false }
            relay.capture(since: 0)
            relay.startSending()
            onState?(.listening)
            return true
        }
        func hush() {
            relay.stop()
            onState?(.idle)
        }
        func disarm() {
            armed = false
            relay.forget()
        }
        func reply(to id: String, text: String, quiet: Bool, brain: [BrainCallTiming]) { if !quiet { said.append(text) } }
        func timeSent(_ id: String) {}
        func timeBrain(_ id: String, _ marks: BrainMarks) {}
        func drop(_ message: String) {
            armed = false
            onState?(.error(message))
        }
    }

    @MainActor
    private final class Rig {
        let brain = BrainLink()
        let engine = Engine()
        let talk: AppVoice
        let sent = Box()
        var input: UInt32? = 1
        var inputChanged: (@MainActor @Sendable () -> Void)?
        let defaults = UserDefaults(suiteName: "AppVoiceTests-\(UUID())")!
        final class Box { var frames: [[String: Any]] = []; var shown: [AppVoice.Shown] = []; var waiting: [AppVoice.Waiting] = [] }

        init(offer: Bool = true) {
            let engine = engine, sent = sent
            brain.offerVoice = offer
            talk = AppVoice(brain: brain, defaults: defaults) { engine }
            talk.microphone = { true }
            talk.allowed = { true }
            talk.inputID = { [weak self] in self?.input }
            talk.watchInput = { [weak self] changed in
                self?.inputChanged = changed
                return { [weak self] in self?.inputChanged = nil }
            }
            talk.onWaiting = { sent.waiting.append($0) }
            talk.settleAfter = .milliseconds(20)
            talk.onShown = { sent.shown.append($0) }
            brain.frames = { sent.frames.append($0) }
            let talk = talk
            brain.onFeatures = { _ in talk.listen() }
            brain.onConnected = { if !$0 { talk.listen() } }
            brain.onReply = { id, text, state, _, quiet, brain in talk.replied(id, text: text, state: state, quiet: quiet, brain: brain) }
        }

        func connect(voice: Bool = true, receipts: Bool = false) {
            brain.handle(.object(["type": .string("ready")]))
            let types = ["app-only.v1"] + (voice ? [AppVoice.capability] : [])
                + (receipts ? [BrainLink.receiptsCapability, BrainLink.pipelineCapability] : [])
            brain.handle(.object(["type": .string("features"), "types": .array(types.map(JSONValue.string))]))
        }
    }

    private func delta(_ text: String, _ start: Int, _ end: Int) -> LiveTranscriptDelta { .init(text: text, startMs: start, endMs: end) }
    private let clear = SpeechTrust.final(quiet: true, confirmation: nil)

    func testOnlyAMacThatOffersSpeechAndABrainThatTakesItCanTalk() async {
        for (offer, takes) in [(false, true), (true, false), (true, true)] {
            let rig = Rig(offer: offer)
            let hello = await rig.brain.hello()
            XCTAssertEqual((hello["capabilities"] as? [String])?.contains(AppVoice.capability), offer)
            XCTAssertEqual((hello["tools"] as? [Any])?.count, 0)
            let early = await rig.talk.start()
            XCTAssertNotNil(early, "nothing opens before the brain answers")
            rig.connect(voice: takes)
            XCTAssertEqual(rig.talk.available, offer && takes)
            let reason = await rig.talk.start()
            XCTAssertEqual(reason == nil, offer && takes)
            XCTAssertEqual(rig.engine.armed, offer && takes)
            rig.sent.frames = []
            rig.brain.request(id: "said", text: "hello", speech: clear)
            XCTAssertEqual(rig.sent.frames.compactMap { $0["via"] as? String }, offer && takes ? ["voice"] : [])
        }
    }

    func testNoMicrophoneNoConversation() async {
        let rig = Rig()
        rig.connect()
        rig.talk.microphone = { false }
        let denied = await rig.talk.start()
        XCTAssertEqual(denied, AppVoice.allowMicrophone)
        rig.talk.microphone = { true }
        rig.engine.fails = true
        let broken = await rig.talk.start()
        XCTAssertNotNil(broken)
        rig.talk.blocked = { "Resume Remy to talk." }
        let paused = await rig.talk.start()
        XCTAssertEqual(paused, "Resume Remy to talk.")
        XCTAssertFalse(rig.engine.armed)
        XCTAssertTrue(rig.sent.shown.isEmpty)
    }

    func testClosingTheWindowDuringThePermissionPromptOpensNothing() async {
        let rig = Rig()
        rig.connect()
        let talk = rig.talk
        talk.microphone = {
            talk.stop()
            return true
        }
        _ = await talk.start()
        XCTAssertFalse(rig.engine.armed)
    }

    func testARequestIsAskedAndAnsweredOutLoudAndAnApprovalWaitsForATap() async throws {
        let rig = Rig()
        rig.connect(receipts: true)
        _ = await rig.talk.start()
        XCTAssertFalse(rig.engine.wakes)
        XCTAssertEqual(rig.talk.shown.phase, .listening)
        rig.engine.onHeard?(delta("Email Sam", 0, 600), false)
        XCTAssertEqual(rig.talk.shown.partial, "Email Sam")
        rig.engine.onDelegated?()
        rig.engine.onRequest?("d1", "Email Sam", "someone else talking", clear)
        XCTAssertEqual(rig.talk.shown, .init(phase: .thinking))
        let request = try XCTUnwrap(rig.sent.frames.last)
        XCTAssertEqual(request["via"] as? String, "voice")
        XCTAssertEqual(request["reserve"] as? Bool, true, "a spoken request skips the reserve round trip")
        for field in ["aside", "apps", "quiet", "voice_confirmation"] { XCTAssertNil(request[field], field) }
        rig.brain.handle(.object(["type": .string("reply"), "id": .string(try XCTUnwrap(request["id"] as? String)),
                                  "text": .string("Send it to Sam?"), "state": .string("confirm")]))
        XCTAssertEqual(rig.engine.said, ["Send it to Sam? " + AppVoice.tapToApprove])
        rig.engine.onSpoke?(delta("Send it to Sam?", 1000, 1010))
        XCTAssertEqual(rig.talk.shown.phase, .speaking)
        rig.engine.onHeard?(delta("Wait", 1200, 1300), false)
        XCTAssertEqual(rig.talk.shown.phase, .listening, "he can talk over Remy")
        XCTAssertFalse(rig.sent.frames.contains { $0["type"] as? String == "confirm.answer" })
    }

    func testStoppingTheTalkLeavesTheWorkGoing() async {
        let rig = Rig()
        rig.connect()
        _ = await rig.talk.start()
        rig.engine.onRequest?("d1", "Research desks", "", clear)
        rig.talk.stop()
        XCTAssertFalse(rig.engine.armed)
        XCTAssertEqual(rig.talk.shown, .init())
        XCTAssertFalse(rig.sent.frames.contains { ["stop", "request.stop"].contains($0["type"] as? String) })
        rig.brain.handle(.object(["type": .string("reply"), "id": .string("d1"), "text": .string("Found three."), "state": .string("done")]))
        XCTAssertTrue(rig.engine.said.isEmpty)
    }

    func testChangingInputMidSentenceDisarmsAndRetiresOnlyThatTalk() async throws {
        let rig = Rig()
        rig.connect()
        _ = await rig.talk.start()
        let changed = try XCTUnwrap(rig.inputChanged)
        let heard = try XCTUnwrap(rig.engine.onHeard)
        let spoke = try XCTUnwrap(rig.engine.onSpoke)
        let delegated = try XCTUnwrap(rig.engine.onDelegated)
        let request = try XCTUnwrap(rig.engine.onRequest)
        let state = try XCTUnwrap(rig.engine.onState)
        rig.sent.frames = []
        let relay = rig.engine.relay
        let samples = [Float](repeating: 0.1, count: 100)
        XCTAssertTrue(samples.withUnsafeBufferPointer { relay.write($0, endingAt: 0.4) })
        XCTAssertEqual(relay.captured(), samples)
        heard(delta("Look up the", 0, 400), false)
        XCTAssertEqual(rig.talk.shown.partial, "Look up the")
        rig.input = 2
        changed()
        XCTAssertFalse(rig.engine.armed)
        XCTAssertNil(rig.inputChanged)
        XCTAssertEqual(rig.talk.shown.phase, .standby)
        XCTAssertEqual(rig.talk.shown.partial, "")
        XCTAssertNotNil(rig.talk.shown.error)
        XCTAssertTrue(relay.captured().isEmpty)
        XCTAssertFalse(samples.withUnsafeBufferPointer { relay.write($0, endingAt: 0.5) })
        var out = samples
        XCTAssertFalse(out.withUnsafeMutableBufferPointer { relay.read(into: $0) })
        XCTAssertTrue(out.allSatisfy { $0 == 0 })
        request("late", "Look up the", "", clear)
        XCTAssertTrue(rig.sent.frames.isEmpty)

        rig.brain.request(id: "typed", text: "Hello")
        XCTAssertEqual(rig.sent.frames.compactMap { $0["via"] as? String }, ["typed"])
        _ = await rig.talk.start()
        rig.engine.onHeard?(delta("New question", 0, 400), false)
        changed()
        heard(delta(" old", 400, 500), false)
        spoke(delta("Old reply", 500, 600))
        delegated()
        request("old", "Old question", "", clear)
        state(.error("Old error"))
        state(.idle)
        XCTAssertTrue(rig.engine.armed)
        XCTAssertEqual(rig.talk.shown, .init(phase: .listening, partial: "New question"))
        rig.engine.onDelegated?()
        rig.engine.onRequest?("new", "New question", "", clear)
        XCTAssertEqual(rig.sent.frames.compactMap { $0["via"] as? String }, ["typed", "voice"])
        XCTAssertEqual(rig.sent.frames.last?["text"] as? String, "New question")
        rig.talk.stop()
        XCTAssertFalse(rig.sent.frames.contains { $0["type"] as? String == "voice.turns" })
    }

    func testAnInterruptedSplitCannotExtendTheNextTalk() async {
        let rig = Rig()
        rig.connect()
        _ = await rig.talk.start()
        rig.sent.frames = []
        let queue = VoiceRequestQueue()
        let start = ContinuousClock.now
        let first = delta("Type into the fixture the first part of the sentence", 0, 1000)
        XCTAssertTrue(queue.append(VoiceRequest(id: "first", offsetMs: 1200, fragments: [first],
                                                spokenThrough: [], readyAt: start + .milliseconds(600))))
        XCTAssertTrue(queue.absorb("second", offsetMs: 3700, fragments: [], at: start + .milliseconds(700)))
        XCTAssertTrue(queue.consume(delta(" Open Mail", 3100, 3500), at: start + .milliseconds(900)))
        rig.engine.onDelegated?()
        rig.input = 2
        var working = Set<String>()
        var dispatched: [String] = []
        queue.dispatch("first", at: start + .seconds(4), quiet: .seconds(2), isCurrent: { rig.engine.armed }) { request, text, _ in
            dispatched.append(request.id)
            let wasArmed = rig.engine.armed
            working.insert(request.id)
            rig.engine.onRequest?(request.id, text, "", clear)
            if wasArmed && !rig.engine.armed {
                working.removeAll()
                queue.reset()
            }
        }
        XCTAssertEqual(dispatched, ["first"])
        XCTAssertFalse(rig.engine.armed)
        XCTAssertTrue(rig.sent.frames.isEmpty)
        _ = await rig.talk.start()
        XCTAssertTrue(rig.engine.armed)
        XCTAssertTrue(TalkQuiet(since: 0).over(at: 21, waiting: !working.isEmpty || queue.waiting))
        rig.talk.stop()
    }

    func testButtonTalkWhileWaitingForWakeReturnsToStandbyOnInterruption() async throws {
        for cause in ["stop", "notification", "request"] {
            let rig = Rig()
            rig.connect()
            _ = await rig.talk.setWake(true)
            XCTAssertNil(rig.inputChanged)
            _ = await rig.talk.start()
            let changed = try XCTUnwrap(rig.inputChanged)
            let request = try XCTUnwrap(rig.engine.onRequest)
            rig.sent.frames = []
            rig.engine.onHeard?(delta("Look up the", 0, 400), false)
            XCTAssertEqual(rig.talk.shown.partial, "Look up the")
            if cause == "stop" {
                rig.engine.onSpoke?(delta("On", 410, 430))
                rig.talk.stop()
            } else {
                rig.input = 2
                if cause == "notification" { changed() }
            }
            request("old", "Look up the", "", clear)
            XCTAssertTrue(rig.sent.frames.isEmpty)
            XCTAssertNil(rig.inputChanged)
            XCTAssertEqual(rig.talk.shown.phase, .standby)
            XCTAssertEqual(rig.talk.shown.partial, "")
            XCTAssertTrue(rig.engine.armed && rig.engine.wakes)
            XCTAssertEqual(rig.talk.waiting, .on)
            rig.brain.request(id: "typed", text: "Hello")
            _ = await rig.talk.start()
            changed()
            request("late", "Look up the", "", clear)
            rig.engine.onRequest?("new", "New question", "", clear)
            XCTAssertEqual(rig.sent.frames.compactMap { $0["via"] as? String }, ["typed", "voice"])
            XCTAssertEqual(rig.sent.frames.last?["text"] as? String, "New question")
            rig.talk.stop()
            XCTAssertEqual(rig.talk.waiting, .on)
        }
    }

    func testPendingRequestCannotBeatTheInputNotification() async {
        let rig = Rig()
        rig.connect()
        _ = await rig.talk.start()
        rig.sent.frames = []
        rig.engine.onHeard?(delta("Look up", 0, 400), false)
        rig.engine.onDelegated?()
        rig.input = nil
        rig.engine.onRequest?("old", "Look up", "", clear)
        XCTAssertFalse(rig.engine.armed)
        XCTAssertNil(rig.inputChanged)
        XCTAssertTrue(rig.sent.frames.isEmpty)
    }

    func testInterruptingAnUnsettledExchangeDoesNotSendIt() async throws {
        for stop in [true, false] {
            let rig = Rig()
            rig.connect()
            _ = await rig.talk.start()
            rig.sent.frames = []
            rig.engine.onHeard?(delta("Look up the", 0, 400), false)
            rig.engine.onSpoke?(delta("On", 410, 420))
            if stop {
                rig.talk.stop()
            } else {
                rig.input = 2
                rig.inputChanged?()
            }
            XCTAssertFalse(rig.engine.armed)
            XCTAssertNil(rig.inputChanged)
            try await Task.sleep(for: .milliseconds(60))
            XCTAssertTrue(rig.sent.frames.isEmpty)
        }
    }

    func testABrainThatStopsTakingSpeechEndsTheTalkAndGetsNoSpeech() async throws {
        let rig = Rig()
        rig.connect(receipts: true)
        _ = await rig.talk.start()
        rig.engine.onRequest?("d1", "Research desks", "", clear)
        let request = try XCTUnwrap(rig.sent.frames.last?["id"] as? String)
        rig.brain.disconnect(message: "gone", closeSocket: false, reconnecting: true)
        XCTAssertTrue(rig.engine.armed, "a short drop doesn't end the talk")
        rig.engine.onRequest?("d2", "And chairs", "", clear)
        rig.sent.frames = []
        rig.brain.handle(.object(["type": .string("ready")]))
        rig.talk.stop()
        let early = await rig.talk.start()
        XCTAssertNotNil(early, "an earlier connection's answer opens nothing")
        rig.connect(voice: false, receipts: true)
        XCTAssertFalse(rig.engine.armed)
        rig.brain.handle(.object(["type": .string("request.receipt"), "request": .string(request), "state": .string("unsent")]))
        XCTAssertEqual(rig.sent.frames.compactMap { $0["type"] as? String }, ["request.status"])
    }

    func testLosingSpeechWhileTalkingClosesTheMicrophone() async {
        let rig = Rig()
        rig.connect()
        _ = await rig.talk.start()
        rig.connect()
        XCTAssertTrue(rig.engine.armed)
        rig.connect(voice: false)
        XCTAssertFalse(rig.engine.armed)
        XCTAssertEqual(rig.talk.shown, .init())
    }

    func testADroppedVoiceSaysSoAndCanStartAgain() async {
        let rig = Rig()
        rig.connect()
        _ = await rig.talk.start()
        rig.engine.drop("Remy's voice dropped.")
        XCTAssertEqual(rig.talk.shown, .init(error: "Remy's voice dropped."))
        let again = await rig.talk.start()
        XCTAssertNil(again)
        XCTAssertEqual(rig.talk.shown, .init(phase: .listening))
    }

    func testWhatLiveAnswersItselfJoinsTheChatOnce() async throws {
        let rig = Rig()
        rig.connect()
        _ = await rig.talk.start()
        rig.engine.onHeard?(delta("How are you?", 0, 500), false)
        rig.engine.onSpoke?(delta(" Good, thanks.", 600, 610))
        for _ in 0..<100 where rig.talk.shown.phase != .listening { try await Task.sleep(for: .milliseconds(10)) }
        rig.talk.stop()
        let turns = rig.sent.frames.filter { $0["type"] as? String == "voice.turns" }.compactMap { $0["turns"] as? [[String: String]] }
        XCTAssertEqual(turns, [[["who": "you", "text": "How are you?"], ["who": "remy", "text": "Good, thanks."]]])
    }

    func testHeyRemyIsOffUntilHeTurnsItOnHereWhateverAnOlderVersionSaved() async {
        let rig = Rig()
        rig.defaults.set(true, forKey: ListenForWake.key)
        rig.connect()
        rig.talk.listen()
        XCTAssertFalse(rig.talk.wake)
        XCTAssertFalse(rig.engine.armed)
        rig.talk.microphone = { false }
        let denied = await rig.talk.setWake(true)
        XCTAssertEqual(denied, AppVoice.allowMicrophone)
        XCTAssertFalse(rig.talk.wake)
        rig.talk.microphone = { true }
        let on = await rig.talk.setWake(true)
        XCTAssertNil(on)
        XCTAssertTrue(rig.engine.armed && rig.engine.wakes)
        XCTAssertEqual(rig.sent.waiting, [.on])
        XCTAssertEqual(rig.talk.shown.phase, .standby)
        _ = await rig.talk.setWake(false)
        XCTAssertFalse(rig.engine.armed)
        XCTAssertEqual(rig.sent.waiting, [.on, .off])
    }

    func testHeyRemyKeepsListeningAfterATalkAndStopsForPauseAndSignOut() async {
        let rig = Rig()
        rig.connect()
        _ = await rig.talk.setWake(true)
        rig.engine.onState?(.listening)
        XCTAssertEqual(rig.talk.shown.phase, .listening)
        rig.talk.stop()
        XCTAssertEqual(rig.talk.shown.phase, .standby)
        XCTAssertTrue(rig.engine.armed, "only the talk ended")
        let pressed = await rig.talk.start()
        XCTAssertNil(pressed)
        XCTAssertEqual(rig.talk.shown.phase, .listening)
        rig.talk.blocked = { "Resume Remy to talk." }
        rig.talk.listen()
        XCTAssertFalse(rig.engine.armed)
        XCTAssertEqual(rig.talk.shown.phase, .standby)
        rig.talk.blocked = { nil }
        rig.talk.listen()
        XCTAssertTrue(rig.engine.armed && rig.engine.wakes, "back on by itself, as he left it")
        XCTAssertEqual(rig.sent.waiting, [.on, .off, .on])
        rig.talk.close()
        XCTAssertFalse(rig.engine.armed)
    }

    func testHeyRemyWaitsOnlyWhileTheBrainCanAnswer() async {
        let rig = Rig()
        rig.connect()
        _ = await rig.talk.setWake(true)
        rig.brain.disconnect(message: "lost", reconnecting: true)
        XCTAssertFalse(rig.engine.armed)
        rig.talk.listen()
        XCTAssertFalse(rig.engine.armed, "the last connection's answer doesn't open the microphone")
        rig.connect()
        XCTAssertTrue(rig.engine.armed)
        _ = await rig.talk.start()
        rig.brain.disconnect(message: "lost", reconnecting: true)
        XCTAssertTrue(rig.engine.armed, "a talk already open outlasts a short drop")
        XCTAssertEqual(rig.talk.shown.phase, .listening)
        rig.talk.stop()
        XCTAssertFalse(rig.engine.armed)
        XCTAssertEqual(rig.sent.waiting, [.on, .off, .on, .off])
        rig.brain.stop()
    }

    func testAfterATalkItSaysItListensOnlyOnceItDoes() async {
        let rig = Rig()
        rig.connect()
        _ = await rig.talk.setWake(true)
        _ = await rig.talk.start()
        rig.engine.hearsWake = false
        rig.talk.stop()
        XCTAssertEqual(rig.talk.waiting, .starting)
        rig.engine.hearsWake = true
        rig.engine.onHearsWake?()
        XCTAssertEqual(rig.talk.waiting, .on)
    }

    func testATalkThatFailsWithTheBrainGoneDoesNotGoBackToWaiting() async {
        let rig = Rig()
        rig.connect()
        _ = await rig.talk.setWake(true)
        _ = await rig.talk.start()
        rig.brain.disconnect(message: "lost", reconnecting: true)
        XCTAssertTrue(rig.engine.armed)
        rig.engine.onState?(.error("Remy's voice dropped."))
        XCTAssertFalse(rig.engine.armed)
        XCTAssertEqual(rig.talk.waiting, .off)
        XCTAssertEqual(rig.talk.shown, AppVoice.Shown(error: "Remy's voice dropped."))
        rig.brain.stop()
    }

    func testAMicrophoneThatFailsWhileWaitingIsNotSaidToListen() async {
        let rig = Rig()
        rig.connect()
        _ = await rig.talk.setWake(true)
        rig.engine.hearsWake = false
        rig.engine.onState?(.error("The microphone stopped."))
        XCTAssertEqual(rig.talk.waiting, .starting)
        XCTAssertEqual(rig.talk.shown.error, "The microphone stopped.")
        rig.engine.hears = false
        let pressed = await rig.talk.start()
        XCTAssertEqual(pressed, "The microphone isn't ready. Try again.")
        XCTAssertEqual(rig.talk.shown.phase, .standby)
        XCTAssertTrue(rig.engine.armed, "it is still being started again")
        rig.engine.hearsWake = true
        rig.engine.onState?(.idle)
        XCTAssertEqual(rig.talk.waiting, .on)
        XCTAssertNil(rig.talk.shown.error)
    }

    func testAPressStillTalksWhenAllowingTheMicrophoneTurnsHeyRemyBackOn() async {
        let rig = Rig()
        rig.connect()
        rig.defaults.set(true, forKey: AppVoice.wakeKey)
        rig.talk.allowed = { false }
        rig.talk.listen()
        XCTAssertFalse(rig.engine.armed)
        rig.talk.microphone = {
            rig.talk.allowed = { true }
            rig.talk.listen()
            return true
        }
        let refused = await rig.talk.start()
        XCTAssertNil(refused)
        XCTAssertEqual(rig.talk.shown.phase, .listening)
    }

    func testOnlyATalkThatNeedsNoWindowBringsItForwardForATap() async {
        let rig = Rig()
        rig.connect()
        var raised = 0
        rig.talk.onNeedsTap = { raised += 1 }
        for wake in [false, true] {
            _ = await rig.talk.setWake(wake)
            _ = await rig.talk.start()
            rig.engine.onRequest?("send-\(wake)", "Send it", "", clear)
            rig.talk.replied("send-\(wake)", text: "Send it?", state: "confirm", quiet: false, brain: [])
            XCTAssertEqual(raised, wake ? 1 : 0)
            rig.talk.stop()
        }
    }

    func testHeyRemyComesBackAfterATalkThatFailed() async {
        let rig = Rig()
        rig.connect()
        _ = await rig.talk.start()
        _ = await rig.talk.setWake(true)
        rig.engine.disarm()
        rig.engine.onState?(.error("The microphone stopped."))
        XCTAssertTrue(rig.engine.armed && rig.engine.wakes)
        XCTAssertEqual(rig.talk.shown, AppVoice.Shown(error: "The microphone stopped."), "and what went wrong stays on screen")
    }

    func testTurningHeyRemyOnMidTalkTakesOverWhenTheTalkEnds() async {
        let rig = Rig()
        rig.connect()
        _ = await rig.talk.start()
        _ = await rig.talk.setWake(true)
        XCTAssertFalse(rig.engine.wakes)
        rig.talk.stop()
        XCTAssertTrue(rig.engine.armed && rig.engine.wakes)
    }

    func testRequestsAndTheirAnswersStayOutOfTheExchange() {
        var exchange = SpokenExchange()
        XCTAssertNil(exchange.heard(delta("What's on today?", 0, 800)))
        exchange.spoke(delta("On it.", 900, 1100))
        exchange.delegated()
        exchange.replied()
        exchange.spoke(delta("Lunch at noon,", 4000, 4800))
        XCTAssertNil(exchange.heard(delta("Mm-hm", 4700, 4900)))
        exchange.spoke(delta(" then the dentist.", 4850, 5600))
        XCTAssertNil(exchange.settled())
        exchange.spoke(delta("Anything else?", 9000, 9500))
        XCTAssertEqual(exchange.end(), .init(you: "Mm-hm", remy: "Anything else?"))
        XCTAssertNil(exchange.end())
    }

    func testWordsNobodyAnsweredNeverJoinALaterExchange() {
        var exchange = SpokenExchange()
        XCTAssertNil(exchange.heard(delta("Tell him the code is", 0, 1000)))
        XCTAssertNil(exchange.heard(delta(" on the fridge.", 1200, 2000)))
        XCTAssertNil(exchange.heard(delta("How are you?", 6000, 6500)))
        exchange.spoke(delta("Good, thanks.", 6700, 7400))
        XCTAssertEqual(exchange.end(), .init(you: "How are you?", remy: "Good, thanks."))
    }

    func testWordsARequestTookStayOutOfTheExchange() async {
        let rig = Rig()
        rig.connect()
        _ = await rig.talk.start()
        rig.engine.onHeard?(delta("Email Sam", 0, 600), false)
        rig.engine.onDelegated?()
        rig.engine.onHeard?(delta(" about lunch", 650, 900), true)
        rig.engine.onSpoke?(delta("On it.", 1000, 1010))
        rig.talk.stop()
        XCTAssertFalse(rig.sent.frames.contains { $0["type"] as? String == "voice.turns" })
    }

    func testASpokenRequestWhoseAnswerWasLostSaysSoInTheChatOnceTheTalkIsOver() async {
        let rig = Rig()
        rig.connect()
        let home = HomeLink(brain: rig.brain), talk = rig.talk
        rig.talk.onRequested = { home.requested(id: $0, text: $1) }
        rig.brain.onReplyWithoutHistory = { home.replyWithoutHistory(id: $0) }
        rig.brain.onReply = { id, text, state, _, quiet, brain in
            talk.replied(id, text: text, state: state, quiet: quiet, brain: brain)
            home.replied(id: id, text: text, state: state)
        }
        _ = await rig.talk.start()
        rig.engine.onRequest?("d1", "Research desks", "", clear)
        rig.brain.disconnect(message: "gone", closeSocket: false, reconnecting: true)
        rig.talk.stop()
        rig.connect()
        let turns = home.sessionChat.flatMap(\.turns)
        XCTAssertEqual(turns.compactMap { $0["who"] as? String }, ["you", "remy"])
        XCTAssertEqual(turns.first?["text"] as? String, "Research desks")
        XCTAssertEqual((turns.last?["text"] as? String)?.hasPrefix("Remy lost its connection"), true)
        XCTAssertTrue(rig.engine.said.isEmpty)
    }

    func testASpokenRequestIsNamedAsTheBrainWillKnowIt() {
        for receipts in [false, true] {
            let rig = Rig()
            rig.connect(receipts: receipts)
            var spoken: [(id: String, request: String)] = []
            rig.brain.onSpoken = { spoken.append(($0, $1)) }
            rig.brain.request(id: "Typed", text: "hello")
            rig.brain.request(id: "Said", text: "hello", speech: clear)
            XCTAssertEqual(spoken.map(\.id), ["Said"])
            XCTAssertEqual(spoken.first?.request, (rig.sent.frames.last?["id"] as? String)?.lowercased())
        }
    }

    func testACrashedPageClosesTheMicrophone() {
        let home = HomeLink(brain: BrainLink())
        var closed = 0
        home.window.onClose = { closed += 1 }
        let page = home.window.page
        home.window.pageCrashed()
        XCTAssertEqual(closed, 1)
        XCTAssertNotEqual(home.window.page, page, "a press the old page queued opens nothing")
    }

    func testATypedYesNamesTheCardHeWasLookingAtAndSpeechNeverDoes() {
        let rig = Rig()
        rig.connect()
        rig.brain.request(id: "t", text: "yes", card: "c1")
        XCTAssertEqual(rig.sent.frames.last?["card"] as? String, "c1")
        rig.brain.request(id: "n", text: "yes")
        XCTAssertTrue(rig.sent.frames.last?["card"] is NSNull)
        rig.brain.request(id: "s", text: "yes", speech: clear, card: "c1")
        XCTAssertEqual(rig.sent.frames.last?["via"] as? String, "voice")
        XCTAssertNil(rig.sent.frames.last?["card"])
        let home = HomeLink(brain: rig.brain)
        var cards: [String?] = []
        home.ask = { _, _, _, card in cards.append(card) }
        home.window.onMessage?(["type": "request", "id": "1", "text": "yes", "via": "typed", "card": "c2"])
        home.window.onMessage?(["type": "request", "id": "2", "text": "yes", "via": "typed"])
        XCTAssertEqual(cards, ["c2", nil])
    }

    func testAClosedWindowsPressOpensNothing() async {
        let home = HomeLink(brain: BrainLink())
        var pressed: [Bool] = []
        home.talk = (available: { true }, press: { on in
            pressed.append(on)
            return nil
        }, wake: { (on: false, listening: false) }, setWake: { _ in nil })
        home.window.onMessage?(["type": "voice.start", "id": "1"])
        home.window.windowWillClose(Notification(name: NSWindow.willCloseNotification))
        for _ in 0..<20 { await Task.yield() }
        XCTAssertEqual(pressed, [])
        home.talk?.available = { false }
        home.window.onMessage?(["type": "voice.stop", "id": "2"])
        for _ in 0..<100 where pressed.isEmpty { await Task.yield() }
        XCTAssertEqual(pressed, [false], "stopping always works")
    }

    func testTheWindowShowsAndPressesTheButtonOnlyWhereTheMacCanTalk() async {
        let home = HomeLink(brain: BrainLink())
        var pressed: [Bool] = []
        var available = false
        home.talk = (available: { available }, press: { on in
            pressed.append(on)
            return nil
        }, wake: { (on: false, listening: false) }, setWake: { _ in nil })
        home.window.onMessage?(["type": "voice.start", "id": "1"])
        await Task.yield()
        XCTAssertEqual(pressed, [])
        available = true
        home.window.onMessage?(["type": "voice.start", "id": "2"])
        for _ in 0..<100 where pressed.isEmpty { await Task.yield() }
        home.window.onMessage?(["type": "voice.stop", "id": "3"])
        for _ in 0..<100 where pressed.count < 2 { await Task.yield() }
        XCTAssertEqual(pressed, [true, false])
        var closed = false
        home.window.onClose = { closed = true }
        home.window.windowWillClose(Notification(name: NSWindow.willCloseNotification))
        XCTAssertTrue(closed)
    }

    func testAMicrophoneThatDeliversNothingEndsTheTalk() {
        var mic = MicHealth(now: 100)
        XCTAssertFalse(Voice.deaf(mic, armedAt: 100, now: 104))
        XCTAssertTrue(Voice.deaf(mic, armedAt: 100, now: 106), "no buffers at all")
        mic.heard(silent: true, at: 107)
        XCTAssertFalse(Voice.deaf(mic, armedAt: 100, now: 108), "a headset still starting")
        mic.heard(silent: true, at: 109)
        XCTAssertTrue(Voice.deaf(mic, armedAt: 100, now: 109), "only zeros")
        mic.heard(silent: false, at: 110)
        mic.heard(silent: true, at: 130)
        XCTAssertFalse(Voice.deaf(mic, armedAt: 100, now: 130), "a quiet room isn't a dead microphone")
    }

    func testVoiceMessagesPointAtTheButtonWithoutHeyRemy() {
        guard case .error(let wake?) = Voice.stateAfterLiveClosed(.connectionLost, listening: true),
              case .error(let button?) = Voice.stateAfterLiveClosed(.connectionLost, listening: true, wakes: false) else { return XCTFail("no error") }
        XCTAssertTrue(wake.contains("Hey Remy"))
        XCTAssertFalse(button.contains("Hey Remy"))
        XCTAssertFalse(AppVoice.instructions(wakes: false).contains("Hey Remy"))
        guard case .error = Voice.stateAfterLiveClosed(.connectionLost, listening: true, working: true, wakes: false) else {
            return XCTFail("a drop while Remy works is still said")
        }
    }

    func testAQuietMicrophoneClosesEvenWhileRemyWorks() {
        var quiet = TalkQuiet(since: 100)
        XCTAssertFalse(quiet.over(at: 119, waiting: false))
        XCTAssertTrue(quiet.over(at: 121, waiting: false))
        XCTAssertFalse(quiet.over(at: 159, waiting: true))
        XCTAssertTrue(quiet.over(at: 161, waiting: true))
        quiet.said("  ", at: 115)
        quiet.said("", at: 118)
        XCTAssertTrue(quiet.over(at: 121, waiting: false), "an empty transcript isn't speech")
        quiet.said("Wait", at: 119)
        XCTAssertFalse(quiet.over(at: 130, waiting: false))
        quiet.answered(at: 138)
        XCTAssertFalse(quiet.over(at: 150, waiting: false))
        XCTAssertTrue(quiet.over(at: 159, waiting: false))
    }

    func testATVThatSetOffHeyRemyCannotHoldTheMicrophoneOpen() {
        var quiet = TalkQuiet(since: 100)
        for now in stride(from: 105.0, through: 155, by: 5) { quiet.said("and now the weather", at: now, toRemy: false) }
        XCTAssertFalse(quiet.over(at: 159, waiting: false), "a long request isn't cut off")
        quiet.said("back to the studio", at: 160, toRemy: false)
        XCTAssertTrue(quiet.over(at: 161, waiting: false))
        quiet.asked(at: 160)
        XCTAssertFalse(quiet.over(at: 179, waiting: false))
        XCTAssertFalse(quiet.over(at: 219, waiting: true))
        XCTAssertTrue(quiet.over(at: 221, waiting: true))
    }
}
