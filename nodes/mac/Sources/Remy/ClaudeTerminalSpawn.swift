import Darwin
import Foundation
import RemyCode

/// Starts Claude in a new pseudo-terminal as its own responsible process. macOS
/// then attributes Claude's privacy access, and that of anything it runs, to
/// Claude and not to Remy, so Remy's grants (screen, microphone, contacts,
/// Accessibility, files) don't carry over.
///
/// macOS fixes a disclaimed process's privacy identity from the image it is
/// spawned with (JARA-368's TCC log on main bb766d8 judged a Remy trampoline
/// that later became `claude` as Remy). So Remy's executable runs first as a
/// plain session leader: it makes the terminal its controlling terminal, then
/// spawns `claude` itself under the disclaim in the working copy, suspended, reports
/// its PID and waits for Remy's go before letting it run. `claude` shares the
/// session, terminal and process group.
enum ClaudeSpawn {
    static let flag = "--claude-terminal-exec"
    /// The trampoline reports Claude's PID on this descriptor, then closes it.
    private static let report: Int32 = 3
    /// Remy writes one byte here once its checks pass; end of file without it means refused.
    private static let go: Int32 = 4

    struct Child {
        /// The trampoline: Remy's child, the session leader and the process group.
        let pid: pid_t
        /// `claude`, its own responsible process.
        let claude: pid_t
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

    /// Spawns the trampoline in a new session on a new terminal and waits for it to
    /// report `claude`, still suspended. Checks macOS took the disclaim for `claude` and
    /// the terminal is the session's, and only then lets it run; refuses rather than start
    /// Claude under Remy's grants. A refusal signals only what Remy still owns: its
    /// unreaped trampoline and that process's group.
    static func start(_ launch: ClaudeLaunch, trampoline: URL, size: winsize,
                      verify: (Child) -> Bool = { responsible(for: $0.claude) == $0.claude && tcgetpgrp($0.master) == $0.pid }) throws -> Child {
        var size = size
        var master: Int32 = -1
        var slave: Int32 = -1
        guard openpty(&master, &slave, nil, nil, &size) == 0 else { throw TerminalRefusal.launch }
        defer { close(slave) }
        _ = fcntl(master, F_SETFD, FD_CLOEXEC)
        _ = fcntl(slave, F_SETFD, FD_CLOEXEC)
        var pipe = [Int32](repeating: -1, count: 2)
        guard Darwin.pipe(&pipe) == 0 else {
            close(master)
            throw TerminalRefusal.launch
        }
        defer { close(pipe[0]) }
        _ = fcntl(pipe[0], F_SETFD, FD_CLOEXEC)
        _ = fcntl(pipe[1], F_SETFD, FD_CLOEXEC)
        var release = [Int32](repeating: -1, count: 2)
        guard Darwin.pipe(&release) == 0 else {
            close(master)
            close(pipe[1])
            throw TerminalRefusal.launch
        }
        defer { if release[1] >= 0 { close(release[1]) } }
        _ = fcntl(release[0], F_SETFD, FD_CLOEXEC)
        _ = fcntl(release[1], F_SETFD, FD_CLOEXEC)
        _ = fcntl(release[1], F_SETNOSIGPIPE, 1)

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
        let spawned = posix_spawnattr_setflags(&attributes, Int16(flags)) == 0
            && posix_spawnattr_setsigdefault(&attributes, &defaults) == 0
            && posix_spawnattr_setsigmask(&attributes, &mask) == 0
            && posix_spawn_file_actions_adddup2(&actions, slave, 0) == 0
            && posix_spawn_file_actions_adddup2(&actions, slave, 1) == 0
            && posix_spawn_file_actions_adddup2(&actions, slave, 2) == 0
            && posix_spawn_file_actions_adddup2(&actions, pipe[1], report) == 0
            && posix_spawn_file_actions_adddup2(&actions, release[0], go) == 0
            && withCStrings(arguments, { argv in
                withCStrings(launch.environment) { envp in posix_spawn(&pid, trampoline.path, &actions, &attributes, argv, envp) }
            }) == 0 && pid > 0
        close(pipe[1])
        close(release[0])
        guard spawned else {
            close(master)
            throw TerminalRefusal.launch
        }
        let claude = reported(pipe[0])
        var byte: UInt8 = 1
        guard let claude, claude > 0, verify(Child(pid: pid, claude: claude, master: master)),
              write(release[1], &byte, 1) == 1 else {
            close(release[1])
            release[1] = -1
            kill(-pid, SIGKILL)
            kill(pid, SIGKILL)
            var status: Int32 = 0
            while waitpid(pid, &status, 0) == -1, errno == EINTR {}
            close(master)
            throw TerminalRefusal.launch
        }
        return Child(pid: pid, claude: claude, master: master)
    }

    /// Claude's PID from the trampoline, or nil if it reported none within 5 seconds.
    private static func reported(_ descriptor: Int32) -> pid_t? {
        var value: pid_t = 0
        var read = 0
        var poller = pollfd(fd: descriptor, events: Int16(POLLIN), revents: 0)
        while read < MemoryLayout<pid_t>.size {
            let ready = poll(&poller, 1, 5_000)
            if ready == -1, errno == EINTR { continue }
            guard ready == 1 else { return nil }
            let count = withUnsafeMutableBytes(of: &value) { Darwin.read(descriptor, $0.baseAddress! + read, $0.count - read) }
            if count == -1, errno == EINTR { continue }
            guard count > 0 else { return nil }
            read += count
        }
        return value
    }

    /// Runs first in the trampoline, before anything else in Remy: takes the terminal as
    /// the session's controlling terminal, spawns `claude` suspended under the disclaim in
    /// the working copy, reports its PID, resumes it on Remy's go (or kills it, its own
    /// unreaped child, without one) and exits as `claude` does. The terminal's ^C and ^\
    /// reach its whole foreground group; the trampoline ignores them, because its exit as
    /// session leader would hang up and revoke Claude's terminal. Claude gets them as before.
    static func trampoline(_ arguments: [String]) -> Never {
        guard arguments.count == 4, ioctl(0, TIOCSCTTY, 0) == 0,
              let symbol = symbol("responsibility_spawnattrs_setdisclaim") else { _exit(126) }
        signal(SIGINT, SIG_IGN)
        signal(SIGQUIT, SIG_IGN)
        _ = fcntl(report, F_SETFD, FD_CLOEXEC)
        _ = fcntl(go, F_SETFD, FD_CLOEXEC)
        let disclaim = unsafeBitCast(symbol, to: Disclaim.self)
        var attributes: posix_spawnattr_t?
        var actions: posix_spawn_file_actions_t?
        posix_spawnattr_init(&attributes)
        posix_spawn_file_actions_init(&actions)
        var defaults = sigset_t()
        var mask = sigset_t()
        sigfillset(&defaults)
        sigemptyset(&mask)
        var pid: pid_t = 0
        var argv: [UnsafeMutablePointer<CChar>?] = [strdup("claude"), nil]
        guard posix_spawnattr_setflags(&attributes, Int16(POSIX_SPAWN_SETSIGDEF | POSIX_SPAWN_SETSIGMASK | POSIX_SPAWN_START_SUSPENDED)) == 0,
              posix_spawnattr_setsigdefault(&attributes, &defaults) == 0,
              posix_spawnattr_setsigmask(&attributes, &mask) == 0,
              disclaim(&attributes, 1) == 0,
              posix_spawn_file_actions_addchdir_np(&actions, arguments[3]) == 0,
              posix_spawn(&pid, arguments[2], &actions, &attributes, &argv, environ) == 0, pid > 0
        else { _exit(127) }
        var value = pid
        _ = withUnsafeBytes(of: &value) { write(report, $0.baseAddress!, $0.count) }
        close(report)
        var byte: UInt8 = 0
        var answer = read(go, &byte, 1)
        while answer == -1, errno == EINTR { answer = read(go, &byte, 1) }
        close(go)
        var status: Int32 = 0
        guard answer == 1 else {
            kill(pid, SIGKILL)
            while waitpid(pid, &status, 0) == -1, errno == EINTR {}
            _exit(127)
        }
        kill(pid, SIGCONT)
        while waitpid(pid, &status, 0) == -1 {
            guard errno == EINTR else { _exit(127) }
        }
        // WIFEXITED / WTERMSIG, spelled out: Swift doesn't import the macros.
        let signal = status & 0x7f
        if signal == 0 { _exit((status >> 8) & 0xff) }
        _exit(128 + signal)
    }

    private static func withCStrings<R>(_ strings: [String], _ body: (UnsafePointer<UnsafeMutablePointer<CChar>?>) -> R) -> R {
        let pointers: [UnsafeMutablePointer<CChar>?] = strings.map { strdup($0) } + [nil]
        defer { pointers.forEach { free($0) } }
        return pointers.withUnsafeBufferPointer { body($0.baseAddress!) }
    }
}
