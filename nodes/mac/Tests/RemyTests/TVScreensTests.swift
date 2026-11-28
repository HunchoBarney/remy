import Foundation
import Testing
@testable import Remy

@MainActor
struct TVScreensTests {
    private let session = "0366801f-4575-43ef-921f-91b68257628e"
    private let settings = TVSettings(enabled: true, host: "192.168.1.24")

    @Test func aLaunchOnlySendsAnOpaqueSessionToTheFixedReceiver() async {
        var commands: [String] = []
        let launched = await TVScreens.run([
            "action": .string("launch"), "session": .string(session),
            "url": .string("unused"), "path": .string("unused"),
        ], settings: { settings }, active: { true }, shell: { command in
            commands.append(command)
            return command.hasPrefix("pm path ") ? "package:/data/app/base.apk" : "Status: ok\n"
        })
        #expect(launched.ok)
        #expect(commands == [
            "pm path com.karanvirkang.remy.tv",
            "am start -W -n com.karanvirkang.remy.tv/.ScreenIntentActivity -a com.karanvirkang.remy.tv.SCREEN --es remy_session \(session)",
        ])
    }

    @Test func invalidSessionOtherBrandAndMissingAppNeverLaunch() async {
        let invalid = await TVScreens.run(["action": "launch", "session": "a; exit"],
                                          settings: { settings }, active: { true }, shell: { _ in
            Issue.record("Invalid input reached the TV")
            return ""
        })
        #expect(!invalid.ok)
        var lg = settings
        lg.brand = "lg"
        let other = await TVScreens.run(["action": "launch", "session": .string(session)],
                                        settings: { lg }, active: { true }, shell: { _ in
            Issue.record("Wrong brand reached the TV")
            return ""
        })
        #expect(!other.ok)
        var commands: [String] = []
        let missing = await TVScreens.run(["action": "launch", "session": .string(session)],
                                          settings: { settings }, active: { true }, shell: { command in
            commands.append(command)
            return ""
        })
        #expect(missing.error?.contains("not installed") == true)
        #expect(commands == ["pm path com.karanvirkang.remy.tv"])
    }

    @Test func aStopOrRePairDuringPreflightPreventsLaunch() async {
        var on = settings
        var commandCount = 0
        let changed = await TVScreens.run(["action": "launch", "session": .string(session)],
                                          settings: { on }, active: { true }, shell: { _ in
            commandCount += 1
            on.enabled = false
            return "package:/data/app/base.apk"
        })
        #expect(!changed.ok && commandCount == 1)
        let stopped = await TVScreens.run(["action": "close", "session": .string(session)],
                                          settings: { settings }, active: { false }, shell: { _ in
            Issue.record("A stopped run reached the receiver")
            return ""
        })
        #expect(!stopped.ok)
    }

    @Test func resizingSendsOnlyAPackageScopedHint() async {
        let args: [String: JSONValue] = ["action": "small", "session": .string(session)]
        var commands: [String] = []
        let resized = await TVScreens.run(args, settings: { settings }, active: { true }, shell: { command in
            commands.append(command)
            return "Broadcast completed: result=0"
        })
        #expect(resized.ok)
        #expect(commands == ["am broadcast -a com.karanvirkang.remy.tv.SCREEN_HINT -p com.karanvirkang.remy.tv --es remy_session \(session) --es remy_action small"])
        #expect(!TV.names.contains("tv_screen"))
        #expect(BrainLink.isPrivate("tv_screen", args))
    }
}
