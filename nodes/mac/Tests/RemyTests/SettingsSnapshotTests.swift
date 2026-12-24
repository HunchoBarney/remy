import Foundation
import Testing
@testable import Remy

@MainActor
struct SettingsSnapshotTests {
    @Test func homeGetsTheNativeFieldsWithoutAnEmail() {
        let snapshot = SettingsSnapshot(account: .init(name: "Sam Lee", home: "Sam's home"), mac: "Sam's MacBook Air", version: ("0.1.3", "42"),
                                        login: .approvalRequired, crashReports: false, floating: true, menuEvents: false)
        let fields = snapshot.fields
        #expect(fields["account"] as? [String: String] == ["name": "Sam Lee", "home": "Sam's home", "mac": "Sam's MacBook Air"])
        #expect(fields["version"] as? [String: String] == ["version": "0.1.3", "build": "42"])
        #expect(fields["login"] as? String == "approval")
        #expect(fields["crash_reports"] as? Bool == false)
        #expect(fields["floating"] as? Bool == true)
        #expect(fields["menu_events"] as? Bool == false)
        #expect(fields["sounds"] == nil)
    }

    @Test func aSignedOutMacSendsNoAccount() {
        let snapshot = SettingsSnapshot(mac: "Mac", version: nil, login: .unavailable, crashReports: true, floating: false, menuEvents: true)
        #expect(snapshot.fields["account"] == nil)
        #expect(snapshot.fields["version"] == nil)
        #expect(snapshot.fields["login"] as? String == "unavailable")
    }

    @Test func openAtLoginIsLeftOutUntilMacOSHasSaid() {
        #expect(SettingsSnapshot(mac: "Mac", crashReports: false, floating: false, menuEvents: false).fields["login"] == nil)
    }

    @Test func theAccountIsNamedForHome() {
        #expect(SettingsSnapshot.signedIn(["id": "acct_1", "name": "Sam Lee"], fallback: "Karanvir Kang") == .init(name: "Sam Lee", home: "Sam's home"))
        #expect(SettingsSnapshot.signedIn(["id": "owner"], fallback: "Karanvir Kang") == .init(name: "Karanvir Kang", home: "Karanvir's home"))
        #expect(SettingsSnapshot.signedIn(["id": "acct_2", "name": "  "], fallback: "Karanvir Kang")?.name == "Karanvir Kang")
        #expect(SettingsSnapshot.signedIn([:], fallback: "Karanvir Kang") == nil)
    }

    @Test func settingsSetTurnsOnlyTheNativeSwitches() {
        let home = HomeLink(brain: BrainLink(tools: NodeTools(consent: LocalConsent())))
        var turned: [(SettingsSnapshot.Key, Bool)] = []
        home.setNative = { turned.append(($0, $1)) }
        home.window.onMessage?(["type": "settings.set", "id": "1", "key": "floating", "on": false])
        home.window.onMessage?(["type": "settings.set", "id": "2", "key": "menu_events", "on": true])
        home.window.onMessage?(["type": "settings.set", "id": "3", "key": "sounds", "on": true])
        home.window.onMessage?(["type": "settings.set", "id": "4", "key": "login", "on": "yes"])
        #expect(turned.map(\.0) == [.floating, .menuEvents])
        #expect(turned.map(\.1) == [false, true])
    }

    @Test func theNextEventItemRemembersItsSwitch() {
        let defaults = UserDefaults(suiteName: "SettingsSnapshotTests-\(UUID().uuidString)")!
        let item = NextEventItem(defaults: defaults)
        #expect(item.on)
        item.on = false
        #expect(!NextEventItem(defaults: defaults).on)
    }
}
