import AppKit
import CoreGraphics
import Foundation

/// One of several agent runs the brain has going at once on this Mac: the
/// brain's request id, the label voice and Home call it by, and its colour
/// slot. Each run works through its own cua-driver session, so each has its
/// own agent cursor, coloured by slot and badged with its label.
struct AgentRun: Sendable, Equatable {
    let id: String
    let label: String
    let slot: Int
    /// The cua-driver session label, which its cursor badge shows: the run's
    /// short name and a number that gives the cursor the slot's colour, like "Desk-9".
    let session: String

    /// `taken`: sessions earlier runs used. An ended session rejects later calls, so a run that carries on
    /// another's label and slot (a redirect, or the yes to its question) needs a session of its own.
    init(id: String, label: String, slot: Int, taken: Set<String> = []) {
        self.id = id
        self.label = label
        self.slot = slot
        session = Self.session(label: label, slot: slot, taken: taken)
    }

    /// cua-driver's session palette (cursor-overlay/src/theme.rs, the same
    /// in 0.38.0 and 0.62.1) by its index: Remy's colour for slot n is
    /// `palette[order[n]]`. Slots 0–3 are the logo's blue, lime, pink and red,
    /// then amber, mint, violet and cyan.
    static let order = [8, 7, 1, 6, 3, 2, 0, 4]
    static let paletteSize = 9

    /// The palette index cua-driver picks for a session id: a number or a
    /// single letter after the last `-`, `_` or `.`, otherwise FNV-1a over
    /// the id's Unicode scalars.
    static func paletteIndex(_ id: String) -> Int {
        let suffix = id.lastIndex { "-_.".contains($0) }.map { String(id[id.index(after: $0)...]) } ?? id
        if let number = Int(suffix), number > 0 { return (number - 1) % paletteSize }
        if suffix.unicodeScalars.count == 1, let letter = suffix.unicodeScalars.first, letter.isASCII,
           CharacterSet.letters.contains(letter) {
            return (Int(Character(letter).lowercased().unicodeScalars.first!.value) - 97) % paletteSize
        }
        var hash: UInt32 = 2_166_136_261
        for scalar in id.unicodeScalars {
            hash ^= scalar.value
            hash = hash &* 16_777_619
        }
        return Int(hash % UInt32(paletteSize))
    }

    /// The run's short name, then `-n`, where n picks the slot's colour. cua-driver
    /// colours a cursor by its session id after prefixing it with a random
    /// per-launch runtime id, so only that numeric suffix survives: n, n + 9 and
    /// so on give the same colour, and a run gets the first one no earlier run used.
    static func session(label: String, slot: Int, taken: Set<String> = []) -> String {
        let words = String(label.map { "-_.".contains($0) ? " " : $0 }).split(whereSeparator: \.isWhitespace)
        var name = ""
        for word in words {
            let longer = name.isEmpty ? String(word) : name + " " + word
            guard longer.count <= 20 else { break }
            name = longer
        }
        if name.isEmpty { name = words.first.map { String($0.prefix(20)) } ?? "Agent" }
        let first = order[((slot % order.count) + order.count) % order.count] + 1
        var number = first
        while taken.contains("\(name)-\(number)") { number += paletteSize }
        return "\(name)-\(number)"
    }
}

/// Which run is working in which app, so two runs never act in the same app at once. One app's windows
/// share its key window, and cua-driver moves key between them to type into a document
/// (platform-macos document_edit.rs), so two runs in two windows of one app race. A run claims an app when
/// it first looks at or acts on it, and lets go of every app it holds when it ends.
@MainActor
enum AppLocks {
    private static var owners: [pid_t: String] = [:]
    /// Devices outside the Mac that one run drives at a time, such as the TV.
    private static var devices: [String: String] = [:]

    /// Claims the app with `pid` for `run`; false when another run holds it.
    static func claim(_ pid: pid_t, for run: String) -> Bool {
        if let owner = owners[pid], owner != run { return false }
        owners[pid] = run
        return true
    }

    /// Claims a device such as the TV for `run`; false when another run holds it.
    static func claim(device: String, for run: String) -> Bool {
        if let owner = devices[device], owner != run { return false }
        devices[device] = run
        return true
    }

    static func release(_ run: String) {
        owners = owners.filter { $0.value != run }
        devices = devices.filter { $0.value != run }
    }

    static func owner(of pid: pid_t) -> String? { owners[pid] }
    static func owner(ofDevice device: String) -> String? { devices[device] }

    /// The app that owns window `id`, from the window server.
    static func app(ofWindow id: Int) -> pid_t? {
        guard let id = CGWindowID(exactly: id) else { return nil }
        let windows = CGWindowListCopyWindowInfo([.optionIncludingWindow], id) as? [[CFString: Any]] ?? []
        return windows.first?[kCGWindowOwnerPID] as? pid_t
    }
}

/// Steps that may paste, press ⌘V or read the clipboard take turns across every run and the Mac's own tools, so one
/// agent never pastes another's text or reads its clipboard. A step waits for its turn, first come first served,
/// instead of failing because another agent is mid-step. It gives up when its run ends, or after `patience`, which keeps
/// the wait and the step inside the brain's 30 s call timeout, so a step the brain stopped waiting for never starts late.
@MainActor
final class InputTurns {
    static let shared = InputTurns()
    static let patience: Duration = .seconds(15)

    private var busy = false
    private var queue: [(id: Int, turn: CheckedContinuation<Bool, Never>)] = []
    private var issued = 0

    /// True once it is this step's turn, which `end()` hands on; false if `live` turns false or `patience` runs out first.
    func take(patience: Duration = InputTurns.patience, live: @escaping @MainActor () -> Bool) async -> Bool {
        guard live() else { return false }
        if !busy, queue.isEmpty {
            busy = true
            return true
        }
        issued += 1
        let id = issued
        let deadline = ContinuousClock.now + patience
        Task { [weak self] in
            while ContinuousClock.now < deadline, live() {
                try? await Task.sleep(for: .milliseconds(50))
                guard let self, self.queue.contains(where: { $0.id == id }) else { return }
            }
            self?.leave(id)
        }
        return await withTaskCancellationHandler {
            await withCheckedContinuation { queue.append((id, $0)) }
        } onCancel: {
            Task { @MainActor [weak self] in self?.leave(id) }
        }
    }

    /// The step whose turn it was is done: the next waiting step goes.
    func end() {
        if queue.isEmpty { busy = false } else { queue.removeFirst().turn.resume(returning: true) }
    }

    var waiting: Int { queue.count }

    private func leave(_ id: Int) {
        guard let index = queue.firstIndex(where: { $0.id == id }) else { return }
        queue.remove(at: index).turn.resume(returning: false)
    }
}

/// A call arrived for an agent run that has already ended.
struct RunEnded: LocalizedError {
    var errorDescription: String? { "That agent run has ended." }
}

/// A run named a window by its title alone, which cua-driver matches in any app's windows.
struct WindowWithoutApp: LocalizedError {
    var errorDescription: String? { "A `window` title matches any app's window: name its `app` too, or give pid and window_id." }
}

/// A run tried to work in an app another run holds: `run` is the run that holds it.
struct AppTaken: LocalizedError {
    let pid: pid_t
    let run: String
    /// A device outside the Mac, such as the TV, when that's what the other run holds.
    var device: String?
    var app: String { device ?? NSRunningApplication(processIdentifier: pid)?.localizedName ?? "that app" }
    var errorDescription: String? {
        device != nil
            ? "Another Remy agent is using the \(app), so I left it alone. Try again when it's done."
            : "Another Remy agent is working in \(app), so I left it alone. Try again when it's done, or work in another app."
    }
}
