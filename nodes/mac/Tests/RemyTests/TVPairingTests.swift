import Foundation
import os
import Testing
@testable import Remy

@MainActor
struct TVPairingTests {
    private let living = TVFound(name: "Living Room TV", host: "192.168.1.246", service: "amzn.dmgr:AD5C")
    private let bedroom = TVFound(name: "Bedroom Fire TV", host: "192.168.1.154")

    /// Waits up to 2 s for `pairing` to reach a state `done` accepts.
    private func until(_ pairing: TVPairing, _ done: (TVPairing.State) -> Bool) async -> Bool {
        for _ in 0..<400 {
            if done(pairing.state) { return true }
            try? await Task.sleep(for: .milliseconds(5))
        }
        return false
    }

    private var immediateScanClock: TVPairing.ScanClock {
        let instant = ContinuousClock.now - .seconds(20)
        return .init(now: { instant }, sleepUntil: { _ in throw CancellationError() })
    }

    @Test func theOnlyTVIsPickedAndEachStepAdvancesOnItsOwn() async throws {
        let probes = OSAllocatedUnfairLock(initialState: 0)
        let tv = living
        let (allowed, allow) = AsyncStream<Void>.makeStream()
        defer { allow.finish() }
        let pairing = TVPairing(find: { found in found(tv); return [tv] },
                                probe: { _ in probes.withLock { $0 += 1; return $0 <= 2 ? .refused : nil } },
                                pair: { _, prompted, _ in
                                    prompted()
                                    for await _ in allowed { break }
                                },
                                every: .milliseconds(10), scanClock: immediateScanClock)
        var seen: [TVPairing.State] = []
        pairing.onChange = { state in
            seen.append(state)
            if state == .waitingForAllow(tv) { allow.yield(()) }
        }
        pairing.start()
        #expect(await until(pairing) { $0 == .connected(tv) })
        #expect(seen.first == .searching([]))
        #expect(seen.contains(.found([tv])))
        let debugging = try #require(seen.firstIndex(of: .needsDebugging(tv)))
        let prompt = try #require(seen.firstIndex(of: .waitingForAllow(tv)))
        #expect(debugging < prompt)
    }

    @Test func aRokuWaitsWhileControlIsLimitedThenConnectsWithoutAPrompt() async {
        let tries = OSAllocatedUnfairLock(initialState: 0)
        let roku = TVFound(name: "Living Room Roku", host: "192.168.1.60", brand: .roku)
        let pairing = TVPairing(find: { found in found(roku); return [roku] },
                                probe: { _ in Issue.record("a Roku has no adb port"); return nil },
                                pair: { _, _, _ in Issue.record("a Roku doesn't pair over adb") },
                                pairRoku: { _ in if tries.withLock({ $0 += 1; return $0 <= 2 }) { throw TVError.rokuLimited } },
                                every: .milliseconds(10), scanClock: immediateScanClock)
        var seen: [TVPairing.State] = []
        pairing.onChange = { seen.append($0) }
        pairing.start()
        #expect(await until(pairing) { $0 == .connected(roku) })
        #expect(seen.contains(.needsDebugging(roku)) && !seen.contains(.waitingForAllow(roku)))
        #expect(pairing.steps(roku, "needsDebugging").first?.contains("Control by mobile apps") == true)
    }

    @Test func googleTVAtATypedAddressWaitsForSixCharactersInsteadOfADB() async {
        let host = "192.168.1.61"
        let tv = TVFound(name: host, host: host, brand: .googleTV)
        let pairing = TVPairing(find: { _ in [] }, probe: { _ in Issue.record("Google TV does not probe ADB"); return nil },
                                pairGoogle: { _, code in
                                    let entered = await code()
                                    #expect(entered == "A1B2C3")
                                }, isRoku: { _ in false }, isGoogleTV: { $0 == host }, isLG: { _ in false }, isSamsung: { _ in false })
        pairing.pick(address: host)
        #expect(await until(pairing) { $0 == .needsCode(tv, length: 6) })
        pairing.enter(code: "A1B2C3")
        #expect(await until(pairing) { $0 == .connected(tv) })
    }

    @Test func severalTVsWaitForAPickAndNoneSaysSo() async {
        let (a, b) = (living, bedroom)
        let paired = OSAllocatedUnfairLock(initialState: [String]())
        let pairing = TVPairing(find: { _ in [b, a] }, probe: { _ in nil },
                                pair: { tv, _, _ in paired.withLock { $0.append(tv.host) } },
                                every: .milliseconds(10), scanClock: immediateScanClock)
        pairing.start()
        #expect(await until(pairing) { $0 == .found([b, a]) })
        try? await Task.sleep(for: .milliseconds(50))
        #expect(paired.withLock { $0 }.isEmpty)
        pairing.pick(b)
        #expect(await until(pairing) { $0 == .connected(b) })
        #expect(paired.withLock { $0 } == ["192.168.1.154"])

        let none = TVPairing(find: { _ in [] }, probe: { _ in nil }, pair: { _, _, _ in }, scanClock: immediateScanClock)
        none.start()
        #expect(await until(none) { $0 == .notFound })
    }

    @Test func discoveryTimeoutIgnoresLateResultsAndDoesNotPair() async {
        let tv = living
        let finder = OSAllocatedUnfairLock<(@Sendable () -> Void)?>(initialState: nil)
        let pairing = TVPairing(find: { found in
            await withCheckedContinuation { (done: CheckedContinuation<[TVFound], Never>) in
                finder.withLock { finish in
                    finish = { found(tv); done.resume(returning: [tv]) }
                }
            }
        }, probe: { _ in
            Issue.record("a device from an expired scan must not be probed")
            return nil
        }, pair: { _, _, _ in Issue.record("an expired scan must not start pairing") },
            scanTimeout: .milliseconds(250))
        var states: [TVPairing.State] = []
        pairing.onChange = { states.append($0) }
        pairing.start()
        #expect(await until(pairing) { _ in finder.withLock { $0 != nil } })
        #expect(await until(pairing) { $0 == .notFound })
        #expect(TVPairing.homeMessage(pairing.state)?["done"] as? Bool == true)
        let beforeLateResult = states
        let complete = finder.withLock { finish in
            defer { finish = nil }
            return finish
        }
        complete?()
        try? await Task.sleep(for: .milliseconds(30))
        #expect(states == beforeLateResult)
    }

    @Test func discoveryTimeoutKeepsTheTVsFoundBeforeItWithoutPairing() async {
        let tv = living
        let origin = ContinuousClock.now
        let now = OSAllocatedUnfairLock(initialState: origin)
        let timers = OSAllocatedUnfairLock<[CheckedContinuation<Void, Never>]>(initialState: [])
        let finders = OSAllocatedUnfairLock<[(@Sendable () -> Void, @Sendable () -> Void)]>(initialState: [])
        let seconds = Duration.seconds(12)
        let pairing = TVPairing(find: { found in
            await withCheckedContinuation { (done: CheckedContinuation<[TVFound], Never>) in
                finders.withLock { callbacks in
                    callbacks.append(({ found(tv) }, { done.resume(returning: [tv]) }))
                }
            }
        }, probe: { _ in
            Issue.record("a scan that timed out must not probe on its own")
            return nil
        }, pair: { _, _, _ in Issue.record("a scan that timed out must not pair on its own") },
            scanTimeout: seconds, scanClock: .init(now: { now.withLock { $0 } }, sleepUntil: { _ in
                await withCheckedContinuation { waiter in timers.withLock { $0.append(waiter) } }
            }))
        var states: [TVPairing.State] = []
        pairing.onChange = { states.append($0) }
        defer {
            pairing.cancel()
            for (_, finish) in finders.withLock({ callbacks in
                defer { callbacks.removeAll() }
                return callbacks
            }) { finish() }
            for timer in timers.withLock({ waiters in
                defer { waiters.removeAll() }
                return waiters
            }) { timer.resume() }
        }

        pairing.start()
        guard await until(pairing, { _ in
            finders.withLock { !$0.isEmpty } && timers.withLock { !$0.isEmpty }
        }) else { Issue.record("finder and timer didn't suspend"); return }
        let (partial, finish) = finders.withLock { $0.removeFirst() }
        partial()
        guard await until(pairing, { $0 == .searching([tv]) }) else {
            finish()
            Issue.record("the partial result before the deadline wasn't listed")
            return
        }
        now.withLock { $0 = origin.advanced(by: seconds) }
        timers.withLock { $0.removeFirst() }.resume()
        guard await until(pairing, { $0 == .found([tv]) }) else {
            finish()
            Issue.record("the deadline must keep the TVs already found")
            return
        }
        #expect(states == [.searching([]), .searching([tv]), .found([tv])])
        let message = TVPairing.homeMessage(pairing.state)
        #expect(message?["done"] as? Bool == true)
        #expect((message?["tvs"] as? [[String: Any]])?.compactMap { $0["host"] as? String } == [tv.host])
        finish()
        try? await Task.sleep(for: .milliseconds(30))
        #expect(states == [.searching([]), .searching([tv]), .found([tv])])
    }

    @Test(arguments: [false, true])
    func homePairsOnceAutomaticallyOnlyBeforeTheDeadline(timely: Bool) async {
        await checkHomeDeadline(timely ? .timely : .expired)
    }

    @Test func explicitHomeChoiceAtTheDeadlineStartsOnceBeforeTheTimerRuns() async {
        await checkHomeDeadline(.explicitChoice)
    }

    private enum DeadlineOrder { case timely, expired, explicitChoice }

    private func checkHomeDeadline(_ order: DeadlineOrder) async {
        let timely = order == .timely
        let defaults = UserDefaults(suiteName: "tv-deadline-\(UUID().uuidString)")!
        defaults.set(true, forKey: "tv.enabled")
        let tv = living
        let origin = ContinuousClock.now
        let now = OSAllocatedUnfairLock(initialState: origin)
        let finder = OSAllocatedUnfairLock<CheckedContinuation<[TVFound], Never>?>(initialState: nil)
        let calls = OSAllocatedUnfairLock(initialState: [String]())
        let pairing = TVPairing(find: { found in
            found(tv)
            return await withCheckedContinuation { done in finder.withLock { $0 = done } }
        }, probe: { host in
            calls.withLock { $0.append("probe \(host)") }
            return nil
        }, pair: { picked, _, _ in
            calls.withLock { $0.append("pair \(picked.host)") }
        }, scanClock: .init(now: { now.withLock { $0 } }, sleepUntil: { _ in throw CancellationError() }))
        var messages: [[String: Any]] = []
        pairing.onChange = { [weak pairing] state in
            if let message = pairing?.homeEvent(state) { messages.append(message) }
        }
        _ = await pairing.handle("tv.scan", ["id": "search"], defaults: defaults)
        let listed = await until(pairing) { $0 == .searching([tv]) && finder.withLock { $0 != nil } }
        let deadline = origin.advanced(by: .seconds(12))
        now.withLock { $0 = timely ? deadline - .nanoseconds(1) : deadline }
        if listed && order == .explicitChoice {
            #expect(calls.withLock { $0 }.isEmpty)
            _ = await pairing.handle("tv.pair", ["id": "pick", "host": tv.host], defaults: defaults)
        }
        finder.withLock { $0 }?.resume(returning: [tv])
        guard listed else { Issue.record("the TV was not listed while scanning"); return }

        if order == .expired {
            #expect(await until(pairing) { $0 == .found([tv]) })
            #expect(messages.last?["done"] as? Bool == true)
            #expect(!messages.contains { $0["type"] as? String == "tv.pairing" })
            #expect(calls.withLock { $0 }.isEmpty)
            _ = await pairing.handle("tv.pair", ["id": "pick", "host": tv.host], defaults: defaults)
        }
        #expect(await until(pairing) { $0 == .connected(tv) })
        #expect(calls.withLock { $0 } == ["probe \(tv.host)", "pair \(tv.host)"])
        let lists = messages.filter { $0["type"] as? String == "tv.found" }
        #expect(lists.first?["done"] as? Bool == false)
        #expect(lists.last?["done"] as? Bool == (order != .explicitChoice))
        #expect(lists.allSatisfy { $0["id"] as? String == "search" })
        let pairingIDs = messages.filter { $0["type"] as? String == "tv.pairing" }.compactMap { $0["id"] as? String }
        #expect(pairingIDs == (timely ? ["search", "search"] : ["pick"]))
        if timely {
            let steps = messages.compactMap { $0["state"] as? String }
            #expect(steps == ["connecting", "connected"])
        }
    }

    @Test func homeCodeResponseUsesTheCodeRequestAndCancelRetiresIt() async {
        let defaults = UserDefaults(suiteName: "tv-code-\(UUID().uuidString)")!
        defaults.set(true, forKey: "tv.enabled")
        let tv = TVFound(name: "Den", host: "192.168.1.80", brand: .googleTV)
        let pairing = TVPairing(find: { _ in [tv] }, pairGoogle: { _, code in
            let entered = await code()
            #expect(entered == "A1B2C3")
        }, scanClock: immediateScanClock)
        _ = await pairing.handle("tv.scan", ["id": "search"], defaults: defaults)
        #expect(await until(pairing) { $0 == .needsCode(tv, length: 6) })
        #expect(pairing.homeEvent(pairing.state)?["id"] as? String == "search")
        _ = await pairing.handle("tv.code", ["id": "code", "host": tv.host, "code": "A1B2C3"], defaults: defaults)
        #expect(await until(pairing) { $0 == .connected(tv) })
        #expect(pairing.homeEvent(pairing.state)?["id"] as? String == "code")
        pairing.cancel()
        #expect(pairing.homeEvent(pairing.state) == nil)
    }

    @Test(arguments: [false, true])
    func rejectedHomeCodeRepliesWithoutRetryingOrTakingAnotherTVsCode(alreadyFailed: Bool) async {
        let defaults = UserDefaults(suiteName: "tv-rejected-code-\(UUID().uuidString)")!
        defaults.set(true, forKey: "tv.enabled")
        let tv = TVFound(name: "Den", host: "192.168.1.80", brand: .googleTV)
        let calls = OSAllocatedUnfairLock(initialState: [String]())
        let pairing = TVPairing(find: { _ in [tv] }, pairGoogle: { _, code in
            calls.withLock { $0.append("pair") }
            if alreadyFailed { throw TVError.lost }
            let entered = await code()
            calls.withLock { $0.append(entered ?? "cancelled") }
        }, scanClock: immediateScanClock)
        defer { pairing.cancel() }
        _ = await pairing.handle("tv.scan", ["id": "search"], defaults: defaults)
        let active: TVPairing.State = alreadyFailed ? .failed(tv, TVError.lost.localizedDescription) : .needsCode(tv, length: 6)
        #expect(await until(pairing) { $0 == active })
        let host = alreadyFailed ? tv.host : "192.168.1.81"
        var replies: [[String: Any]] = []
        _ = await pairing.handle("tv.code", ["id": "rejected", "host": host, "code": "B1B2B3"],
                                 defaults: defaults, reply: { replies.append($0) })
        #expect(replies.count == 1)
        #expect(replies.first?["type"] as? String == "tv.pairing")
        #expect(replies.first?["id"] as? String == "rejected")
        #expect(replies.first?["host"] as? String == host)
        #expect(replies.first?["state"] as? String == "failed")
        #expect(replies.first?["message"] as? String == (alreadyFailed ? TVError.lost.localizedDescription : nil))
        #expect(pairing.state == active)
        #expect(pairing.homeEvent(pairing.state)?["id"] as? String == "search")
        if !alreadyFailed {
            _ = await pairing.handle("tv.code", ["id": "valid", "host": tv.host, "code": "A1B2C3"], defaults: defaults)
            #expect(await until(pairing) { $0 == .connected(tv) })
        }
        #expect(calls.withLock { $0 } == (alreadyFailed ? ["pair"] : ["pair", "A1B2C3"]))
    }

    @Test(arguments: [false, true])
    func finderCannotSelectADeviceAtTheDeadlineBeforeTheTimerRuns(partialFirst: Bool) async {
        let tv = living
        let origin = ContinuousClock.now
        let now = OSAllocatedUnfairLock(initialState: origin)
        let timers = OSAllocatedUnfairLock<[CheckedContinuation<Void, Never>]>(initialState: [])
        let finders = OSAllocatedUnfairLock<[(@Sendable () -> Void, @Sendable () -> Void)]>(initialState: [])
        let seconds = Duration.seconds(12)
        let pairing = TVPairing(find: { found in
            await withCheckedContinuation { (done: CheckedContinuation<[TVFound], Never>) in
                finders.withLock { callbacks in
                    callbacks.append(({ found(tv) }, { done.resume(returning: [tv]) }))
                }
            }
        }, probe: { _ in
            Issue.record("an expired discovery result must not start a probe")
            return nil
        }, pair: { _, _, _ in Issue.record("an expired discovery result must not start pairing") },
            scanTimeout: seconds, scanClock: .init(now: { now.withLock { $0 } }, sleepUntil: { _ in
                await withCheckedContinuation { waiter in timers.withLock { $0.append(waiter) } }
            }))
        var states: [TVPairing.State] = []
        pairing.onChange = { states.append($0) }
        defer {
            pairing.cancel()
            for (_, finish) in finders.withLock({ callbacks in
                defer { callbacks.removeAll() }
                return callbacks
            }) { finish() }
            for timer in timers.withLock({ waiters in
                defer { waiters.removeAll() }
                return waiters
            }) { timer.resume() }
        }

        pairing.start()
        guard await until(pairing, { _ in
            finders.withLock { !$0.isEmpty } && timers.withLock { !$0.isEmpty }
        }) else { Issue.record("finder and timer didn't suspend"); return }
        now.withLock { $0 = origin.advanced(by: seconds) }
        let (partial, finish) = finders.withLock { $0.removeFirst() }
        if partialFirst { partial() }
        else { finish() }
        guard await until(pairing, { $0 == .notFound }) else {
            if partialFirst { finish() }
            Issue.record("the finder must settle expiry before the timer wakes")
            return
        }
        #expect(states == [.searching([]), .notFound])

        pairing.start()
        guard await until(pairing, { _ in
            finders.withLock { $0.count == 1 } && timers.withLock { $0.count == 2 }
        }) else {
            if partialFirst { finish() }
            Issue.record("successor finder and timer didn't suspend")
            return
        }
        if partialFirst { finish() }
        else { partial() }
        timers.withLock { $0.removeFirst() }.resume()
        try? await Task.sleep(for: .milliseconds(30))
        #expect(states == [.searching([]), .notFound, .idle, .searching([])])
        #expect(pairing.state == .searching([]))
    }

    @Test func aNewLGPairingReplacesTheOldConnectedStateBeforeItsPrompt() async {
        let roku = TVFound(name: "Roku", host: "192.168.1.60", brand: .roku)
        let lg = TVFound(name: "LG TV", host: "192.168.1.63", brand: .lg)
        let pairing = TVPairing(pairRoku: { _ in }, pairLG: { _, prompted in
            prompted()
            try await Task.sleep(for: .seconds(30))
        })
        defer { pairing.cancel() }
        pairing.pick(roku)
        #expect(await until(pairing) { $0 == .connected(roku) })
        pairing.pick(lg)
        #expect(pairing.current == lg)
        #expect(TVPairing.homeMessage(pairing.state)?["state"] as? String == "connecting")
        #expect(await until(pairing) { $0 == .waitingForAllow(lg) })
    }

    @Test func aTypedAddressOffHisNetworkAndATVThatNeverAllowsFail() async {
        let pairing = TVPairing(find: { _ in [] }, probe: { _ in nil }, pair: { _, _, _ in throw TVError.allowPrompt },
                                isRoku: { _ in false }, isGoogleTV: { _ in false }, isLG: { _ in false }, isSamsung: { _ in false })
        pairing.pick(address: "8.8.8.8")
        #expect(pairing.state == .failed(nil, "That isn't an address on this Wi-Fi."))
        pairing.pick(address: " 192.168.1.20 ")
        let tv = TVFound(name: "192.168.1.20", host: "192.168.1.20")
        #expect(await until(pairing) { $0 == .failed(tv, TVError.allowPrompt.errorDescription!) })
        let off = TVPairing(find: { _ in [] }, probe: { _ in .unreachable }, pair: { _, _, _ in })
        off.pick(tv)
        #expect(await until(off) { $0 == .failed(tv, TVError.off("192.168.1.20").errorDescription!) })
    }

    @Test func aTypedSamsungAddressUsesTheTVAllowPrompt() async {
        let host = "192.168.1.62"
        let tv = TVFound(name: host, host: host, brand: .samsung)
        let pairing = TVPairing(pair: { _, _, _ in Issue.record("A Samsung TV went through ADB setup") },
                                pairSamsung: { found, prompted in
                                    #expect(found == tv)
                                    prompted()
                                    try await Task.sleep(for: .seconds(30))
                                },
                                isRoku: { _ in false }, isGoogleTV: { _ in false }, isLG: { _ in false },
                                isSamsung: { $0 == host })
        defer { pairing.cancel() }
        pairing.pick(address: host)
        #expect(await until(pairing) { $0 == .waitingForAllow(tv) })
        #expect(TVPairing.homeMessage(pairing.state)?["brand"] as? String == "samsung")
    }

    @Test func aTypedAddressWhereARokuAnswersIsSetUpAsARoku() async {
        let roku = TVFound(name: "192.168.1.60", host: "192.168.1.60", brand: .roku)
        let pairing = TVPairing(find: { _ in [] }, probe: { _ in Issue.record("a Roku has no adb port"); return nil },
                                pair: { _, _, _ in Issue.record("a Roku doesn't pair over adb") },
                                pairRoku: { _ in }, isRoku: { $0 == "192.168.1.60" }, isGoogleTV: { _ in false },
                                isLG: { _ in false }, isSamsung: { _ in false })
        pairing.pick(address: "192.168.1.60")
        #expect(await until(pairing) { $0 == .connected(roku) })
    }

    @Test func aCodeTheTVShowsIsAskedForAndTypedIn() async {
        let tv = TVFound(name: "Bedroom Google TV", host: "192.168.1.80", brand: .googleTV)
        let typed = OSAllocatedUnfairLock(initialState: "")
        let pairing = TVPairing(find: { _ in [] }, pairGoogle: { _, code in
            let got = await code() ?? ""
            typed.withLock { $0 = got }
        })
        pairing.pick(tv)
        #expect(await until(pairing) { $0 == .needsCode(tv, length: 6) })
        #expect(TVPairing.homeMessage(pairing.state)?["length"] as? Int == 6 && TVPairing.homeMessage(pairing.state)?["brand"] as? String == "google_tv")
        pairing.enter(code: " 3A9F1C ")
        #expect(await until(pairing) { $0 == .connected(tv) })
        #expect(typed.withLock { $0 } == "3A9F1C")
    }

    @Test func eachBrandsStepsMatchWhatHomeShows() throws {
        let file = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appending(path: "../../Resources/TVGuide/steps.json").standardized
        let home = try JSONDecoder().decode([String: [String: [String]]].self, from: Data(contentsOf: file))
        #expect(home == TVPairing.guide)
        let pairing = TVPairing(find: { _ in [] }, probe: { _ in nil }, pair: { _, _, _ in })
        #expect(pairing.steps(living, "needsDebugging").count == 3 && pairing.steps(living, "needs_debugging").first?.contains("**Settings › My Fire TV › About**") == true)
        #expect(pairing.steps(TVFound(name: "Den Roku", host: "192.168.1.60", brand: .roku), "waitingForAllow").isEmpty)
    }

    @Test func cancelStopsWaitingOnTheTV() async {
        let tv = living
        let pairing = TVPairing(find: { _ in [] }, probe: { _ in .refused }, pair: { _, _, _ in }, every: .milliseconds(10))
        pairing.pick(tv)
        #expect(await until(pairing) { $0 == .needsDebugging(tv) })
        pairing.cancel()
        try? await Task.sleep(for: .milliseconds(50))
        #expect(pairing.state == .idle)
    }

    @Test func aPairingHeLeftCantChangeTheOneHePickedNext() async {
        let (a, b) = (living, bedroom)
        let late = OSAllocatedUnfairLock(initialState: false)
        let pairing = TVPairing(find: { _ in [] }, probe: { _ in nil }, pair: { tv, prompted, _ in
            prompted()
            try? await Task.sleep(for: .seconds(5))
            guard tv == a else { return }
            await withCheckedContinuation { done in DispatchQueue.global().asyncAfter(deadline: .now() + 0.05) { done.resume() } }
            prompted()
            late.withLock { $0 = true }
        }, every: .milliseconds(10))
        pairing.pick(a)
        #expect(await until(pairing) { $0 == .waitingForAllow(a) })
        pairing.pick(b)
        #expect(await until(pairing) { $0 == .waitingForAllow(b) })
        #expect(await until(pairing) { _ in late.withLock { $0 } })
        try? await Task.sleep(for: .milliseconds(50))
        #expect(pairing.state == .waitingForAllow(b))
        pairing.cancel()
    }

    @Test func pickingAnotherTVWhileOneWaitsForACodeLetsThatOneGo() async {
        let google = TVFound(name: "Bedroom Google TV", host: "192.168.1.80", brand: .googleTV)
        let released = OSAllocatedUnfairLock(initialState: false)
        let pairing = TVPairing(find: { _ in [] }, probe: { _ in nil }, pair: { _, _, _ in }, pairGoogle: { tv, code in
            guard tv == google else { return }
            _ = await code()
            released.withLock { $0 = true }
        })
        pairing.pick(google)
        #expect(await until(pairing) { $0 == .needsCode(google, length: 6) })
        pairing.pick(living)
        #expect(await until(pairing) { $0 == .connected(living) })
        #expect(await until(pairing) { _ in released.withLock { $0 } })
    }

    @Test func tryingAgainKeepsTheTVAndSaysHowItWentEachTime() async {
        let defaults = UserDefaults(suiteName: "tv-retry-\(UUID().uuidString)")!
        defaults.set(true, forKey: "tv.enabled")
        let tv = living
        let paired = OSAllocatedUnfairLock(initialState: [TVFound]())
        let pairing = TVPairing(find: { _ in [tv] }, probe: { _ in nil },
                                pair: { tv, _, _ in paired.withLock { $0.append(tv) }; throw TVError.allowPrompt },
                                scanClock: immediateScanClock)
        var heard: [TVPairing.State] = []
        pairing.onChange = { heard.append($0) }
        let failed = TVPairing.State.failed(tv, TVError.allowPrompt.errorDescription!)
        _ = await pairing.handle("tv.scan", [:], defaults: defaults)
        #expect(await until(pairing) { $0 == failed })
        _ = await pairing.handle("tv.pair", ["host": tv.host], defaults: defaults)
        #expect(await until(pairing) { _ in heard.filter { $0 == failed }.count == 2 })
        #expect(paired.withLock { $0 } == [tv, tv])
    }

    @Test func aPairForTheTVAlreadyPairingHearsWhereItIs() async {
        let defaults = UserDefaults(suiteName: "tv-again-\(UUID().uuidString)")!
        defaults.set(true, forKey: "tv.enabled")
        let tv = living
        let pairing = TVPairing(find: { _ in [] }, probe: { _ in .refused }, pair: { _, _, _ in }, every: .milliseconds(10))
        pairing.pick(tv)
        #expect(await until(pairing) { $0 == .needsDebugging(tv) })
        var heard: [TVPairing.State] = []
        pairing.onChange = { heard.append($0) }
        _ = await pairing.handle("tv.pair", ["host": tv.host], defaults: defaults)
        #expect(heard == [.needsDebugging(tv)])
        pairing.cancel()
    }

    @Test func turningTVOffStopsSetupAndClosesTheConnection() async {
        let defaults = UserDefaults(suiteName: "tv-off-\(UUID().uuidString)")!
        let pairing = TVPairing(find: { _ in [] }, probe: { _ in .refused }, pair: { _, _, _ in },
                                isRoku: { _ in false }, isGoogleTV: { _ in false }, isLG: { _ in false },
                                isSamsung: { _ in false }, every: .milliseconds(10))
        let tv = TVFound(name: "192.168.1.246", host: "192.168.1.246")
        #expect(await pairing.handle("tv.settings", ["on": true], defaults: defaults, disconnect: {}))
        _ = await pairing.handle("tv.pair", ["host": tv.host], defaults: defaults)
        #expect(await until(pairing) { $0 == .needsDebugging(tv) })
        let closed = OSAllocatedUnfairLock(initialState: false)
        #expect(await pairing.handle("tv.settings", ["on": false], defaults: defaults, disconnect: { closed.withLock { $0 = true } }))
        #expect(pairing.state == .idle && closed.withLock { $0 })
        _ = await pairing.handle("tv.scan", [:], defaults: defaults)
        _ = await pairing.handle("tv.pair", ["host": tv.host], defaults: defaults)
        try? await Task.sleep(for: .milliseconds(50))
        #expect(pairing.state == .idle)
    }

    @Test func homeForwardsForgetOnlyForTheAdvertisedPairing() {
        let home = HomeLink.staged(brain: BrainLink(tools: NodeTools(consent: LocalConsent())))
        var forwarded: [String] = []
        home.tvRequest = { type, message in
            #expect(type == "tv.forget")
            forwarded.append(message["id"] as? String ?? "")
        }
        home.tv = { ["on": true] }
        home.window.onMessage?(["type": "tv.forget", "id": "hidden", "revision": "current"])
        home.tv = { ["on": false, "revision": "current"] }
        home.window.onMessage?(["type": "tv.forget", "id": "missing"])
        home.window.onMessage?(["type": "tv.forget", "id": "stale", "revision": "previous"])
        home.window.onMessage?(["type": "tv.forget", "id": "confirmed", "revision": "current"])
        #expect(forwarded == ["confirmed"])
    }

    @Test func homeRejectsMissingAndReplacedTVBeforeAnyCleanup() async throws {
        let name = "tv-stale-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: name)!
        defer { defaults.removePersistentDomain(forName: name) }
        defaults.set(living.host, forKey: "tv.host")
        let pairing = TVPairing(find: { _ in [] }, probe: { _ in nil }, pair: { _, _, _ in })
        #expect(TVPairing.homeSettings(defaults)["revision"] == nil)
        let original = try #require(TVPairing.homeSettings(defaults, allowForget: true)["revision"] as? String)
        let link = TVLink(defaults: UserDefaults(suiteName: name)!, keys: MemoryTVKeys(), dial: { _ in FakeADBDevice(accepts: true) },
                          discover: { _ in nil }, wakeOnLAN: { _, _ in }, macAddress: { _ in nil })
        try await link.pair(living, promptWait: .seconds(1)) {}
        let replacement = try #require(TVPairing.homeSettings(defaults, allowForget: true)["revision"] as? String)
        #expect(replacement != original)
        for request in [["id": "missing"], ["id": "old", "revision": original]] {
            var response: [String: Any] = [:]
            let changed = await pairing.handle("tv.forget", request, defaults: defaults, reply: { response = $0 },
                                               forget: { Issue.record("Unexpected credential cleanup") },
                                               disconnect: { Issue.record("Unexpected disconnect") })
            #expect(!changed)
            #expect(response["type"] as? String == "error" && response["id"] as? String == request["id"])
            #expect(defaults.string(forKey: "tv.host") == living.host)
        }
    }

    @Test func homeTurnsTVOnAndHearsEachStep() async throws {
        let defaults = UserDefaults(suiteName: "tv-pairing-\(UUID().uuidString)")!
        let pairing = TVPairing(find: { _ in [] }, probe: { _ in nil }, pair: { _, _, _ in })
        #expect(await pairing.handle("tv.settings", ["on": true], defaults: defaults))
        #expect(defaults.bool(forKey: "tv.enabled"))
        #expect(TVPairing.homeSettings(defaults)["on"] as? Bool == true && TVPairing.homeSettings(defaults)["tv"] == nil)
        defaults.set("192.168.1.246", forKey: "tv.host")
        defaults.set("Living Room TV", forKey: "tv.name")
        #expect((TVPairing.homeSettings(defaults)["tv"] as? [String: String]) == ["name": "Living Room TV", "host": "192.168.1.246"])
        let forgot = OSAllocatedUnfairLock(initialState: false)
        let revision = try #require(TVPairing.homeSettings(defaults, allowForget: true)["revision"] as? String)
        #expect(await pairing.handle("tv.forget", ["id": "forget", "revision": revision], defaults: defaults,
                                     forget: { forgot.withLock { $0 = true } }, disconnect: {}))
        #expect(forgot.withLock { $0 })

        #expect(TVPairing.homeMessage(.idle) == nil)
        #expect(TVPairing.homeMessage(.searching([living]))?["done"] as? Bool == false)
        #expect(TVPairing.homeMessage(.notFound)?["done"] as? Bool == true)
        #expect(TVPairing.homeMessage(.needsDebugging(living))?["state"] as? String == "needs_debugging")
        #expect(TVPairing.homeMessage(.waitingForAllow(living))?["state"] as? String == "waiting_for_allow")
        let failed = TVPairing.homeMessage(.failed(living, "Nothing answers."))
        #expect(failed?["state"] as? String == "failed" && failed?["message"] as? String == "Nothing answers." && failed?["host"] as? String == "192.168.1.246")
    }

    @Test func pairingTellsWhenTheTVShowsItsPromptAndRemembersItsName() async throws {
        let name = "tv-pair-\(UUID().uuidString)"
        let store = UserDefaults(suiteName: name)!
        let link = TVLink(defaults: UserDefaults(suiteName: name)!, keys: MemoryTVKeys(), dial: { _ in FakeADBDevice(accepts: true) },
                          discover: { _ in nil }, wakeOnLAN: { _, _ in }, macAddress: { _ in "d8:e7:43:4a:81:31" })
        let prompted = OSAllocatedUnfairLock(initialState: 0)
        try await link.pair(living, promptWait: .seconds(1)) { prompted.withLock { $0 += 1 } }
        #expect(prompted.withLock { $0 } == 1)
        #expect(store.string(forKey: "tv.host") == "192.168.1.246" && store.string(forKey: "tv.name") == "Living Room TV")
        #expect(store.string(forKey: "tv.service") == "amzn.dmgr:AD5C" && store.string(forKey: "tv.mac") == "d8:e7:43:4a:81:31" && store.string(forKey: "tv.brand") == "fire_tv")
        let revision = try #require(TVPairing.homeSettings(store, allowForget: true)["revision"] as? String)
        let pairing = TVPairing(find: { _ in [] }, probe: { _ in nil }, pair: { _, _, _ in })
        #expect(await pairing.handle("tv.forget", ["id": "forget", "revision": revision], defaults: store,
                                     forget: {}, disconnect: { await link.disconnect() }))
        #expect(store.string(forKey: "tv.host") == nil && store.string(forKey: "tv.name") == nil && store.string(forKey: "tv.mac") == nil && store.string(forKey: "tv.brand") == nil)
    }
}
