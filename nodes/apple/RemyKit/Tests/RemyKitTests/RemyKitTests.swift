import Foundation
import Testing
@testable import RemyKit

@Test func linkCodesFromTheMacsQR() {
    #expect(AccountAPI.code(in: URL(string: "remy://link?code=K7Q2XP")!) == "K7Q2XP")
    #expect(AccountAPI.code(in: URL(string: "remy://link?code=k7q-2xp")!) == "K7Q2XP")
    #expect(AccountAPI.code(in: URL(string: "https://remy-brain.gokayakusa.workers.dev/link/K7Q2XP")!) == "K7Q2XP")
    #expect(AccountAPI.code(in: URL(string: "remy://elsewhere?code=K7Q2XP")!) == nil)
    #expect(AccountAPI.code(in: URL(string: "remy://link")!) == nil)
}

@Test func deviceLinkFingerprintMatchesTheBrains() {
    let key = "BNcXIWzo2cxIhUAyuOnJTI9ixnFkpWjFqnN8wkp5JeWhAiMkb8rIXW6MXDVZ0UbtcMNXBnqBpSFqXlPmCtTpv2k"
    #expect(SHA256Hex.of(key) == "20e22c6414f2a7c741e3e5bf740c28882e483494bb66af99ad44ed05dde2bb0d")
    #expect(DeviceKey.fingerprint(of: key) == "EDRC-YZAU-6KT4-OQPD")
}

@Test func redeemFailuresKeepTheBrainsCode() throws {
    #expect(throws: AccountAPI.Failure(status: 410, code: "used_up")) {
        try AccountAPI.account(data: Data(#"{"error":"used_up"}"#.utf8), status: 410)
    }
    let account = try AccountAPI.account(data: Data(#"{"account":{"id":"owner"}}"#.utf8), status: 200)
    #expect(account.id == "owner")
}

@Test func feedItemsDecodeLeniently() throws {
    let json = #"{"id":"slack:1","app":"slack","kind":"brand_new","title":"Ship it?","at":1764300000000,"due_at":1764310000000,"from":{"name":"Maya"},"draft":"On it"}"#
    let item = try JSONDecoder().decode(JSONValue.self, from: Data(json.utf8)).decode(FeedItem.self)
    #expect(item.kind == .other)
    #expect(item.dueAt == 1764310000000)
    #expect(item.from?.name == "Maya")
    #expect(item.draft == "On it")
}

@Test func tasksKeepTheirListAndEventsTheirMeetingLink() throws {
    let task = try JSONDecoder().decode(JSONValue.self, from: Data(#"{"id":"todoist:9","list":"todoist:inbox","title":"Pay rent","due_all_day":true}"#.utf8)).decode(TaskItem.self)
    #expect(task.list == "todoist:inbox")
    #expect(task.dueAllDay == true)
    let event = try JSONDecoder().decode(JSONValue.self, from: Data(#"{"id":"g:1","title":"Standup","start":1,"end":2,"place":"Room 4","link":"https://meet.google.com/abc"}"#.utf8)).decode(CalEvent.self)
    #expect(event.link == "https://meet.google.com/abc")
    #expect(event.place == "Room 4")
}
