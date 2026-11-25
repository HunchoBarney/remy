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

/// Which run is working in which window, so two runs never act on the same
/// one. A run claims a window when it first looks at or acts on it, and lets
/// go of every window it holds when it ends.
@MainActor
enum WindowLocks {
    private static var owners: [Int: String] = [:]

    /// Claims `window` for `run`; false when another run holds it.
    static func claim(_ window: Int, for run: String) -> Bool {
        if let owner = owners[window], owner != run { return false }
        owners[window] = run
        return true
    }

    static func release(_ run: String) {
        owners = owners.filter { $0.value != run }
    }

    static func owner(of window: Int) -> String? { owners[window] }

    /// Whether a run other than `run` holds a window of the app with `pid`: the window tool acts on an app's
    /// window, so it stays out of an app another run is working in.
    static func anotherRunHolds(appOf pid: pid_t, besides run: String) -> Bool {
        let held = Set(owners.filter { $0.value != run }.keys)
        guard !held.isEmpty else { return false }
        let windows = CGWindowListCopyWindowInfo([.optionAll], kCGNullWindowID) as? [[CFString: Any]] ?? []
        return windows.contains { ($0[kCGWindowOwnerPID] as? pid_t) == pid && held.contains($0[kCGWindowNumber] as? Int ?? -1) }
    }
}

/// A call arrived for an agent run that has already ended.
struct RunEnded: LocalizedError {
    var errorDescription: String? { "That agent run has ended." }
}

/// A run tried to work in a window another run holds.
struct WindowTaken: LocalizedError {
    var errorDescription: String? {
        "Another Remy agent is working in that window, so I left it alone. Work in another window, or open a new one."
    }
}
