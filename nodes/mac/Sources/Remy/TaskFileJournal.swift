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
        let said: [Message]
    }

    func recordedInputs() throws -> [String: [String: Input]] {
        guard let runs = try harness.child("runs") else { return [:] }
        var inputs: [String: [String: Input]] = [:]
        for run in try runs.names() where run.hasPrefix("run_") && UUID(uuidString: String(run.dropFirst(4))) != nil {
            guard let folder = try runs.child(run, entry: true), let data = try folder.journalData(),
                  let journal = try? JSONDecoder().decode(Journal.self, from: data), journal.spec.runId == run else { continue }
            let work = journal.spec.workspace ?? run
            for input in (journal.spec.files ?? []) + journal.said.flatMap({ $0.files ?? [] }) {
                inputs[work, default: [:]][input.id] = input
            }
        }
        return inputs
    }
}

extension TaskFileCopies.Folder {
    func journalData() throws -> Data? {
        guard let expected = try file("run.json"), expected.st_nlink == 1 else { return nil }
        let handle = openat(fd, "run.json", O_RDONLY | O_NONBLOCK | O_NOFOLLOW | O_CLOEXEC)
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
