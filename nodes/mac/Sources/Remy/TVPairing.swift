import Foundation
import Observation

/// Stand-in for JARA-128's TVPairing (KAR-282), with its exact names and
/// states. Their branch replaces this file; until then it searches for a
/// moment and reports no TV, so the devices step never waits on it.
@MainActor
@Observable
final class TVPairing {
    struct TVFound: Identifiable, Hashable {
        enum Brand: String, Hashable { case fireTV, roku, googleTV, samsung, lg, appleTV }

        let name: String
        let host: String
        var brand = Brand.fireTV
        var id: String { host }
    }

    enum State: Equatable {
        case idle, searching([TVFound]), found([TVFound]), needsDebugging(TVFound), needsCode(TVFound, length: Int), waitingForAllow(TVFound), connected(TVFound), notFound
        case failed(TVFound?, String)
    }

    private(set) var state = State.idle
    @ObservationIgnored private var searching: Task<Void, Never>?

    /// Each brand's one-time step, numbered text with the menu path in bold.
    /// JARA-128's version reads TVGuide/steps.json, keyed by brand and state.
    func steps(_ tv: TVFound, _ state: String) -> [String] {
        switch (tv.brand, state) {
        case (.fireTV, "needsDebugging"): [
            "On the TV, open **Settings › My Fire TV › About**.",
            "Select the TV's name **7 times**.",
            "Go back, open **Developer options**, and turn **ADB debugging** On.",
        ]
        case (.fireTV, "waitingForAllow"): ["On the TV, tick **Always allow from this computer**, then choose **OK**."]
        case (.samsung, "waitingForAllow"), (.lg, "waitingForAllow"): ["On the TV, choose **Allow** when it asks about Remy."]
        case (.googleTV, "needsCode"): ["Type the **code shown on the TV**."]
        case (.appleTV, "needsCode"): ["Type the **PIN shown on the TV**."]
        default: []
        }
    }

    func start() {
        state = .searching([])
        searching?.cancel()
        searching = Task { [weak self] in
            try? await Task.sleep(for: .seconds(6))
            guard !Task.isCancelled, let self, case .searching = self.state else { return }
            self.state = .notFound
        }
    }

    func pick(_ tv: TVFound) {}

    func pick(address: String) {}

    func enter(code: String) {}

    func cancel() {
        searching?.cancel()
        if case .searching = state { state = .idle }
    }

    #if DEBUG
    /// The harness's stills.
    func show(_ state: State) { self.state = state }
    #endif
}
