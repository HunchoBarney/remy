import Foundation
import RemyCode

/// The sessions exactly as nodes/mac/Sources/Remy/CodeHost.swift `open(_:)` makes them.
/// When that wiring changes, this file is the one to change with it.
struct Wiring {
    let directory: URL
    let account: UUID
    let helper: URL
    let editing: Bool
    /// With a place, the coding harness runs instead of the private copies, as `code.harness` does in the app.
    var harness: HarnessPlace?
    var github: (any GitHubTokens)?
    var brain: BrainRunner?

    func open(
        pick: @escaping CodeSessions.PickFolder, confirm: @escaping CodeSessions.Confirm,
        openURL: @escaping @Sendable (URL) async -> Void
    ) throws -> any CodeServing {
        let present: CodeSessions.Present = { _ in throw CodeError.unavailable }
        let terminal: CodeSessions.Terminal = { (.unavailable, nil) }
        let copies = try CodeSessions.copies(in: directory, account: account)
        let base = copies.deletingLastPathComponent().appending(path: "Helper", directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: base, withIntermediateDirectories: true,
                                                attributes: [.posixPermissions: 0o700])
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: base.path)
        let link = HelperLink { [helper, harness] in
            try CodeHelper(executable: helper, baseDirectory: base, allowedRoots: [copies], harness: harness)
        }
        if harness != nil {
            return try HarnessSessions(directory: directory, account: account, link: link, github: github, brain: brain,
                                       pick: pick, open: openURL)
        }
        #if EDITING_OPTION
        if editing {
            return try CodeSessions(
                directory: directory, account: account, link: link, claude: .unavailable, editingEnabled: true,
                pick: pick, confirm: confirm, present: present, terminal: terminal, open: openURL
            )
        }
        #endif
        return try CodeSessions(
            directory: directory, account: account, link: link, claude: .unavailable, pick: pick, confirm: confirm,
            present: present, terminal: terminal, open: openURL
        )
    }
}
