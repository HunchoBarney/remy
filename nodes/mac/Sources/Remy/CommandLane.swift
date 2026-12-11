import Foundation

/// The short spoken commands Remy runs on the Mac at once, without the
/// brain: scrolling, Back, going to sleep, media, volume, desktops, opening
/// or switching to an app, minimizing, hiding or closing one, and timers, as
/// Voice Control and Talon do. Only a whole utterance that is exactly one of
/// these counts, so "scroll down to the prices" still goes to the brain, and
/// an app counts only when `app` names exactly one on this Mac.
enum LaneCommand: Equatable {
    case scroll(direction: String, amount: String)
    case keepScrolling(direction: String)
    case faster, slower, stopScrolling
    case back
    case sleep
    case media(String)
    case system(String)
    case desktop(String)
    case open(String)
    /// One of Remy's own views (home, settings, chat, activity), shown natively and verified visible (KAR-424).
    case remyView(String)
    case window(action: String, app: String)
    case restoreMinimized
    case timer(seconds: Int)

    var touchAction: String {
        switch self {
        case .scroll: "scroll"
        case .keepScrolling: "keep_scrolling"
        case .faster, .slower: "scroll_rate"
        case .stopScrolling: "stop_scrolling"
        case .back: "back"
        case .sleep: "sleep"
        case .media: "media"
        case .system: "system"
        case .desktop: "desktop"
        case .open: "open_app"
        case .remyView: "remy_view"
        case .window: "window"
        case .restoreMinimized: "restore_window"
        case .timer: "timer"
        }
    }

    /// The words these commands open with, for the Mac's transcriber.
    static let openers = openVerbs + windowVerbs.map(\.0) + ["show", "scroll", "set a timer", "pause", "play", "skip", "volume", "mute", "desktop"]

    /// Every whole phrase that is one command, and those that are one only while a scroll runs.
    private static let phrases: [String: LaneCommand] = table([
        (["scroll down", "scroll down more", "down", "scroll more", "more", "next page", "page down"], .scroll(direction: "down", amount: "screen")),
        (["scroll up", "up", "page up", "previous page"], .scroll(direction: "up", amount: "screen")),
        (["scroll down a bit", "scroll down a little", "scroll down a bit more", "scroll down a little more", "a bit more", "a little more"],
         .scroll(direction: "down", amount: "bit")),
        (["scroll up a bit", "scroll up a little", "scroll up a bit more", "scroll up a little more", "a little up", "a bit up"],
         .scroll(direction: "up", amount: "bit")),
        (["scroll to the top", "scroll to top", "go to the top", "go to top", "top of the page", "back to the top", "go back to the top", "scroll back to the top"],
         .scroll(direction: "up", amount: "top")),
        (["scroll to the bottom", "scroll to bottom", "go to the bottom", "go to bottom", "bottom of the page"], .scroll(direction: "down", amount: "bottom")),
        (["keep scrolling", "keep scrolling down", "start scrolling", "start scrolling down", "keep going"], .keepScrolling(direction: "down")),
        (["keep scrolling up", "start scrolling up"], .keepScrolling(direction: "up")),
        (["stop scrolling", "that's enough", "thats enough"], .stopScrolling),
        (["go back", "back", "previous page please"], .back),
        (["go to sleep", "stop listening", "goodnight", "good night", "that's all", "thats all"], .sleep),
        (["pause", "pause the music", "pause music", "pause it"], .media("pause")),
        (["play", "resume", "play the music", "play music", "resume the music", "resume music"], .media("play")),
        (["next song", "next track", "skip", "skip this song", "skip song", "skip it"], .media("next")),
        (["previous song", "previous track", "last song", "go back a song"], .media("previous")),
        (["volume up", "louder", "turn it up", "turn the volume up", "turn up the volume"], .system("volume_up")),
        (["volume down", "quieter", "softer", "turn it down", "turn the volume down", "turn down the volume"], .system("volume_down")),
        (["mute", "mute it", "mute the sound"], .system("mute")),
        (["unmute", "unmute it", "unmute the sound"], .system("unmute")),
        (["next desktop", "next space", "desktop right"], .desktop("next")),
        (["previous desktop", "previous space", "last desktop", "desktop left"], .desktop("previous")),
    ])
    private static let whileScrolling: [String: LaneCommand] = table([
        (["faster", "scroll faster", "speed up", "go faster"], .faster),
        (["slower", "scroll slower", "slow down", "go slower"], .slower),
        (["stop", "stop it", "hold on", "wait"], .stopScrolling),
    ])

    private static func table(_ rows: [([String], LaneCommand)]) -> [String: LaneCommand] {
        Dictionary(rows.flatMap { said, command in said.map { ($0, command) } }) { first, _ in first }
    }

    private static let openVerbs = ["open up", "open", "launch", "reopen", "bring up", "pull up", "switch to", "go back to", "go to"]
    private static let remySections: Set<String> = ["home", "settings", "chat", "activity"]
    private static let restores = ["pull it back up", "bring it back up", "restore it", "unminimize it"]
    private static let windowVerbs = [("minimize", "minimize"), ("minimise", "minimize"), ("hide", "hide_app"), ("close", "close")]
    /// The verbs that act on an app by name, longest first.
    static let appVerbs = (openVerbs + windowVerbs.map(\.0)).sorted { $0.count > $1.count }

    /// How each command can begin, "*" for any word and "#" for a number.
    private static let beginnings: [[String]] = {
        let groups: [[String]] = [
            Array(phrases.keys), Array(whileScrolling.keys),
            openVerbs.map { $0 + " *" }, windowVerbs.map { $0.0 + " *" },
            remySections.map { "show " + $0 }, ["show remy", "show remy's", "show your"],
            ["make *", "set *", "start *", "timer for", "a #", "an hour", "# second", "# seconds", "# minute", "# minutes", "# hour", "# hours",
             "desktop *", "go desktop", "switch desktop"],
        ]
        return groups.joined().map { $0.split(separator: " ").map(String.init) }
    }()

    /// Words at the start of a request that aren't the command yet: "can you", "hey".
    private static let leadIns: Set<String> = ["hey", "remy", "please", "can", "could", "you", "now", "just", "okay", "ok",
                                               "alright", "all", "right", "so", "mm", "hmm", "uh", "um"]

    /// Whether the words heard so far could still begin one of these
    /// commands. False as soon as the first word or two can't, so the
    /// request goes to Live while it's still being said.
    static func couldBegin(_ heard: String, canRestoreMinimized: Bool = false) -> Bool {
        if canRestoreMinimized && couldRestoreMinimized(heard) { return true }
        var words = normalized(heard).split(separator: " ").map(String.init)
        while let first = words.first, leadIns.contains(first) { words.removeFirst() }
        let count = min(words.count, 2)
        guard count > 0 else { return true }
        func fits(_ expected: String, _ said: String) -> Bool {
            if expected == "*" || expected == said { return true }
            return expected == "#" && (Int(said) != nil || numbers[said] != nil)
        }
        return beginnings.contains { begins in
            begins.count >= count && zip(begins, words.prefix(count)).allSatisfy(fits)
        }
    }

    /// Lowercase words only, with the wake name and fillers gone.
    private static func normalized(_ said: String) -> String {
        var text = " " + said.lowercased().replacingOccurrences(of: "’", with: "'").replacingOccurrences(of: "[^a-z0-9' ]", with: " ", options: .regularExpression)
            .split(separator: " ").joined(separator: " ") + " "
        for filler in [" please ", " can you ", " could you ", " now ", " just ",
                       " okay ", " ok ", " alright ", " all right ", " so ", " mm ", " hmm ", " uh ", " um ", " for me "] {
            while text.contains(filler) { text = text.replacingOccurrences(of: filler, with: " ") }
        }
        if text.hasPrefix(" hey remy ") { text.removeFirst(" hey remy".count) }
        else if text.hasPrefix(" remy ") { text.removeFirst(" remy".count) }
        return text.split(separator: " ").joined(separator: " ")
    }

    static func couldRestoreMinimized(_ heard: String) -> Bool {
        let words = normalized(heard)
        if ["can", "could", "actually can", "actually could"].contains(words) { return true }
        return restores.contains { $0.hasPrefix(words) || ("actually " + $0).hasPrefix(words) }
    }

    /// `app`: the one app on this Mac a spoken name means, or nil.
    static func match(_ said: String, scrolling: Bool, canRestoreMinimized: Bool = false, app: (String) -> String? = { _ in nil }) -> LaneCommand? {
        var text = " " + normalized(said) + " "
        for (said, meant) in [(" a little bit ", " a little "), (" some more ", " more "),
                              (" all the way to the top ", " to the top "), (" all the way up ", " to the top "),
                              (" all the way to the bottom ", " to the bottom "), (" all the way down ", " to the bottom ")] {
            text = text.replacingOccurrences(of: said, with: meant)
        }
        let words = text.split(separator: " ").joined(separator: " ")
        if canRestoreMinimized, restores.contains(where: { words == $0 || words == "actually " + $0 }) { return .restoreMinimized }
        if let command = phrases[words] ?? (scrolling ? whileScrolling[words] : nil) { return command }
        let parts = words.split(separator: " ").map(String.init)
        if let number = desktop(parts) { return .desktop(number) }
        if let seconds = timer(parts) { return .timer(seconds: seconds) }
        return appCommand(parts, app: app)
    }

    private static let numbers = ["one": 1, "two": 2, "three": 3, "four": 4, "five": 5, "six": 6, "seven": 7, "eight": 8, "nine": 9,
                                  "ten": 10, "fifteen": 15, "twenty": 20, "thirty": 30, "forty five": 45, "sixty": 60, "ninety": 90]

    /// "desktop 2", "go to desktop one".
    private static func desktop(_ parts: [String]) -> String? {
        guard parts.count >= 2, parts[parts.count - 2] == "desktop",
              ["", "go", "switch", "go to", "switch to"].contains(parts.dropLast(2).joined(separator: " ")),
              let number = Int(parts[parts.count - 1]) ?? numbers[parts[parts.count - 1]] else { return nil }
        return String(number)
    }

    /// "set a timer for 1 minute", "timer for ten seconds", "a 5 minute timer".
    private static func timer(_ parts: [String]) -> Int? {
        var rest = ArraySlice(parts)
        if let first = rest.first, ["set", "start"].contains(first) { rest = rest.dropFirst() }
        if rest.starts(with: ["timer", "for"]) || rest.starts(with: ["a", "timer", "for"]) {
            return length(Array(rest.drop(while: { $0 != "for" }).dropFirst()))
        }
        guard rest.last == "timer" else { return nil }
        rest = rest.dropLast()
        if rest.count > 2, let first = rest.first, ["a", "an"].contains(first) { rest = rest.dropFirst() }
        return length(Array(rest))
    }

    private static func length(_ parts: [String]) -> Int? {
        let units = ["second": 1, "seconds": 1, "minute": 60, "minutes": 60, "min": 60, "mins": 60, "hour": 3600, "hours": 3600]
        guard parts.count >= 2, let unit = units[parts[parts.count - 1]] else { return nil }
        let said = parts.dropLast().joined(separator: " ")
        guard let count = Int(said) ?? numbers[said] ?? (["a", "an"].contains(said) ? 1 : nil), count > 0,
              count * unit <= 86_400 else { return nil }
        return count * unit
    }

    /// The Remy view a phrase asks for: "show Home", "show me Remy's Settings", "open Remy", "open my Home", "bring up
    /// the Chat in Remy", or "open Settings". A bare view name counts only after show, or after open for anything but
    /// Home, which stays Apple's Home app, as in the brain (remyViewRequest).
    private static func remyView(_ phrase: String) -> String? {
        guard let verb = (["show me", "show"] + openVerbs).first(where: { phrase.hasPrefix($0 + " ") }) else { return nil }
        var name = phrase.dropFirst(verb.count + 1).split(separator: " ").map(String.init)
        var explicit = false
        if name.count >= 2, ["in", "of", "for"].contains(name[name.count - 2]), ["remy", "remy's"].contains(name[name.count - 1]) {
            name.removeLast(2)
            explicit = true
        }
        if name.first == "the" { name.removeFirst() }
        let possessive = name.first == "my" || name.first == "your"
        if possessive { name.removeFirst() }
        if !explicit, let first = name.first, ["remy", "remy's"].contains(first) {
            name.removeFirst()
            explicit = true
        }
        if let last = name.last, ["view", "tab", "window", "page", "app"].contains(last) { name.removeLast() }
        if explicit, name.isEmpty { return "home" }
        guard name.count == 1, remySections.contains(name[0]) else { return nil }
        let view = name[0]
        if explicit || possessive || verb.hasPrefix("show") { return view }
        return ["open", "open up"].contains(verb) && view != "home" && phrase == verb + " " + view ? view : nil
    }

    /// "open Messages", "switch to Safari", "go back to Capy", "minimize
    /// Spotify", "hide Mail", "close Safari", "make Safari full screen".
    private static func appCommand(_ parts: [String], app: (String) -> String?) -> LaneCommand? {
        let phrase = parts.joined(separator: " ")
        if let view = remyView(phrase) { return .remyView(view) }
        func named(_ said: Substring, remyViews: Bool = false) -> String? {
            var name = said.split(separator: " ").map(String.init)
            let possessive = name.first == "my" || name.first == "your"
            if possessive || name.first == "the" { name.removeFirst() }
            if name.last == "window" || name.last == "app" { name.removeLast() }
            let spoken = name.joined(separator: " ")
            guard !spoken.isEmpty, !["it", "this", "that", "them", "everything", "all"].contains(spoken) else { return nil }
            if spoken == "remy" || spoken == "remy's"
                || (name.count == 2 && ["remy", "remy's"].contains(name[0]) && remySections.contains(name[1]))
                || (remyViews && remySections.contains(spoken) && (possessive || spoken != "home")) { return nil }
            guard let found = app(spoken), found.caseInsensitiveCompare("Remy") != .orderedSame else { return nil }
            return found
        }
        for verb in openVerbs where phrase.hasPrefix(verb + " ") {
            let said = phrase.dropFirst(verb.count + 1)
            if ["browser", "my browser", "the browser", "web browser"].contains(said) { return .open("browser") }
            return named(said, remyViews: verb == "open" || verb == "open up").map(LaneCommand.open)
        }
        for (verb, action) in windowVerbs where phrase.hasPrefix(verb + " ") {
            return named(phrase.dropFirst(verb.count + 1)).map { .window(action: action, app: $0) }
        }
        if phrase.hasPrefix("make "), phrase.hasSuffix(" full screen") {
            return named(phrase.dropFirst(5).dropLast(12)).map { .window(action: "full_screen", app: $0) }
        }
        return nil
    }
}
