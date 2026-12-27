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
    let files: Folder

    init?(in directory: URL, account: UUID) throws {
        guard let root = try Folder(directory.path),
              let helper = try root.child(account.uuidString)?.child("Helper"),
              let harness = try helper.child("harness"),
              let files = try harness.child("files") else { return nil }
        self.helper = helper
        self.harness = harness
        self.files = files
    }

    func remove() throws {
        let inputs = try recordedInputs()
        let shown = try helper.child("userdata")?.child("attachments")
        let links = Dictionary(grouping: try shown?.names() ?? []) { String(($0 as NSString).deletingPathExtension.suffix(37)) }
        for run in try files.names() where run.hasPrefix("run_") && UUID(uuidString: String(run.dropFirst(4))) != nil {
            guard let recorded = inputs[run], let work = try files.child(run, entry: true) else { continue }
            let entries = try work.names()
            var partials: [String: [String]] = [:]
            for entry in entries {
                let parts = entry.split(separator: ".", omittingEmptySubsequences: false)
                guard parts.count == 3, UInt(parts[1]) != nil, UInt(parts[2]) != nil,
                      recorded[String(parts[0])] != nil else { continue }
                partials[String(parts[0]), default: []].append(entry)
            }
            for (id, input) in recorded where id.hasPrefix("fil_") && UUID(uuidString: String(id.dropFirst(4))) != nil {
                let downloads = partials[id] ?? []
                if entries.contains(id), let copy = try work.child(id, entry: true) {
                    try removeLinkedInput(input, copy: copy, work: work, partials: downloads,
                                          shown: shown, links: links["-" + id.dropFirst(4)] ?? [])
                    try work.unlink(id, emptyFolder: true)
                }
                for name in downloads where try work.file(name)?.st_nlink == 1 { try work.unlink(name) }
            }
            try files.unlink(run, emptyFolder: true)
        }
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
