import Foundation

struct SessionStore {
    struct Project: Codable {
        let id: String
        let folder: ProjectFolder
        var mode: Permission

        var view: CodeFolder {
            .init(id: id, name: folder.root.lastPathComponent, path: folder.root.path, branch: folder.branch, mode: mode)
        }
    }

    struct Session: Codable {
        let id: String
        let folderId: String
        let workspace: Workspace
        var providerId: String?
        var status: CodeThread.Status
        var turnId: String
    }

    private struct Index: Codable {
        var projects: [Project] = []
        var sessions: [Session] = []
    }

    let copies: URL
    private let file: URL
    private var index: Index

    init(directory: URL, account: UUID) throws {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        guard let base = try? CanonicalPath.resolve(directory) else { throw CodeError.storage }
        let root = base.appendingPathComponent(account.uuidString, isDirectory: true)
        file = root.appendingPathComponent("sessions.json")
        copies = root.appendingPathComponent("workspaces", isDirectory: true)
        let fm = FileManager.default
        for url in [root, copies] {
            try fm.createDirectory(at: url, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
            let values = try url.resourceValues(forKeys: [.isSymbolicLinkKey, .isDirectoryKey])
            guard values.isDirectory == true, values.isSymbolicLink != true else { throw CodeError.storage }
            try fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: url.path)
        }
        if fm.fileExists(atPath: file.path) {
            guard try file.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink != true else {
                throw CodeError.storage
            }
            index = try JSONDecoder().decode(Index.self, from: Data(contentsOf: file))
        } else {
            index = Index()
        }
    }

    var folders: [CodeFolder] { index.projects.map(\.view) }
    var history: [CodeThread] {
        index.sessions.map {
            CodeThread(
                id: $0.id, folderId: $0.folderId, title: "Task · \($0.id.prefix(8))", branch: $0.workspace.branch,
                turnId: $0.turnId, status: $0.status.active ? .interrupted : $0.status,
                steps: [.init(kind: .notice, text: "Only task details are saved locally by Remy.")],
                error: $0.status.active ? "Exit not confirmed. This copy can’t be reused. Start a new task." : nil
            )
        }
    }

    func project(_ id: String) -> Project? { index.projects.first { $0.id == id } }
    func session(_ id: String) -> Session? { index.sessions.first { $0.id == id } }

    private mutating func commit(_ change: (inout Index) -> Void) throws {
        var next = index
        change(&next)
        do {
            try JSONEncoder().encode(next).write(to: file, options: .atomic)
            try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: file.path)
        } catch { throw CodeError.storage }
        index = next
    }

    mutating func add(_ folder: ProjectFolder) throws {
        let existing = index.projects.first { $0.folder == folder }
        try commit { value in
            value.projects.removeAll { $0.folder == folder }
            value.projects.append(existing ?? .init(id: UUID().uuidString, folder: folder, mode: .ask))
        }
    }

    mutating func setMode(_ mode: Permission, for id: String) throws {
        guard let position = index.projects.firstIndex(where: { $0.id == id }) else { throw CodeError.stale }
        try commit { $0.projects[position].mode = mode }
    }

    mutating func save(_ session: Session) throws {
        try commit { value in
            if let position = value.sessions.firstIndex(where: { $0.id == session.id }) {
                value.sessions[position] = session
            } else {
                value.sessions.append(session)
            }
        }
    }

    mutating func forget(_ id: String) throws {
        try commit { $0.sessions.removeAll { $0.id == id } }
    }
}
