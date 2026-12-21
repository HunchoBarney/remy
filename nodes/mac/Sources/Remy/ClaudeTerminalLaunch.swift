import Foundation
import RemyCode

/// How Remy starts the person's own installed `claude`: unmodified, with no
/// arguments or injected input, in the verified working copy. The CLI keeps
/// its own login, trust and approval prompts. Remy reads none of its files.
struct ClaudeLaunch: Equatable {
    let executable: URL
    let directory: URL
    let environment: [String]

    /// Where installers put `claude`: Anthropic's native installer, Homebrew and npm's default prefix.
    static func searchPath(home: URL) -> [String] {
        [home.appending(path: ".local/bin").path, "/opt/homebrew/bin", "/usr/local/bin"]
    }

    /// Inherited variables the terminal keeps. Everything else, including any
    /// API key in Remy's environment, stays behind, so the CLI uses its own login.
    static let inherited: Set<String> = ["HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE", "SSH_AUTH_SOCK"]

    static func make(in workspace: URL, home: URL, environment: [String: String]) throws -> ClaudeLaunch {
        var isDirectory: ObjCBool = false
        let directory = workspace.standardizedFileURL
        guard directory.isFileURL, FileManager.default.fileExists(atPath: directory.path, isDirectory: &isDirectory),
              isDirectory.boolValue else { throw TerminalRefusal.folder }
        guard let executable = executable(home: home, environment: environment) else { throw TerminalRefusal.missing }
        var variables = environment.filter { inherited.contains($0.key) }
        variables["HOME"] = variables["HOME"] ?? home.path
        variables["LANG"] = variables["LANG"] ?? "en_US.UTF-8"
        variables["TERM"] = "xterm-256color"
        variables["COLORTERM"] = "truecolor"
        variables["PATH"] = unique([executable.deletingLastPathComponent().path] + searchPath(home: home)
            + ["/usr/bin", "/bin", "/usr/sbin", "/sbin"]).joined(separator: ":")
        return ClaudeLaunch(executable: executable, directory: directory,
                            environment: variables.map { "\($0.key)=\($0.value)" }.sorted())
    }

    /// The first usable `claude` on the installers' paths, then on the inherited PATH.
    /// Nothing under `~/.claude` is looked at or run.
    static func executable(home: URL, environment: [String: String]) -> URL? {
        let inherited = (environment["PATH"] ?? "").split(separator: ":").map(String.init)
        for directory in unique(searchPath(home: home) + inherited) where directory.hasPrefix("/") {
            let candidate = URL(fileURLWithPath: directory).appending(path: "claude").standardizedFileURL
            if !insideData(candidate, home: home), usable(candidate, home: home) { return candidate }
        }
        return nil
    }

    /// A regular file the person can run, owned by them or root, that nobody else can
    /// rewrite, and that doesn't resolve into the CLI's own data directory.
    private static func usable(_ candidate: URL, home: URL) -> Bool {
        guard let resolved = real(candidate.path), !insideData(URL(fileURLWithPath: resolved), home: home) else { return false }
        var info = stat()
        guard stat(resolved, &info) == 0, info.st_mode & S_IFMT == S_IFREG,
              info.st_uid == getuid() || info.st_uid == 0,
              info.st_mode & (S_IWGRP | S_IWOTH) == 0 else { return false }
        return access(resolved, X_OK) == 0
    }

    private static func insideData(_ url: URL, home: URL) -> Bool {
        let path = url.standardizedFileURL.pathComponents
        return [home.standardizedFileURL.path, real(home.path)].compactMap { $0 }.contains { home in
            let data = URL(fileURLWithPath: home).appending(path: ".claude").pathComponents
            return path.count >= data.count && Array(path.prefix(data.count)) == data
        }
    }

    private static func real(_ path: String) -> String? {
        guard let resolved = realpath(path, nil) else { return nil }
        defer { free(resolved) }
        return String(cString: resolved)
    }

    private static func unique(_ paths: [String]) -> [String] {
        var seen = Set<String>()
        return paths.filter { seen.insert($0).inserted }
    }
}

/// What the person sees when the terminal doesn't open.
extension TerminalRefusal {
    static let missing = TerminalRefusal("Claude Code isn't installed on this Mac.")
    static let folder = TerminalRefusal("That working copy isn't available.")
    static let busy = TerminalRefusal("Stop Claude Code first.")
    static let launch = TerminalRefusal("Claude Code didn't start.")
}
