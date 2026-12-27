import CryptoKit
import Darwin
import Foundation

extension TaskFileCopies {
    struct Proof: Decodable, Equatable {
        let volume: String
        let inode: String
        let createdNs: String
        let sha256: String

        func matches(_ info: stat) -> Bool {
            let created = info.st_birthtimespec
            let (seconds, overflow) = Int64(created.tv_sec).multipliedReportingOverflow(by: 1_000_000_000)
            let (birth, invalid) = seconds.addingReportingOverflow(Int64(created.tv_nsec))
            return !overflow && !invalid && volume == String(UInt32(bitPattern: info.st_dev)) && inode == String(info.st_ino)
                && createdNs == String(birth)
                && info.st_mode & mode_t(S_IFMT) == mode_t(S_IFREG)
        }
    }

    func retire(_ input: Input, work: Folder?, proof: Proof) throws -> Bool {
        let id = input.id
        guard id.utf8.count == 40, id.hasPrefix("fil_"), UUID(uuidString: String(id.dropFirst(4))) != nil else { return false }
        let copy = try work?.child(id, entry: true)
        let shown = try helper.child("userdata")?.child("attachments")
        let suffix = "-" + id.dropFirst(4)
        if let shown {
            for name in try shown.names() {
                let image = name as NSString
                guard image.deletingPathExtension.hasSuffix(suffix),
                      ["png", "jpg", "gif", "webp"].contains(image.pathExtension) else { continue }
                _ = try shown.verified(name, proof: proof, remove: true)
            }
        }
        guard let work else { return true }
        for name in try work.names() where name.hasPrefix(id + ".") {
            let parts = name.split(separator: ".", omittingEmptySubsequences: false)
            if parts.count == 3, UInt(parts[1]) != nil, UInt(parts[2]) != nil {
                _ = try work.verified(name, proof: proof, remove: true)
            }
        }
        if let copy {
            let matches = try copy.names().filter { name in
                if let info = try copy.file(name) { return proof.matches(info) }
                return false
            }
            if let name = matches.first {
                let ambiguous = matches.count > 1
                if try copy.verified(name, proof: proof, remove: !ambiguous) {
                    if ambiguous { return false }
                    try work.unlink(id, emptyFolder: true)
                }
            }
        }
        return true
    }
}

extension TaskFileCopies.Folder {
    func verified(_ name: String, proof: TaskFileCopies.Proof, remove: Bool) throws -> Bool {
        guard let original = try file(name), proof.matches(original) else { return false }
        let handle = openat(fd, name, O_RDONLY | O_NONBLOCK | O_NOFOLLOW | O_CLOEXEC)
        guard handle >= 0 else { throw CocoaError(.fileReadUnknown) }
        let stream = FileHandle(fileDescriptor: handle, closeOnDealloc: true)
        defer { try? stream.close() }
        var info = stat()
        guard fstat(handle, &info) == 0, proof.matches(info) else { throw CocoaError(.fileReadUnknown) }
        var digest = SHA256()
        while let bytes = try stream.read(upToCount: 64 * 1024), !bytes.isEmpty { digest.update(data: bytes) }
        let actual = digest.finalize().map { String(format: "%02x", $0) }.joined()
        guard let latest = try file(name), proof.matches(latest),
              info.st_ctimespec.tv_sec == latest.st_ctimespec.tv_sec,
              info.st_ctimespec.tv_nsec == latest.st_ctimespec.tv_nsec else { throw CocoaError(.fileReadUnknown) }
        guard actual == proof.sha256 else { return false }
        if remove { try unlink(name) }
        return true
    }
}
