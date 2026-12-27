import Darwin
import Foundation
import SQLite3

extension TaskFileCopies {
    private static let marker = ".cleanup-pending"

    static func accounts(in directory: URL) throws -> [UUID] {
        try Folder(directory.path)?.names().compactMap { UUID(uuidString: $0) } ?? []
    }

    struct Marker: Equatable {
        private let file: FileHandle
        private let info: stat

        fileprivate init(_ fd: Int32) throws {
            guard fd >= 0 else { throw CocoaError(.fileReadUnknown) }
            file = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
            var opened = stat()
            guard fstat(fd, &opened) == 0, opened.st_mode & mode_t(S_IFMT) == mode_t(S_IFREG),
                  opened.st_nlink == 1, opened.st_size == 0, opened.st_uid == geteuid(),
                  opened.st_mode & 0o7777 == 0o600 else { throw CocoaError(.fileReadUnknown) }
            info = opened
        }

        fileprivate func matches(_ other: stat) -> Bool {
            info.st_dev == other.st_dev && info.st_ino == other.st_ino
                && info.st_ctimespec.tv_sec == other.st_ctimespec.tv_sec
                && info.st_ctimespec.tv_nsec == other.st_ctimespec.tv_nsec
        }

        static func == (lhs: Marker, rhs: Marker) -> Bool { lhs.matches(rhs.info) }
    }

    @discardableResult
    func mark() throws -> Marker? {
        guard let files else { throw CocoaError(.fileWriteUnknown) }
        let fd = openat(files.fd, Self.marker, O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW | O_CLOEXEC, 0o600)
        if fd >= 0 { return try Marker(fd) }
        guard errno == EEXIST else { return nil }
        guard let existing = try pending() else { throw CocoaError(.fileWriteUnknown) }
        return existing
    }

    func pending() throws -> Marker? {
        guard let files, let info = try files.attributes(Self.marker) else { return nil }
        guard info.st_mode & mode_t(S_IFMT) == mode_t(S_IFREG) else { throw CocoaError(.fileReadUnknown) }
        let marker = try Marker(openat(files.fd, Self.marker, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC))
        guard marker.matches(info) else { throw CocoaError(.fileReadUnknown) }
        return marker
    }

    private final class HelperLock {
        private static let name = "helper-owner.sqlite"
        private var database: OpaquePointer?
        private let original: stat?

        init(_ harness: Folder) throws {
            original = try harness.attributes(Self.name)
            guard let info = original else { return }
            var path = [CChar](repeating: 0, count: Int(MAXPATHLEN))
            guard info.st_mode & mode_t(S_IFMT) == mode_t(S_IFREG), info.st_nlink == 1, info.st_size == 0,
                  fcntl(harness.fd, F_GETPATH, &path) == 0,
                  let folder = path.withUnsafeBufferPointer({ $0.baseAddress.flatMap { String(validatingCString: $0) } }),
                  sqlite3_open_v2(folder + "/" + Self.name, &database, SQLITE_OPEN_READWRITE | SQLITE_OPEN_NOFOLLOW, nil) == SQLITE_OK,
                  sqlite3_exec(database, "BEGIN EXCLUSIVE", nil, nil, nil) == SQLITE_OK else {
                throw CocoaError(.fileWriteUnknown)
            }
            try validate(harness)
        }

        func validate(_ harness: Folder) throws {
            let current = try harness.attributes(Self.name)
            guard current?.st_dev == original?.st_dev, current?.st_ino == original?.st_ino else {
                throw CocoaError(.fileWriteUnknown)
            }
        }

        deinit { if let database { sqlite3_close(database) } }
    }

    func confirmedScope(list: (Folder) throws -> [String]) throws -> Retry {
        var lock = try? HelperLock(harness)
        if files != nil, let marker = try mark() {
            lock = nil
            return try retryScope(marker: marker, list: list)
        }
        guard let lock else { throw CocoaError(.fileWriteUnknown) }
        let scope = try retryScope(marker: nil, list: list)
        try lock.validate(harness)
        return scope
    }

    func finish(retry: Retry? = nil) throws -> Bool {
        let lockFolder = try pending() == nil ? harness : (files ?? harness)
        guard flock(lockFolder.fd, LOCK_EX | LOCK_NB) == 0 else { throw CocoaError(.fileWriteUnknown) }
        defer { flock(lockFolder.fd, LOCK_UN) }
        let lock = try HelperLock(harness)
        defer { withExtendedLifetime(lock) {} }
        let before = try pending()
        guard before != nil || retry != nil else { throw CocoaError(.fileWriteUnknown) }
        if let before, let retry {
            guard before == retry.marker else { throw CocoaError(.fileWriteUnknown) }
        }
        let uncertain = try retireRecordedCopies(retry: retry)
        let preserved = try uncertain || hasUnverifiedCopies()
        if let before, let files {
            guard try pending() == before else { throw CocoaError(.fileWriteUnknown) }
            try files.unlink(Self.marker)
        } else if try pending() != nil {
            throw CocoaError(.fileWriteUnknown)
        }
        return preserved
    }
}
