import Foundation
import Observation

typealias TVFound = TVPairing.TVFound

/// Setting up the TV with nothing to press but the TV's own prompt: it finds the Fire TVs on the Wi-Fi and takes the
/// only one, waits while ADB debugging is off, waits for the TV's Allow prompt, and remembers the TV. Home's Labs card
/// and the first run's Your devices step both show it.
@MainActor @Observable
final class TVPairing {
    /// A TV found on the Wi-Fi: the name it shows, its address, its kind and its Bonjour name.
    struct TVFound: Identifiable, Hashable, Sendable {
        /// The kinds of TV Remy can set up. Fire TV works today; the rest follow (KAR-287).
        enum Brand: String, Sendable {
            case fireTV = "fire_tv", roku, googleTV = "google_tv", samsung, lg, appleTV = "apple_tv"
        }

        let name: String
        let host: String
        var brand: Brand = .fireTV
        var service: String? = nil
        var id: String { host }
    }

    enum State: Equatable {
        case idle
        case searching([TVFound])
        case found([TVFound])
        case connecting(TVFound)
        case needsDebugging(TVFound)
        /// The TV shows a code or PIN to type in, `length` characters long.
        case needsCode(TVFound, length: Int)
        case waitingForAllow(TVFound)
        case connected(TVFound)
        case notFound
        case failed(TVFound?, String)
    }

    private(set) var state: State = .idle {
        didSet { if state != oldValue { onChange?(state) } }
    }
    @ObservationIgnored var onChange: ((State) -> Void)?

    typealias Find = @Sendable (_ found: @escaping @Sendable (TVFound) -> Void) async -> [TVFound]
    /// Nil when the TV's adb port answers, else why not.
    typealias Probe = @Sendable (_ host: String) async -> ADBError?
    /// Pairs with the TV: `prompted` when it shows its Allow prompt, `code` to ask for the code it shows (nil if he left).
    typealias Pair = @Sendable (_ tv: TVFound, _ prompted: @escaping @Sendable () -> Void,
                                _ code: @escaping @Sendable (_ length: Int) async -> String?) async throws -> Void
    /// Checks a Roku lets Remy control it and remembers it: TVError.rokuLimited while Control by mobile apps is Limited.
    typealias PairRoku = @Sendable (_ tv: TVFound) async throws -> Void
    /// Whether a Roku answers at an address he typed, so it's set up as a Roku rather than a Fire TV.
    typealias IsRoku = @Sendable (_ host: String) async -> Bool
    typealias PairGoogle = @Sendable (_ tv: TVFound, _ code: @escaping @Sendable () async -> String?) async throws -> Void
    typealias PairPrompt = @Sendable (_ tv: TVFound, _ prompted: @escaping @Sendable () -> Void) async throws -> Void

    struct ScanClock: Sendable {
        var now: @Sendable () -> ContinuousClock.Instant = { .now }
        var sleepUntil: @Sendable (ContinuousClock.Instant) async throws -> Void = {
            try await ContinuousClock().sleep(until: $0)
        }
    }

    @ObservationIgnored private let find: Find
    @ObservationIgnored private let probe: Probe
    @ObservationIgnored private let pair: Pair
    @ObservationIgnored private let pairRoku: PairRoku
    @ObservationIgnored private let pairGoogle: PairGoogle
    @ObservationIgnored private let pairLG: PairPrompt
    @ObservationIgnored private let pairSamsung: PairPrompt
    @ObservationIgnored private let isRoku: IsRoku
    @ObservationIgnored private let isGoogleTV: @Sendable (String) async -> Bool
    @ObservationIgnored private let isLG: @Sendable (String) async -> Bool
    @ObservationIgnored private let isSamsung: @Sendable (String) async -> Bool
    @ObservationIgnored private let every: Duration
    @ObservationIgnored private let scanTimeout: Duration
    @ObservationIgnored private var task: Task<Void, Never>?
    @ObservationIgnored private let scanClock: ScanClock
    @ObservationIgnored private var scanDeadline: ContinuousClock.Instant?
    @ObservationIgnored private var scanTimer: Task<Void, Never>?
    @ObservationIgnored private var homeRequest: String?
    @ObservationIgnored private var waitingCode: CheckedContinuation<String?, Never>?
    /// Bumped whenever a scan or pairing starts or stops, so a callback from one he left changes nothing.
    @ObservationIgnored private var attempt = 0

    init(find: @escaping Find = { await TVDiscovery.all(found: $0) },
         probe: @escaping Probe = { await TVPairing.adbPort($0) },
         pair: @escaping Pair = { tv, prompted, _ in try await TVLink.shared.pair(tv, promptWait: .seconds(120), prompted: prompted) },
         pairRoku: @escaping PairRoku = { _ = try await Roku.pair($0) },
         pairGoogle: @escaping PairGoogle = { tv, code in try await GoogleTV.pair(tv, code: code) },
         pairLG: @escaping PairPrompt = { tv, prompted in try await LGWebOS.pair(tv, prompted: prompted) },
         pairSamsung: @escaping PairPrompt = { tv, prompted in try await SamsungTV.pair(tv, prompted: prompted) },
         isRoku: @escaping IsRoku = { await Roku.answers($0) },
         isGoogleTV: @escaping @Sendable (String) async -> Bool = { await GoogleTV.answers($0) },
         isLG: @escaping @Sendable (String) async -> Bool = { await LGWebOS.answers($0) },
         isSamsung: @escaping @Sendable (String) async -> Bool = { await SamsungTV.identify($0) != nil },
         every: Duration = .seconds(2),
         scanTimeout: Duration = .seconds(12), scanClock: ScanClock = ScanClock()) {
        (self.find, self.probe, self.pair, self.pairRoku, self.isRoku, self.every) = (find, probe, pair, pairRoku, isRoku, every)
        self.pairGoogle = pairGoogle
        self.isGoogleTV = isGoogleTV
        self.pairLG = pairLG
        self.isLG = isLG
        self.pairSamsung = pairSamsung
        self.isSamsung = isSamsung
        self.scanTimeout = scanTimeout
        self.scanClock = scanClock
    }

    /// Looks for TVs, and pairs with the only one.
    func start(homeRequest: String? = nil) {
        cancel()
        self.homeRequest = homeRequest
        let mine = attempt
        let deadline = scanClock.now() + scanTimeout
        scanDeadline = deadline
        state = .searching([])
        guard attempt == mine else { return }
        let onFound: @Sendable (TVFound) -> Void = { [weak self] tv in
            Task { @MainActor [weak self] in
                guard let self, self.acceptsScan(mine), case .searching(let list) = self.state else { return }
                if let previous = list.first(where: { $0.host == tv.host }), previous.brand == .googleTV { return }
                self.state = .searching(list.filter { $0.host != tv.host } + [tv])
            }
        }
        scanTimer = Task { [weak self, scanClock] in
            guard (try? await scanClock.sleepUntil(deadline)) != nil else { return }
            _ = self?.acceptsScan(mine)
        }
        task = Task { [weak self, find] in
            let all = await find(onFound)
            guard let self, !Task.isCancelled, self.acceptsScan(mine) else { return }
            if all.count == 1 {
                self.run(all[0], completingScan: true)
                return
            }
            self.stop()
            self.state = all.isEmpty ? .notFound : .found(all)
        }
    }

    private func acceptsScan(_ mine: Int) -> Bool {
        guard self.attempt == mine, let deadline = scanDeadline else { return false }
        guard scanClock.now() >= deadline else { return true }
        let found = listed
        stop()
        state = found.isEmpty ? .notFound : .found(found)
        return false
    }

    func pick(_ tv: TVFound) {
        run(tv)
    }

    /// A TV he typed the address of, for one that didn't show up.
    func pick(address: String) {
        guard let host = TV.cleanHost(address) else {
            stop()
            state = .failed(nil, "That isn't an address on this Wi-Fi.")
            return
        }
        stop()
        let mine = attempt
        task = Task { [weak self, isRoku, isGoogleTV, isLG, isSamsung] in
            async let roku = isRoku(host)
            async let google = isGoogleTV(host)
            async let lg = isLG(host)
            async let samsung = isSamsung(host)
            let brand: TVFound.Brand
            if await google { brand = .googleTV }
            else if await roku { brand = .roku }
            else if await lg { brand = .lg }
            else if await samsung { brand = .samsung }
            else { brand = .fireTV }
            guard let self, self.attempt == mine, !Task.isCancelled else { return }
            self.pick(TVFound(name: host, host: host, brand: brand))
        }
    }

    /// The code or PIN the TV shows, typed in.
    func enter(code: String) {
        guard case .needsCode = state else { return }
        waitingCode?.resume(returning: code.trimmingCharacters(in: .whitespaces))
        waitingCode = nil
    }

    func cancel() {
        homeRequest = nil
        stop()
        if case .connected = state { return }
        state = .idle
    }

    /// Ends the scan or pairing under way, and any wait for a code. A failure is cleared, so failing the same way again
    /// is heard again.
    private func stop() {
        task?.cancel()
        task = nil
        scanTimer?.cancel()
        scanTimer = nil
        scanDeadline = nil
        attempt += 1
        waitingCode?.resume(returning: nil)
        waitingCode = nil
        if case .failed = state { state = .idle }
    }

    /// The TV being paired, or nil.
    var current: TVFound? {
        switch state {
        case .connecting(let tv), .needsDebugging(let tv), .waitingForAllow(let tv), .connected(let tv), .needsCode(let tv, _): tv
        case .failed(let tv, _): tv
        default: nil
        }
    }

    private func run(_ tv: TVFound, completingScan: Bool = false) {
        stop()
        let mine = attempt
        if completingScan {
            state = .found([tv])
            guard attempt == mine else { return }
            state = .connecting(tv)
            guard attempt == mine else { return }
        }
        if tv.brand == .roku { return runRoku(tv) }
        if tv.brand == .googleTV { return runGoogle(tv) }
        if tv.brand == .lg { return runPrompt(tv, using: pairLG) }
        if tv.brand == .samsung { return runPrompt(tv, using: pairSamsung) }
        task = Task { [weak self, probe, pair, every] in
            let giveUp = ContinuousClock.now + .seconds(900)
            while !Task.isCancelled {
                switch await probe(tv.host) {
                case nil: break
                case .refused?:
                    guard ContinuousClock.now < giveUp else {
                        if !Task.isCancelled { self?.state = .failed(tv, TVError.adbOff(tv.host).localizedDescription) }
                        return
                    }
                    if !Task.isCancelled { self?.state = .needsDebugging(tv) }
                    try? await Task.sleep(for: every)
                    continue
                case let error?:
                    if !Task.isCancelled { self?.state = .failed(tv, TVError(error, host: tv.host).localizedDescription) }
                    return
                }
                do {
                    try await pair(tv, {
                        Task { @MainActor [weak self] in
                            guard let self, self.attempt == mine else { return }
                            switch self.state {
                            case .connected, .failed: return
                            default: self.state = .waitingForAllow(tv)
                            }
                        }
                    }, { [weak self] length in await self?.askCode(tv, length: length, attempt: mine) })
                    if !Task.isCancelled { self?.state = .connected(tv) }
                } catch TVError.adbOff {
                    if !Task.isCancelled { self?.state = .needsDebugging(tv) }
                    try? await Task.sleep(for: every)
                    continue
                } catch let error as TVError {
                    if !Task.isCancelled { self?.state = .failed(tv, error.localizedDescription) }
                } catch {
                    if !Task.isCancelled { self?.state = .failed(tv, TVError.lost.localizedDescription) }
                }
                return
            }
        }
    }

    /// A Roku needs no prompt: it answers, or waits while Control by mobile apps is Limited.
    private func runRoku(_ tv: TVFound) {
        task = Task { [weak self, pairRoku, every] in
            let giveUp = ContinuousClock.now + .seconds(900)
            while !Task.isCancelled {
                do {
                    try await pairRoku(tv)
                    if !Task.isCancelled { self?.state = .connected(tv) }
                } catch TVError.rokuLimited where ContinuousClock.now < giveUp {
                    if !Task.isCancelled { self?.state = .needsDebugging(tv) }
                    try? await Task.sleep(for: every)
                    continue
                } catch let error as TVError {
                    if !Task.isCancelled { self?.state = .failed(tv, error.localizedDescription) }
                } catch {
                    if !Task.isCancelled { self?.state = .failed(tv, TVError.lost.localizedDescription) }
                }
                return
            }
        }
    }

    private func runGoogle(_ tv: TVFound) {
        let mine = attempt
        task = Task { [weak self, pairGoogle] in
            do {
                try await pairGoogle(tv) { [weak self] in await self?.askCode(tv, length: 6, attempt: mine) }
                if !Task.isCancelled { self?.state = .connected(tv) }
            } catch {
                if !Task.isCancelled {
                    let failure: any Error
                    if let network = error as? ADBError {
                        failure = network == .refused ? TVError.off(tv.host) : TVError(network, host: tv.host)
                    } else {
                        failure = error
                    }
                    self?.state = .failed(tv, failure.localizedDescription)
                }
            }
        }
    }

    private func runPrompt(_ tv: TVFound, using pair: @escaping PairPrompt) {
        let mine = attempt
        state = .connecting(tv)
        task = Task { [weak self, pair] in
            do {
                try await pair(tv) {
                    Task { @MainActor [weak self] in
                        guard let self, self.attempt == mine else { return }
                        if case .connected = self.state { return }
                        if case .failed = self.state { return }
                        self.state = .waitingForAllow(tv)
                    }
                }
                if !Task.isCancelled { self?.state = .connected(tv) }
            } catch {
                if !Task.isCancelled { self?.state = .failed(tv, error.localizedDescription) }
            }
        }
    }

    private func askCode(_ tv: TVFound, length: Int, attempt mine: Int) async -> String? {
        guard attempt == mine else { return nil }
        waitingCode?.resume(returning: nil)
        state = .needsCode(tv, length: length)
        let timeout = Task { [weak self] in
            guard (try? await Task.sleep(for: .seconds(120))) != nil,
                  let self, self.attempt == mine else { return }
            self.waitingCode?.resume(returning: nil)
            self.waitingCode = nil
        }
        defer { timeout.cancel() }
        return await withCheckedContinuation { waitingCode = $0 }
    }

    /// Whether the TV's adb port answers: refused while ADB debugging is off.
    nonisolated static func adbPort(_ host: String) async -> ADBError? {
        do {
            let transport = try await TCPTransport.open(host: host, timeout: .seconds(3))
            transport.close()
            return nil
        } catch let error as ADBError {
            return error
        } catch {
            return .unreachable
        }
    }
}

/// Home's side of TV setup: Labs' settings, its tv.* requests, and what it hears as pairing moves on.
extension TVPairing {
    /// Whether TV control is on, and the saved TV.
    static func homeSettings(_ defaults: UserDefaults = .standard, allowForget: Bool = false) -> [String: Any] {
        TVPairingSlot.withRevision(defaults) { revision in
            let settings = TVSettings(defaults)
            var out: [String: Any] = ["on": settings.enabled]
            if let host = settings.host {
                var tv = ["name": defaults.string(forKey: "tv.name") ?? host, "host": host]
                tv["brand"] = settings.brand
                out["tv"] = tv
                if allowForget { out["revision"] = revision }
            }
            return out
        }
    }

    /// Runs one of Home's tv.* requests. True when the saved settings changed.
    func handle(_ type: String, _ message: [String: Any], defaults: UserDefaults = .standard,
                reply: ([String: Any]) -> Void = { _ in },
                forget: () -> Void = {
                    KeychainGoogleTVPairing.forget()
                    LGWebOS.forget()
                    SamsungTV.forget()
                },
                disconnect: () async -> Void = { await TVLink.shared.disconnect() }) async -> Bool {
        switch type {
        case "tv.settings":
            let on = message["on"] as? Bool ?? false
            defaults.set(on, forKey: "tv.enabled")
            if !on {
                GoogleTV.invalidate()
                LGWebOS.invalidate()
                SamsungTV.invalidate()
                cancel()
                await disconnect()
            }
            return true
        case "tv.scan", "tv.pair":
            guard defaults.bool(forKey: "tv.enabled") else { return false }
            if type == "tv.scan" {
                start(homeRequest: message["id"] as? String)
            } else {
                homeRequest = message["id"] as? String
                let host = (message["host"] as? String ?? "").trimmingCharacters(in: .whitespaces)
                if let tv = current, tv.host == host {
                    if case .failed = state { pick(tv) } else { onChange?(state) }
                    return false
                }
                if let tv = listed.first(where: { $0.host == host }) { pick(tv) } else { pick(address: host) }
            }
        case "tv.code":
            guard let id = message["id"] as? String, !id.isEmpty else { return false }
            let host = message["host"] as? String ?? ""
            guard defaults.bool(forKey: "tv.enabled"), case .needsCode(let tv, _) = state,
                  tv.host == host, waitingCode != nil, let code = message["code"] as? String else {
                var failure = ["type": "tv.pairing", "id": id, "host": host, "state": "failed"]
                if case .failed(let failed?, let reason) = state, failed.host == host { failure["message"] = reason }
                reply(failure)
                return false
            }
            homeRequest = id
            enter(code: code)
        case "tv.cancel":
            cancel()
        case "tv.forget":
            guard let revision = message["revision"] as? String,
                  TVPairingSlot.forget(defaults, revision: revision, removeCredentials: forget) else {
                reply(["type": "error", "id": message["id"] as? String ?? "",
                       "error": "The paired TV changed. Check it before trying again."])
                return false
            }
            GoogleTV.invalidate()
            LGWebOS.invalidate()
            SamsungTV.invalidate()
            cancel()
            await disconnect()
            return true
        default:
            break
        }
        return false
    }

    private var listed: [TVFound] {
        switch state {
        case .searching(let list), .found(let list): list
        default: []
        }
    }

    func homeEvent(_ state: State) -> [String: Any]? {
        guard let homeRequest, var message = Self.homeMessage(state) else { return nil }
        message["id"] = homeRequest
        return message
    }

    /// What Home hears for a state: the TVs found so far, or how pairing is going.
    static func homeMessage(_ state: State) -> [String: Any]? {
        let shown = { (tv: TVFound) -> [String: Any] in ["name": tv.name, "host": tv.host, "brand": tv.brand.rawValue] }
        let pairing = { (tv: TVFound?, step: String) -> [String: Any] in
            ["type": "tv.pairing", "host": tv?.host ?? "", "brand": (tv?.brand ?? TVFound.Brand.fireTV).rawValue, "state": step]
        }
        switch state {
        case .idle: return nil
        case .searching(let list): return ["type": "tv.found", "tvs": list.map(shown), "done": false]
        case .found(let list): return ["type": "tv.found", "tvs": list.map(shown), "done": true]
        case .notFound: return ["type": "tv.found", "tvs": [[String: Any]](), "done": true]
        case .connecting(let tv): return pairing(tv, "connecting")
        case .needsDebugging(let tv): return pairing(tv, "needs_debugging")
        case .needsCode(let tv, let length): return pairing(tv, "needs_code").merging(["length": length]) { $1 }
        case .waitingForAllow(let tv): return pairing(tv, "waiting_for_allow")
        case .connected(let tv): return pairing(tv, "connected")
        case .failed(let tv, let message): return pairing(tv, "failed").merging(["message": message]) { $1 }
        }
    }
}

/// The one-time steps on the TV, per brand and state, with **bold** around what's on its screen.
extension TVPairing {
    /// The same text is in Resources/TVGuide/steps.json, which Home reads; a test keeps the two equal.
    static let guide: [String: [String: [String]]] = [
        "fire_tv": [
            "needs_debugging": [
                "On the TV, open **Settings › My Fire TV › About**.",
                "Select the **TV's name** 7 times.",
                "Go back, open **Developer options**, and turn **ADB debugging** **On**.",
            ],
            "waiting_for_allow": ["On the TV, tick **Always allow from this computer**, then choose **OK**."],
        ],
        "google_tv": ["needs_code": ["Enter the **code shown on the TV**."]],
        "samsung": ["waiting_for_allow": ["On the TV, choose **Allow**."]],
        "lg": ["waiting_for_allow": ["On the TV, choose **Yes** to let Remy connect."]],
        "apple_tv": ["needs_code": ["Enter the **PIN shown on the TV**."]],
        "roku": [
            "needs_debugging": [
                "On the Roku, open **Settings › System › Advanced system settings › Control by mobile apps**.",
                "Set **Network access** to **Enabled**.",
            ],
        ],
    ]

    /// The steps for `tv` in `state`: "needsDebugging", "needsCode" or "waitingForAllow" (or their snake_case).
    func steps(_ tv: TVFound, _ state: String) -> [String] {
        let key = state.replacing(#/[A-Z]/#) { "_" + $0.output.lowercased() }
        return Self.guide[tv.brand.rawValue]?[key] ?? []
    }

    #if DEBUG
    /// The harness's stills.
    func show(_ state: State) { self.state = state }
    #endif
}
