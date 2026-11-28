#if DEBUG
import RemyKit
import SwiftUI

/// Sample homes for SwiftUI previews and simulator stills: `-preview home`,
/// `confirm`, `talk` or `signin` at launch. It never connects.
extension Remy {
    static var previewScene: String? {
        let arguments = ProcessInfo.processInfo.arguments
        return arguments.firstIndex(of: "-preview").flatMap { arguments.indices.contains($0 + 1) ? arguments[$0 + 1] : nil }
    }

    func preview(_ scene: String) {
        let now = Date.now.timeIntervalSince1970 * 1000
        func item(_ json: [String: JSONValue]) -> FeedItem? { try? JSONValue.object(json).decode(FeedItem.self) }
        let person = { (name: String) in JSONValue.object(["name": .string(name)]) }
        if scene == "signin" { return showPreview(phase: .signedOut) }
        showPreview(phase: .ready, feed: [
            item(["id": "slack:1", "app": "slack", "kind": "reply", "from": person("Maya Chen"), "title": "Can you look at the Q4 deck before the 3 pm review?",
                  "at": .number(now - 2 * 3_600_000), "chip": "no reply 2 h", "rank": 0, "draft": "Yes, I'll send my notes by 2:30.",
                  "thread": .array([.object(["from": person("Maya Chen"), "at": .number(now - 2 * 3_600_000), "app": "slack",
                                             "text": "Can you look at the Q4 deck before the 3 pm review? Mostly the pricing slide."])])]),
            item(["id": "gmail:2", "app": "gmail", "kind": "due", "from": person("Jordan Lee"), "title": "Lease renewal, signature needed",
                  "at": .number(now - 26 * 3_600_000), "due_at": .number(now + 20 * 3_600_000), "rank": 1]),
            item(["id": "googlecalendar:3", "app": "googlecalendar", "kind": "invite", "from": person("Priya Shah"), "title": "Design sync",
                  "at": .number(now - 5 * 3_600_000), "chip": "Thu 2 PM", "rank": 2]),
            item(["id": "github:4", "app": "github", "kind": "review", "from": person("Sam Ortiz"), "title": "Review requested: Push to the iPhone",
                  "at": .number(now - 40 * 60_000), "rank": 3]),
            item(["id": "slack:5", "app": "slack", "kind": "waiting", "from": person("Alex Kim"), "title": "Still need the vendor contract back",
                  "at": .number(now - 3 * 86_400_000), "chip": "no reply 3 d", "rank": 4]),
        ].compactMap { $0 },
        confirm: scene == "confirm" ? try? JSONValue.object([
            "id": "c1", "prompt": "Send to Maya Chen in Slack: \"Yes, I'll send my notes by 2:30.\"", "app": "slack", "kind": "send",
            "expires_at": .number(now + 4 * 60_000),
        ]).decode(Confirm.self) : nil,
        lines: scene == "talk" ? [Line(id: "1", who: .you, text: "What's on my calendar this afternoon?"),
                                  Line(id: "2", who: .remy, text: "Two things: the Q4 review at 3, and a call with Jordan at 4:30.")] : [],
        working: scene == "talk" ? ["r": "Checking Google Calendar"] : [:])
    }
}

#Preview("Home") { HomeView().environment(Remy.previewing("home")) }
#Preview("Needs your yes") { HomeView().environment(Remy.previewing("confirm")) }
#Preview("Talking") { HomeView().environment(Remy.previewing("talk")) }
#Preview("Sign in") { SignInView().environment(Remy.previewing("signin")) }
#endif
