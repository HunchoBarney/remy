import Darwin
import Foundation

extension TaskFileCopies {
    struct Input: Decodable {
        let id: String
        let name: String
        let size: Int64

        var diskName: String {
            var safe = ""
            for scalar in name.precomposedStringWithCanonicalMapping.unicodeScalars {
                switch scalar.properties.generalCategory {
                case .control, .format, .lineSeparator, .paragraphSeparator: safe.append("_")
                default: safe.unicodeScalars.append("<>:\"/\\|?*".unicodeScalars.contains(scalar) ? "_" : scalar)
                }
            }
            safe = safe.trimmingCharacters(in: CharacterSet(charactersIn: ". "))
            if safe.isEmpty { return "file" }
            guard safe.utf8.count > 200 else { return safe }
            let scalars = safe.unicodeScalars
            var end = ""
            if let dot = scalars.lastIndex(of: "."), safe[dot...].utf8.count <= 20 { end = String(scalars[dot...]) }
            var stem = ""
            for scalar in scalars {
                guard stem.utf8.count + scalar.utf8.count + end.utf8.count <= 200 else { break }
                stem.unicodeScalars.append(scalar)
            }
            return stem + end
        }
    }

    private struct Journal: Decodable {
        struct Spec: Decodable {
            let runId: String
            let workspace: String?
            let files: [Input]?
        }

        struct Message: Decodable {
            let files: [Input]?
        }

        let spec: Spec
        let at: Int64?
        let said: [Message]
        var inputs: [Input] { (spec.files ?? []) + said.flatMap { $0.files ?? [] } }
    }

    func hasRemainingPictures() throws -> Bool {
        guard let shown = try helper.child("userdata")?.child("attachments") else { return false }
        let images = Set(try shown.names().compactMap { name -> String? in
            let image = name as NSString
            guard ["png", "jpg", "gif", "webp"].contains(image.pathExtension) else { return nil }
            let suffix = image.deletingPathExtension.suffix(37)
            guard suffix.first == "-", UUID(uuidString: String(suffix.dropFirst())) != nil else { return nil }
            return "fil_" + suffix.dropFirst()
        })
        guard !images.isEmpty, let runs = try harness.child("runs") else { return false }
        for run in try runs.names() where run.hasPrefix("run_") && UUID(uuidString: String(run.dropFirst(4))) != nil {
            guard let data = try runs.child(run, entry: true)?.journalData(),
                  let journal = try? JSONDecoder().decode(Journal.self, from: data), journal.spec.runId == run else { continue }
            if journal.inputs.contains(where: { images.contains($0.id) }) { return true }
        }
        return false
    }

    struct Retry {
        let harness: Folder
        let files: Folder?
        let marker: Marker?
        var runs: [String: (workspace: String, proofs: [String: Proof])] = [:]
    }

    private struct Record {
        let folder: Folder
        let data: Data
        let journal: Journal
        let workspace: String
        var saved: [String: Any]
        var copies: [String: Any]

        init?(_ run: String, in runs: Folder) throws {
            guard run.hasPrefix("run_"), UUID(uuidString: String(run.dropFirst(4))) != nil,
                  let folder = try runs.child(run, entry: true), let data = try folder.journalData(),
                  let journal = try? JSONDecoder().decode(Journal.self, from: data), journal.spec.runId == run,
                  let saved = try JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let copies = saved["localCopies"] as? [String: Any] else { return nil }
            let workspace = journal.spec.workspace ?? run
            guard workspace.utf8.count == 40, workspace.hasPrefix("run_"),
                  UUID(uuidString: String(workspace.dropFirst(4))) != nil else { return nil }
            self.folder = folder
            self.data = data
            self.journal = journal
            self.workspace = workspace
            self.saved = saved
            self.copies = copies
        }

        func proof(_ id: String) -> Proof? {
            guard let value = copies[id] as? [String: String] else { return nil }
            return try? JSONDecoder().decode(Proof.self, from: JSONSerialization.data(withJSONObject: value))
        }

        mutating func save() throws {
            if copies.isEmpty { saved.removeValue(forKey: "localCopies") } else { saved["localCopies"] = copies }
            try folder.saveJournal(JSONSerialization.data(withJSONObject: saved, options: [.sortedKeys]),
                                   replacing: data, run: journal.spec.runId, at: journal.at)
        }
    }

    func retryScope(marker: Marker?, list: (Folder) throws -> [String]) throws -> Retry {
        var retry = Retry(harness: harness, files: files, marker: marker)
        if let runs = try harness.child("runs") {
            for run in try list(runs) {
                guard let record = try Record(run, in: runs) else { continue }
                var proofs: [String: Proof] = [:]
                for input in record.journal.inputs { proofs[input.id] = record.proof(input.id) }
                if !proofs.isEmpty { retry.runs[run] = (record.workspace, proofs) }
            }
        }
        let current = try harness.child("files")
        if let files {
            guard let current, try files.sameDirectory(as: current) else { throw CocoaError(.fileReadUnknown) }
        } else if current != nil {
            throw CocoaError(.fileReadUnknown)
        }
        guard try pending() == marker else { throw CocoaError(.fileReadUnknown) }
        return retry
    }

    func retireRecordedCopies(retry: Retry?) throws -> Bool {
        guard let runs = try harness.child("runs") else { return retry?.runs.isEmpty == false }
        var cache = files
        if let retry, let files, try retry.files?.sameDirectory(as: files) != true { cache = nil }
        let names = try retry.map { Array($0.runs.keys) } ?? runs.names()
        var uncertain = false
        for run in names {
            guard var record = try Record(run, in: runs) else {
                if retry != nil { uncertain = true }
                continue
            }
            let allowed = retry?.runs[run]
            if let allowed, allowed.workspace != record.workspace {
                uncertain = true
                continue
            }
            let work = try cache?.child(record.workspace, entry: true)
            let foreign = cache == nil ? try files?.child(record.workspace, entry: true)?.names() : nil
            let count = record.copies.count
            for input in record.journal.inputs {
                guard let proof = record.proof(input.id) else { continue }
                if let allowed {
                    guard let original = allowed.proofs[input.id] else { continue }
                    guard original == proof else { uncertain = true; continue }
                }
                if let foreign, foreign.contains(where: { $0 == input.id || $0.hasPrefix(input.id + ".") }) {
                    uncertain = true
                    continue
                }
                if try retire(input, work: work, proof: proof) { record.copies.removeValue(forKey: input.id) }
            }
            if record.copies.count != count { try record.save() }
        }
        return uncertain
    }
}

extension TaskFileCopies.Folder {
    private func retiredSubset(_ stage: Data, of original: Data) throws -> Bool {
        guard let staged = try? JSONSerialization.jsonObject(with: stage) as? [String: Any],
              var saved = try JSONSerialization.jsonObject(with: original) as? [String: Any],
              let copies = saved["localCopies"] as? [String: Any] else { return false }
        if let remaining = staged["localCopies"] as? [String: Any] {
            guard !remaining.isEmpty, remaining.count < copies.count else { return false }
            saved["localCopies"] = copies.filter { remaining[$0.key] != nil }
        } else {
            saved.removeValue(forKey: "localCopies")
        }
        return try JSONSerialization.data(withJSONObject: saved, options: [.sortedKeys]) == stage
    }

    func saveJournal(_ data: Data, replacing original: Data, run: String, at: Int64?) throws {
        let next = "run.json.next"
        let flags = O_RDWR | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC | O_APPEND
        var handle = openat(fd, next, flags | O_CREAT | O_EXCL, 0o600)
        if handle < 0, errno == EEXIST, try self.file(next) != nil {
            handle = openat(fd, next, flags)
        }
        guard handle >= 0 else { throw CocoaError(.fileWriteUnknown) }
        let file = FileHandle(fileDescriptor: handle, closeOnDealloc: true)
        defer { try? file.close() }
        var opened = stat()
        guard fstat(handle, &opened) == 0, opened.st_mode & mode_t(S_IFMT) == mode_t(S_IFREG),
              opened.st_uid == geteuid(), opened.st_mode & 0o7777 == 0o600, opened.st_nlink == 1,
              opened.st_size >= 0 else { throw CocoaError(.fileWriteUnknown) }
        func sameFile() throws -> Bool {
            guard let pending = try self.file(next) else { return false }
            return pending.st_nlink == 1 && pending.st_ino == opened.st_ino && pending.st_dev == opened.st_dev
        }
        try file.seek(toOffset: 0)
        var limit = max(data.count, original.count) + 1
        if opened.st_size > limit {
            let saved = try JSONSerialization.jsonObject(with: original)
            limit = max(limit, try JSONSerialization.data(withJSONObject: saved, options: [.sortedKeys]).count)
        }
        let prefix = try file.read(upToCount: limit) ?? Data()
        guard prefix.count == min(Int(opened.st_size), limit) else { throw CocoaError(.fileReadUnknown) }
        let continuing = prefix.count == opened.st_size && data.starts(with: prefix)
        let retired = try !continuing && prefix.count == opened.st_size && retiredSubset(prefix, of: original)
        if !continuing && !retired {
            guard let at else { throw CocoaError(.fileWriteUnknown) }
            let start = Data("{\"at\":\(at),\"spec\":{\"runId\":\"\(run)\"".utf8)
            let boundary = prefix.dropFirst(start.count).first
            let helper = prefix.starts(with: start) && (boundary == UInt8(ascii: ",") || boundary == UInt8(ascii: "}"))
            guard helper || start.starts(with: prefix) || (prefix.count >= start.count && prefix.count == opened.st_size && original.starts(with: prefix)) else {
                throw CocoaError(.fileWriteUnknown)
            }
        }
        var current = stat()
        guard try journalData() == original, try sameFile(), fstat(handle, &current) == 0,
              current.st_ctimespec.tv_sec == opened.st_ctimespec.tv_sec,
              current.st_ctimespec.tv_nsec == opened.st_ctimespec.tv_nsec else { throw CocoaError(.fileWriteUnknown) }
        if !continuing { try file.truncate(atOffset: 0) }
        try file.write(contentsOf: data.dropFirst(continuing ? prefix.count : 0))
        try file.synchronize()
        guard try sameFile(), try journalData(next) == data, try journalData() == original,
              renameat(fd, next, fd, "run.json") == 0 else { throw CocoaError(.fileWriteUnknown) }
    }

    func journalData(_ name: String = "run.json") throws -> Data? {
        guard let expected = try file(name), expected.st_nlink == 1 else { return nil }
        let handle = openat(fd, name, O_RDONLY | O_NONBLOCK | O_NOFOLLOW | O_CLOEXEC)
        guard handle >= 0 else { throw CocoaError(.fileReadUnknown) }
        let file = FileHandle(fileDescriptor: handle, closeOnDealloc: true)
        defer { try? file.close() }
        var info = stat()
        guard fstat(handle, &info) == 0, info.st_dev == expected.st_dev, info.st_ino == expected.st_ino else {
            throw CocoaError(.fileReadUnknown)
        }
        return try file.readToEnd()
    }
}
