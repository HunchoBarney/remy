#if canImport(Darwin)
import Darwin
#else
import Glibc
#endif
import Dispatch
import Foundation
import SQLite3
import TypedStream

/// A read-only look at Messages' own history (~/Library/Messages/chat.db), the record Remy reads back before it says a
/// text went out (KAR-479), and what typed Chat reads a chat from (ChatTools). Each look opens the database read-only, never waits on a busy one and keeps nothing it read.
/// The schema is Messages' private one, as open-source readers document it, so anything it can't read the expected way
/// counts as not seen.
struct MessagesReadback {
    /// One existing one-on-one chat as Messages stores it: the chat's id (the one its AppleScript names), its row, the
    /// one other person in it and the service their handle uses.
    struct Route: Equatable {
        let chat: String
        let row: Int64
        let handle: String
        let service: String
    }

    enum Failure: Error, Equatable { case accessDenied, unavailable }

    /// The newest message row before a send, in this database file.
    struct Mark: Equatable {
        let row: Int64
        fileprivate let store: Store
    }

    /// What a look found among his outgoing rows after the mark: nothing with this text, one not marked sent yet, one
    /// sent (its row), or something that rules out a clean answer (a second match, an error, a body it can't read).
    enum Snapshot: Equatable { case none, pending, one(Int64), uncertain }

    fileprivate struct Store: Equatable {
        let device: UInt64
        let inode: UInt64
    }

    /// One text in a one-on-one chat, for the person's page in Contacts.
    struct Text: Equatable, Sendable {
        let id: Int64
        let handle: String
        let outgoing: Bool
        let date: Date
        let body: String

        var fields: [String: Any] {
            var fields: [String: Any] = ["id": String(id), "handle": handle, "at": Int(date.timeIntervalSince1970 * 1000), "text": body]
            if outgoing { fields["you"] = true }
            return fields
        }
    }

    static let maxBodyBytes = 16_384
    private static let maxRows = 64
    let path: URL

    static var messages: MessagesReadback {
        MessagesReadback(path: FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Messages/chat.db"))
    }

    /// The chat with this id when it is exactly one chat with exactly one other person; nil otherwise.
    func route(chat: String) throws -> Route? {
        guard !chat.isEmpty else { return nil }
        _ = try store()
        return try open { db in try route(db, chat: chat) }
    }

    /// The newest message row, read only while `route` still names the same chat.
    func watermark(_ route: Route) throws -> Mark {
        let store = try store()
        let row: Int64 = try open { db in
            guard try self.route(db, chat: route.chat) == route else { throw Failure.unavailable }
            return try query(db, "SELECT COALESCE(MAX(ROWID), 0) FROM message") { statement in
                guard sqlite3_step(statement) == SQLITE_ROW, sqlite3_column_type(statement, 0) == SQLITE_INTEGER else { throw failure(db) }
                return sqlite3_column_int64(statement, 0)
            }
        }
        guard try self.store() == store else { throw Failure.unavailable }
        return Mark(row: row, store: store)
    }

    /// His outgoing rows in this chat after the mark, on the route's service, dated within from...through (nanoseconds
    /// since 2001), whose whole text is the body byte for byte.
    func snapshot(after mark: Mark, route: Route, body: String, from: Int64, through: Int64) throws -> Snapshot {
        let expected = Data(body.utf8)
        guard try store() == mark.store, through >= from, !expected.isEmpty, expected.count <= Self.maxBodyBytes else { throw Failure.unavailable }
        let result: Snapshot = try open { db in
            guard try self.route(db, chat: route.chat) == route else { return .uncertain }
            return try query(db, """
                SELECT
                  CASE WHEN length(CAST(m.text AS BLOB)) <= \(Self.maxBodyBytes) THEN CAST(m.text AS BLOB) END,
                  CASE WHEN length(m.attributedBody) <= \(Self.maxBodyBytes) THEN m.attributedBody END,
                  m.error, m.is_sent,
                  (SELECT COUNT(*) FROM chat_message_join WHERE message_id = m.ROWID),
                  m.handle_id, h.id, h.service, m.ROWID, length(CAST(m.text AS BLOB))
                FROM chat_message_join cm JOIN message m ON m.ROWID = cm.message_id
                  LEFT JOIN handle h ON h.ROWID = m.handle_id
                WHERE cm.chat_id = ? AND m.service = ? AND m.is_from_me = 1
                  AND m.ROWID > ? AND m.date >= ? AND m.date <= ?
                ORDER BY m.ROWID LIMIT \(Self.maxRows + 1)
                """, .integer(route.row), .text(route.service), .integer(mark.row), .integer(from), .integer(through)) { statement in
                var rows = 0
                var match: Int64?
                var sent = false
                while true {
                    switch sqlite3_step(statement) {
                    case SQLITE_DONE:
                        guard let match else { return .none }
                        return sent ? .one(match) : .pending
                    case SQLITE_ROW: break
                    default: throw failure(db)
                    }
                    rows += 1
                    guard rows <= Self.maxRows, let actual = Self.body(statement) else { return .uncertain }
                    guard actual == expected else { continue }
                    guard match == nil, sqlite3_column_int64(statement, 4) == 1 else { return .uncertain }
                    guard sqlite3_column_type(statement, 5) == SQLITE_INTEGER else { return .uncertain }
                    if sqlite3_column_int64(statement, 5) != 0 {
                        guard Self.bytes(statement, 6) == Data(route.handle.utf8), Self.bytes(statement, 7) == Data(route.service.utf8) else {
                            return .uncertain
                        }
                    }
                    guard sqlite3_column_type(statement, 2) == SQLITE_INTEGER, sqlite3_column_int64(statement, 2) == 0 else { return .uncertain }
                    match = sqlite3_column_int64(statement, 8)
                    sent = sqlite3_column_type(statement, 3) == SQLITE_INTEGER && sqlite3_column_int64(statement, 3) == 1
                }
            }
        }
        guard try store() == mark.store else { throw Failure.unavailable }
        return result
    }

    /// The newest texts in his one-on-one chats with these handles, newest first. Reactions aren't texts, and one
    /// that can't be read cleanly is left out.
    func latest(with handles: [String], limit: Int = 20) throws -> [Text] {
        _ = try store()
        return try open { db in
            var chats: [Int64: String] = [:]
            for handle in Set(handles.filter { !$0.isEmpty }).prefix(24) {
                try query(db, """
                    SELECT c.ROWID, h.id FROM handle h JOIN chat_handle_join j ON j.handle_id = h.ROWID JOIN chat c ON c.ROWID = j.chat_id
                    WHERE h.id = ? COLLATE NOCASE AND c.guid LIKE '%;-;%' AND (SELECT COUNT(*) FROM chat_handle_join WHERE chat_id = c.ROWID) = 1
                    """, .text(handle)) { statement in
                    while sqlite3_step(statement) == SQLITE_ROW {
                        chats[sqlite3_column_int64(statement, 0)] = Self.bytes(statement, 1).flatMap { String(data: $0, encoding: .utf8) }
                    }
                }
            }
            var found: [Int64: Text] = [:]
            for (chat, handle) in chats {
                try query(db, """
                    SELECT
                      CASE WHEN length(CAST(m.text AS BLOB)) <= \(Self.maxBodyBytes) THEN CAST(m.text AS BLOB) END,
                      CASE WHEN length(m.attributedBody) <= \(Self.maxBodyBytes) THEN m.attributedBody END,
                      m.ROWID, m.is_from_me, m.date, NULL, NULL, NULL, NULL, length(CAST(m.text AS BLOB))
                    FROM chat_message_join cm JOIN message m ON m.ROWID = cm.message_id
                    WHERE cm.chat_id = ? AND COALESCE(m.associated_message_type, 0) = 0
                    ORDER BY cm.message_date DESC LIMIT ?
                    """, .integer(chat), .integer(Int64(limit * 2))) { statement in
                    while sqlite3_step(statement) == SQLITE_ROW {
                        guard let text = Self.body(statement).flatMap({ String(data: $0, encoding: .utf8) }) else { continue }
                        let words = text.replacingOccurrences(of: "\u{FFFC}", with: "").trimmingCharacters(in: .whitespacesAndNewlines)
                        let id = sqlite3_column_int64(statement, 2)
                        found[id] = Text(id: id, handle: handle, outgoing: sqlite3_column_int64(statement, 3) == 1,
                                         date: Date(timeIntervalSinceReferenceDate: Double(sqlite3_column_int64(statement, 4)) / 1e9),
                                         body: words.isEmpty ? "Attachment" : words)
                    }
                }
            }
            return Array(found.values.sorted { ($0.date, $0.id) > ($1.date, $1.id) }.prefix(limit))
        }
    }

    /// A chat as typed Chat finds one to read (ChatTools): a group by the name it was given, a person's by their handle.
    struct Chat: Equatable {
        let row: Int64
        let name: String
        /// Everyone else in it, in order: one handle in a person's chat, several with commas between in a group.
        let handle: String
        let group: Bool
    }

    /// One message, as Chat reads it: `text` is nil when the row holds something Remy can't read.
    struct Line: Equatable {
        let mine: Bool
        let handle: String
        let text: String?
        let date: Date
    }

    func chats() throws -> [Chat] {
        _ = try store()
        return try open { db in
            try query(db, """
                SELECT c.ROWID, c.display_name, c.guid LIKE '%;+;%',
                  (SELECT group_concat(id) FROM (SELECT DISTINCT h.id AS id FROM chat_handle_join j JOIN handle h ON h.ROWID = j.handle_id
                    WHERE j.chat_id = c.ROWID ORDER BY h.id))
                FROM chat c
                """) { statement in
                try rows(db, statement) {
                    Chat(row: sqlite3_column_int64(statement, 0), name: Self.string(statement, 1), handle: Self.string(statement, 3),
                         group: sqlite3_column_int64(statement, 2) != 0)
                }
            }
        }
    }

    /// The newest `count` messages in these chats together, oldest first.
    func recent(in chats: [Int64], count: Int) throws -> [Line] {
        _ = try store()
        let found: [Line] = try open { db in
            try chats.flatMap { chat in
                try query(db, """
                    SELECT CASE WHEN length(CAST(m.text AS BLOB)) <= \(Self.maxBodyBytes) THEN CAST(m.text AS BLOB) END,
                      CASE WHEN length(m.attributedBody) <= \(Self.maxBodyBytes) THEN m.attributedBody END,
                      length(CAST(m.text AS BLOB)), m.is_from_me, h.id, m.date
                    FROM chat_message_join cm JOIN message m ON m.ROWID = cm.message_id LEFT JOIN handle h ON h.ROWID = m.handle_id
                    WHERE cm.chat_id = ? ORDER BY cm.message_date DESC, cm.message_id DESC LIMIT ?
                    """, .integer(chat), .integer(Int64(count))) { statement in
                    try rows(db, statement) {
                        Line(mine: sqlite3_column_int64(statement, 3) == 1, handle: Self.string(statement, 4),
                             text: Self.body(statement, length: 2).flatMap { String(data: $0, encoding: .utf8) },
                             date: Date(timeIntervalSinceReferenceDate: Double(sqlite3_column_int64(statement, 5)) / 1_000_000_000))
                    }
                }.reversed()
            }
        }
        // Each chat's rows are in order already; a stable merge by date keeps them so when two share a time.
        let merged = found.enumerated().sorted { ($0.element.date, $0.offset) < ($1.element.date, $1.offset) }
        return merged.suffix(count).map(\.element)
    }

    private func rows<T>(_ db: OpaquePointer, _ statement: OpaquePointer, _ read: () -> T) throws -> [T] {
        var found: [T] = []
        while true {
            switch sqlite3_step(statement) {
            case SQLITE_ROW: found.append(read())
            case SQLITE_DONE: return found
            default: throw failure(db)
            }
        }
    }

    private static func string(_ statement: OpaquePointer, _ column: Int32) -> String {
        bytes(statement, column).flatMap { String(data: $0, encoding: .utf8) } ?? ""
    }

    private func route(_ db: OpaquePointer, chat: String) throws -> Route? {
        try query(db, """
            SELECT c.ROWID, h.id, h.service, (SELECT COUNT(*) FROM chat_handle_join WHERE chat_id = c.ROWID)
            FROM chat c JOIN chat_handle_join j ON j.chat_id = c.ROWID JOIN handle h ON h.ROWID = j.handle_id
            WHERE c.guid = ? LIMIT 2
            """, .text(chat)) { statement in
            guard sqlite3_step(statement) == SQLITE_ROW else { return nil }
            let row = sqlite3_column_int64(statement, 0)
            let count = sqlite3_column_int64(statement, 3)
            guard let handle = Self.bytes(statement, 1).flatMap({ String(data: $0, encoding: .utf8) }),
                  let service = Self.bytes(statement, 2).flatMap({ String(data: $0, encoding: .utf8) }),
                  !handle.isEmpty, !service.isEmpty, count == 1, sqlite3_step(statement) == SQLITE_DONE else { return nil }
            return Route(chat: chat, row: row, handle: handle, service: service)
        }
    }

    /// The database file's identity, so a file replaced between the mark and a look is never compared with the old one.
    /// Not being allowed to look at it (no Full Disk Access) is accessDenied.
    private func store() throws -> Store {
        var info = stat()
        try path.withUnsafeFileSystemRepresentation { pointer in
            guard let pointer else { throw Failure.unavailable }
            guard lstat(pointer, &info) == 0 else { throw errno == EACCES || errno == EPERM ? Failure.accessDenied : Failure.unavailable }
        }
        guard (info.st_mode & mode_t(S_IFMT)) == mode_t(S_IFREG) else { throw Failure.unavailable }
        return Store(device: UInt64(truncatingIfNeeded: info.st_dev), inode: UInt64(truncatingIfNeeded: info.st_ino))
    }

    private func open<T>(_ use: (OpaquePointer) throws -> T) throws -> T {
        var db: OpaquePointer?
        let status = sqlite3_open_v2(path.path, &db, SQLITE_OPEN_READONLY, nil)
        guard let db else { throw Failure.unavailable }
        defer { sqlite3_close(db) }
        guard status == SQLITE_OK, sqlite3_db_readonly(db, "main") == 1 else { throw failure(db) }
        sqlite3_busy_timeout(db, 0)
        var deadline = DispatchTime.now().uptimeNanoseconds + 250_000_000
        return try withUnsafeMutablePointer(to: &deadline) { pointer in
            sqlite3_progress_handler(db, 1_000, { context in
                guard let context else { return 1 }
                return DispatchTime.now().uptimeNanoseconds >= context.assumingMemoryBound(to: UInt64.self).pointee ? 1 : 0
            }, pointer)
            defer { sqlite3_progress_handler(db, 0, nil, nil) }
            return try use(db)
        }
    }

    private func failure(_ db: OpaquePointer) -> Failure {
        let error = sqlite3_system_errno(db)
        return error == EACCES || error == EPERM ? .accessDenied : .unavailable
    }

    private enum Value {
        case text(String), integer(Int64)
    }

    private func query<T>(_ db: OpaquePointer, _ sql: String, _ values: Value..., consume: (OpaquePointer) throws -> T) throws -> T {
        var statement: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &statement, nil) == SQLITE_OK, let statement else { throw failure(db) }
        defer { sqlite3_finalize(statement) }
        let transient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)
        for (offset, value) in values.enumerated() {
            let index = Int32(offset + 1)
            switch value {
            case .text(let text):
                guard !text.utf8.contains(0), sqlite3_bind_text(statement, index, text, -1, transient) == SQLITE_OK else { throw failure(db) }
            case .integer(let integer):
                guard sqlite3_bind_int64(statement, index, integer) == SQLITE_OK else { throw failure(db) }
            }
        }
        return try consume(statement)
    }

    private static func bytes(_ statement: OpaquePointer, _ column: Int32) -> Data? {
        guard sqlite3_column_type(statement, column) != SQLITE_NULL else { return nil }
        let size = Int(sqlite3_column_bytes(statement, column))
        guard size > 0 else { return Data() }
        guard let pointer = sqlite3_column_blob(statement, column) else { return nil }
        return Data(bytes: pointer, count: size)
    }

    /// The row's whole text: its text column, else the string of the attributed string archived in attributedBody.
    /// Nil when neither reads cleanly.
    private static func body(_ statement: OpaquePointer, length: Int32 = 9) -> Data? {
        guard sqlite3_column_int64(statement, length) <= maxBodyBytes else { return nil }
        if let text = bytes(statement, 0), !text.isEmpty { return text }
        let header: [UInt8] = [4, 11] + Array("streamtyped".utf8) + [0x81, 0xe8, 0x03, 0x84, 1, 0x40, 0x84, 0x84, 0x84]
        guard let archive = bytes(statement, 1), archive.last == 0x86,
              ["NSAttributedString", "NSMutableAttributedString"].contains(where: { archive.starts(with: header + [UInt8($0.utf8.count)] + Array($0.utf8)) }),
              let contents = try? TypedStreamDecoder.decode(archive),
              let text = contents.first?.stringValue, !text.isEmpty else { return nil }
        return Data(text.utf8)
    }
}
