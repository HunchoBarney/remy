#if DEBUG
import RemyKit
import SwiftUI

/// The app icon's art (`-preview icon`): the orb on a square the width of
/// the screen, centred, which scripts/make-icon.sh crops to 1024 px.
struct IconArt: View {
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        let background: Color = scheme == .dark ? .black : .white
        GeometryReader { geometry in
            RemyOrb(state: .idle)
                .frame(width: geometry.size.width * 0.72, height: geometry.size.width * 0.72)
                .position(x: geometry.size.width / 2, y: geometry.size.height / 2)
        }
        .background(background)
        .ignoresSafeArea()
        .statusBarHidden()
    }
}

/// Sample homes for SwiftUI previews and simulator stills: `-preview home`,
/// `confirm`, `talk` or `signin` at launch. It never connects.
extension Remy {
    static var previewScene: String? {
        let arguments = ProcessInfo.processInfo.arguments
        guard let at = arguments.firstIndex(of: "-preview"), arguments.indices.contains(at + 1) else { return nil }
        return arguments[at + 1]
    }

    func preview(_ scene: String) {
        guard scene != "signin" else { return showPreview(phase: .signedOut) }
        let talking = scene == "talk"
        showPreview(phase: .ready, feed: Self.sampleFeed(), confirm: scene == "confirm" ? Self.sampleConfirm() : nil,
                    lines: talking ? Self.sampleLines : [], working: talking ? ["r": "Checking Google Calendar"] : [:])
    }

    private static var sampleLines: [Line] {
        [Line(id: "1", who: .you, text: "What's on my calendar this afternoon?"),
         Line(id: "2", who: .remy, text: "Two things: the Q4 review at 3, and a call with Jordan at 4:30.")]
    }

    private static func sample(_ id: String, _ app: String, _ kind: String, from: String, title: String, hoursAgo: Double,
                               extra: [String: JSONValue] = [:]) -> FeedItem? {
        let at = Date.now.addingTimeInterval(-hoursAgo * 3600).timeIntervalSince1970 * 1000
        var json: [String: JSONValue] = ["id": .string(id), "app": .string(app), "kind": .string(kind),
                                         "from": .object(["name": .string(from)]), "title": .string(title), "at": .number(at)]
        json.merge(extra) { $1 }
        return try? JSONValue.object(json).decode(FeedItem.self)
    }

    private static func sampleFeed() -> [FeedItem] {
        let soon = Date.now.addingTimeInterval(20 * 3600).timeIntervalSince1970 * 1000
        let message: JSONValue = .object(["from": .object(["name": .string("Maya Chen")]), "app": .string("slack"),
                                          "at": .number(Date.now.addingTimeInterval(-7200).timeIntervalSince1970 * 1000),
                                          "text": .string("Can you look at the Q4 deck before the 3 pm review? Mostly the pricing slide.")])
        let items: [FeedItem?] = [
            sample("slack:1", "slack", "reply", from: "Maya Chen", title: "Can you look at the Q4 deck before the 3 pm review?", hoursAgo: 2,
                   extra: ["chip": .string("no reply 2 h"), "rank": .number(0), "draft": .string("Yes, I'll send my notes by 2:30."),
                           "thread": .array([message])]),
            sample("gmail:2", "gmail", "due", from: "Jordan Lee", title: "Lease renewal, signature needed", hoursAgo: 26,
                   extra: ["due_at": .number(soon), "rank": .number(1)]),
            sample("googlecalendar:3", "googlecalendar", "invite", from: "Priya Shah", title: "Design sync", hoursAgo: 5,
                   extra: ["chip": .string("Thu 2 PM"), "rank": .number(2)]),
            sample("github:4", "github", "review", from: "Sam Ortiz", title: "Review requested: Push to the iPhone", hoursAgo: 0.7,
                   extra: ["rank": .number(3)]),
            sample("slack:5", "slack", "waiting", from: "Alex Kim", title: "Still need the vendor contract back", hoursAgo: 72,
                   extra: ["chip": .string("no reply 3 d"), "rank": .number(4)]),
        ]
        return items.compactMap { $0 }
    }

    private static func sampleConfirm() -> Confirm? {
        let json: JSONValue = .object(["id": .string("c1"), "prompt": .string("Send to Maya Chen in Slack: \"Yes, I'll send my notes by 2:30.\""),
                                       "app": .string("slack"), "kind": .string("send"),
                                       "expires_at": .number(Date.now.addingTimeInterval(240).timeIntervalSince1970 * 1000)])
        return try? json.decode(Confirm.self)
    }
}

#Preview("Home") { HomeView().environment(Remy.previewing("home")) }
#Preview("Needs your yes") { HomeView().environment(Remy.previewing("confirm")) }
#Preview("Talking") { HomeView().environment(Remy.previewing("talk")) }
#Preview("Sign in") { SignInView().environment(Remy.previewing("signin")) }
#endif
