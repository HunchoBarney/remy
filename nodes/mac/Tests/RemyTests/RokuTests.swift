import Foundation
import os
import Testing
@testable import Remy

/// A fake Roku behind ECP: its channels, the one in front, power, whether control is Limited, and every request.
final class FakeRoku: RokuLink {
    struct State {
        var apps: [(id: String, name: String)] = [("12", "Netflix"), ("837", "YouTube"), ("291097", "Disney Plus"), ("11", "Roku Channel Store")]
        var front: String?
        var on = true
        var isTV = true
        var limited = false
        var player = "close"
        var requests: [String] = []
    }

    let state = OSAllocatedUnfairLock(uncheckedState: State())

    var requests: [String] { state.withLock { $0.requests } }
    var posts: [String] { requests.filter { $0.hasPrefix("POST ") }.map { String($0.dropFirst(5)) } }

    func request(_ host: String, _ path: String, post: Bool) async throws -> (status: Int, body: Data) {
        state.withLockUnchecked { s in
            s.requests.append((post ? "POST " : "GET ") + path)
            if path == "query/device-info" {
                return (200, Data("""
                <device-info><user-device-name>Living Room Roku</user-device-name><is-tv>\(s.isTV)</is-tv>\
                <power-mode>\(s.on ? "PowerOn" : "DisplayOff")</power-mode><network-type>wifi</network-type>\
                <wifi-mac>b0:a7:37:12:34:56</wifi-mac><ecp-setting-mode>\(s.limited ? "limited" : "default")</ecp-setting-mode></device-info>
                """.utf8))
            }
            if s.limited { return (403, Data()) }
            switch path {
            case "query/active-app":
                let name = s.apps.first { $0.id == s.front }?.name
                return (200, Data("<active-app>\(s.front.map { "<app id=\"\($0)\" type=\"appl\">\(name ?? "")</app>" } ?? "<app>Roku</app>")</active-app>".utf8))
            case "query/apps":
                return (200, Data(("<apps>" + s.apps.map { "<app id=\"\($0.id)\" type=\"appl\" version=\"1.0\">\($0.name)</app>" }.joined() + "</apps>").utf8))
            case "query/media-player":
                return (200, Data("<player error=\"false\" state=\"\(s.player)\"><plugin id=\"12\"/></player>".utf8))
            default:
                if path.hasPrefix("launch/") { s.front = String(path.dropFirst(7).prefix { $0 != "?" }) }
                if path == "keypress/Home" { s.front = nil }
                if path == "keypress/PowerOff" { s.on = false }
                if path == "keypress/PowerOn" { s.on = true }
                return (200, Data())
            }
        }
    }
}

/// Whatever answers at an address that isn't a Roku: nothing (0), or an HTTP status.
private struct NotRoku: RokuLink {
    var status = 0

    func request(_ host: String, _ path: String, post: Bool) async throws -> (status: Int, body: Data) {
        guard status > 0 else { throw TVError.off(host) }
        return (status, Data())
    }
}

@MainActor
struct RokuTests {
    private let on = TVSettings(enabled: true, host: "192.168.1.60")

    private func call(_ roku: FakeRoku, _ tool: String, _ args: [String: JSONValue] = [:],
                      confirm: (String) -> NodeResult? = { _ in nil }) async -> NodeResult {
        await Roku.run(tool, args, link: roku, settings: on, defaults: UserDefaults(suiteName: "remy.roku.\(UUID().uuidString)")!, confirm: confirm)
    }

    @Test func statusSaysTheChannelAndWhetherItPlays() async {
        let roku = FakeRoku()
        #expect(await call(roku, "tv_status").text == "The TV is on, on the Roku Home screen.")
        roku.state.withLockUnchecked { $0.front = "12"; $0.player = "play" }
        #expect(await call(roku, "tv_status").text == "The TV is on, in Netflix, playing.")
        roku.state.withLockUnchecked { $0.on = false }
        #expect(await call(roku, "tv_status").text == "The TV is off (in standby).")
        let off = await Roku.run("tv_status", [:], link: roku, settings: TVSettings()) { _ in nil }
        #expect(off.error == "TV control is off on this Mac.")
    }

    @Test func openLaunchesTheChannelByNameAndAsksBeforeTheStore() async {
        let roku = FakeRoku()
        #expect(await call(roku, "tv_open", ["app": "netflix"]).text == "Netflix is open on the TV.")
        #expect(await call(roku, "tv_open", ["app": "Disney+"]).text == "Disney Plus is open on the TV.")
        let video = await call(roku, "tv_open", ["app": "YouTube", "url": "https://www.youtube.com/watch?v=dQw4w9WgXcQ"])
        #expect(video.text == "YouTube is opening that on the TV.")
        #expect(roku.posts == ["launch/12", "launch/291097", "launch/837?contentId=dQw4w9WgXcQ"])
        var asked: String?
        let store = await call(roku, "tv_open", ["app": "Channel Store"]) { asked = $0; return .failed("asked") }
        #expect(store.error == "asked" && asked?.contains("Channel Store") == true && roku.posts.count == 3)
        let hulu = await call(roku, "tv_open", ["app": "Hulu"])
        #expect(!hulu.ok && hulu.error!.contains("Hulu isn't on the TV") && hulu.error!.contains("Netflix"))
    }

    @Test func keysMapToECPAndASelectAsksWhereItCantSee() async {
        let roku = FakeRoku()
        #expect(await call(roku, "tv_key", ["key": "up", "times": 2]).text == "Pressed up 2 times on the TV. It's on the Home screen.")
        var asked: String?
        let select = await call(roku, "tv_key", ["key": "select"]) { asked = $0; return .failed("asked") }
        #expect(select.error == "asked" && asked?.contains("doesn't show me its screen") == true)
        roku.state.withLockUnchecked { $0.front = "12" }
        asked = nil
        #expect(await call(roku, "tv_key", ["key": "ok"]) { asked = $0; return .failed("asked") }.ok)
        #expect(asked == nil)
        #expect(roku.posts == ["keypress/Up", "keypress/Up", "keypress/Select"])
        let unknown = await call(roku, "tv_key", ["key": "captions"])
        #expect(unknown.error?.hasPrefix("The Roku remote has no captions button.") == true)
    }

    @Test func playAndPauseDontToggleWhatsAlreadySo() async {
        let roku = FakeRoku()
        roku.state.withLockUnchecked { $0.front = "12"; $0.player = "play" }
        #expect(await call(roku, "tv_key", ["key": "play"]).text == "The TV is already playing, so I didn't press play.")
        #expect(roku.posts.isEmpty)
        #expect(await call(roku, "tv_key", ["key": "pause"]).ok)
        #expect(await call(roku, "tv_key", ["key": "play_pause"]).ok)
        #expect(roku.posts == ["keypress/Play", "keypress/Play"])
    }

    @Test func submitAndASelectInTheStoreAskFirst() async {
        let roku = FakeRoku()
        var asked: String?
        let typed = await call(roku, "tv_type", ["text": "cars", "submit": true]) { asked = $0; return .failed("asked") }
        #expect(typed.error == "asked" && asked?.contains("doesn't show me its screen") == true && roku.posts.isEmpty)
        roku.state.withLockUnchecked { $0.front = "11" }
        asked = nil
        let store = await call(roku, "tv_key", ["key": "select"]) { asked = $0; return .failed("asked") }
        #expect(store.error == "asked" && asked?.hasPrefix("Choose this in the Channel Store?") == true && roku.posts.isEmpty)
        roku.state.withLockUnchecked { $0.front = "837" }
        asked = nil
        #expect(await call(roku, "tv_key", ["key": "select"]) { asked = $0; return .failed("asked") }.ok)
        #expect(asked == nil && roku.posts == ["keypress/Select"])
    }

    @Test func setupWithAnAddressGoesToWhateverAnswersThere() async {
        let roku = FakeRoku()
        var fire = TVSettings(enabled: true, host: "192.168.1.246")
        fire.brand = TVFound.Brand.fireTV.rawValue
        var rokuSaved = fire
        rokuSaved.brand = TVFound.Brand.roku.rawValue
        #expect(await Roku.meant("tv_setup", ["host": "192.168.1.60"], settings: fire, link: roku))
        #expect(await Roku.meant("tv_setup", ["host": "192.168.1.246"], settings: rokuSaved, link: NotRoku()) == false)
        #expect(await Roku.meant("tv_setup", [:], settings: rokuSaved, link: NotRoku()))
        #expect(await Roku.meant("tv_key", ["key": "home"], settings: fire, link: roku) == false)
        #expect(await Roku.meant("tv_key", ["key": "home"], settings: rokuSaved, link: NotRoku()))
        #expect(await Roku.answers("192.168.1.60", link: NotRoku(status: 403)))
        #expect(await Roku.answers("192.168.1.60", link: NotRoku(status: 404)) == false)
        #expect(roku.requests == ["GET query/device-info"])
    }

    @Test func typingSendsEachCharacterAsALiteral() async {
        let roku = FakeRoku()
        roku.state.withLockUnchecked { $0.front = "837" }
        #expect(await call(roku, "tv_type", ["text": "a b&", "submit": true]).ok)
        #expect(roku.posts == ["keypress/Lit_a", "keypress/Lit_%20", "keypress/Lit_b", "keypress/Lit_%26", "keypress/Enter"])
        #expect(await call(roku, "tv_type", ["text": "café"]).error == "The TV only types plain letters, digits and punctuation.")
    }

    @Test func volumeStepsAndPowerOnlyWhereARokuCan() async {
        let roku = FakeRoku()
        #expect(await call(roku, "tv_volume", ["action": "down", "steps": 2]).text == "Turned the TV's volume down 2 steps.")
        #expect(await call(roku, "tv_volume", ["action": "set", "level": 10]).error == "A Roku doesn't say its volume, so set it with up and down.")
        #expect(await call(roku, "tv_power", ["action": "off"]).text == "The TV is off.")
        #expect(await call(roku, "tv_power", ["action": "on"]).text == "The TV is on.")
        #expect(roku.posts == ["keypress/VolumeDown", "keypress/VolumeDown", "keypress/PowerOff", "keypress/PowerOn"])
        roku.state.withLockUnchecked { $0.isTV = false }
        #expect(await call(roku, "tv_power", ["action": "off"]).error?.contains("player plugged into the TV") == true)
        #expect(await call(roku, "tv_look").error?.hasPrefix("A Roku doesn't share its screen") == true)
    }

    @Test func aLimitedRokuSaysHowToAllowControl() async throws {
        let roku = FakeRoku()
        roku.state.withLockUnchecked { $0.limited = true }
        #expect(await call(roku, "tv_key", ["key": "home"]).error == TVError.rokuLimited.errorDescription)
        let suite = "remy.roku.\(UUID().uuidString)"
        await #expect(throws: TVError.rokuLimited) {
            try await Roku.pair(TVFound(name: "Roku", host: "192.168.1.60", brand: .roku), link: roku, defaults: UserDefaults(suiteName: suite)!)
        }
        #expect(UserDefaults(suiteName: suite)!.string(forKey: "tv.host") == nil)
    }

    @Test func pairingRemembersTheRokuAsHisTV() async throws {
        let suite = "remy.roku.\(UUID().uuidString)"
        UserDefaults(suiteName: suite)!.set("amzn.dmgr:AD5C", forKey: "tv.service")
        let name = try await Roku.pair(TVFound(name: "192.168.1.60", host: "192.168.1.60", brand: .roku), link: FakeRoku(), defaults: UserDefaults(suiteName: suite)!)
        let defaults = UserDefaults(suiteName: suite)!
        #expect(name == "Living Room Roku")
        let saved = TVSettings(defaults)
        #expect(saved.host == "192.168.1.60" && saved.brand == "roku" && saved.mac == "b0:a7:37:12:34:56" && saved.service == nil)
        #expect(defaults.string(forKey: "tv.name") == "Living Room Roku")
    }

    @Test func ssdpRepliesGiveTheRokusAddressOnHisNetworkOnly() {
        let reply = "HTTP/1.1 200 OK\r\nCache-Control: max-age=3600\r\nST: roku:ecp\r\nLOCATION: http://192.168.1.60:8060/\r\nUSN: uuid:roku:ecp:YN00AB123456\r\n\r\n"
        #expect(RokuDiscovery.host(fromReply: reply) == "192.168.1.60")
        #expect(RokuDiscovery.host(fromReply: reply.replacingOccurrences(of: "192.168.1.60", with: "8.8.8.8")) == nil)
        #expect(RokuDiscovery.host(fromReply: "HTTP/1.1 200 OK\r\nST: upnp:rootdevice\r\nLOCATION: http://192.168.1.9:80/\r\n\r\n") == nil)
    }
}
