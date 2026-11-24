import Foundation

/// The short spoken commands Remy runs on the Mac at once, without the
/// brain: scrolling, Back and going to sleep, as Voice Control and Talon do.
/// Only a whole utterance that is exactly one of these counts, so "scroll
/// down to the prices" still goes to the brain.
enum LaneCommand: Equatable {
    case scroll(direction: String, amount: String)
    case keepScrolling(direction: String)
    case faster, slower, stopScrolling
    case back
    case sleep

    static func match(_ said: String, scrolling: Bool) -> LaneCommand? {
        var text = " " + said.lowercased().replacingOccurrences(of: "[^a-z' ]", with: " ", options: .regularExpression)
            .split(separator: " ").joined(separator: " ") + " "
        for filler in [" hey remy ", " remy ", " please ", " can you ", " could you ", " now ", " just ",
                       " okay ", " ok ", " alright ", " all right ", " so ", " mm ", " hmm ", " uh ", " um "] {
            while text.contains(filler) { text = text.replacingOccurrences(of: filler, with: " ") }
        }
        for (said, meant) in [(" a little bit ", " a little "), (" some more ", " more "),
                              (" all the way to the top ", " to the top "), (" all the way up ", " to the top "),
                              (" all the way to the bottom ", " to the bottom "), (" all the way down ", " to the bottom ")] {
            text = text.replacingOccurrences(of: said, with: meant)
        }
        let words = text.split(separator: " ").joined(separator: " ")
        switch words {
        case "scroll down", "scroll down more", "down", "scroll more", "more", "next page", "page down": return .scroll(direction: "down", amount: "screen")
        case "scroll up", "up", "page up", "previous page": return .scroll(direction: "up", amount: "screen")
        case "scroll down a bit", "scroll down a little", "scroll down a bit more", "scroll down a little more", "a bit more", "a little more":
            return .scroll(direction: "down", amount: "bit")
        case "scroll up a bit", "scroll up a little", "scroll up a bit more", "scroll up a little more", "a little up", "a bit up":
            return .scroll(direction: "up", amount: "bit")
        case "scroll to the top", "scroll to top", "go to the top", "go to top", "top of the page", "back to the top", "go back to the top", "scroll back to the top":
            return .scroll(direction: "up", amount: "top")
        case "scroll to the bottom", "scroll to bottom", "go to the bottom", "go to bottom", "bottom of the page": return .scroll(direction: "down", amount: "bottom")
        case "keep scrolling", "keep scrolling down", "start scrolling", "start scrolling down", "keep going": return .keepScrolling(direction: "down")
        case "keep scrolling up", "start scrolling up": return .keepScrolling(direction: "up")
        case "faster", "scroll faster", "speed up", "go faster": return scrolling ? .faster : nil
        case "slower", "scroll slower", "slow down", "go slower": return scrolling ? .slower : nil
        case "stop scrolling", "that's enough", "thats enough": return .stopScrolling
        case "stop", "stop it", "hold on", "wait": return scrolling ? .stopScrolling : nil
        case "go back", "back", "previous page please": return .back
        case "go to sleep", "stop listening", "goodnight", "good night", "that's all", "thats all": return .sleep
        default: return nil
        }
    }
}
