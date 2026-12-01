import Foundation
import Testing
@testable import Remy

@MainActor
struct MacCuaReleaseCutTests {
    @Test(arguments: ["click", "double_click", "right_click", "press_key", "hotkey", "invoke_menu", "run_steps",
                      "type_text", "type_focused", "set_value", "clipboard_write", "set_window_frame", "launch_app", "scroll",
                      "scroll_page", "scroll_until", "drag", "move_cursor", "spotify_play", "phone_tap", "phone_type", "phone_open"])
    func rawAndRetriedToolsDoNotOpenTheDriver(_ tool: String) async {
        let consent = LocalConsent()
        let prior = consent.ask("Separate fixture prompt", step: "unrelated")
        var connects = 0
        let tools = NodeTools(consent: consent, fixtureConnect: {
            connects += 1
            throw DriverConnectionError.closed
        })
        let args: [String: JSONValue] = [
            "agent": .bool(true), "text": .string("Fixture text"), "steps": .array([
                .object(["scroll": .object(["direction": .string("down")])]),
                .object(["click": .object(["role": .string("AXButton")])]),
            ]),
        ]
        let first = await tools.run(tool, args)
        let retry = await tools.run(tool, args.merging(["approval": .string(prior)]) { $1 })
        #expect(first.error == MacCuaReleaseCut.refusal)
        #expect(retry.error == MacCuaReleaseCut.refusal)
        #expect(first.consentToken == nil && retry.consentToken == nil)
        #expect(consent.openTokens == [prior])
        #expect(connects == 0)
    }

    @Test(arguments: ["click", "double_click", "type", "keypress", "drag", "scroll", "move", "unknown"])
    func computerInputCannotSetUpTheDriver(_ action: String) async {
        var connects = 0
        let tools = NodeTools(consent: LocalConsent(), fixtureConnect: {
            connects += 1
            throw DriverConnectionError.closed
        })
        let result = await tools.run("computer", ["action": .object(["type": .string(action)]), "agent": .bool(true)])
        #expect(result.error == MacCuaReleaseCut.refusal)
        #expect(result.consentToken == nil)
        #expect(connects == 0)
    }

    @Test(arguments: [nil, "", "spotify:search:Fixture", "spotify:track:short", "spotify:track:0123456789AbCdEfGhIjK/"] as [String?])
    func spotifyWithoutAnExactTrackDoesNotPrepareOrPlay(_ uri: String?) async {
        let args = uri.map { ["uri": JSONValue.string($0)] } ?? [:]
        let result = await NodeTools(consent: LocalConsent()).run("spotify_play", args)
        #expect(result.error == MacCuaReleaseCut.refusal)
        #expect(result.consentToken == nil)
        do {
            _ = try await NodeTools.playSpotifyTrack(uri, prepare: {
                Issue.record("Unbound Spotify request reached application setup.")
            }, play: { _ in
                Issue.record("Unbound Spotify request reached playback.")
                return nil
            })
            Issue.record("Unbound Spotify request was admitted.")
        } catch is MacCuaReleaseCut.Refused {
        } catch {
            Issue.record("Unexpected Spotify refusal: \(error)")
        }
    }

    @Test func exactSpotifyTrackReachesOnlyTheDedicatedPlayer() async throws {
        let uri = "spotify:track:0123456789AbCdEfGhIjKl"
        var steps: [String] = []
        let (id, result) = try await NodeTools.playSpotifyTrack(uri, prepare: { steps.append("prepare") }, play: { track in
            steps.append(track)
            return "ok"
        })
        #expect(id == "0123456789AbCdEfGhIjKl")
        #expect(result == "ok")
        #expect(steps == ["prepare", uri])
    }

    @Test func readIsAdmittedButPhoneReadThatNavigatesIsNot() async {
        var connects = 0
        let tools = NodeTools(consent: LocalConsent(), fixtureConnect: {
            connects += 1
            throw DriverConnectionError.closed
        })
        let blocked = await tools.run("phone_read", ["app": .string("Fixture")])
        #expect(blocked.error == MacCuaReleaseCut.refusal)
        #expect(connects == 0)
        let read = await tools.run("list_apps", [:])
        #expect(read.error != MacCuaReleaseCut.refusal)
        #expect(connects == 1)
    }
}

struct MacCuaDriverBoundaryTests {
    @Test(arguments: ["click", "run_steps", "press_key", "type_text", "type_focused", "set_agent_cursor_enabled",
                      "set_agent_cursor_motion", "page", "start_session", "unknown"])
    func useOfTheDriverDirectlyStillRefusesBeforeSetup(_ name: String) async {
        let driver = CuaConnection(onSickDaemon: nil)
        do {
            _ = try await driver.callResult(name, arguments: ["post_action_wait": .string("none")])
            Issue.record("Unapproved driver call was admitted.")
        } catch is MacCuaReleaseCut.Refused {
        } catch {
            Issue.record("The transport ran before the release cut: \(error)")
        }
        #expect(await !driver.connected)
    }
}
