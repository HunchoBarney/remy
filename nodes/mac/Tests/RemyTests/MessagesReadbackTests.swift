import Foundation
import SQLite3
import Testing
@testable import Remy

/// A scratch database with the tables and columns MessagesReadback reads, in WAL mode like Messages' own, kept open
/// by a writer the way Messages keeps it. Synthetic rows only. Its one connection is SQLite's serialized kind, so a
/// delayed write may come from another task.
final class MessagesFixture: @unchecked Sendable {
    static let chat = "any;-;+15035550100"
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    let database: URL
    private let writer: OpaquePointer

    init() throws {
        database = folder.appendingPathComponent("chat.db")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: false)
        var db: OpaquePointer?
        let code = sqlite3_open_v2(database.path, &db, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE, nil)
        writer = try #require(db)
        try #require(code == SQLITE_OK)
        try exec("""
            PRAGMA journal_mode=WAL;
            CREATE TABLE chat (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT UNIQUE NOT NULL, service_name TEXT);
            CREATE TABLE handle (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL, service TEXT NOT NULL);
            CREATE TABLE chat_handle_join (chat_id INTEGER, handle_id INTEGER);
            CREATE TABLE chat_message_join (chat_id INTEGER, message_id INTEGER, message_date INTEGER DEFAULT 0);
            CREATE TABLE message (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT UNIQUE NOT NULL, text TEXT, attributedBody BLOB,
                                  handle_id INTEGER DEFAULT 0, service TEXT, is_from_me INTEGER DEFAULT 0, date INTEGER,
                                  error INTEGER DEFAULT 0, is_sent INTEGER DEFAULT 0, is_delivered INTEGER DEFAULT 0);
            INSERT INTO chat (guid, service_name) VALUES ('any;-;+15035550100', 'iMessage'), ('any;-;+15035550101', 'iMessage'),
                                                         ('any;+;chat42', 'iMessage');
            INSERT INTO handle (id, service) VALUES ('+15035550100', 'iMessage'), ('+15035550101', 'iMessage');
            INSERT INTO chat_handle_join VALUES (1, 1), (2, 2), (3, 1), (3, 2);
            """)
    }

    deinit {
        sqlite3_close(writer)
        try? FileManager.default.removeItem(at: folder)
    }

    var reader: MessagesReadback { MessagesReadback(path: database) }

    /// Writes after `delay`, off the main actor, as Messages would while Remy is watching.
    func later(_ delay: Duration, _ write: @escaping @Sendable (MessagesFixture) throws -> Void) {
        Task.detached {
            try await Task.sleep(for: delay)
            try write(self)
        }
    }

    func exec(_ sql: String) throws {
        try #require(sqlite3_exec(writer, sql, nil, nil, nil) == SQLITE_OK)
    }

    func insert(chat: Int = 1, handle: String = "1", service: String = "iMessage", outgoing: Int = 1, text: String = "'Hello'",
                body: String = "NULL", error: String = "0", sent: Int = 1, date: Int64? = nil) throws {
        let date = date ?? MessagesDelivery.stamp(Date())
        try exec("""
            INSERT INTO message (guid, text, attributedBody, handle_id, service, is_from_me, date, error, is_sent)
            VALUES ('\(UUID())', \(text), \(body), \(handle), '\(service)', \(outgoing), \(date), \(error), \(sent));
            INSERT INTO chat_message_join (chat_id, message_id) VALUES (\(chat), last_insert_rowid());
            """)
    }

    /// Upstream Madrid's synthetic archive of an attributed string whose text is “Hello” (MIT, ThirdParty/Madrid).
    static let helloArchive = "X'040B73747265616D747970656481E803840140848484124E5341747472696275746564537472696E67008484084E534F626A656374008592848484084E53537472696E67019484012B0548656C6C6F86840269490109928484840C4E5344696374696F6E6172790094840169019292965F5F6B494D4261736557726974696E67446972656374696F6E4174747269627574654E616D658692848484084E534E756D626572008484074E5356616C7565009484012A848401719DFF86928496961D5F5F6B494D4D657373616765506172744174747269627574654E616D658692849B9C9D9D00868686'"
}

@MainActor
struct MessagesReadbackTests {
    static let quick = MessagesDelivery(window: .milliseconds(900), settle: .milliseconds(150), poll: .milliseconds(30))
    /// For a row that must be seen within the window after a delay: room for a busy test host's main actor.
    static let patient = MessagesDelivery(window: .seconds(4), settle: .milliseconds(150), poll: .milliseconds(30))
    private let quick = MessagesReadbackTests.quick

    private func deliver(_ fixture: MessagesFixture, body: String = "Hello", delivery: MessagesDelivery? = nil,
                         send: @escaping () async -> Void) async throws -> MessagesOutcome {
        let route = try #require(try fixture.reader.route(chat: MessagesFixture.chat))
        return await (delivery ?? quick).deliver(body, to: route, reader: fixture.reader, isCurrent: { true }, send: send)
    }

    @Test func oneNewExactRowIsSentAndIsSentOnce() async throws {
        let fixture = try MessagesFixture()
        try fixture.insert()
        var sends = 0
        let outcome = try await deliver(fixture) {
            sends += 1
            try? fixture.insert()
        }
        #expect(outcome == .confirmed)
        #expect(outcome.spoken == "Sent.")
        #expect(sends == 1)
    }

    @Test func theRouteIsTheOneChatWithOnePerson() throws {
        let fixture = try MessagesFixture()
        #expect(try fixture.reader.route(chat: MessagesFixture.chat)
            == MessagesReadback.Route(chat: MessagesFixture.chat, row: 1, handle: "+15035550100", service: "iMessage"))
        #expect(try fixture.reader.route(chat: "any;+;chat42") == nil, "a group is never a person's chat")
        #expect(try fixture.reader.route(chat: "any;-;+15035550199") == nil)
    }

    @Test func aBodyOnlyInAttributedBodyIsReadWhole() async throws {
        let fixture = try MessagesFixture()
        let outcome = try await deliver(fixture) { try? fixture.insert(text: "NULL", body: MessagesFixture.helloArchive) }
        #expect(outcome == .confirmed)
        let wrong = try MessagesFixture()
        #expect(try await deliver(wrong, body: "Hell") { try? wrong.insert(text: "NULL", body: MessagesFixture.helloArchive) } == .unconfirmed,
                "a prefix of the archived text is not the text")
    }

    @Test func aSecondIdenticalRowIsUnconfirmed() async throws {
        let fixture = try MessagesFixture()
        let outcome = try await deliver(fixture) {
            try? fixture.insert()
            fixture.later(.milliseconds(40)) { try $0.insert() }
        }
        #expect(outcome == .unconfirmed)
        let lateDuplicate = try MessagesFixture()
        #expect(try await deliver(lateDuplicate) {
            try? lateDuplicate.insert()
            lateDuplicate.later(.milliseconds(550)) { try $0.insert() }
        } == .unconfirmed, "a duplicate anywhere in the window rules the send out")
        #expect(!outcome.spoken.contains("Sent"))
    }

    /// A duplicate after the window but within `settle` of the first sighting still rules the send out.
    @Test func aDuplicateWhileTheRowSettlesIsUnconfirmed() async throws {
        let slowSettle = MessagesDelivery(window: .milliseconds(600), settle: .milliseconds(600), poll: .milliseconds(20))
        let fixture = try MessagesFixture()
        #expect(try await deliver(fixture, delivery: slowSettle) {
            fixture.later(.milliseconds(450)) { try $0.insert() }
            fixture.later(.milliseconds(800)) { try $0.insert() }
        } == .unconfirmed)
    }

    @Test func aRowThatChangesOrJoinsAnotherChatIsUnconfirmed() async throws {
        let replaced = try MessagesFixture()
        #expect(try await deliver(replaced) {
            try? replaced.insert()
            replaced.later(.milliseconds(300)) { fixture in
                try fixture.exec("DELETE FROM chat_message_join; DELETE FROM message;")
                try fixture.insert()
            }
        } == .unconfirmed, "a different row than the one first seen")
        let shared = try MessagesFixture()
        #expect(try await deliver(shared) {
            try? shared.insert()
            try? shared.exec("INSERT INTO chat_message_join (chat_id, message_id) VALUES (2, (SELECT MAX(ROWID) FROM message));")
        } == .unconfirmed, "a row in two chats")
    }

    @Test func aChatThatGainsAPersonAfterTheSendIsUnconfirmed() async throws {
        let fixture = try MessagesFixture()
        #expect(try await deliver(fixture) {
            try? fixture.insert()
            fixture.later(.milliseconds(300)) { try $0.exec("INSERT INTO chat_handle_join VALUES (1, 2);") }
        } == .unconfirmed)
    }

    @Test func aDatabaseReplacedAfterTheMarkIsNeverReadAsTheSame() async throws {
        let fixture = try MessagesFixture()
        let next = fixture.folder.appendingPathComponent("next.db")
        #expect(try await deliver(fixture) {
            try? fixture.insert()
            try? fixture.exec("VACUUM INTO '\(next.path)';")
            var db: OpaquePointer?
            _ = sqlite3_open_v2(next.path, &db, SQLITE_OPEN_READWRITE, nil)
            _ = sqlite3_exec(db, "PRAGMA journal_mode=DELETE;", nil, nil, nil)
            sqlite3_close(db)
            for suffix in ["", "-wal", "-shm"] {
                let old = URL(fileURLWithPath: fixture.database.path + suffix)
                try? FileManager.default.moveItem(at: old, to: URL(fileURLWithPath: old.path + ".old"))
            }
            try? FileManager.default.moveItem(at: next, to: fixture.database)
        } == .unconfirmed)
    }

    @Test func aRowThatArrivesLateInTheWindowIsConfirmed() async throws {
        let fixture = try MessagesFixture()
        let outcome = try await deliver(fixture, delivery: Self.patient) { fixture.later(.milliseconds(250)) { try $0.insert() } }
        #expect(outcome == .confirmed)
    }

    /// JARA-116: a row Messages marks sent only after the window isn't a timely readback.
    @Test func aRowMarkedSentOnlyAfterTheWindowIsUnconfirmed() async throws {
        let fixture = try MessagesFixture()
        let outcome = try await deliver(fixture) {
            try? fixture.insert(sent: 0)
            fixture.later(.milliseconds(1_300)) { try $0.exec("UPDATE message SET is_sent = 1") }
        }
        #expect(outcome == .unconfirmed)
        let inTime = try MessagesFixture()
        #expect(try await deliver(inTime, delivery: Self.patient) {
            try? inTime.insert(sent: 0)
            inTime.later(.milliseconds(200)) { try $0.exec("UPDATE message SET is_sent = 1") }
        } == .confirmed)
    }

    @Test func noRowOrOnlyRowsThatDontMatchAreUnconfirmed() async throws {
        let fixture = try MessagesFixture()
        let outcome = try await deliver(fixture) {
            try? fixture.insert(chat: 2, handle: "2")
            try? fixture.insert(service: "SMS")
            try? fixture.insert(outgoing: 0)
            try? fixture.insert(text: "'Hello!'")
            try? fixture.insert(text: "'hello'")
            try? fixture.insert(date: 1)
        }
        #expect(outcome == .unconfirmed)
    }

    @Test func anErrorAWrongOrMissingHandleOrAnUnreadableBodyIsUnconfirmed() async throws {
        for row in [(handle: "1", error: "1", body: "NULL", text: "'Hello'"), (handle: "1", error: "NULL", body: "NULL", text: "'Hello'"),
                    (handle: "2", error: "0", body: "NULL", text: "'Hello'"), (handle: "NULL", error: "0", body: "NULL", text: "'Hello'"),
                    (handle: "'x'", error: "0", body: "NULL", text: "'Hello'"), (handle: "1", error: "0", body: "X'010203'", text: "NULL")] {
            let fixture = try MessagesFixture()
            let outcome = try await deliver(fixture) {
                try? fixture.insert(handle: row.handle, text: row.text, body: row.body, error: row.error)
            }
            #expect(outcome == .unconfirmed, "\(row)")
        }
    }

    @Test func anIdenticalRowFromBeforeTheSendIsNotTheSend() async throws {
        let fixture = try MessagesFixture()
        try fixture.insert()
        try fixture.insert()
        #expect(try await deliver(fixture) {} == .unconfirmed)
    }

    @Test func withoutAReadableDatabaseNothingIsSent() async throws {
        let fixture = try MessagesFixture()
        let route = try #require(try fixture.reader.route(chat: MessagesFixture.chat))
        var sends = 0
        let missing = MessagesReadback(path: fixture.folder.appendingPathComponent("absent.db"))
        #expect(await quick.deliver("Hello", to: route, reader: missing, isCurrent: { true }) { sends += 1 } == .notSent)
        let moved = MessagesReadback.Route(chat: route.chat, row: route.row, handle: "+15035550101", service: route.service)
        #expect(await quick.deliver("Hello", to: moved, reader: fixture.reader, isCurrent: { true }) { sends += 1 } == .notSent)
        #expect(await quick.deliver("Hello", to: route, reader: fixture.reader, isCurrent: { false }) { sends += 1 } == .notSent)
        #expect(sends == 0)
        #expect(MessagesOutcome.accessDenied.spoken.contains("Full Disk Access"))
        #expect(MessagesOutcome.accessDenied.spoken.hasPrefix("I didn’t send it."))
    }

    @Test func stoppingAfterTheSendIsUnconfirmed() async throws {
        let fixture = try MessagesFixture()
        var current = true
        let route = try #require(try fixture.reader.route(chat: MessagesFixture.chat))
        let outcome = await quick.deliver("Hello", to: route, reader: fixture.reader, isCurrent: { current }) {
            try? fixture.insert()
            current = false
        }
        #expect(outcome == .unconfirmed)
    }

    @Test func aSpokenTextGivesTheRecipientAndTheWholeMessage() {
        #expect(MessagesRequest.parse("Text Harbor saying Blue lantern, wait for the second bell.")
            == MessagesRequest(recipient: "Harbor", body: "Blue lantern, wait for the second bell."))
        #expect(MessagesRequest.parse("Hey Remy, text Sam Lee, saying I'm saying hi!")
            == MessagesRequest(recipient: "Sam Lee", body: "I'm saying hi!"))
        #expect(MessagesRequest.parse("Send a message to Mom saying See you?") == MessagesRequest(recipient: "Mom", body: "See you?"))
        #expect(MessagesRequest.parse("please text Jo saying Café") == MessagesRequest(recipient: "Jo", body: "Café"))
        for other in ["Don't text Sam saying hi", "Text Sam", "Text Sam saying ", "Text saying hi", "What did Sam text saying hi",
                      "Text the person I met at the cafe yesterday saying hi", "Text Sam? saying hi"] {
            #expect(MessagesRequest.parse(other) == nil, "\(other)")
        }
    }
}
