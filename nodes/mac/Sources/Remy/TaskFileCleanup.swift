import Darwin
import Foundation
import SQLite3

extension TaskFileCopies {
    private static let marker = ".cleanup-pending"

    static func accounts(in directory: URL) throws -> [UUID] {
        try Folder(directory.path)?.names().compactMap { UUID(uuidString: $0) } ?? []
    }

    func mark() throws {
        guard let files else { throw CocoaError(.fileWriteUnknown) }
        let fd = openat(files.fd, Self.marker, O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW | O_CLOEXEC, 0o600)
        if fd >= 0 {
            close(fd)
        } else if errno != EEXIST {
            throw CocoaError(.fileWriteUnknown)
        }
        guard try pending() != nil else { throw CocoaError(.fileWriteUnknown) }
    }

    func pending() throws -> stat? {
        guard let info = try files?.attributes(Self.marker) else { return nil }
        guard info.st_mode & mode_t(S_IFMT) == mode_t(S_IFREG), info.st_nlink == 1,
              info.st_size == 0, info.st_uid == geteuid(), info.st_mode & 0o7777 == 0o600 else {
            throw CocoaError(.fileReadUnknown)
        }
        return info
    }

    func finish(retry: Retry? = nil) throws -> Bool {
        let lockFolder = try pending() == nil ? harness : (files ?? harness)
        guard flock(lockFolder.fd, LOCK_EX | LOCK_NB) == 0 else { throw CocoaError(.fileWriteUnknown) }
        defer { flock(lockFolder.fd, LOCK_UN) }
        var database: OpaquePointer?
        defer { if let database { sqlite3_close(database) } }
        let lock = "helper-owner.sqlite"
        if let info = try harness.attributes(lock) {
            var path = [CChar](repeating: 0, count: Int(MAXPATHLEN))
            guard info.st_mode & mode_t(S_IFMT) == mode_t(S_IFREG), info.st_nlink == 1, info.st_size == 0,
                  fcntl(harness.fd, F_GETPATH, &path) == 0,
                  let folder = path.withUnsafeBufferPointer({ $0.baseAddress.flatMap { String(validatingCString: $0) } }),
                  sqlite3_open_v2(folder + "/" + lock, &database, SQLITE_OPEN_READWRITE | SQLITE_OPEN_NOFOLLOW, nil) == SQLITE_OK,
                  sqlite3_exec(database, "BEGIN EXCLUSIVE", nil, nil, nil) == SQLITE_OK else {
                throw CocoaError(.fileWriteUnknown)
            }
        }
        let before = try pending()
        guard before != nil || retry != nil else { throw CocoaError(.fileWriteUnknown) }
        if let before, let retry {
            guard let marker = retry.marker, before.st_dev == marker.st_dev, before.st_ino == marker.st_ino else {
                throw CocoaError(.fileWriteUnknown)
            }
        }
        let uncertain = try retireRecordedCopies(retry: retry)
        let preserved = try uncertain || hasUnverifiedCopies()
        if let before, let files {
            guard let after = try pending(), before.st_dev == after.st_dev, before.st_ino == after.st_ino else {
                throw CocoaError(.fileWriteUnknown)
            }
            try files.unlink(Self.marker)
        } else if try pending() != nil {
            throw CocoaError(.fileWriteUnknown)
        }
        return preserved
    }
}
