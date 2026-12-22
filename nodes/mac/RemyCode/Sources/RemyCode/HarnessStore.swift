import Foundation

/// What the harness keeps between launches: folders and task ids, never
/// titles, prompts or conversations, which come back from the helper. The
/// index before it (`SessionStore`) is only ever read, so turning the switch
/// off again finds everything as it was.
struct HarnessStore {
    struct Folder: Codable {
        let id: String
        /// Ids the same repository had before, when it was saved once per branch.
        var aliases: [String] = []
        var path: String
        var projectId: String?
        var mode: Permission
        /// Taken off the list by the person; adding it again brings its tasks back.
        var removed = false
    }

    struct Task: Codable {
        let id: String
        let threadId: String
        let folderId: String
        var status: CodeThread.Status
    }

    private struct Index: Codable {
        var version = 1
        var folders: [Folder] = []
        var tasks: [Task] = []
    }

    let old: SessionStore
    private let file: URL
    private var index: Index

    init(directory: URL, account: UUID) throws {
        old = try SessionStore(directory: directory, account: account)
        file = old.copies.deletingLastPathComponent().appendingPathComponent("harness.json")
        if FileManager.default.fileExists(atPath: file.path) {
            guard try file.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink != true,
                  let saved = try? JSONDecoder().decode(Index.self, from: Data(contentsOf: file)), saved.version == 1
            else { throw CodeError.storage }
            index = saved
        } else {
            index = Index()
        }
        var next = index.folders
        for folder in old.folders where !next.contains(where: { $0.id == folder.id || $0.aliases.contains(folder.id) }) {
            if let same = next.firstIndex(where: { $0.path == folder.path }) {
                next[same].aliases.append(folder.id)
                next[same].mode = folder.mode
            } else {
                next.append(Folder(id: folder.id, path: folder.path, mode: folder.mode))
            }
        }
        if next.count != index.folders.count || zip(next, index.folders).contains(where: { $0.aliases != $1.aliases }) {
            try commit { $0.folders = next }
        }
    }

    private mutating func commit(_ change: (inout Index) -> Void) throws {
        var next = index
        change(&next)
        do {
            try JSONEncoder().encode(next).write(to: file, options: .atomic)
            try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: file.path)
        } catch { throw CodeError.storage }
        index = next
    }

    var folders: [Folder] { index.folders.filter { !$0.removed } }
    var tasks: [Task] { index.tasks }

    func folder(_ id: String) -> Folder? { index.folders.first { $0.id == id || $0.aliases.contains(id) } }
    func folder(project: String) -> Folder? { index.folders.first { $0.projectId == project } }
    func task(_ id: String) -> Task? { index.tasks.first { $0.id == id } }
    func task(thread: String) -> Task? { index.tasks.first { $0.threadId == thread } }

    /// The folder for a path the person chose: the one already saved for it, or a new one.
    mutating func add(_ path: String) throws -> Folder {
        if let i = index.folders.firstIndex(where: { $0.path == path }) {
            if index.folders[i].removed { try commit { $0.folders[i].removed = false } }
            return index.folders[i]
        }
        let folder = Folder(id: UUID().uuidString, path: path, mode: .edit)
        try commit { $0.folders.append(folder) }
        return folder
    }

    /// Ties a folder to the repository it turned out to be. A repository
    /// already saved under another folder keeps that one, whose id returns.
    mutating func bind(_ id: String, to project: HarnessProject) throws -> String {
        guard let i = index.folders.firstIndex(where: { $0.id == id }) else { return id }
        if let first = index.folders.firstIndex(where: { $0.id != id && ($0.projectId == project.projectId || $0.path == project.root) }) {
            let gone = index.folders[i]
            try commit {
                $0.folders[first].aliases += [gone.id] + gone.aliases
                $0.folders[first].removed = false
                $0.folders[first].path = project.root
                $0.folders[first].projectId = project.projectId
                $0.folders.remove(at: i)
            }
            return folder(id)?.id ?? id
        }
        if index.folders[i].projectId != project.projectId || index.folders[i].path != project.root {
            try commit {
                $0.folders[i].projectId = project.projectId
                $0.folders[i].path = project.root
            }
        }
        return id
    }

    mutating func update(_ id: String, _ change: (inout Folder) -> Void) throws {
        guard let i = index.folders.firstIndex(where: { $0.id == id }) else { throw CodeError.stale }
        try commit { change(&$0.folders[i]) }
    }

    mutating func save(_ task: Task) throws {
        try commit { value in
            value.tasks.removeAll { $0.id == task.id || $0.threadId == task.threadId }
            value.tasks.append(task)
        }
    }

    mutating func forget(_ id: String) throws {
        guard task(id) != nil else { return }
        try commit { $0.tasks.removeAll { $0.id == id } }
    }
}
