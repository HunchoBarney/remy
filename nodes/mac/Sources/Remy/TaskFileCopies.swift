import Darwin
import Foundation

extension HomeLink {
    @discardableResult
    func checkAccount(status: (String?) async -> Account.Status = { await Account.status(token: $0) },
                      revoked: (String) async -> Bool = { await Account.revoked($0) },
                      deny: (Account.Status) async -> Bool = { _ in true }) async -> Account.Status {
        let token = localSignIn()
        let owner = codeAccount()
        let result = await status(token)
        let removed = result == .signedOut || result == .invalidated
        let matched = removed && owner != nil && token == localSignIn() && owner == taskFileOwner(for: token)
        guard await deny(result), matched, let token, let owner, token == localSignIn() else { return result }
        let epoch = homeEpoch
        if result == .invalidated, !(await revoked(token)) { return result }
        guard epoch == homeEpoch, token == localSignIn() else { return result }
        let current = taskFileOwner()
        if owner == current || (current == nil && held?() == true) {
            window.codeHost.forgetTaskFiles(of: owner)
        }
        return result
    }
}

struct TaskFileCopies {
    let helper: Folder
    let harness: Folder
    let files: Folder?

    init?(in directory: URL, account: UUID) throws {
        guard let root = try Folder(directory.path),
              let helper = try root.child(account.uuidString)?.child("Helper"),
              let harness = try helper.child("harness") else { return nil }
        self.helper = helper
        self.harness = harness
        self.files = try harness.child("files")
    }

    func hasUnverifiedCopies() throws -> Bool {
        guard let files else { return try hasRemainingPictures() }
        for name in try files.names() where name.hasPrefix("run_") && UUID(uuidString: String(name.dropFirst(4))) != nil {
            guard let work = try files.child(name, entry: true) else { continue }
            for entry in try work.names() where entry.hasPrefix("fil_") {
                guard let copy = try work.child(entry, entry: true) else { return true }
                if !(try copy.names()).isEmpty { return true }
            }
        }
        return try hasRemainingPictures()
    }

    final class Folder {
        let fd: Int32

        init?(_ name: String, in parent: Int32 = AT_FDCWD) throws {
            fd = openat(parent, name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
            if fd < 0 {
                if errno == ENOENT { return nil }
                throw CocoaError(.fileReadUnknown)
            }
        }

        deinit { close(fd) }

        func sameDirectory(as other: Folder) throws -> Bool {
            var a = stat(), b = stat()
            guard fstat(fd, &a) == 0, fstat(other.fd, &b) == 0 else { throw CocoaError(.fileReadUnknown) }
            return a.st_dev == b.st_dev && a.st_ino == b.st_ino
        }

        func child(_ name: String, entry: Bool = false) throws -> Folder? {
            if entry {
                guard let info = try attributes(name), info.st_mode & mode_t(S_IFMT) == mode_t(S_IFDIR) else { return nil }
            }
            return try Folder(name, in: fd)
        }

        func names() throws -> [String] {
            let copy = dup(fd)
            guard copy >= 0 else { throw CocoaError(.fileReadUnknown) }
            guard let entries = fdopendir(copy) else { close(copy); throw CocoaError(.fileReadUnknown) }
            defer { closedir(entries) }
            rewinddir(entries)
            var result: [String] = []
            while true {
                errno = 0
                guard let entry = readdir(entries) else {
                    if errno != 0 { throw CocoaError(.fileReadUnknown) }
                    return result
                }
                let name = withUnsafeBytes(of: entry.pointee.d_name) { bytes in
                    bytes.baseAddress.flatMap { String(validatingCString: $0.assumingMemoryBound(to: CChar.self)) }
                }
                guard let name else { throw CocoaError(.fileReadUnknown) }
                if name != ".", name != ".." { result.append(name) }
            }
        }

        func attributes(_ name: String) throws -> stat? {
            var info = stat()
            if fstatat(fd, name, &info, AT_SYMLINK_NOFOLLOW) == 0 { return info }
            if errno == ENOENT { return nil }
            throw CocoaError(.fileReadUnknown)
        }

        func file(_ name: String) throws -> stat? {
            guard let info = try attributes(name), info.st_mode & mode_t(S_IFMT) == mode_t(S_IFREG) else { return nil }
            return info
        }

        func unlink(_ name: String, emptyFolder: Bool = false) throws {
            if unlinkat(fd, name, emptyFolder ? AT_REMOVEDIR : 0) == 0 || errno == ENOENT { return }
            if emptyFolder && errno == ENOTEMPTY { return }
            throw CocoaError(.fileWriteUnknown)
        }
    }
}
