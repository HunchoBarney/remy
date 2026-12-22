import Foundation
import Testing
import RemyCode

struct WorkspaceTests {
    @Test func patchIncludesFinalFilesAgainstBaselineWithoutChangingIndexOrObjects() throws {
        try withProject { source, copies in
            let workspace = try Workspace.create(for: ProjectFolder.pick(source), in: copies)
            let root = workspace.root
            #expect(try workspace.patch().isEmpty)
            try write("session commit\n", root, "file")
            try git(root, "add", "file")
            try git(root, "commit", "-qm", "local")
            try write("staged\n", root, "staged")
            try git(root, "add", "staged")
            try write("latest\n", root, "staged")
            try write("new\n", root, "new file")
            try write("ignored content\n", root, "ignored")
            try Data([0, 255, 0]).write(to: root.appending(path: "binary"))
            try FileManager.default.removeItem(at: root.appending(path: ".gitattributes"))
            let index = try Data(contentsOf: root.appending(path: ".git/index"))
            let objects = try git(root, "count-objects", "-v")
            let patch = try workspace.patch()
            #expect(patch.contains("-committed"))
            #expect(patch.contains("+session commit"))
            #expect(patch.contains("+latest"))
            #expect(!patch.contains("+staged"))
            #expect(patch.contains("+new"))
            #expect(patch.contains("deleted file mode"))
            #expect(patch.contains("Binary files /dev/null and b/binary differ"))
            #expect(!patch.contains("ignored content"))
            #expect(patch.hasSuffix("\n"))
            #expect(try Data(contentsOf: root.appending(path: ".git/index")) == index)
            #expect(try git(root, "count-objects", "-v") == objects)
        }
    }

    @Test func patchRejectsLinksUnsafeTextAndExcessiveOutput() throws {
        try withProject { source, copies in
            let workspace = try Workspace.create(for: ProjectFolder.pick(source), in: copies)
            try write("unsafe\u{1B}[2J", workspace.root, "file")
            #expect(throws: (any Error).self) { try workspace.patch() }
            try write(String(repeating: "x", count: 600_000), workspace.root, "file")
            #expect(throws: (any Error).self) { try workspace.patch() }
            try write("ordinary", workspace.root, "file")
            try FileManager.default.createSymbolicLink(at: workspace.root.appending(path: "escape"), withDestinationURL: source)
            #expect(throws: (any Error).self) { try workspace.patch() }
        }
    }

    @Test func snapshotIncludesOnlyTheCommittedTreeAndNoSharedMetadata() throws {
        try withProject { source, copies in
            let baseline = try git(source, "rev-parse", "HEAD")
            try git(source, "remote", "add", "origin", "https://example.invalid/project")
            try write("staged", source, "file")
            try git(source, "add", "file")
            try write("unstaged", source, "file")
            try write("not committed", source, "scratch")
            try write("not committed", source, "ignored")
            let index = try Data(contentsOf: source.appending(path: ".git/index"))
            let folder = try ProjectFolder.pick(source)
            #expect(folder.branch == "feature/test")
            let first = try Workspace.create(for: folder, in: copies)
            let second = try Workspace.create(for: folder, in: copies)
            #expect(first.root != second.root)
            #expect(first.root.deletingLastPathComponent().path == copies.path)
            #expect(UUID(uuidString: first.root.lastPathComponent) != nil)
            #expect(first.baseline == baseline)
            #expect(try git(first.root, "rev-parse", "HEAD") == baseline)
            #expect(try git(first.root, "branch", "--show-current") == first.branch)
            #expect(try git(first.root, "rev-list", "--count", "--all") == "1")
            #expect(try git(first.root, "status", "--porcelain").isEmpty)
            #expect(try git(first.root, "remote").isEmpty)
            for path in ["ignored", "scratch", ".git/objects/info/alternates", ".git/commondir", ".git/hooks"] {
                #expect(!FileManager.default.fileExists(atPath: first.root.appending(path: path).path))
            }
            #expect(try read(first.root, "file") == "committed")
            try write("session edit", first.root, "file")
            #expect(try read(second.root, "file") == "committed")
            #expect(try read(source, "file") == "unstaged")
            #expect(try Data(contentsOf: source.appending(path: ".git/index")) == index)
            #expect(try git(source, "rev-parse", "HEAD") == baseline)
            try FileManager.default.moveItem(at: source, to: source.appendingPathExtension("moved"))
            try git(first.root, "fsck", "--strict")
            #expect(try git(first.root, "show", "HEAD:file") == "committed")
            #expect(throws: (any Error).self) { try first.verify(for: folder) }
        }
    }

    @Test func resumeChecksSourceAndWorkspaceAfterRoundTripAndAllowsEdits() throws {
        try withProject { source, copies in
            let folder = try roundTrip(ProjectFolder.pick(source))
            let workspace = try roundTrip(Workspace.create(for: folder, in: copies))
            try write("changed", workspace.root, "file")
            try write("new", workspace.root, "untracked")
            try workspace.verify(for: folder)
            let other = try Workspace.create(for: folder, in: copies)
            let unrelated = try ProjectFolder.pick(other.root)
            #expect(throws: (any Error).self) { try workspace.verify(for: unrelated) }
            try git(workspace.root, "switch", "-c", "wrong-branch")
            #expect(throws: (any Error).self) { try workspace.verify(for: folder) }
            try git(source, "switch", "-c", "elsewhere")
            #expect(throws: (any Error).self) { try folder.verify() }
            #expect(throws: (any Error).self) { try Workspace.create(for: folder, in: copies) }
        }
    }

    @Test(arguments: ["source", "workspace", "workspace/.git", "source/.git"])
    func replacedDirectoryNeverInheritsTrust(replaced: String) throws {
        try withProject { source, copies in
            let folder = try ProjectFolder.pick(source)
            let workspace = try Workspace.create(for: folder, in: copies)
            var target = replaced.hasPrefix("source") ? source : workspace.root
            if replaced.hasSuffix("/.git") { target.append(path: ".git") }
            let old = target.appendingPathExtension("old")
            try FileManager.default.moveItem(at: target, to: old)
            try FileManager.default.copyItem(at: old, to: target)
            #expect(throws: (any Error).self) { try workspace.verify(for: folder) }
        }
    }

    @Test func refusesNonRepositorySubdirectoryDetachedHeadAndOverlappingRoots() throws {
        try withProject { source, copies in
            #expect(throws: (any Error).self) { try ProjectFolder.pick(copies) }
            let nested = source.appending(path: "subdirectory")
            try FileManager.default.createDirectory(at: nested, withIntermediateDirectories: false)
            #expect(throws: (any Error).self) { try ProjectFolder.pick(nested) }
            let folder = try ProjectFolder.pick(source)
            #expect(throws: (any Error).self) { try Workspace.create(for: folder, in: nested) }
            #expect(try FileManager.default.contentsOfDirectory(atPath: nested.path).isEmpty)
            try git(source, "switch", "--detach")
            #expect(throws: (any Error).self) { try ProjectFolder.pick(source) }
        }
    }

    @Test func rejectsMalformedNestedMetadataWithoutDiscoveringAParentRepository() throws {
        try withProject { source, _ in
            let child = source.appending(path: "nested")
            try FileManager.default.createDirectory(at: child.appending(path: ".git"), withIntermediateDirectories: true)
            try write("", child, ".git/config")
            #expect(throws: (any Error).self) { try ProjectFolder.pick(child) }
            try git(source, "config", "core.bare", "true")
            #expect(throws: (any Error).self) { try ProjectFolder.pick(source) }
        }
    }

    @Test func packedSourceWithLocalHooksDoesNotRunSetupOrTransferOtherObjects() throws {
        try withProject { source, copies in
            try git(source, "gc", "--quiet")
            let marker = copies.appending(path: "ran")
            let hooks = source.appending(path: ".git/hooks")
            try FileManager.default.createDirectory(at: hooks, withIntermediateDirectories: true)
            for name in ["post-checkout", "post-index-change", "reference-transaction"] {
                try write("#!/bin/sh\ntouch '\(marker.path)'\n", hooks, name)
                try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: hooks.appending(path: name).path)
            }
            let oldCommit = try git(source, "rev-parse", "HEAD^")
            let workspace = try Workspace.create(for: ProjectFolder.pick(source), in: copies)
            #expect(!FileManager.default.fileExists(atPath: marker.path))
            let objects = try git(workspace.root, "cat-file", "--batch-all-objects", "--batch-check")
            #expect(!objects.contains(oldCommit))
        }
    }

    @Test func rejectsSymlinkRootsAndMetadataRedirection() throws {
        try withProject { source, copies in
            let alias = source.appendingPathExtension("alias")
            try FileManager.default.createSymbolicLink(at: alias, withDestinationURL: source)
            let folder = try ProjectFolder.pick(source)
            #expect(try ProjectFolder.pick(alias) == folder)
            #expect(throws: (any Error).self) { try Workspace.create(for: folder, in: alias) }
            let metadata = source.appending(path: ".git")
            let moved = source.appendingPathExtension("metadata")
            try FileManager.default.moveItem(at: metadata, to: moved)
            try FileManager.default.createSymbolicLink(at: metadata, withDestinationURL: moved)
            #expect(throws: (any Error).self) { try ProjectFolder.pick(source) }
        }
    }

    @Test func acceptsSymlinkedParentsByUsingCanonicalRoots() throws {
        try withProject { source, copies in
            let parent = source.deletingLastPathComponent()
            let linked = parent.deletingLastPathComponent().appending(path: "linked-\(UUID().uuidString)")
            try FileManager.default.createSymbolicLink(at: linked, withDestinationURL: parent)
            defer { try? FileManager.default.removeItem(at: linked) }
            let folder = try ProjectFolder.pick(linked.appending(path: source.lastPathComponent))
            #expect(folder.root.path == source.path)
            let workspace = try Workspace.create(for: folder, in: linked.appending(path: copies.lastPathComponent))
            #expect(workspace.root.deletingLastPathComponent().path == copies.path)
            try workspace.verify(for: folder)
        }
    }

    @Test func rejectsInnerLinkEscapingTheCanonicalWorkspace() throws {
        try withProject { source, copies in
            let folder = try ProjectFolder.pick(source)
            let workspace = try Workspace.create(for: folder, in: copies)
            try FileManager.default.createSymbolicLink(at: workspace.root.appending(path: "outside"),
                                                       withDestinationURL: source.deletingLastPathComponent())
            #expect(throws: (any Error).self) { try workspace.verify(for: folder) }
        }
    }

    @Test func rejectsTrackedSymlinksAndCleansPartialWorkspace() throws {
        try withProject { source, copies in
            try FileManager.default.createSymbolicLink(at: source.appending(path: "link"), withDestinationURL: copies)
            try git(source, "add", "link")
            try git(source, "commit", "-qm", "link")
            #expect(throws: (any Error).self) {
                try Workspace.create(for: ProjectFolder.pick(source), in: copies)
            }
            #expect(try FileManager.default.contentsOfDirectory(atPath: copies.path).isEmpty)
        }
    }

    @Test(arguments: ["symlink", "hardlink", "alternates", "hook", "config", "shallow", "missingBoundary", "extraBoundary"])
    func refusesUnsafeResume(change: String) throws {
        try withProject { source, copies in
            let folder = try ProjectFolder.pick(source)
            let workspace = try Workspace.create(for: folder, in: copies)
            let link = workspace.root.appending(path: "ignored")
            switch change {
            case "symlink":
                try FileManager.default.createSymbolicLink(at: link, withDestinationURL: source)
            case "hardlink":
                try FileManager.default.linkItem(at: source.appending(path: "file"), to: link)
            case "alternates":
                try write(source.appending(path: ".git/objects").path, workspace.root, ".git/objects/info/alternates")
            case "hook":
                try FileManager.default.createDirectory(at: workspace.root.appending(path: ".git/hooks"), withIntermediateDirectories: true)
                try write("fixture", workspace.root, ".git/hooks/post-checkout")
            case "shallow":
                try write("", workspace.root, ".git/shallow")
            case "missingBoundary":
                try FileManager.default.removeItem(at: workspace.root.appending(path: ".git/shallow"))
            case "extraBoundary":
                try write("\(workspace.baseline)\n\(workspace.baseline)\n", workspace.root, ".git/shallow")
            default:
                try git(workspace.root, "config", "core.worktree", source.path)
            }
            #expect(throws: (any Error).self) { try workspace.verify(for: folder) }
        }
    }

    @Test(arguments: ["filter.trip.clean", "diff.trip.command", "core.fsmonitor", "core.hooksPath", "include.path", "core.worktree"])
    func rejectsUnsafeSourceConfigBeforeRunningAnyDriver(key: String) throws {
        try withProject { source, copies in
            let marker = copies.appending(path: "ran")
            let script = source.appending(path: "trip")
            try write("#!/bin/sh\ntouch '\(marker.path)'\n", source, "trip")
            try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: script.path)
            try git(source, "config", key, script.path)
            #expect(throws: (any Error).self) {
                try Workspace.create(for: ProjectFolder.pick(source), in: copies)
            }
            #expect(!FileManager.default.fileExists(atPath: marker.path))
        }
    }
}

/// A refused folder says what is wrong with which folder and what to do next, never its full path.
struct FolderRefusalTests {
    private func refusal(_ body: () throws -> Void) -> FolderRefusal? {
        do { try body() } catch let refusal as FolderRefusal { return refusal } catch { Issue.record("\(error)") }
        return nil
    }

    private func expect(_ refusal: FolderRefusal?, _ reason: FolderRefusal.Reason, _ words: String..., sourceLocation: SourceLocation = #_sourceLocation) {
        #expect(refusal?.reason == reason, sourceLocation: sourceLocation)
        for word in words {
            #expect(refusal?.message.contains(word) == true, "\(refusal?.message ?? "") lacks \(word)", sourceLocation: sourceLocation)
        }
        #expect(refusal?.message.contains("“/") == false, "\(refusal?.message ?? "") has a path", sourceLocation: sourceLocation)
        #expect(refusal?.localizedDescription == refusal?.message, sourceLocation: sourceLocation)
    }

    @Test func aFolderThatIsNoProjectSaysWhatToChooseInstead() throws {
        try withProject { source, copies in
            expect(refusal { _ = try ProjectFolder.pick(copies) }, .notRepository, "“working copies” isn’t a Git project", "main folder")
            let nested = source.appending(path: "subdirectory")
            try FileManager.default.createDirectory(at: nested, withIntermediateDirectories: false)
            expect(refusal { _ = try ProjectFolder.pick(nested) }, .insideRepository, "“subdirectory”", "Choose “\(source.lastPathComponent)” instead")
            expect(refusal { _ = try ProjectFolder.pick(source.appendingPathExtension("gone")) }, .missing, "can’t find", ".gone”")
        }
    }

    @Test func aFolderOfProjectsNamesThem() throws {
        try withProject { source, copies in
            let parent = copies.appending(path: "Code")
            try FileManager.default.createDirectory(at: parent, withIntermediateDirectories: false)
            try FileManager.default.copyItem(at: source, to: parent.appending(path: "shop"))
            expect(refusal { _ = try ProjectFolder.pick(parent) }, .holdsRepositories, "“Code” isn’t a project itself", "Choose “shop” instead")
            for name in ["app", "site", "tools"] {
                try FileManager.default.copyItem(at: source, to: parent.appending(path: name))
            }
            expect(refusal { _ = try ProjectFolder.pick(parent) }, .holdsRepositories, "4 projects inside", "“app”, “shop”, “site”")
        }
    }

    @Test func aProjectInAnUnsupportedStateSaysHowToFixIt() throws {
        try withProject { source, copies in
            let name = "“\(source.lastPathComponent)”"
            try git(source, "switch", "-q", "--detach")
            expect(refusal { _ = try ProjectFolder.pick(source) }, .detachedHead, name, "isn’t on a branch", "Switch it to a branch")
            try git(source, "switch", "-q", "feature/test")
            try git(source, "config", "http.https://person:secret@example.invalid/.proxy", "x")
            let setting = refusal { _ = try ProjectFolder.pick(source) }
            expect(setting, .setting, name, "http.….proxy", "Clone it again")
            #expect(setting?.message.contains("secret") == false)
            try git(source, "config", "--unset", "http.https://person:secret@example.invalid/.proxy")
            try write("x", source, ".git/commondir")
            expect(refusal { _ = try ProjectFolder.pick(source) }, .sharedData, name, "Clone it again")
            try FileManager.default.removeItem(at: source.appending(path: ".git/commondir"))
            _ = try ProjectFolder.pick(source)
            let empty = copies.appending(path: "empty")
            try FileManager.default.createDirectory(at: empty, withIntermediateDirectories: false)
            try git(empty, "init", "--template=", "-q", "-b", "main")
            expect(refusal { _ = try ProjectFolder.pick(empty) }, .noCommit, "“empty” has no commits yet", "Make a first commit")
            try write("[broken", source, ".git/config")
            expect(refusal { _ = try ProjectFolder.pick(source) }, .gitFailed, name, "Run git status")
        }
    }

    @Test func aWorktreeOrSubmoduleNamesTheFolderToUse() throws {
        try withProject { source, copies in
            let tree = copies.appending(path: "tree")
            try git(source, "worktree", "add", "-q", tree.path, "-b", "side")
            expect(refusal { _ = try ProjectFolder.pick(tree) }, .worktree, "“tree” is a Git worktree", "main folder, “\(source.lastPathComponent)”")
            let part = copies.appending(path: "part")
            try FileManager.default.createDirectory(at: part, withIntermediateDirectories: false)
            try write("gitdir: ../.git/modules/part\n", part, ".git")
            expect(refusal { _ = try ProjectFolder.pick(part) }, .submodule, "“part”", "Choose a project of its own")
        }
    }

    @Test func aChangedProjectSaysWhichBranchToSwitchBackTo() throws {
        try withProject { source, copies in
            let folder = try ProjectFolder.pick(source)
            let workspace = try Workspace.create(for: folder, in: copies)
            try git(source, "switch", "-q", "-c", "elsewhere")
            expect(refusal { try workspace.verify(for: folder) }, .branchChanged, "now on the branch “elsewhere”")
            expect(refusal { _ = try workspace.patch() }, .branchChanged, "now on the branch “elsewhere”")
            expect(refusal { _ = try Workspace.create(for: folder, in: copies) }, .branchChanged, "Switch it back to “feature/test”", "start a new task")
            try git(source, "switch", "-q", "--detach")
            expect(refusal { _ = try workspace.patch() }, .branchChanged, "isn’t on a branch right now")
            try git(source, "switch", "-q", "feature/test")
            try folder.verify()
            try write("", workspace.root, ".git/shallow")
            expect(refusal { try workspace.verify(for: folder) }, .copyChanged, "private copy", "Start a new task")
            let old = source.appendingPathExtension("old")
            try FileManager.default.moveItem(at: source, to: old)
            expect(refusal { try folder.verify() }, .missing, "If you moved or renamed it")
            try FileManager.default.copyItem(at: old, to: source)
            expect(refusal { try folder.verify() }, .replaced, "isn’t the same folder", "Choose it again")
        }
    }

    @Test func aProjectThatCannotBeCopiedSaysWhy() throws {
        try withProject { source, copies in
            let nested = source.appending(path: "inside")
            try FileManager.default.createDirectory(at: nested, withIntermediateDirectories: false)
            expect(refusal { _ = try Workspace.create(for: ProjectFolder.pick(source), in: nested) }, .holdsCopies, "Remy’s own files")
            let head = try git(source, "rev-parse", "HEAD")
            try git(source, "update-index", "--add", "--cacheinfo", "160000,\(head),part")
            try git(source, "commit", "-qm", "submodule")
            expect(refusal { _ = try Workspace.create(for: ProjectFolder.pick(source), in: copies) }, .submodules, "submodules")
            try git(source, "reset", "-q", "--hard", head)
            try FileManager.default.createSymbolicLink(at: source.appending(path: "link"), withDestinationURL: copies)
            try git(source, "add", "link")
            try git(source, "commit", "-qm", "link")
            let linked = refusal { _ = try Workspace.create(for: ProjectFolder.pick(source), in: copies) }
            expect(linked, .trackedLinks, "symlinks", "Choose another project")
            #expect(try FileManager.default.contentsOfDirectory(atPath: copies.path).isEmpty)
        }
    }

    @Test func changesTooLargeToShowSayWhereToReviewThem() throws {
        try withProject { source, copies in
            let workspace = try Workspace.create(for: ProjectFolder.pick(source), in: copies)
            try write(String(repeating: "x", count: 600_000), workspace.root, "file")
            expect(refusal { _ = try workspace.patch() }, .patchUnreadable, "too large", "working copy")
        }
    }
}

private func withProject(_ body: (URL, URL) throws -> Void) throws {
    let fm = FileManager.default
    let directory = try resolvedTemporaryDirectory().appending(path: UUID().uuidString)
    let source = directory.appending(path: "test repo ; $(false)")
    let copies = directory.appending(path: "working copies")
    defer { try? fm.removeItem(at: directory) }
    for url in [source, copies] {
        try fm.createDirectory(at: url, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    }
    try git(source, "init", "--template=", "-q", "-b", "feature/test")
    try write("first commit", source, "file")
    try git(source, "add", "file")
    try git(source, "commit", "-qm", "first")
    try write("committed", source, "file")
    try write("ignored\n", source, ".gitignore")
    try write("file filter=trip diff=trip\n", source, ".gitattributes")
    try git(source, "add", "file", ".gitignore", ".gitattributes")
    try git(source, "commit", "-qm", "second")
    try body(source, copies)
}

private func resolvedTemporaryDirectory() throws -> URL {
    guard let path = realpath(FileManager.default.temporaryDirectory.path, nil) else { throw CocoaError(.fileNoSuchFile) }
    defer { free(path) }
    return URL(fileURLWithPath: String(cString: path), isDirectory: true)
}

private func roundTrip<T: Codable>(_ value: T) throws -> T {
    try JSONDecoder().decode(T.self, from: JSONEncoder().encode(value))
}

private func write(_ text: String, _ root: URL, _ name: String) throws {
    try Data(text.utf8).write(to: root.appending(path: name))
}

private func read(_ root: URL, _ name: String) throws -> String {
    try String(contentsOf: root.appending(path: name), encoding: .utf8)
}

@discardableResult
private func git(_ root: URL, _ arguments: String...) throws -> String {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: "/usr/bin/git")
    process.environment = ["GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null", "PATH": "/usr/bin:/bin"]
    process.arguments = ["-C", root.path, "-c", "user.name=Fixture", "-c", "user.email=test@example.invalid"] + arguments
    let output = Pipe()
    process.standardOutput = output
    try process.run()
    let data = output.fileHandleForReading.readDataToEndOfFile()
    process.waitUntilExit()
    guard process.terminationStatus == 0 else { throw CocoaError(.fileReadUnknown) }
    return String(decoding: data, as: UTF8.self).trimmingCharacters(in: .newlines)
}
