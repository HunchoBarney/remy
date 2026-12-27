import Foundation
import Testing
@testable import Remy

struct NotesStoreTests {
    private struct Document: Codable, Equatable {
        var id = UUID().uuidString
        var title = "Scratch"
        var body = "First\n\n- [ ] test\n  indented 📝\n"
        var createdAt = 1
        var editedAt = 2
        var version = 0
        var pinned = false
        var trashed = false
        var links = ["event", "task", "code"].map { ["kind": $0, "id": "x", "label": "Test"] }
    }

    private struct Reply: Decodable {
        let note: Document?
        let notes: [Document]?
        let error: String?
        let canDelete: Bool?
        let missing: Bool?
        let deleted: String?
        let version: Int?
    }

    private let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)

    private func send(_ data: Data, as account: String = "A") async throws -> Reply {
        let result = await NotesStore(root: root).handle(data: data, account: account)
        return try JSONDecoder().decode(Reply.self, from: result)
    }

    private func save(_ note: Document, as account: String = "A") async throws -> Reply {
        struct Request: Encodable {
            let op = "save"
            let note: Document
        }
        return try await send(JSONEncoder().encode(Request(note: note)), as: account)
    }

    private func delete(_ note: Document, as account: String = "A") async throws -> Reply {
        struct Request: Encodable {
            let op = "delete"
            let note: Document
        }
        return try await send(JSONEncoder().encode(Request(note: note)), as: account)
    }

    private func list(as account: String = "A") async throws -> Reply {
        try await send(Data(#"{"op":"list"}"#.utf8), as: account)
    }

    private func history(_ id: String, as account: String = "A") async throws -> Reply {
        try await send(JSONEncoder().encode(["op": "history", "id": id]), as: account)
    }

    @Test func defaultNotebookIsASiblingOfCurrentAndLegacyRemovalTargets() {
        let support = root.appending(path: "Library/Application Support", directoryHint: .isDirectory)
        let notebook = NotesStore.defaultRoot(in: support).standardizedFileURL
        #expect(notebook.deletingLastPathComponent().path == support.standardizedFileURL.path)
        #expect(!["remy", "jarvis"].contains(notebook.lastPathComponent.lowercased()))
    }

    @Test func savesAndReopensWithTrashAndRecoverableRevisions() async throws {
        defer { try? FileManager.default.removeItem(at: root) }
        let draft = Document()
        let created = try await save(draft)
        let first = try #require(created.note)
        #expect(first.version == 1)
        #expect(first.createdAt > 2)
        #expect(first.editedAt == first.createdAt)
        #expect(first.id == draft.id.lowercased())
        #expect(first.body == draft.body)
        #expect(first.links == draft.links)

        var change = first
        change.title = "Revised"
        change.body = ""
        change.createdAt = 0
        change.editedAt = 0
        change.trashed = true
        change.pinned = true
        let saved = try await save(change)
        let second = try #require(saved.note)
        #expect(second.version == 2)
        #expect(second.createdAt == first.createdAt)
        #expect(second.editedAt >= first.editedAt)
        #expect(second.trashed && second.pinned)
        #expect(second.title == change.title)
        #expect(second.body.isEmpty)
        #expect(try await list().notes == [second])

        var recover = first
        recover.version = second.version
        let restored = try await save(recover)
        let third = try #require(restored.note)
        #expect(third.version == 3)
        #expect(third.body == draft.body)
        #expect(!third.trashed)
        #expect(try await history(draft.id).notes == [third, second, first])
        #expect(try await list().notes == [third])
    }

    @Test func deletesOnlyTheReviewedTrashedNoteAndItsHistory() async throws {
        defer { try? FileManager.default.removeItem(at: root) }
        #expect(try await list().canDelete == true)
        let first = try await save(Document())
        var keep = try #require(first.note)
        let second = try await save(Document())
        var remove = try #require(second.note)
        #expect(try await delete(remove).error == "conflict")
        keep.trashed = true
        remove.trashed = true
        let a = try await save(keep)
        let b = try await save(remove)
        let trashed = try #require(a.note)
        var restore = trashed
        let reviewed = try #require(b.note)
        #expect(try await delete(reviewed, as: "B").error == "conflict")
        var changed = reviewed
        changed.body = "Different words"
        #expect(try await delete(changed).error == "conflict")
        restore.trashed = false
        let saved = try await save(restore)
        let restored = try #require(saved.note)
        #expect(try await delete(trashed).error == "conflict")
        #expect(try await history(reviewed.id).notes?.count == 2)
        let reply = try await delete(reviewed)
        #expect(reply.deleted == reviewed.id)
        #expect(reply.version == reviewed.version)
        #expect(try await delete(reviewed).error == "conflict")
        #expect(try await list().notes == [restored])
        #expect(try await history(restored.id).notes?.count == 3)
        #expect(try await history(reviewed.id).notes == [])
        #expect(try await save(reviewed).error == "conflict")
    }

    @Test func preflightsEveryRevisionBeforeRemovingEvenOneFile() async throws {
        let files = FileManager.default
        defer { try? files.removeItem(at: root) }
        let initial = try await save(Document())
        let first = try #require(initial.note)
        let other = try await save(Document())
        let foreign = try #require(other.note)
        let second = try await save(first)
        var draft = try #require(second.note)
        draft.trashed = true
        let saved = try await save(draft)
        let reviewed = try #require(saved.note)
        let folder = try #require(try files.contentsOfDirectory(at: root, includingPropertiesForKeys: nil).first)
        let directory = folder.appending(path: reviewed.id)
        let stage = directory.appending(path: ".\(UUID().uuidString)")
        try Data("partial".utf8).write(to: stage)
        var wrong = foreign
        wrong.version = 2
        let older = directory.appending(path: "2.json")
        for invalid in [try JSONEncoder().encode(wrong), Data("unrelated".utf8)] {
            try invalid.write(to: older)
            #expect(try await list().notes?.contains(reviewed) == true)
            #expect(try await delete(reviewed).error == "unavailable")
            #expect(try Data(contentsOf: older) == invalid)
            #expect(try Data(contentsOf: stage) == Data("partial".utf8))
            #expect(files.fileExists(atPath: directory.appending(path: "1.json").path))
            #expect(files.fileExists(atPath: directory.appending(path: "3.json").path))
            #expect(try await history(foreign.id).notes == [foreign])
        }
    }

    @Test func emptyHistoryDoesNotProveTheNoteFolderWasRemoved() async throws {
        let files = FileManager.default
        defer { try? files.removeItem(at: root) }
        let saved = try await save(Document())
        let note = try #require(saved.note)
        let folder = try #require(try files.contentsOfDirectory(at: root, includingPropertiesForKeys: nil).first)
        let directory = folder.appending(path: note.id)
        try files.removeItem(at: directory.appending(path: "1.json"))
        let empty = try await history(note.id)
        #expect(empty.notes == [])
        #expect(empty.missing == false)
        try files.removeItem(at: directory)
        let missing = try await history(note.id)
        #expect(missing.notes == [])
        #expect(missing.missing == true)
    }

    @Test func deletionClearsInterruptedPublishesButDoesNotRemoveUnknownFiles() async throws {
        let files = FileManager.default
        defer { try? files.removeItem(at: root) }
        var draft = Document()
        draft.trashed = true
        let saved = try await save(draft)
        let note = try #require(saved.note)
        let folder = try #require(try files.contentsOfDirectory(at: root, includingPropertiesForKeys: nil).first)
        let directory = folder.appending(path: note.id)
        let revision = directory.appending(path: "1.json")
        let link = directory.appending(path: ".\(UUID().uuidString)")
        let partial = directory.appending(path: ".\(UUID().uuidString)")
        try files.linkItem(at: revision, to: link)
        try Data("partial".utf8).write(to: partial)
        let unknown = directory.appending(path: ".unrelated")
        try Data("leave me".utf8).write(to: unknown)
        #expect(try await delete(note).error == "unavailable")
        #expect(try await list().notes == [note])
        #expect(try Data(contentsOf: unknown) == Data("leave me".utf8))
        try files.removeItem(at: unknown)
        #expect(try await delete(note).deleted == note.id)
        #expect(!files.fileExists(atPath: directory.path))
    }

    @Test func restoreAndDeleteFromDifferentStoresCannotBothWin() async throws {
        defer { try? FileManager.default.removeItem(at: root) }
        var draft = Document()
        draft.trashed = true
        let initial = try await save(draft)
        let reviewed = try #require(initial.note)
        var edit = reviewed
        edit.trashed = false
        let restore = edit
        async let removal = delete(reviewed)
        async let write = save(restore)
        let (removed, saved) = try await (removal, write)
        if let restored = saved.note {
            #expect(removed.error == "conflict")
            #expect(try await list().notes == [restored])
        } else {
            #expect(removed.deleted == reviewed.id)
            #expect(saved.error == "conflict")
            #expect(try await list().notes == [])
        }
    }

    @Test func scopesByHostOnlyAndFailsClosedWithoutAnAccount() async throws {
        defer { try? FileManager.default.removeItem(at: root) }
        var draft = Document()
        let saved = try await save(draft)
        let first = try #require(saved.note)
        for other in ["a", "../A", "B"] {
            let forged = Data(#"{"op":"list","account":"A"}"#.utf8)
            #expect(try await send(forged, as: other).notes == [])
            #expect(try await history(first.id, as: other).notes == [])
            #expect(try await save(first, as: other).error == "conflict")
            draft.body = other
            #expect(try await save(draft, as: other).note?.version == 1)
            #expect(try await list(as: other).notes?.map(\.body) == [other])
        }
        for missing in ["", " \n", String(repeating: "a", count: 121)] {
            #expect(try await list(as: missing).error == "unavailable")
            #expect(try await save(draft, as: missing).error == "unavailable")
        }
        #expect(try await list().notes == [first])
    }

    @Test func competingWritersCannotOverwriteOneAnother() async throws {
        defer { try? FileManager.default.removeItem(at: root) }
        let draft = Document()
        let saved = try await save(draft)
        let first = try #require(saved.note)
        #expect(try await save(draft).error == "conflict")
        var ahead = first
        ahead.version = 5
        #expect(try await save(ahead).error == "conflict")
        let replies = try await withThrowingTaskGroup(of: Reply.self) { group in
            for index in 0..<12 {
                group.addTask {
                    var edit = first
                    edit.body = "Change \(index)"
                    return try await save(edit)
                }
            }
            return try await group.reduce(into: []) { $0.append($1) }
        }
        let winners = replies.compactMap(\.note)
        #expect(winners.count == 1)
        #expect(replies.filter { $0.error == "conflict" }.count == 11)
        #expect(try await save(first).error == "conflict")
        #expect(try await history(first.id).notes == winners + [first])
    }

    @Test func simultaneousCreationAndRollingHistoryPreserveTheLatestTwentyRevisions() async throws {
        defer { try? FileManager.default.removeItem(at: root) }
        let draft = Document()
        async let a = save(draft)
        async let b = save(draft)
        let created = try await [a, b]
        #expect(created.compactMap(\.error) == ["conflict"])
        var current = try #require(created.compactMap(\.note).first)
        var revisions = [current]
        for i in 2...32 {
            current.body = "Revision \(i)"
            let reply = try await save(current)
            current = try #require(reply.note)
            revisions.insert(current, at: 0)
        }
        let other = try await save(Document())
        let second = try #require(other.note)
        #expect(try await history(draft.id).notes == Array(revisions.prefix(20)))
        #expect(try await history(second.id).notes == [second])
        let latest = try await list()
        #expect(latest.notes?.count == 2)
        #expect(latest.notes?.contains(current) == true)
        #expect(latest.notes?.contains(second) == true)
    }

    @Test func largeMarkdownRoundTripsAndHistoryFitsItsDiskBudget() async throws {
        defer { try? FileManager.default.removeItem(at: root) }
        var draft = Document()
        let image = "![sample](data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVQYV2NgAAIAAAUAAarVyFEAAAAASUVORK5CYII=)\n"
        draft.body = image + String(repeating: "x", count: 4 * 1024 * 1024 - image.utf8.count)
        for i in 1...4 {
            draft.title = "Edit \(i)"
            let saved = try await save(draft)
            let current = try #require(saved.note)
            #expect(current.version == i)
            #expect(current.body == draft.body)
            draft.version = current.version
        }
        #expect(try await history(draft.id).notes?.map(\.version) == [4, 3, 2])
        draft.body += "x"
        #expect(try await save(draft).error == "invalid")
        #expect(try await list().notes?.map(\.version) == [4])
    }

    @Test func newestTwoRevisionsSurviveEvenWhenJSONEscapingExceedsTheBudget() async throws {
        defer { try? FileManager.default.removeItem(at: root) }
        var draft = Document()
        draft.body = String(repeating: "\u{0001}", count: 1_500_000)
        for version in 1...3 {
            draft.title = "Revision \(version)"
            let saved = try await save(draft)
            draft.version = try #require(saved.note?.version)
        }
        #expect(try await history(draft.id).notes?.map(\.version) == [3, 2])
    }

    @Test func limitsCountUTF8BytesRatherThanCharacters() async throws {
        defer { try? FileManager.default.removeItem(at: root) }
        var draft = Document()
        draft.title = String(repeating: "📝", count: 256)
        let label = String(repeating: "📝", count: 512)
        draft.links = Array(repeating: ["kind": "code", "id": label, "label": label], count: 128)
        #expect(try await save(draft).note?.version == 1)
        draft.title += "a"
        #expect(try await save(draft).error == "invalid")
        draft.title = ""
        draft.links.append(["kind": "task", "id": "x", "label": "label"])
        #expect(try await save(draft).error == "invalid")
        draft.links = [["kind": "event", "id": label + "x", "label": label]]
        #expect(try await save(draft).error == "invalid")
        draft.links = [["kind": "event", "id": "x", "label": label + "x"]]
        #expect(try await save(draft).error == "invalid")
    }

    @Test func filesArePrivateAndIncompleteWritesNeverReplaceSavedContent() async throws {
        let files = FileManager.default
        defer { try? files.removeItem(at: root) }
        try files.createDirectory(at: root, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o755])
        let reply = try await save(Document())
        let first = try #require(reply.note)
        let scope = try #require(try files.contentsOfDirectory(at: root, includingPropertiesForKeys: nil).first)
        let directory = scope.appending(path: first.id)
        for folder in [root, scope, directory] {
            let attributes = try files.attributesOfItem(atPath: folder.path)
            #expect(attributes[.posixPermissions] as? Int == 0o700)
        }
        let children = try files.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)
        #expect(children.count == 1)
        let file = try #require(children.first)
        let attributes = try files.attributesOfItem(atPath: file.path)
        #expect(attributes[.posixPermissions] as? Int == 0o600)

        let partial = Data("{".utf8)
        try partial.write(to: directory.appending(path: ".interrupted"))
        #expect(try await list().notes == [first])
        try partial.write(to: file)
        #expect(try await list().error == "unavailable")
        #expect(try await history(first.id).error == "unavailable")
        #expect(try await save(first).error == "unavailable")
        #expect(try Data(contentsOf: file) == partial)
    }

    @Test func symlinkedAccountCannotReadOrChangeAnotherAccount() async throws {
        let files = FileManager.default
        defer { try? files.removeItem(at: root) }
        let draft = Document()
        let saved = try await save(draft)
        let first = try #require(saved.note)
        let scope = try #require(try files.contentsOfDirectory(at: root, includingPropertiesForKeys: nil).first)
        #expect(try await list(as: "B").notes == [])
        let folders = try files.contentsOfDirectory(at: root, includingPropertiesForKeys: nil)
        let other = try #require(folders.first { $0 != scope })
        try files.removeItem(at: other)
        try files.createSymbolicLink(at: other, withDestinationURL: scope)
        #expect(try await list(as: "B").error == "unavailable")
        #expect(try await history(first.id, as: "B").error == "unavailable")
        #expect(try await save(first, as: "B").error == "unavailable")
        #expect(try await list().notes == [first])
    }

    @Test func rejectsMalformedRequestsWithoutMutatingDocuments() async throws {
        defer { try? FileManager.default.removeItem(at: root) }
        for text in ["{", "[]", "{}", #"{"op":"delete"}"#, #"{"op":"save","note":{}}"#,
                     #"{"op":"history","id":"../"}"#, #"{"op":"history"}"#] {
            #expect(try await send(Data(text.utf8)).error == "invalid")
        }
        var draft = Document()
        draft.links[0]["kind"] = "other"
        #expect(try await save(draft).error == "invalid")
        draft.links = []
        draft.version = -1
        #expect(try await save(draft).error == "invalid")
        draft.version = 0
        draft.id = "../"
        #expect(try await save(draft).error == "invalid")
        #expect(try await list().notes == [])
    }
}
