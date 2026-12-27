import Darwin
import Foundation

extension TaskFileCopies {
    private struct Link {
        let folder: Folder
        let name: String
        let info: stat

        func stage(in work: Folder, id: String) throws -> String {
            if folder === work { return name }
            var sequence = 1
            while true {
                let pending = "\(id).\(getpid()).\(sequence)"
                if renameatx_np(folder.fd, name, work.fd, pending, UInt32(RENAME_EXCL)) == 0 { return pending }
                guard errno == EEXIST else { throw CocoaError(.fileWriteUnknown) }
                sequence += 1
            }
        }
    }

    func removeLinkedInput(_ input: Input, copy: Folder, work: Folder, partials: [String],
                           shown: Folder?, links: [String]) throws {
        var witnesses: [Link] = []
        for name in partials {
            if let info = try work.file(name), info.st_nlink > 1 {
                witnesses.append(Link(folder: work, name: name, info: info))
            }
        }
        if let shown {
            for name in links where ["png", "jpg", "gif", "webp"].contains((name as NSString).pathExtension) {
                if let info = try shown.file(name), info.st_nlink > 1 {
                    witnesses.append(Link(folder: shown, name: name, info: info))
                }
            }
        }
        guard !witnesses.isEmpty else { return }
        let names = try copy.names()
        var candidate: (Link, [Link])?
        for name in names {
            guard let source = try copy.file(name), source.st_size == input.size, source.st_nlink > 1 else { continue }
            let matching = witnesses.filter { $0.info.st_dev == source.st_dev && $0.info.st_ino == source.st_ino }
            guard !matching.isEmpty else { continue }
            guard candidate == nil else { return }
            candidate = (Link(folder: copy, name: name, info: source), matching)
        }
        guard let (source, matching) = candidate, matching.count + 1 == Int(source.info.st_nlink) else { return }
        let last = matching.first(where: { $0.folder === work }) ?? matching[0]
        for link in matching where link.folder !== last.folder || link.name != last.name {
            try link.folder.unlink(link.name, matching: source.info)
        }
        let staged = try last.stage(in: work, id: input.id)
        try copy.unlink(source.name, matching: source.info)
        try work.unlink(staged, matching: source.info)
    }
}

extension TaskFileCopies.Folder {
    func unlink(_ name: String, matching expected: stat) throws {
        guard let info = try file(name), info.st_dev == expected.st_dev, info.st_ino == expected.st_ino else {
            throw CocoaError(.fileWriteUnknown)
        }
        try unlink(name)
    }
}
