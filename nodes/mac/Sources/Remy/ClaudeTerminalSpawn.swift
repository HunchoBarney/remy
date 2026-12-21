import Darwin
import Foundation
import RemyCode

/// Starts Claude in a new pseudo-terminal as its own responsible process. macOS
/// then attributes Claude's privacy access, and that of anything it runs, to
/// Claude and not to Remy, so Remy's grants (screen, microphone, contacts,
/// Accessibility, files) don't carry over. Remy's own executable is the
/// trampoline: in the new process it makes the terminal Claude's controlling
/// terminal, enters the working copy and becomes `claude`.
enum ClaudeSpawn {
    static let flag = "--claude-terminal-exec"

    struct Child {
        let pid: pid_t
        let master: Int32
    }

    private typealias Disclaim = @convention(c) (UnsafeMutablePointer<posix_spawnattr_t?>, Int32) -> Int32
    private typealias Responsible = @convention(c) (pid_t) -> pid_t

    private static func symbol(_ name: String) -> UnsafeMutableRawPointer? {
        dlsym(UnsafeMutableRawPointer(bitPattern: -2), name)
    }

    /// The process macOS holds responsible for `pid`'s privacy access, if the system reports one.
    static func responsible(for pid: pid_t) -> pid_t? {
        guard let symbol = symbol("responsibility_get_pid_responsible_for_pid") else { return nil }
        let responsible = unsafeBitCast(symbol, to: Responsible.self)(pid)
        return responsible > 0 ? responsible : nil
    }

    /// Spawns the trampoline in a new session on a new terminal, disclaiming
    /// responsibility for it, and checks macOS took the disclaim. Refuses rather
    /// than start Claude under Remy's grants.
    static func start(_ launch: ClaudeLaunch, trampoline: URL, size: winsize) throws -> Child {
        guard let symbol = symbol("responsibility_spawnattrs_setdisclaim") else { throw TerminalRefusal.launch }
        let disclaim = unsafeBitCast(symbol, to: Disclaim.self)
        var size = size
        var master: Int32 = -1
        var slave: Int32 = -1
        guard openpty(&master, &slave, nil, nil, &size) == 0 else { throw TerminalRefusal.launch }
        defer { close(slave) }
        _ = fcntl(master, F_SETFD, FD_CLOEXEC)
        _ = fcntl(slave, F_SETFD, FD_CLOEXEC)

        var attributes: posix_spawnattr_t?
        var actions: posix_spawn_file_actions_t?
        posix_spawnattr_init(&attributes)
        posix_spawn_file_actions_init(&actions)
        defer {
            posix_spawnattr_destroy(&attributes)
            posix_spawn_file_actions_destroy(&actions)
        }
        var defaults = sigset_t()
        var mask = sigset_t()
        sigfillset(&defaults)
        sigemptyset(&mask)
        let flags = POSIX_SPAWN_SETSID | POSIX_SPAWN_SETSIGDEF | POSIX_SPAWN_SETSIGMASK | POSIX_SPAWN_CLOEXEC_DEFAULT
        var pid: pid_t = 0
        let arguments = [trampoline.path, flag, launch.executable.path, launch.directory.path]
        guard posix_spawnattr_setflags(&attributes, Int16(flags)) == 0,
              posix_spawnattr_setsigdefault(&attributes, &defaults) == 0,
              posix_spawnattr_setsigmask(&attributes, &mask) == 0,
              disclaim(&attributes, 1) == 0,
              posix_spawn_file_actions_adddup2(&actions, slave, 0) == 0,
              posix_spawn_file_actions_adddup2(&actions, slave, 1) == 0,
              posix_spawn_file_actions_adddup2(&actions, slave, 2) == 0,
              withCStrings(arguments, { argv in
                  withCStrings(launch.environment) { envp in posix_spawn(&pid, trampoline.path, &actions, &attributes, argv, envp) }
              }) == 0, pid > 0
        else {
            close(master)
            throw TerminalRefusal.launch
        }
        guard responsible(for: pid) == pid else {
            kill(pid, SIGKILL)
            var status: Int32 = 0
            while waitpid(pid, &status, 0) == -1, errno == EINTR {}
            close(master)
            throw TerminalRefusal.launch
        }
        return Child(pid: pid, master: master)
    }

    /// Runs first in the spawned process, before anything else in Remy.
    static func trampoline(_ arguments: [String]) -> Never {
        guard arguments.count == 4, ioctl(0, TIOCSCTTY, 0) == 0, chdir(arguments[3]) == 0 else { _exit(126) }
        var argv: [UnsafeMutablePointer<CChar>?] = [strdup("claude"), nil]
        execv(arguments[2], &argv)
        _exit(127)
    }

    private static func withCStrings<R>(_ strings: [String], _ body: (UnsafePointer<UnsafeMutablePointer<CChar>?>) -> R) -> R {
        let pointers: [UnsafeMutablePointer<CChar>?] = strings.map { strdup($0) } + [nil]
        defer { pointers.forEach { free($0) } }
        return pointers.withUnsafeBufferPointer { body($0.baseAddress!) }
    }
}
