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
    case media(String)
    case system(String)
    case desktop(String)

    static func match(_ said: String, scrolling: Bool) -> LaneCommand? {
        var text = " " + said.lowercased().replacingOccurrences(of: "[^a-z0-9' ]", with: " ", options: .regularExpression)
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
        case "pause", "pause the music", "pause music", "pause it": return .media("pause")
        case "play", "resume", "play the music", "play music", "resume the music", "resume music": return .media("play")
        case "next song", "next track", "skip", "skip this song", "skip song", "skip it": return .media("next")
        case "previous song", "previous track", "last song", "go back a song": return .media("previous")
        case "volume up", "louder", "turn it up", "turn the volume up", "turn up the volume": return .system("volume_up")
        case "volume down", "quieter", "softer", "turn it down", "turn the volume down", "turn down the volume": return .system("volume_down")
        case "mute", "mute it", "mute the sound": return .system("mute")
        case "unmute", "unmute it", "unmute the sound": return .system("unmute")
        case "next desktop", "next space", "desktop right": return .desktop("next")
        case "previous desktop", "previous space", "last desktop", "desktop left": return .desktop("previous")
        default: break
        }
        let numbers = ["one": "1", "two": "2", "three": "3", "four": "4", "five": "5", "six": "6", "seven": "7", "eight": "8", "nine": "9"]
        let parts = words.split(separator: " ").map(String.init)
        guard parts.count >= 2, parts[parts.count - 2] == "desktop",
              ["", "go", "switch", "go to", "switch to"].contains(parts.dropLast(2).joined(separator: " ")),
              let number = numbers[parts[parts.count - 1]] ?? Int(parts[parts.count - 1]).map(String.init) else { return nil }
        return .desktop(number)
    }
}
