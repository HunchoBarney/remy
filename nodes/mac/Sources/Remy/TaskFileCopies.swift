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

enum TaskFileCopies {
    static func remove(in directory: URL, account: UUID) {
        guard let helper = Folder(directory.path)?.child(account.uuidString)?.child("Helper"),
              let files = helper.child("harness")?.child("files") else { return }
        let shown = helper.child("userdata")?.child("attachments")
        let links = Dictionary(grouping: shown?.names ?? []) { String(($0 as NSString).deletingPathExtension.suffix(37)) }
        for run in files.names where run.hasPrefix("run_") && UUID(uuidString: String(run.dropFirst(4))) != nil {
            guard let work = files.child(run) else { continue }
            for entry in work.names {
                let parts = entry.split(separator: ".", omittingEmptySubsequences: false)
                guard let id = parts.first, id.hasPrefix("fil_"), UUID(uuidString: String(id.dropFirst(4))) != nil else { continue }
                if parts.count == 3, UInt(parts[1]) != nil, UInt(parts[2]) != nil, work.file(entry) != nil {
                    work.unlink(entry)
                } else if parts.count == 1, let copy = work.child(entry) {
                    let names = copy.names
                    if names.count == 1, let name = names.first, let source = copy.file(name) {
                        for link in links["-" + id.dropFirst(4)] ?? [] {
                            guard let image = shown?.file(link), image.st_dev == source.st_dev, image.st_ino == source.st_ino,
                                  ["png", "jpg", "gif", "webp"].contains((link as NSString).pathExtension) else { continue }
                            shown?.unlink(link)
                        }
                        copy.unlink(name)
                    }
                    work.unlink(entry, emptyFolder: true)
                }
            }
            files.unlink(run, emptyFolder: true)
        }
    }

    private final class Folder {
        let fd: Int32

        init?(_ name: String, in parent: Int32 = AT_FDCWD) {
            fd = openat(parent, name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
            if fd < 0 { return nil }
        }

        deinit { close(fd) }

        func child(_ name: String) -> Folder? { Folder(name, in: fd) }

        var names: [String] {
            let copy = dup(fd)
            guard copy >= 0 else { return [] }
            guard let entries = fdopendir(copy) else { close(copy); return [] }
            defer { closedir(entries) }
            var result: [String] = []
            while true {
                errno = 0
                guard let entry = readdir(entries) else { return errno == 0 ? result : [] }
                let name = withUnsafeBytes(of: entry.pointee.d_name) { bytes in
                    bytes.baseAddress.flatMap { String(validatingCString: $0.assumingMemoryBound(to: CChar.self)) }
                }
                guard let name else { return [] }
                if name != ".", name != ".." { result.append(name) }
            }
        }

        func file(_ name: String) -> stat? {
            var info = stat()
            guard fstatat(fd, name, &info, AT_SYMLINK_NOFOLLOW) == 0, info.st_mode & mode_t(S_IFMT) == mode_t(S_IFREG) else { return nil }
            return info
        }

        func unlink(_ name: String, emptyFolder: Bool = false) {
            _ = unlinkat(fd, name, emptyFolder ? AT_REMOVEDIR : 0)
        }
    }
}
