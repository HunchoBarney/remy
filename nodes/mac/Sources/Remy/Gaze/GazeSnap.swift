import CoreGraphics
import Foundation

/// Something he can press, as a window read or the text on screen shows it.
struct GazeTarget: Equatable {
    /// cua-driver's element token; nil for a line of text Vision read off the window.
    var token: String?
    /// Lowercased with the AX prefix dropped: "button", "link", "text".
    var role: String
    var label: String
    /// Global top-left screen points.
    var frame: CGRect

    func json(_ n: Int? = nil) -> [String: Any] {
        var out: [String: Any] = ["role": role, "label": String(label.prefix(120))]
        if let token { out["element_token"] = token }
        if let n { out["n"] = n }
        return out
    }
}

/// What Eyes does with his answer to the numbered badges: says which one
/// "next" stepped to, or sends the request on with the target he picked.
enum GazeReply {
    case next(String)
    case pick([String: Any])
}

/// Where the gaze lands among the targets: one clear winner, a few close
/// ones to number, or nothing near enough.
enum GazeSnap: Equatable {
    case one(GazeTarget, confidence: Double)
    case several([GazeTarget])
    case none
}

enum GazeSnapper {
    /// Roles a person presses, picks or types into.
    static let pressable: Set<String> = [
        "button", "link", "checkbox", "radiobutton", "popupbutton", "menubutton", "menuitem", "menubaritem", "tab",
        "textfield", "textarea", "searchfield", "combobox", "slider", "disclosuretriangle", "incrementor", "cell",
        "segmentedcontrol", "colorwell", "dockitem", "text",
    ]
    /// At most this many numbered badges.
    static let badges = 4
    /// The share of the gaze that has to land on targets at all.
    static let floor = 0.12
    /// A rival under this fraction of the leader's share doesn't make it unclear.
    static let rival = 0.4

    static func role(_ raw: String) -> String {
        var role = raw.lowercased().filter { $0.isLetter }
        if role.hasPrefix("ax") { role.removeFirst(2) }
        return role
    }

    /// The pressable elements of a cua-driver window read.
    static func targets(in state: JSONValue) -> [GazeTarget] {
        let window = state["window_bounds"].flatMap { b -> CGRect? in
            guard let x = b["x"]?.double, let y = b["y"]?.double, let w = b["width"]?.double, let h = b["height"]?.double else { return nil }
            return CGRect(x: x, y: y, width: w, height: h)
        }
        return (state["elements"]?.array ?? []).compactMap { element in
            guard let token = element["element_token"]?.string, let f = element["frame"],
                  let x = f["x"]?.double, let y = f["y"]?.double, let w = f["w"]?.double, let h = f["h"]?.double, w >= 4, h >= 4 else { return nil }
            let role = role(element["role"]?.string ?? "")
            guard pressable.contains(role), role != "text" else { return nil }
            let frame = CGRect(x: x, y: y, width: w, height: h)
            if let window, frame.width * frame.height > 0.4 * window.width * window.height { return nil }
            let label = [element["title"], element["label"], element["description"], element["name"], element["value"]]
                .compactMap { $0?.string?.trimmingCharacters(in: .whitespacesAndNewlines) }.first { !$0.isEmpty } ?? ""
            return GazeTarget(token: token, role: role, label: label, frame: frame)
        }
    }

    /// Words that point or ask but name nothing.
    private static let filler: Set<String> = [
        "click", "press", "tap", "hit", "open", "select", "choose", "pick", "use", "on", "the", "a", "an", "this", "that", "these",
        "those", "here", "there", "it", "one", "button", "link", "icon", "thing", "please", "remy", "hey", "can", "you", "for", "me", "now",
    ]

    static func words(_ text: String) -> Set<String> {
        Set(text.lowercased().split { !$0.isLetter && !$0.isNumber }.map(String.init).filter { $0.count > 1 })
    }

    /// Snaps the last moment of gaze to the targets. Each gaze point spreads
    /// over its error ellipse; a sample counts for the smallest target under
    /// it, so a target's share grows with its size and closeness. Words he
    /// said that name a nearby target ("click send") decide among them.
    /// named is true when his words picked the target.
    static func snap(_ targets: [GazeTarget], points: [CGPoint], sigma: CGSize, said: String = "") -> (snap: GazeSnap, named: Bool) {
        guard !targets.isEmpty, !points.isEmpty, sigma.width > 0, sigma.height > 0 else { return (.none, false) }
        let steps = [-1.75, -1.25, -0.75, -0.25, 0.25, 0.75, 1.25, 1.75]
        let weights = steps.map { exp(-$0 * $0 / 2) }
        let total = weights.reduce(0, +) * weights.reduce(0, +) * Double(points.count)
        var share = [Double](repeating: 0, count: targets.count)
        let order = targets.indices.sorted { targets[$0].frame.width * targets[$0].frame.height < targets[$1].frame.width * targets[$1].frame.height }
        for point in points {
            for (i, dx) in steps.enumerated() {
                for (j, dy) in steps.enumerated() {
                    let p = CGPoint(x: point.x + dx * sigma.width, y: point.y + dy * sigma.height)
                    if let hit = order.first(where: { targets[$0].frame.insetBy(dx: -2, dy: -2).contains(p) }) { share[hit] += weights[i] * weights[j] / total }
                }
            }
        }
        let spoken = words(said).subtracting(filler)
        if !spoken.isEmpty {
            let named = targets.indices.filter { share[$0] > 0.005 && !words(targets[$0].label).isDisjoint(with: spoken) }
            if named.count == 1 { return (.one(targets[named[0]], confidence: 0.9), true) }
            if named.count > 1 { return (decide(named.map { (targets[$0], share[$0]) }), true) }
        }
        return (decide(targets.indices.map { (targets[$0], share[$0]) }), false)
    }

    private static func decide(_ scored: [(GazeTarget, Double)]) -> GazeSnap {
        let ranked = scored.filter { $0.1 > 0 }.sorted { $0.1 > $1.1 }
        guard let top = ranked.first, top.1 >= floor || ranked.count == 1 && top.1 > 0.02 else { return .none }
        let second = ranked.dropFirst().first?.1 ?? 0
        if second < rival * top.1 { return .one(top.0, confidence: (top.1 / (top.1 + second) * 100).rounded() / 100) }
        let close = ranked.prefix(badges).filter { $0.1 >= rival * top.1 }.map(\.0)
        return .several(readingOrder(close))
    }

    /// Top to bottom by row, then left to right, so the numbers read like the screen.
    static func readingOrder(_ targets: [GazeTarget]) -> [GazeTarget] {
        targets.sorted { a, b in
            abs(a.frame.midY - b.frame.midY) > min(a.frame.height, b.frame.height) / 2 ? a.frame.midY < b.frame.midY : a.frame.midX < b.frame.midX
        }
    }

    /// "this", "that", "here": he's pointing.
    static func points(_ text: String) -> Bool {
        text.range(of: #"\b(this|that|these|those|here|there)\b"#, options: [.regularExpression, .caseInsensitive]) != nil
    }

    /// "this one", "that": pointing and nothing else, so after "next" it picks
    /// the badge the ring is on, and a full request like "close that window" doesn't.
    static func pointsAlone(_ text: String) -> Bool {
        points(text) && words(text).subtracting(answerFiller).subtracting(["here", "there", "yes", "yeah"]).isEmpty
    }

    /// His answer to the numbered badges: a number, or "next" to step on.
    enum Answer: Equatable { case number(Int), next }

    /// Words an answer to the badges may carry besides its number, so an
    /// ordinary request that happens to hold one ("set a timer for 3 minutes",
    /// "what's next on my calendar") isn't taken as a pick.
    private static let answerFiller: Set<String> = [
        "the", "one", "number", "click", "press", "tap", "pick", "choose", "select", "go", "with", "please", "um", "uh", "ok", "okay",
        "it", "is", "s", "this", "that",
    ]

    static func answer(_ text: String) -> Answer? {
        let all = text.lowercased().split { !$0.isLetter && !$0.isNumber }.map(String.init)
        guard all.count <= 6 else { return nil }
        var said = Set(all)
        if said.contains("next") { return said.subtracting(answerFiller).subtracting(["next"]).isEmpty ? .next : nil }
        let numbers: [(Int, Set<String>)] = [(1, ["1", "one", "first"]), (2, ["2", "two", "second"]), (3, ["3", "three", "third"]), (4, ["4", "four", "fourth"])]
        if !said.isDisjoint(with: ["this", "that", "other", "2", "two", "second", "3", "three", "third", "4", "four", "fourth"]) { said.remove("one") }
        let hits = numbers.filter { !$0.1.isDisjoint(with: said) }
        if hits.count == 1 { return said.subtracting(numbers.flatMap(\.1)).subtracting(answerFiller).isEmpty ? .number(hits[0].0) : nil }
        let alone = said.subtracting(["number", "the", "um", "uh", "click", "press"])
        if alone == ["to"] || alone == ["too"] { return .number(2) }
        if alone == ["for"] { return .number(4) }
        return nil
    }
}
