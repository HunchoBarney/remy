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
    /// The readback's clock here: a stalled test host can't make a timely row late, or a late one timely.
    let clock = StepClock()

    /// Writes once the readback's clock has moved on by `delay`, as Messages would while Remy is watching.
    func later(_ delay: Duration, _ write: @escaping @Sendable (MessagesFixture) throws -> Void) {
        clock.after(delay) { try? write(self) }
    }

    func exec(_ sql: String) throws {
        try #require(sqlite3_exec(writer, sql, nil, nil, nil) == SQLITE_OK)
    }

    func insert(chat: Int = 1, handle: String = "1", service: String = "iMessage", outgoing: Int = 1, text: String = "'Hello'",
                body: String = "NULL", error: String = "0", sent: Int = 1, date: Int64? = nil) throws {
        let date = date ?? MessagesDelivery.stamp(clock.readback.date())
        try exec("""
            INSERT INTO message (guid, text, attributedBody, handle_id, service, is_from_me, date, error, is_sent)
            VALUES ('\(UUID())', \(text), \(body), \(handle), '\(service)', \(outgoing), \(date), \(error), \(sent));
            INSERT INTO chat_message_join (chat_id, message_id) VALUES (\(chat), last_insert_rowid());
            """)
    }

    /// Upstream Madrid's synthetic archive of an attributed string whose text is “Hello” (MIT, ThirdParty/Madrid).
    static let helloArchive = "X'040B73747265616D747970656481E803840140848484124E5341747472696275746564537472696E67008484084E534F626A656374008592848484084E53537472696E67019484012B0548656C6C6F86840269490109928484840C4E5344696374696F6E6172790094840169019292965F5F6B494D4261736557726974696E67446972656374696F6E4174747269627574654E616D658692848484084E534E756D626572008484074E5356616C7565009484012A848401719DFF86928496961D5F5F6B494D4D657373616765506172744174747269627574654E616D658692849B9C9D9D00868686'"
}

/// A count or flag a send closure changes while the readback runs off the main actor.
final class MessagesBox<Value>: @unchecked Sendable {
    private let lock = NSLock()
    private var stored: Value
    init(_ value: Value) { stored = value }
    var value: Value {
        get {
            lock.lock()
            defer { lock.unlock() }
            return stored
        }
        set {
            lock.lock()
            defer { lock.unlock() }
            stored = newValue
        }
    }
}

/// Time that moves only when the readback sleeps or a test moves it, running each write scheduled for a moment once the
/// clock reaches it.
final class StepClock: Clock, @unchecked Sendable {
    struct Instant: InstantProtocol {
        let offset: Duration
        func advanced(by duration: Duration) -> Instant { Instant(offset: offset + duration) }
        func duration(to other: Instant) -> Duration { other.offset - offset }
        static func < (a: Instant, b: Instant) -> Bool { a.offset < b.offset }
    }

    private let lock = NSLock()
    private let origin = Date()
    private var current = Instant(offset: .zero)
    private var due: [(at: Duration, run: () -> Void)] = []

    var minimumResolution: Duration { .zero }
    var now: Instant {
        lock.lock()
        defer { lock.unlock() }
        return current
    }

    func after(_ delay: Duration, _ run: @escaping () -> Void) {
        lock.lock()
        due.append((current.offset + delay, run))
        lock.unlock()
    }

    func advance(by duration: Duration) { advance(to: now.advanced(by: duration)) }

    /// This clock as the readback reads it.
    var readback: ReadbackClock {
        ReadbackClock(now: { self.now.offset }, sleep: { try await self.sleep(until: self.now.advanced(by: $0), tolerance: nil) },
                      date: { self.origin.addingTimeInterval(self.now.offset / .seconds(1)) })
    }

    func sleep(until deadline: Instant, tolerance: Duration?) async throws {
        try Task.checkCancellation()
        advance(to: deadline)
        await Task.yield()
    }

    private func advance(to instant: Instant) {
        while true {
            lock.lock()
            guard let next = due.indices.filter({ due[$0].at <= instant.offset }).min(by: { due[$0].at < due[$1].at }) else {
                if current < instant { current = instant }
                lock.unlock()
                return
            }
            let event = due.remove(at: next)
            if current.offset < event.at { current = Instant(offset: event.at) }
            lock.unlock()
            event.run()
        }
    }
}

@MainActor
struct MessagesReadbackTests {
    static let quick = MessagesDelivery(window: .milliseconds(900), settle: .milliseconds(150), poll: .milliseconds(30))
    private let quick = MessagesReadbackTests.quick

    private func deliver(_ fixture: MessagesFixture, body: String = "Hello", delivery: MessagesDelivery? = nil,
                         send: @escaping @Sendable () async -> Void) async throws -> MessagesOutcome {
        let route = try #require(try fixture.reader.route(chat: MessagesFixture.chat))
        return await (delivery ?? quick).deliver(body, to: route, reader: fixture.reader, clock: fixture.clock.readback, isCurrent: { true }) {
            await send()
            return true
        }
    }

    @Test func oneNewExactRowIsSentAndIsSentOnce() async throws {
        let fixture = try MessagesFixture()
        try fixture.insert()
        let sends = MessagesBox(0)
        let outcome = try await deliver(fixture) {
            sends.value += 1
            try? fixture.insert()
        }
        #expect(outcome == .confirmed)
        #expect(outcome.spoken == "Sent.")
        #expect(sends.value == 1)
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
        let outcome = try await deliver(fixture) { fixture.later(.milliseconds(250)) { try $0.insert() } }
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
        #expect(try await deliver(inTime) {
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
        let sends = MessagesBox(0)
        let missing = MessagesReadback(path: fixture.folder.appendingPathComponent("absent.db"))
        #expect(await quick.deliver("Hello", to: route, reader: missing, clock: fixture.clock.readback, isCurrent: { true }) { sends.value += 1; return true } == .notSent)
        let moved = MessagesReadback.Route(chat: route.chat, row: route.row, handle: "+15035550101", service: route.service)
        #expect(await quick.deliver("Hello", to: moved, reader: fixture.reader, clock: fixture.clock.readback, isCurrent: { true }) { sends.value += 1; return true } == .notSent)
        #expect(await quick.deliver("Hello", to: route, reader: fixture.reader, clock: fixture.clock.readback, isCurrent: { false }) { sends.value += 1; return true } == .notSent)
        #expect(sends.value == 0)
        #expect(MessagesOutcome.accessDenied.spoken.contains("Full Disk Access"))
        #expect(MessagesOutcome.accessDenied.spoken.hasPrefix("I didn’t send it."))
    }

    @Test func stoppingAfterTheSendIsUnconfirmed() async throws {
        let fixture = try MessagesFixture()
        let current = MessagesBox(true)
        let route = try #require(try fixture.reader.route(chat: MessagesFixture.chat))
        let outcome = await quick.deliver("Hello", to: route, reader: fixture.reader, clock: fixture.clock.readback, isCurrent: { current.value }) {
            try? fixture.insert()
            current.value = false
            return true
        }
        #expect(outcome == .unconfirmed)
    }

    /// JARA-116: Stop or a newer request before the send keeps it from going out; after it, only Stop ends the readback.
    @Test func aRevokedGrantNeverSendsAndStopEndsTheReadback() async throws {
        let fixture = try MessagesFixture()
        let route = try #require(try fixture.reader.route(chat: MessagesFixture.chat))
        let sends = MessagesBox(0)
        for revoke in [{ (grant: MessagesSendGrant) in grant.stop() }, { (grant: MessagesSendGrant) in grant.supersede() }] {
            let grant = MessagesSendGrant()
            revoke(grant)
            #expect(await quick.deliver("Hello", to: route, reader: fixture.reader, clock: fixture.clock.readback, isCurrent: { grant.isCurrent }) {
                guard grant.dispatch() else { return false }
                sends.value += 1
                return true
            } == .notSent)
        }
        let late = MessagesSendGrant()
        let currentAtWriter = MessagesBox(false)
        let lateOutcome = await quick.deliver("Hello", to: route, reader: fixture.reader, clock: fixture.clock.readback, isCurrent: { late.isCurrent }) {
            currentAtWriter.value = late.isCurrent
            late.supersede()
            return late.dispatch()
        }
        #expect(lateOutcome == .notSent, "revoked between the last check and the writer, nothing goes out")
        #expect(currentAtWriter.value)
        #expect(sends.value == 0)

        let superseded = MessagesSendGrant()
        let kept = try MessagesFixture()
        let keptRoute = try #require(try kept.reader.route(chat: MessagesFixture.chat))
        #expect(await quick.deliver("Hello", to: keptRoute, reader: kept.reader, clock: kept.clock.readback, isCurrent: { superseded.isCurrent }) {
            guard superseded.dispatch() else { return false }
            try? kept.insert()
            superseded.supersede()
            return true
        } == .confirmed, "a newer request after the send doesn't hide a readback that's still good")
        #expect(!superseded.dispatch(), "one grant, one send")

        let stopped = MessagesSendGrant()
        let ended = try MessagesFixture()
        let endedRoute = try #require(try ended.reader.route(chat: MessagesFixture.chat))
        #expect(await quick.deliver("Hello", to: endedRoute, reader: ended.reader, clock: ended.clock.readback, isCurrent: { stopped.isCurrent }) {
            guard stopped.dispatch() else { return false }
            try? ended.insert()
            ended.later(.milliseconds(100)) { _ in stopped.stop() }
            return true
        } == .unconfirmed)
    }

    /// JARA-116: a look that first finds the row has to finish inside the window. One that straddles its end isn't timely.
    @Test func aRowFirstFoundByALookThatEndsAfterTheWindowIsUnconfirmed() async throws {
        let fixture = try MessagesFixture()
        let reader = fixture.reader
        let route = try #require(try reader.route(chat: MessagesFixture.chat))
        let mark = try reader.watermark(route)
        let from = MessagesDelivery.stamp(fixture.clock.readback.date()) - 1_000_000_000, through = from + 30_000_000_000
        let delivery = MessagesDelivery(window: .milliseconds(150), settle: .milliseconds(50), poll: .milliseconds(20))
        let looks = MessagesBox(0)
        let look: @Sendable () throws -> MessagesReadback.Snapshot = {
            looks.value += 1
            let found = try reader.snapshot(after: mark, route: route, body: "Hello", from: from, through: through)
            if looks.value == 2 { fixture.clock.advance(by: .milliseconds(300)) }
            return found
        }
        let outcome = await delivery.deliver(clock: fixture.clock.readback, isCurrent: { true }, send: {
            try? fixture.insert()
            return true
        }, look: look)
        #expect(outcome == .unconfirmed)
        #expect(looks.value == 2)
        looks.value = 0
        let timely = try MessagesFixture()
        let timelyReader = timely.reader
        let timelyRoute = try #require(try timelyReader.route(chat: MessagesFixture.chat))
        let timelyMark = try timelyReader.watermark(timelyRoute)
        #expect(await delivery.deliver(clock: timely.clock.readback, isCurrent: { true }, send: {
            try? timely.insert()
            return true
        }, look: {
            try timelyReader.snapshot(after: timelyMark, route: timelyRoute, body: "Hello", from: from, through: through)
        }) == .confirmed, "the same row seen in time is confirmed")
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
