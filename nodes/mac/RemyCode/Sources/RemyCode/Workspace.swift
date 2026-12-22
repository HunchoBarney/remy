import Foundation

public struct ProjectFolder: Sendable, Codable, Equatable {
    public let root: URL
    public let branch: String
    private let identity: RepositoryIdentity

    public static func pick(_ chosen: URL) throws -> ProjectFolder {
        do {
            let root = try CanonicalPath.resolve(chosen)
            let identity = try RepositoryIdentity(root)
            try Git.validate(root, workspace: false)
            let branch = try Git.branch(in: root)
            _ = try Git.head(in: root)
            return ProjectFolder(root: root, branch: branch, identity: identity)
        } catch { throw FolderRefusal.choosing(chosen, error) }
    }

    var name: String { root.lastPathComponent }

    public func verify() throws {
        let now: ProjectFolder
        do { now = try Self.pick(root) } catch let refusal as FolderRefusal where refusal.reason == .detachedHead {
            throw FolderRefusal.moved(name, from: branch, to: nil)
        }
        guard now != self else { return }
        throw now.branch != branch && now.identity == identity
            ? FolderRefusal.moved(name, from: branch, to: now.branch) : FolderRefusal.replaced(name)
    }

    fileprivate func contains(_ directory: URL) throws -> Bool {
        try DirectoryIdentity.ancestors(of: directory).contains(identity.root)
    }
}

public struct Workspace: Sendable, Codable, Equatable {
    public let root: URL
    public let branch: String
    public let baseline: String
    private let project: ProjectFolder
    private let identity: RepositoryIdentity

    public static func create(for folder: ProjectFolder, in chosen: URL) throws -> Workspace {
        try folder.verify()
        do { return try copy(folder, in: chosen) } catch { throw FolderRefusal.copying(folder.name, error) }
    }

    private static func copy(_ folder: ProjectFolder, in chosen: URL) throws -> Workspace {
        let directory = try CanonicalPath.resolve(chosen)
        guard try !folder.contains(directory) else { throw FolderProblem.path }
        let baseline = try Git.head(in: folder.root)
        let id = UUID().uuidString
        let root = directory.appending(path: id, directoryHint: .isDirectory)
        let branch = "remy/\(id)"
        try Task.checkCancellation()
        try FileManager.default.createDirectory(
            at: root, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700]
        )
        guard let created = try? DirectoryIdentity(root) else { throw CodeError.unconfirmed }
        do {
            try Git.snapshot(baseline, from: folder.root, into: root, branch: branch)
            let workspace = try Workspace(
                root: root, branch: branch, baseline: baseline,
                project: folder, identity: RepositoryIdentity(root)
            )
            guard workspace.identity.root == created else { throw FolderProblem.changed }
            try workspace.verify(for: folder)
            return workspace
        } catch {
            guard (try? DirectoryIdentity(root)) == created else { throw CodeError.unconfirmed }
            do { try FileManager.default.removeItem(at: root) }
            catch { throw CodeError.unconfirmed }
            throw error
        }
    }

    func discardUnadopted(in directory: URL) throws {
        guard root.deletingLastPathComponent().standardizedFileURL.path == directory.standardizedFileURL.path,
              try RepositoryIdentity(root) == identity else { throw FolderProblem.changed }
        try FileManager.default.removeItem(at: root)
    }

    public func verify(for folder: ProjectFolder) throws {
        do { try check(folder) } catch {
            throw error is FolderRefusal || error is CancellationError ? error : FolderRefusal.copyChanged(folder.name)
        }
    }

    private func check(_ folder: ProjectFolder) throws {
        guard folder == project,
              try RepositoryIdentity(root) == identity,
              try !folder.contains(root),
              Git.isObjectID(baseline) else { throw FolderProblem.changed }
        try folder.verify()
        try Git.validate(root, workspace: true)
        let shallow = try FileHandle(forReadingFrom: root.appending(path: ".git/shallow"))
        defer { try? shallow.close() }
        let expected = Data("\(baseline)\n".utf8)
        guard try shallow.read(upToCount: expected.count + 1) == expected,
              try Git.branch(in: root) == branch else { throw FolderProblem.changed }
        try Git.run(root, ["merge-base", "--is-ancestor", baseline, "HEAD"])
    }

    public func patch() throws -> String {
        try verify(for: project)
        do { return try compare() } catch { throw FolderRefusal.comparing(project.name, error) }
    }

    private func compare() throws -> String {
        let scratch = root.appending(path: ".git/\(UUID().uuidString)", directoryHint: .isDirectory)
        try FileManager.default.createDirectory(
            at: scratch, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700]
        )
        defer { try? FileManager.default.removeItem(at: scratch) }
        try Git.run(root, ["read-tree", "HEAD"], scratch: scratch)
        try Git.run(root, ["add", "--intent-to-add", "--all", "--", "."], scratch: scratch)
        let patch = try Git.run(root, [
            "diff", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames",
            "--ignore-submodules=all", baseline, "--"
        ], scratch: scratch)
        guard !patch.unicodeScalars.contains(where: {
            CharacterSet.controlCharacters.contains($0) && !["\t", "\r", "\n"].contains($0)
        }) else { throw FolderProblem.patch }
        return patch
    }
}

enum CanonicalPath {
    static func resolve(_ url: URL) throws -> URL {
        guard url.isFileURL, !url.path.contains("\0"), let resolved = realpath(url.path, nil) else {
            throw FolderProblem.path
        }
        defer { free(resolved) }
        return URL(fileURLWithPath: String(cString: resolved), isDirectory: url.hasDirectoryPath)
    }

    static func resolveAllowingMissing(_ url: URL) -> URL? {
        var existing = url.standardizedFileURL
        var missing: [String] = []
        while true {
            if let resolved = try? resolve(existing) {
                return missing.reduce(resolved) { $0.appending(path: $1) }
            }
            var status = stat()
            guard existing.path != "/", lstat(existing.path, &status) != 0, errno == ENOENT else { return nil }
            missing.insert(existing.lastPathComponent, at: 0)
            existing.deleteLastPathComponent()
        }
    }
}

private struct RepositoryIdentity: Sendable, Codable, Equatable {
    let root: DirectoryIdentity
    let metadata: DirectoryIdentity

    init(_ url: URL) throws {
        guard let directory = try DirectoryIdentity.ancestors(of: url).first else { throw FolderProblem.path }
        root = directory
        metadata = try DirectoryIdentity(url.appending(path: ".git"))
    }
}

private struct DirectoryIdentity: Sendable, Codable, Equatable {
    let device: UInt64
    let inode: UInt64

    init(_ url: URL) throws {
        let attributes = try FileManager.default.attributesOfItem(atPath: url.path)
        guard attributes[.type] as? FileAttributeType == .typeDirectory,
              let device = attributes[.systemNumber] as? NSNumber,
              let inode = attributes[.systemFileNumber] as? NSNumber else { throw FolderProblem.path }
        self.device = device.uint64Value
        self.inode = inode.uint64Value
    }

    static func ancestors(of url: URL) throws -> [Self] {
        guard url.isFileURL, url.baseURL == nil, url.host?.isEmpty != false, url.path.hasPrefix("/"),
              (try? CanonicalPath.resolve(url).path) == url.path
        else { throw FolderProblem.path }
        var path = url
        var identities: [Self] = []
        while path.path != "/" {
            identities.append(try Self(path))
            path.deleteLastPathComponent()
        }
        return identities
    }
}

enum Git {
    /// Git itself runs. On a Mac without the developer tools, /usr/bin/git only offers to install them.
    static var works: Bool { (try? run(nil, ["version"])) != nil }

    static func snapshot(_ baseline: String, from source: URL, into root: URL, branch: String) throws {
        try run(root, ["init", "--template=", "--initial-branch", branch])
        let shallow = root.appending(path: ".git/shallow")
        try Data("\(baseline)\n".utf8).write(to: shallow)
        let pack = root.appending(path: ".git/objects/pack/pack")
        let input = try FileHandle(forReadingFrom: shallow)
        defer { try? input.close() }
        try run(source, ["--shallow-file", shallow.path, "pack-objects", "--revs", "--quiet", pack.path], input: input)
        try run(root, ["update-ref", "HEAD", baseline])
        try run(root, ["fsck", "--strict", "--no-dangling"])
        let modes = try run(root, ["ls-tree", "-r", "--format=%(objectmode)", "HEAD"])
        for mode in modes.split(separator: "\n") where mode != "100644" && mode != "100755" {
            throw mode == "160000" ? FolderProblem.trackedSubmodules : FolderProblem.trackedLinks
        }
        try run(root, ["read-tree", "-m", "-u", "HEAD"])
    }

    static func branch(in root: URL) throws -> String {
        let ref = try run(root, ["symbolic-ref", "--quiet", "HEAD"], otherwise: .detachedHead)
        let prefix = "refs/heads/"
        guard ref.hasPrefix(prefix) else { throw FolderProblem.detachedHead }
        return String(ref.dropFirst(prefix.count))
    }

    static func head(in root: URL) throws -> String {
        let head = try run(root, ["rev-parse", "--verify", "HEAD^{commit}"], otherwise: .noCommit)
        guard isObjectID(head) else { throw FolderProblem.setting("extensions.objectformat") }
        return head
    }

    static func isObjectID(_ value: String) -> Bool {
        value.utf8.count == 40 && value.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
    }

    static func validate(_ root: URL, workspace: Bool) throws {
        let metadata = root.appending(path: ".git")
        let fm = FileManager.default
        var pending = [workspace ? root : metadata]
        while let directory = pending.popLast() {
            for file in try fm.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil) {
                if workspace, directory.path != root.path, file.lastPathComponent.lowercased() == ".git" {
                    throw FolderProblem.links
                }
                let attributes = try fm.attributesOfItem(atPath: file.path)
                switch attributes[.type] as? FileAttributeType {
                case .typeDirectory: pending.append(file)
                case .typeRegular:
                    if workspace, (attributes[.referenceCount] as? NSNumber)?.intValue != 1 {
                        throw FolderProblem.links
                    }
                default: throw FolderProblem.links
                }
            }
        }
        var forbidden = ["commondir", "objects/info/alternates", "objects/info/http-alternates", "config.worktree", "info/grafts"]
        if workspace { forbidden.append("hooks") }
        guard !forbidden.contains(where: { fm.fileExists(atPath: metadata.appending(path: $0).path) })
        else { throw FolderProblem.sharedData }
        let config = metadata.appending(path: "config")
        let keys = try run(nil, [
            "config", "--file", config.path, "--no-includes", "--name-only", "--null", "--list"
        ])
        for key in keys.split(separator: "\0") {
            switch key {
            case "core.repositoryformatversion", "core.filemode", "core.bare", "core.logallrefupdates",
                 "core.ignorecase", "core.precomposeunicode", "core.autocrlf", "user.name", "user.email":
                continue
            default:
                let remote = key.hasPrefix("remote.") && (key.hasSuffix(".url") || key.hasSuffix(".fetch") || key.hasSuffix(".tagopt"))
                let tracking = key.hasPrefix("branch.") && (key.hasSuffix(".remote") || key.hasSuffix(".merge"))
                guard !workspace && (remote || tracking) else { throw FolderProblem.setting(String(key)) }
            }
        }
        guard try run(root, ["rev-parse", "--is-inside-work-tree"]) == "true"
        else { throw FolderProblem.setting("core.bare") }
    }

    @discardableResult
    static func run(
        _ directory: URL?, _ arguments: [String], input: FileHandle = .nullDevice, scratch: URL? = nil,
        otherwise problem: FolderProblem = .git
    ) throws -> String {
        try Task.checkCancellation()
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/git")
        process.environment = [
            "PATH": "/usr/bin:/bin", "HOME": "/dev/null", "LC_ALL": "C",
            "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_ATTR_NOSYSTEM": "1",
            "GIT_NO_LAZY_FETCH": "1", "GIT_ALLOW_PROTOCOL": "", "GIT_TERMINAL_PROMPT": "0",
            "GIT_NO_REPLACE_OBJECTS": "1", "GIT_OPTIONAL_LOCKS": "0"
        ]
        if let scratch {
            process.environment?["GIT_INDEX_FILE"] = scratch.appending(path: "index").path
            process.environment?["GIT_OBJECT_DIRECTORY"] = scratch.path
            process.environment?["GIT_ALTERNATE_OBJECT_DIRECTORIES"] = ".git/objects"
        }
        let location = directory.map { ["-C", $0.path, "--git-dir=.git"] } ?? ["-C", "/"]
        process.arguments = location + [
            "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
            "-c", "core.symlinks=false", "-c", "core.protectHFS=true", "-c", "core.protectNTFS=true",
            "-c", "gc.auto=0", "-c", "maintenance.auto=false"
        ] + arguments
        let pipe = Pipe()
        process.standardOutput = pipe
        process.standardError = FileHandle.nullDevice
        process.standardInput = input
        try process.run()
        var data = Data()
        let limit = scratch == nil ? 4 * 1024 * 1024 : 512 * 1024
        while let chunk = try pipe.fileHandleForReading.read(upToCount: 65_536), !chunk.isEmpty {
            guard data.count + chunk.count <= limit else {
                process.terminate()
                process.waitUntilExit()
                throw scratch == nil ? FolderProblem.tooLarge : FolderProblem.patch
            }
            data.append(chunk)
        }
        process.waitUntilExit()
        guard process.terminationStatus == 0 else { throw problem }
        guard let output = String(data: data, encoding: .utf8)
        else { throw scratch == nil ? FolderProblem.git : FolderProblem.patch }
        return scratch == nil ? output.trimmingCharacters(in: .newlines) : output
    }
}
