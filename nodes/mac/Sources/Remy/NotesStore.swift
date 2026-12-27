import Foundation
#if canImport(Darwin)
import Darwin
#else
import Glibc
#endif

actor NotesStore {
    private struct Note: Codable, Equatable {
        struct Link: Codable, Equatable {
            enum Kind: String, Codable { case event, task, code }
            let kind: Kind
            let id: String
            let label: String
        }

        var id: String
        let title: String
        let body: String
        var createdAt: Int
        var editedAt: Int
        var version: Int
        let pinned: Bool
        let trashed: Bool
        let links: [Link]

        var isValid: Bool {
            version >= 0 && version < 9_007_199_254_740_991 &&
            title.utf8.count <= 1024 && body.utf8.count <= 4 * 1024 * 1024 &&
            links.count <= 128 && links.allSatisfy { $0.id.utf8.count <= 2048 && $0.label.utf8.count <= 2048 }
        }
    }

    private struct Request: Decodable {
        enum Operation: String, Decodable { case list, history, save, delete }
        let op: Operation
        let id: String?
        let note: Note?
    }

    private struct ListReply: Encodable {
        let notes: [Note]
        let canDelete = true
    }

    private struct HistoryReply: Encodable {
        let notes: [Note]
        let missing: Bool
    }

    private struct DeleteReply: Encodable {
        let deleted: String
        let version: Int
    }

    private enum Failure: String, Error {
        case conflict, invalid, unavailable

        var response: Data { Data(#"{"error":"\#(rawValue)"}"#.utf8) }
    }

    private let root: URL
    private let files = FileManager.default

    static func defaultRoot(in applicationSupport: URL) -> URL {
        applicationSupport.appending(path: "Remy Notes", directoryHint: .isDirectory)
    }

    init(root: URL) {
        self.root = root
    }

    func handle(data: Data, account: String) async -> Data {
        guard root.isFileURL, account.utf8.count <= 120,
              !account.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        else { return Failure.unavailable.response }
        guard data.count <= 32 * 1024 * 1024, let request = try? JSONDecoder().decode(Request.self, from: data)
        else { return Failure.invalid.response }

        do {
            let scope = account.utf8.map { String(format: "%02x", $0) }.joined()
            let folder = root.appending(path: scope)
            try prepareDirectory(root)
            try prepareDirectory(folder)
            let lock = open(folder.path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
            guard lock >= 0 else { throw Failure.unavailable }
            defer { close(lock) }
            guard flock(lock, LOCK_EX) == 0 else { throw Failure.unavailable }
            let encoder = JSONEncoder()
            encoder.outputFormatting = [.withoutEscapingSlashes]
            switch request.op {
            case .list:
                var notes: [Note] = []
                for id in try entries(folder) {
                    guard canonicalID(id) == id else { throw Failure.unavailable }
                    let directory = folder.appending(path: id)
                    if let version = try revisions(directory).first {
                        notes.append(try read(directory, version: version))
                    }
                }
                notes.sort { $0.editedAt == $1.editedAt ? $0.id < $1.id : $0.editedAt > $1.editedAt }
                return try encoder.encode(ListReply(notes: notes))
            case .delete:
                guard let note = request.note, canonicalID(note.id) == note.id, note.version > 0, note.isValid
                else { throw Failure.invalid }
                let reply = try encoder.encode(DeleteReply(deleted: note.id, version: note.version))
                try delete(note, in: folder)
                return reply
            case .history:
                guard let id = canonicalID(request.id) else { throw Failure.invalid }
                let directory = folder.appending(path: id)
                let missing = try !entries(folder).contains(id)
                let versions = try missing ? [] : revisions(directory)
                let notes = try versions.map { try read(directory, version: $0) }
                return try encoder.encode(HistoryReply(notes: notes, missing: missing))
            case .save:
                guard var note = request.note, let id = canonicalID(note.id), note.isValid
                else { throw Failure.invalid }
                note.id = id
                let directory = folder.appending(path: id)
                if note.version > 0, !files.fileExists(atPath: directory.path) { throw Failure.conflict }
                try prepareDirectory(directory)
                let versions = try revisions(directory)
                let current = versions.first ?? 0
                guard note.version == current else { throw Failure.conflict }
                let now = Int(Date().timeIntervalSince1970 * 1000)
                let previous = current == 0 ? nil : try read(directory, version: current)
                note.createdAt = previous?.createdAt ?? now
                note.editedAt = max(now, (previous?.editedAt ?? 0) + 1)
                note.version = current + 1
                let reply = try encoder.encode(["note": note])
                try publish(encoder.encode(note), at: revisionFile(directory, note.version))
                try? trim([note.version] + versions, in: directory)
                return reply
            }
        } catch let error as Failure {
            return error.response
        } catch {
            return Failure.unavailable.response
        }
    }

    private func delete(_ reviewed: Note, in folder: URL) throws {
        let directory = folder.appending(path: reviewed.id)
        guard files.fileExists(atPath: directory.path) else { throw Failure.conflict }
        let versions = try revisions(directory)
        guard let newest = versions.first, newest == reviewed.version,
              reviewed.trashed, try read(directory, version: newest) == reviewed
        else { throw Failure.conflict }

        let staged = try files.contentsOfDirectory(atPath: directory.path).filter { $0.hasPrefix(".") }.map { name in
            guard canonicalID(String(name.dropFirst())) != nil else { throw Failure.unavailable }
            return directory.appending(path: name)
        }
        for version in versions.dropFirst() { _ = try read(directory, version: version) }
        for file in staged { _ = try size(file) }
        let targets = staged + versions.reversed().map { revisionFile(directory, $0) }
        for file in targets {
            guard unlink(file.path) == 0 else { throw Failure.unavailable }
        }
        guard rmdir(directory.path) == 0 else { throw Failure.unavailable }
    }

    private func canonicalID(_ value: String?) -> String? {
        guard let value, value.utf8.count == 36 else { return nil }
        return UUID(uuidString: value)?.uuidString.lowercased()
    }

    private func prepareDirectory(_ url: URL) throws {
        let permissions: [FileAttributeKey: Any] = [.posixPermissions: 0o700]
        try files.createDirectory(at: url, withIntermediateDirectories: true, attributes: permissions)
        let attributes = try files.attributesOfItem(atPath: url.path)
        guard attributes[.type] as? FileAttributeType == .typeDirectory else { throw Failure.unavailable }
        if attributes[.posixPermissions] as? Int != 0o700 {
            try files.setAttributes(permissions, ofItemAtPath: url.path)
        }
    }

    private func entries(_ url: URL) throws -> [String] {
        try files.contentsOfDirectory(atPath: url.path).filter { !$0.hasPrefix(".") }
    }

    private func revisions(_ directory: URL) throws -> [Int] {
        let attributes = try files.attributesOfItem(atPath: directory.path)
        guard attributes[.type] as? FileAttributeType == .typeDirectory else { throw Failure.unavailable }
        let versions = try entries(directory).map { name in
            guard let version = Int(name.dropLast(".json".count)), version > 0,
                  name == "\(version).json" else { throw Failure.unavailable }
            return version
        }.sorted(by: >)
        if let newest = versions.first, let oldest = versions.last, newest - oldest != versions.count - 1 {
            throw Failure.unavailable
        }
        return versions
    }

    private func revisionFile(_ directory: URL, _ version: Int) -> URL {
        directory.appending(path: "\(version).json")
    }

    private func size(_ file: URL) throws -> Int {
        let attributes = try files.attributesOfItem(atPath: file.path)
        guard attributes[.type] as? FileAttributeType == .typeRegular,
              let bytes = attributes[.size] as? Int, bytes <= 32 * 1024 * 1024
        else { throw Failure.unavailable }
        return bytes
    }

    private func read(_ directory: URL, version: Int) throws -> Note {
        let file = revisionFile(directory, version)
        _ = try size(file)
        let note = try JSONDecoder().decode(Note.self, from: Data(contentsOf: file))
        guard note.isValid, note.id == directory.lastPathComponent, note.version == version,
              note.createdAt > 0, note.editedAt >= note.createdAt, note.editedAt < Int.max
        else { throw Failure.unavailable }
        return note
    }

    private func publish(_ data: Data, at destination: URL) throws {
        let staged = destination.deletingLastPathComponent().appending(path: ".\(UUID().uuidString)")
        guard files.createFile(atPath: staged.path, contents: nil, attributes: [.posixPermissions: 0o600])
        else { throw Failure.unavailable }
        defer { try? files.removeItem(at: staged) }
        let file = try FileHandle(forWritingTo: staged)
        defer { try? file.close() }
        try file.write(contentsOf: data)
        try file.synchronize()
        do {
            try files.linkItem(at: staged, to: destination)
        } catch CocoaError.fileWriteFileExists {
            throw Failure.conflict
        }
    }

    private func trim(_ versions: [Int], in directory: URL) throws {
        var remaining = 16 * 1024 * 1024
        var obsolete: [URL] = []
        for (index, version) in versions.enumerated() {
            let file = revisionFile(directory, version)
            remaining -= try size(file)
            if index >= 20 || (index >= 2 && remaining < 0) {
                obsolete.append(file)
            }
        }
        for file in obsolete.reversed() {
            try files.removeItem(at: file)
        }
    }
}
