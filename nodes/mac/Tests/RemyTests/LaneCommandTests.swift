import Testing
@testable import Remy

/// The owner's own single commands (requests.jsonl, Nov 23–26) as the Mac
/// hears them after "Hey Remy", and near misses that must go to the brain.
struct LaneCommandTests {
    private let apps = ["Messages", "Safari", "Spotify", "Mail", "Google Chrome", "Capy", "Aside"]

    private func match(_ said: String) -> LaneCommand? {
        LaneCommand.match(said, scrolling: false) { spoken in
            let found = apps.filter { $0.lowercased() == spoken || $0.lowercased().split(separator: " ").contains(Substring(spoken)) }
            return found.count == 1 ? found[0] : nil
        }
    }

    @Test func theOwnersSingleCommandsRunOnTheMac() {
        #expect(match("Open Messages.") == .open("Messages"))
        #expect(match("Can you go back to Capy?") == .open("Capy"))
        #expect(match("Switch to Safari") == .open("Safari"))
        #expect(match("Open my browser") == .open("browser"))
        #expect(match("Can you minimize Spotify?") == .window(action: "minimize", app: "Spotify"))
        #expect(match("Minimize aside") == .window(action: "minimize", app: "Aside"))
        #expect(match("Close Safari.") == .window(action: "close", app: "Safari"))
        #expect(match("Close Google.") == .window(action: "close", app: "Google Chrome"))
        #expect(match("Hide Mail") == .window(action: "hide_app", app: "Mail"))
        #expect(match("Make Safari full screen") == .window(action: "full_screen", app: "Safari"))
        #expect(match("Set a timer for 1 minute.") == .timer(seconds: 60))
        #expect(match("Set a 5 minute timer") == .timer(seconds: 300))
        #expect(match("Timer for ten seconds") == .timer(seconds: 10))
        #expect(match("Set a timer for an hour") == .timer(seconds: 3600))
        #expect(match("A 5 minute timer") == .timer(seconds: 300))
        #expect(match("Ten minute timer") == .timer(seconds: 600))
        #expect(match("An hour timer") == .timer(seconds: 3600))
        #expect(match("Go to desktop one.") == .desktop("1"))
        #expect(match("Can you pause the music?") == .media("pause"))
        #expect(match("Scroll down a little bit.") == .scroll(direction: "down", amount: "bit"))
    }

    @Test func onlyAnExplicitRestoreWithARecentMinimizedWindowRunsLocally() {
        #expect(LaneCommand.match("Actually, can you pull it back up?", scrolling: false, canRestoreMinimized: true) == .restoreMinimized)
        #expect(LaneCommand.match("Bring it back up", scrolling: false, canRestoreMinimized: true) == .restoreMinimized)
        #expect(LaneCommand.match("Actually, can you pull it back up?", scrolling: false) == nil)
        #expect(LaneCommand.match("What was in it?", scrolling: false, canRestoreMinimized: true) == nil)
        #expect(LaneCommand.match("Pull them back up", scrolling: false, canRestoreMinimized: true) == nil)
        #expect(LaneCommand.couldBegin("Actually", canRestoreMinimized: true))
        #expect(LaneCommand.couldBegin("Actually, can", canRestoreMinimized: true))
        #expect(LaneCommand.couldBegin("Actually, could", canRestoreMinimized: true))
        #expect(!LaneCommand.couldBegin("Actually, can"))
        #expect(LaneCommand.match("Actually, can", scrolling: false, canRestoreMinimized: true) == nil)
        #expect(LaneCommand.couldBegin("Actually, can you pull it", canRestoreMinimized: true))
        #expect(!LaneCommand.couldBegin("Actually, can you pull it"))
        #expect(!LaneCommand.couldBegin("Restore it on desktop two", canRestoreMinimized: true))
        #expect(!LaneCommand.couldRestoreMinimized("Open Safari"))
    }

    @Test func anythingElseGoesToTheBrain() {
        #expect(match("Open Wikipedia's page on otters") == nil)
        #expect(match("Open YouTube") == nil)
        #expect(match("Make it full screen") == nil)
        #expect(match("Move it to the left") == nil)
        #expect(match("Minimize it") == nil)
        #expect(match("Open Messages and text Mom") == nil)
        #expect(match("Just open messages, bring it up to the front") == nil)
        #expect(match("Click on Capy AI") == nil)
        #expect(match("Turn it up a little bit more") == nil)
        #expect(match("Set a timer for one and a half minutes") == nil)
        #expect(match("Set a timer for 2 days") == nil)
        #expect(match("What's on my screen?") == nil)
    }

    @Test func remyViewRequestsDoNotResolveToOtherLocalApps() {
        let apps = ["Remy", "Home", "System Settings", "Google Chat", "Activity"]
        func match(_ said: String) -> LaneCommand? {
            LaneCommand.match(said, scrolling: false) {
                if case .one(let name) = AppNames.match($0, among: apps) { return name }
                return nil
            }
        }
        for (request, view) in [("Open Remy", "home"), ("Open Remy Home", "home"), ("Hey Remy, open Remy Home", "home"), ("Open Remy’s Settings", "settings"),
                                ("Open my Home", "home"), ("Open Settings", "settings"), ("Open Chat", "chat"), ("Open Activity", "activity"),
                                ("Show Home", "home"), ("Show me Home.", "home"), ("Can you show the home page?", "home"), ("Show Remy", "home"),
                                ("Open the Remy home page", "home"), ("Bring up the Chat in Remy", "chat"), ("Open the Remy app", "home"),
                                ("Switch to my Settings", "settings"), ("Show me Activity", "activity")] {
            #expect(match(request) == .remyView(view), "\(request)")
        }
        for request in ["Open the settings", "Go to Settings", "Open Remy Branding", "Show me the weather", "Show Messages", "Open Chat in Slack"] {
            #expect(match(request)?.touchAction != "remy_view", "\(request)")
        }
        #expect(match("Open Home") == .open("Home"))
        #expect(match("Remy, open System Settings") == .open("System Settings"))
        #expect(match("Open Google Chat") == .open("Google Chat"))
    }

    /// The first word or two decide: a conversation goes to Live while it's still being said.
    @Test func aConversationLeavesTheMacAtItsFirstWords() {
        #expect(LaneCommand.couldBegin(""))
        #expect(LaneCommand.couldBegin("Can you"))
        #expect(LaneCommand.couldBegin("Hey, can you open"))
        #expect(LaneCommand.couldBegin("Open Mess"))
        #expect(LaneCommand.couldBegin("Minimize"))
        #expect(LaneCommand.couldBegin("Set a"))
        #expect(LaneCommand.couldBegin("Go to"))
        #expect(LaneCommand.couldBegin("Scroll down a little"))
        #expect(LaneCommand.couldBegin("Pause the"))
        #expect(LaneCommand.couldBegin("A 5 minute"))
        #expect(LaneCommand.couldBegin("Ten minute"))
        #expect(LaneCommand.couldBegin("An hour"))
        #expect(!LaneCommand.couldBegin("What's"))
        #expect(!LaneCommand.couldBegin("Tell me"))
        #expect(!LaneCommand.couldBegin("Can you tell me"))
        #expect(!LaneCommand.couldBegin("How do I"))
        #expect(!LaneCommand.couldBegin("Go ahead"))
        #expect(!LaneCommand.couldBegin("Down there"))
        #expect(!LaneCommand.couldBegin("I want"))
        #expect(LaneCommand.couldBegin("Show Home"))
        #expect(LaneCommand.couldBegin("Show Remy's"))
        #expect(!LaneCommand.couldBegin("Show me the weather"))
        #expect(!LaneCommand.couldBegin("Show photos"))
    }
}
