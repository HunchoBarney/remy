import Foundation

/// Why a project folder or a task's copy of it can't be used, in words fit to show the person: what
/// is wrong with which folder, and what to do next. `reason` alone is safe to log.
public struct FolderRefusal: Error, LocalizedError, Sendable, Equatable {
    public enum Reason: String, Sendable {
        case missing, notAllowed, notRepository, insideRepository, holdsRepositories
        case worktree, submodule, sharedData, setting, detachedHead, noCommit
        case branchChanged, replaced
        case holdsCopies, trackedLinks, submodules, tooLarge, copyFailed, copyNotSaved
        case copyChanged, patchUnreadable, compareFailed
        case gitMissing, gitFailed
    }

    public let reason: Reason
    public let message: String

    init(_ reason: Reason, _ message: String) {
        self.reason = reason
        self.message = message
    }

    public var errorDescription: String? { message }
}

/// What a check found, before it is put into words for the folder it was about.
enum FolderProblem: Error, Equatable {
    case path, links, sharedData, setting(String), detachedHead, noCommit, git
    case trackedLinks, trackedSubmodules, tooLarge, patch, changed
}

extension FolderRefusal {
    private static let cloneAgain = "Clone it again into a new folder and choose that one."

    /// Why `chosen` was refused as a project. The checks have already refused it; this only looks for the reason.
    static func choosing(_ chosen: URL, _ error: Error) -> Error {
        if error is FolderRefusal || error is CancellationError { return error }
        let name = chosen.lastPathComponent
        let denied = FolderRefusal(.notAllowed, "Remy isn’t allowed to read “\(name)”. In System Settings, open Privacy & Security, then Files & Folders, and allow Remy. Then choose the folder again.")
        if isDenied(error) { return denied }
        guard let root = try? CanonicalPath.resolve(chosen), type(of: root) == .typeDirectory else {
            return FolderRefusal(.missing, "Remy can’t find “\(name)”. If you moved or renamed it, choose it again.")
        }
        let metadata = root.appending(path: ".git")
        switch type(of: metadata) {
        case .typeDirectory: break
        case .typeRegular: return linkedCheckout(name, metadata)
        case nil: return withoutRepository(name, root)
        default: return sharedData(name)
        }
        switch error as? FolderProblem {
        case .links, .sharedData: return sharedData(name)
        case .setting(let key):
            return FolderRefusal(.setting, "“\(name)” uses a Git setting Code can’t work with yet (\(safeSetting(key))). \(cloneAgain)")
        case .detachedHead:
            return FolderRefusal(.detachedHead, "“\(name)” isn’t on a branch right now. Switch it to a branch in Terminal or your Git app, then choose it again.")
        case .noCommit:
            return FolderRefusal(.noCommit, "“\(name)” has no commits yet, and Code starts from the last commit. Make a first commit, then choose it again.")
        default:
            guard Git.works else {
                return FolderRefusal(.gitMissing, "Git isn’t set up on this Mac, and Code needs it. Open Terminal, run xcode-select --install, then choose the folder again.")
            }
            return FolderRefusal(.gitFailed, "Git couldn’t read “\(name)”. Run git status in that folder in Terminal to see why, then choose it again.")
        }
    }

    static func moved(_ name: String, from branch: String, to other: String?) -> FolderRefusal {
        let now = other.map { "“\(name)” is now on the branch “\($0)”." } ?? "“\(name)” isn’t on a branch right now."
        return FolderRefusal(.branchChanged, "\(now) Switch it back to “\(branch)”, or choose the folder again and start a new task.")
    }

    static func replaced(_ name: String) -> FolderRefusal {
        FolderRefusal(.replaced, "“\(name)” isn’t the same folder you chose before. Choose it again and start a new task.")
    }

    /// Why a task's private copy couldn't be made from `name`.
    static func copying(_ name: String, _ error: Error) -> Error {
        if error is FolderRefusal || error is CancellationError || error is CodeError { return error }
        switch error as? FolderProblem {
        case .path:
            return FolderRefusal(.holdsCopies, "“\(name)” contains Remy’s own files, so Code can’t copy it. Choose a project inside it instead.")
        case .trackedLinks:
            return FolderRefusal(.trackedLinks, "“\(name)” has linked files (symlinks) in its last commit, and Code can’t copy those yet. Choose another project for now.")
        case .trackedSubmodules:
            return FolderRefusal(.submodules, "“\(name)” has other Git projects inside it (submodules), and Code can’t copy those yet. Choose another project for now.")
        case .tooLarge:
            return FolderRefusal(.tooLarge, "“\(name)” has too many files for Code to copy. Choose a smaller project.")
        case nil:
            return FolderRefusal(.copyNotSaved, "Remy couldn’t save a copy of “\(name)”. Check that this Mac has free space, then try again.")
        default:
            return FolderRefusal(.copyFailed, "Git couldn’t copy the last commit of “\(name)”. Run git fsck in that folder in Terminal to see why.")
        }
    }

    static func copyChanged(_ name: String) -> FolderRefusal {
        FolderRefusal(.copyChanged, "This task’s private copy of “\(name)” changed in a way Code can’t check, so the task can’t continue. Start a new task.")
    }

    static func comparing(_ name: String, _ error: Error) -> Error {
        if error is FolderRefusal || error is CancellationError { return error }
        return error as? FolderProblem == .patch
            ? FolderRefusal(.patchUnreadable, "These changes are too large to show here, or aren’t plain text. Review them in the task’s working copy.")
            : FolderRefusal(.compareFailed, "Git couldn’t compare this task’s copy of “\(name)” with where it started. Try again.")
    }

    private static func sharedData(_ name: String) -> FolderRefusal {
        FolderRefusal(.sharedData, "“\(name)” keeps some of its Git data somewhere else, or has links in it, and Code can’t work with that yet. \(cloneAgain)")
    }

    /// `.git` is a file: a linked worktree, a submodule, or a repository whose data lives elsewhere.
    private static func linkedCheckout(_ name: String, _ file: URL) -> FolderRefusal {
        guard let handle = try? FileHandle(forReadingFrom: file) else { return sharedData(name) }
        defer { try? handle.close() }
        let text = (try? handle.read(upToCount: 4096)).flatMap { String(data: $0, encoding: .utf8) } ?? ""
        let path = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if path.contains("/.git/modules/") {
            return FolderRefusal(.submodule, "“\(name)” is part of another Git project (a submodule), which Code can’t use yet. Choose a project of its own.")
        }
        guard let end = path.range(of: "/.git/worktrees/") else { return sharedData(name) }
        let main = path[..<end.lowerBound].split(separator: "/").last.map { ", “\($0)”" } ?? ""
        return FolderRefusal(.worktree, "“\(name)” is a Git worktree, which Code can’t use yet. Choose the project’s main folder\(main) instead.")
    }

    private static func withoutRepository(_ name: String, _ root: URL) -> FolderRefusal {
        let home = (try? CanonicalPath.resolve(FileManager.default.homeDirectoryForCurrentUser))?.path ?? "/"
        func holdsHome(_ url: URL) -> Bool { url.path == "/" || home == url.path || home.hasPrefix(url.path + "/") }
        var parent = root.deletingLastPathComponent()
        while !holdsHome(parent) {
            if type(of: parent.appending(path: ".git")) != nil {
                let project = parent.lastPathComponent
                return FolderRefusal(.insideRepository, "“\(name)” is a folder inside the project “\(project)”. Choose “\(project)” instead.")
            }
            parent.deleteLastPathComponent()
        }
        // Looking inside the home folder would make macOS ask about Desktop, Documents and Downloads.
        let inside = holdsHome(root) ? [] : repositories(in: root)
        if inside.count == 1 {
            return FolderRefusal(.holdsRepositories, "“\(name)” isn’t a project itself, but “\(inside[0])” inside it is. Choose “\(inside[0])” instead.")
        }
        if !inside.isEmpty {
            let names = inside.prefix(3).map { "“\($0)”" }.joined(separator: ", ")
            return FolderRefusal(.holdsRepositories, "“\(name)” isn’t a project itself. It has \(inside.count) projects inside, such as \(names). Choose one of those.")
        }
        return FolderRefusal(.notRepository, "“\(name)” isn’t a Git project, and Code needs one. Choose a project’s main folder, the one Git was set up in.")
    }

    /// Projects up to two folders down, by their path from `root`. Hidden folders and links are left alone.
    private static func repositories(in root: URL) -> [String] {
        var found: [String] = []
        var looked = 0
        func look(_ directory: URL, _ prefix: String, deeper: Bool) {
            let entries = ((try? FileManager.default.contentsOfDirectory(atPath: directory.path)) ?? []).sorted()
            for entry in entries where !entry.hasPrefix(".") {
                guard looked < 1_000 else { return }
                let url = directory.appending(path: entry)
                guard type(of: url) == .typeDirectory else { continue }
                looked += 1
                if type(of: url.appending(path: ".git")) == .typeDirectory { found.append(prefix + entry) }
                else if deeper { look(url, "\(prefix)\(entry)/", deeper: false) }
            }
        }
        look(root, "", deeper: true)
        return found
    }

    private static func type(of url: URL) -> FileAttributeType? {
        (try? FileManager.default.attributesOfItem(atPath: url.path))?[.type] as? FileAttributeType
    }

    private static func isDenied(_ error: Error) -> Bool {
        (error as? CocoaError)?.code == .fileReadNoPermission
    }

    /// A setting's name without its middle part, which can hold an address with a password in it.
    private static func safeSetting(_ key: String) -> String {
        let parts = key.split(separator: ".")
        guard parts.count > 2, let first = parts.first, let last = parts.last else { return key }
        return "\(first).….\(last)"
    }
}
