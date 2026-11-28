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
        ], settings: { settings }, active: { true }, shell: { command, authorize in
            try authorize()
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
                                          settings: { settings }, active: { true }, shell: { _, _ in
            Issue.record("Invalid input reached the TV")
            return ""
        })
        #expect(!invalid.ok)
        var lg = settings
        lg.brand = "lg"
        let other = await TVScreens.run(["action": "launch", "session": .string(session)],
                                        settings: { lg }, active: { true }, shell: { _, _ in
            Issue.record("Wrong brand reached the TV")
            return ""
        })
        #expect(!other.ok)
        var commands: [String] = []
        let missing = await TVScreens.run(["action": "launch", "session": .string(session)],
                                          settings: { settings }, active: { true }, shell: { command, authorize in
            try authorize()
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
                                          settings: { on }, active: { true }, shell: { _, authorize in
            try authorize()
            commandCount += 1
            on.enabled = false
            return "package:/data/app/base.apk"
        })
        #expect(!changed.ok && commandCount == 1)
        let stopped = await TVScreens.run(["action": "close", "session": .string(session)],
                                          settings: { settings }, active: { false }, shell: { _, _ in
            Issue.record("A stopped run reached the receiver")
            return ""
        })
        #expect(!stopped.ok)
    }

    @Test func stoppingWhileADBConnectsDoesNotDispatchTheHint() async throws {
        let name = "tv-screens-tests-\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: name))
        defer { UserDefaults(suiteName: name)?.removePersistentDomain(forName: name) }
        let expected = settings
        defaults.set(expected.enabled, forKey: "tv.enabled")
        defaults.set(expected.host, forKey: "tv.host")
        var running = true
        let stop: @MainActor @Sendable () -> Void = { running = false }
        let device = FakeADBDevice()
        let tv = Self.fakeLink(suite: name, device: device, onConnect: stop)
        let stopped = await TVScreens.run(["action": "small", "session": .string(session)],
                                           settings: { expected }, active: { running },
                                           shell: { try await tv.screenShell($0, authorize: $1) })
        #expect(stopped.error == "The run stopped.")
        #expect(device.opened.isEmpty)
    }

    private nonisolated static func fakeLink(suite: String, device: FakeADBDevice,
                                            onConnect: @escaping @MainActor @Sendable () -> Void) -> TVLink {
        TVLink(defaults: UserDefaults(suiteName: suite)!, keys: MemoryTVKeys(), dial: { _ in
            await onConnect()
            return device
        }, macAddress: { _ in nil })
    }

    @Test func aKnownFireTVThatChangesAddressDuringPreflightCanStillLaunch() async {
        var current = settings
        current.service = "Fire TV"
        current.mac = "00:11:22:33:44:55"
        let launched = await TVScreens.run(["action": "launch", "session": .string(session)],
                                            settings: { current }, active: { true }, shell: { command, authorize in
            try authorize()
            if command.hasPrefix("pm path ") {
                current.host = "192.168.1.25"
                return "package:/data/app/base.apk"
            }
            return "Status: ok"
        })
        #expect(launched.ok)
    }

    @Test func resizingSendsOnlyAPackageScopedHint() async {
        let args: [String: JSONValue] = ["action": "small", "session": .string(session)]
        var commands: [String] = []
        let resized = await TVScreens.run(args, settings: { settings }, active: { true }, shell: { command, authorize in
            try authorize()
            commands.append(command)
            return "Broadcast completed: result=0"
        })
        #expect(resized.ok)
        #expect(commands == ["am broadcast -a com.karanvirkang.remy.tv.SCREEN_HINT -p com.karanvirkang.remy.tv --es remy_session \(session) --es remy_action small"])
        #expect(!TV.names.contains("tv_screen"))
        #expect(BrainLink.isPrivate("tv_screen", args))
    }
}
