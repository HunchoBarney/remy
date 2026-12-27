import Contacts
import Foundation
import Testing
@testable import Remy

/// What a person's page in Contacts asks the Mac for: links it can open, and his last texts with them.
struct ContactsPageTests {
    @Test func contactsAccessBeforeReadingAnyCards() {
        #expect(HomeContacts.access(.notDetermined) == .off)
        #expect(HomeContacts.access(.denied) == .denied)
        #expect(HomeContacts.access(.restricted) == .restricted)
        #expect(HomeContacts.access(.authorized) == .ready)
    }

    @Test func opensOnlyTheLinksAPressCanAskFor() {
        #expect(ContactLink.url("call", to: "+15035550100")?.absoluteString == "tel:+15035550100")
        #expect(ContactLink.url("facetime", to: "+15035550100")?.absoluteString == "facetime:+15035550100")
        #expect(ContactLink.url("facetime-audio", to: "5035550100")?.absoluteString == "facetime-audio:5035550100")
        #expect(ContactLink.url("message", to: "+15035550100")?.absoluteString == "imessage:+15035550100")
        #expect(ContactLink.url("message", to: "sam@example.com")?.scheme == "imessage")
        #expect(ContactLink.url("settings", to: "https://example.com")?.scheme == "x-apple.systempreferences")
        #expect(ContactLink.url("card", to: "0C5B1F6E-33A1-4D0B-9A1E-2F1C7F0A9B11:ABPerson")?.absoluteString == "addressbook://0C5B1F6E-33A1-4D0B-9A1E-2F1C7F0A9B11%3AABPerson?edit")
        for to in [nil, "", "a/b", "a?b", "a:b", "a%2Fb", "//example.com", "a\n"] { #expect(ContactLink.url("card", to: to) == nil) }
        for how in ["", "open", "tel", "https", "file"] { #expect(ContactLink.url(how, to: "+15035550100") == nil) }
        for to in [nil, "", "*72", "#31#5035550100", "+1503555010,,9", "+1 503 555 0100", "5035550100\n", "5035550100?body=hi", "//example.com", "sam@example.com"] {
            #expect(ContactLink.url("call", to: to) == nil)
        }
        for to in ["sam@example.com?body=hi", "sam@example.com&x=1", "a b@example.com", "sam@example.com\n", "sam"] {
            #expect(ContactLink.url("message", to: to) == nil)
        }
    }

    private func fixture() throws -> MessagesFixture {
        let messages = try MessagesFixture()
        try messages.exec("ALTER TABLE message ADD COLUMN associated_message_type INTEGER DEFAULT 0")
        return messages
    }

    private func dated(_ messages: MessagesFixture) throws {
        try messages.exec("UPDATE chat_message_join SET message_date = (SELECT date FROM message WHERE ROWID = message_id)")
    }

    @Test func readsTheNewestTextsWithOnePersonAcrossTheirHandles() throws {
        let messages = try fixture()
        try messages.exec("""
            INSERT INTO chat (guid, service_name) VALUES ('iMessage;-;sam@example.com', 'iMessage');
            INSERT INTO handle (id, service) VALUES ('sam@example.com', 'iMessage');
            INSERT INTO chat_handle_join VALUES (4, 3);
            """)
        try messages.insert(outgoing: 0, text: "'First'", date: 1_000_000_000)
        try messages.insert(chat: 4, handle: "3", outgoing: 1, text: "'By email'", date: 2_000_000_000)
        try messages.insert(outgoing: 0, text: "NULL", body: MessagesFixture.helloArchive, date: 3_000_000_000)
        try messages.insert(chat: 2, handle: "2", outgoing: 0, text: "'Someone else'", date: 4_000_000_000)
        try messages.insert(chat: 3, outgoing: 0, text: "'In a group'", date: 5_000_000_000)
        try messages.insert(outgoing: 0, text: "'Loved “First”'", date: 6_000_000_000)
        try messages.exec("UPDATE message SET associated_message_type = 2000 WHERE text LIKE 'Loved%'")
        try messages.insert(outgoing: 0, text: "'\u{FFFC}'", date: 7_000_000_000)
        try dated(messages)
        let texts = try messages.reader.latest(with: ["+15035550100", "SAM@example.com"])
        #expect(texts.map(\.body) == ["Attachment", "Hello", "By email", "First"])
        #expect(texts.map(\.outgoing) == [false, false, true, false])
        #expect(texts.map(\.handle) == ["+15035550100", "+15035550100", "sam@example.com", "+15035550100"])
        #expect(texts.last?.fields["at"] as? Int == 978_307_201_000)
        #expect(try messages.reader.latest(with: ["+15035550199"]).isEmpty)
        #expect(try messages.reader.latest(with: []).isEmpty)
    }

    @Test func keepsToTheNewestTwenty() throws {
        let messages = try fixture()
        for index in 1...50 { try messages.insert(outgoing: 0, text: "'\(index)'", date: Int64(index) * 1_000_000_000) }
        try dated(messages)
        #expect(try messages.reader.latest(with: ["+15035550100"]).map(\.body) == (31...50).reversed().map(String.init))
    }

    @Test func aMissingDatabaseIsAFailureNotAnEmptyChat() {
        let reader = MessagesReadback(path: FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString))
        #expect(throws: MessagesReadback.Failure.unavailable) { try reader.latest(with: ["+15035550100"]) }
    }
}
