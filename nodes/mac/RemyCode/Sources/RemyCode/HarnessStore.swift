import Foundation

/// What the harness keeps between launches: folders and task ids, never
/// titles or conversations, which come back from the helper. His own words are
/// here only until the helper has taken them. The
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

    /// Something he sent that isn't safe with the helper yet: a message until it is answered, and a new task until it
    /// has its folder, since a helper that ends before that undoes it. Sent again under the same command, it is never done twice.
    struct Start: Codable, Sendable {
        var commandId = UUID().uuidString
        /// The page's id for the task, also before the helper has one.
        let taskId: String
        let folderId: String
        var at = HarnessSessions.now()
        let text: String
        var context: String?
        /// What starts a turn, or nil for a message, which has its delivery instead.
        var request: HarnessStart?
        var steer: Bool?
        /// He stopped it, or was told it failed: it is shown and never sent again.
        var ended: CodeThread.Status?
        var error: String?

        /// It makes the task.
        var begins: Bool { request != nil && request?.threadId == nil }
    }

    private struct Index: Codable {
        var version = 1
        var folders: [Folder] = []
        var tasks: [Task] = []
        var starts: [Start]?
        /// What he stopped or took back while the helper might have it, by command, with its task: until the helper says
        /// that nothing of it runs.
        var revoked: [String: String]?
        /// The Brain's tasks he stopped, by the helper's id, until a helper answered: the next one would go on with them by itself.
        var stopped: [String]?
        /// He stopped everything, also what of the Brain's no list shows as at work: kept the same way.
        var stoppedAll: Bool?
    }

    let old: SessionStore
    private let file: URL
    /// An empty file for each start that may still be sent. One that was refused loses it, which works on a full disk too,
    /// when the refusal itself can't be written.
    private let unsent: URL
    private var index: Index
    /// What the file says. It is behind when it couldn't be written.
    private var written: Index
    private(set) var behind = false

    init(directory: URL, account: UUID) throws {
        old = try SessionStore(directory: directory, account: account)
        file = old.copies.deletingLastPathComponent().appendingPathComponent("harness.json")
        unsent = file.deletingLastPathComponent().appendingPathComponent("unsent", isDirectory: true)
        if FileManager.default.fileExists(atPath: file.path) {
            guard try file.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink != true,
                  let saved = try? JSONDecoder().decode(Index.self, from: Data(contentsOf: file)), saved.version == 1
            else { throw CodeError.storage }
            index = saved
        } else {
            index = Index()
        }
        written = index
        for (i, start) in starts.enumerated() where start.ended == nil && !mayBeSent(start) {
            index.starts?[i].ended = .failed
            index.starts?[i].error = "Your message wasn’t sent. Send it again."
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
        // What is over by now may have been noted before this.
        let before = (written.starts ?? []) + starts
        do {
            try JSONEncoder().encode(next).write(to: file, options: .atomic)
            // From here on the file has it, whatever follows.
            (written, behind) = (next, true)
            try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: file.path)
        } catch { throw CodeError.storage }
        for start in before where start.ended == nil && next.starts?.contains(where: { $0.commandId == start.commandId && $0.ended == nil }) != true { unmark(start) }
        (index, behind) = (next, false)
    }

    private func mark(_ start: Start) -> URL { unsent.appendingPathComponent(start.commandId) }
    private func mayBeSent(_ start: Start) -> Bool { FileManager.default.fileExists(atPath: mark(start).path) }
    private func unmark(_ start: Start) { try? FileManager.default.removeItem(at: mark(start)) }

    /// Something is over, whether that can be saved now or not. `keep` tries again.
    private mutating func note(_ change: (inout Index) -> Void) {
        change(&index)
        behind = true
        try? keep()
    }

    mutating func keep() throws { try commit { _ in } }

    /// Whether the file still has something of a task, or of any, that is over by now and that the next launch would send again.
    func wouldRepeat(_ id: String?) -> Bool {
        written.starts?.contains { old in
            old.ended == nil && mayBeSent(old) && (id == nil || old.taskId == id) && start(old.commandId).map { $0.ended != nil } != false
        } == true
    }

    var folders: [Folder] { index.folders.filter { !$0.removed } }
    var tasks: [Task] { index.tasks }
    var starts: [Start] { index.starts ?? [] }
    var revoked: [String: String] { index.revoked ?? [:] }
    var stopped: [String] { index.stopped ?? [] }
    var stoppedAll: Bool { index.stoppedAll == true }
    func start(_ commandId: String) -> Start? { starts.first { $0.commandId == commandId } }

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
        guard task(id) != nil || starts.contains(where: { $0.taskId == id }) else { return }
        try commit {
            $0.tasks.removeAll { $0.id == id }
            $0.starts?.removeAll { $0.taskId == id }
        }
    }

    mutating func put(_ start: Start) throws {
        do {
            try FileManager.default.createDirectory(at: unsent, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
            try Data().write(to: mark(start))
        } catch { throw CodeError.storage }
        do { try commit { $0.starts = ($0.starts ?? []).filter { $0.commandId != start.commandId } + [start] } } catch {
            unmark(start)
            throw error
        }
    }

    /// It was refused, and he has it back.
    mutating func refuse(_ start: Start) {
        unmark(start)
        drop { $0.commandId == start.commandId }
    }

    /// He stopped these: they are never sent again, and the helper is told. That holds here even when it can't be saved.
    mutating func revoke(_ gone: (Start) -> Bool) {
        let mine = starts.filter(gone)
        guard !mine.isEmpty else { return }
        note { index in
            for start in mine {
                if let i = index.starts?.firstIndex(where: { $0.commandId == start.commandId }) { index.starts?[i].ended = .interrupted }
                index.revoked = (index.revoked ?? [:]).merging([start.commandId: start.taskId]) { $1 }
            }
        }
    }

    /// It came to nothing, and is only shown from now on.
    mutating func end(_ start: Start) {
        if start.ended != .interrupted { unmark(start) }
        note { $0.starts = ($0.starts ?? []).filter { $0.commandId != start.commandId } + [start] }
    }

    /// The helper said that nothing of these runs.
    mutating func settled(_ commands: Set<String>) {
        guard !commands.isDisjoint(with: revoked.keys) else { return }
        note { $0.revoked = $0.revoked?.filter { !commands.contains($0.key) } }
    }

    mutating func stop(_ thread: String) {
        if !stopped.contains(thread) { note { $0.stopped = ($0.stopped ?? []) + [thread] } }
    }

    mutating func stopAll() {
        if !stoppedAll { note { $0.stoppedAll = true } }
    }

    mutating func heardAll() {
        if stoppedAll { note { $0.stoppedAll = nil } }
    }

    /// A helper has that Stop, or something newer runs there.
    mutating func heard(_ thread: String) {
        if stopped.contains(thread) { note { $0.stopped = $0.stopped?.filter { $0 != thread } } }
    }

    /// The helper's id for a task that is started again says nothing any more.
    mutating func release(_ id: String) throws {
        if task(id) != nil { try commit { $0.tasks.removeAll { $0.id == id } } }
    }

    mutating func drop(starts gone: (Start) -> Bool) {
        guard starts.contains(where: gone) else { return }
        note { $0.starts?.removeAll(where: gone) }
    }
}
