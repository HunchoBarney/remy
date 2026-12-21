import AppKit
import RemyCode
import SwiftTerm

/// Claude Code in Remy: the person's own `claude` in a SwiftTerm PTY, in a
/// window beside Home. Remy shows the terminal and nothing else. It doesn't
/// type into it, read its output or files, or answer its prompts. Stop counts
/// only once the process has exited and been reaped.
@MainActor
final class ClaudeTerminalPane: NSObject, ClaudeTerminal, LocalProcessTerminalViewDelegate, NSWindowDelegate {
    var home: URL = FileManager.default.homeDirectoryForCurrentUser
    var environment: [String: String] = ProcessInfo.processInfo.environment
    /// Puts the terminal on screen. Tests replace it so no window opens.
    var show: @MainActor (NSView, String) -> NSWindow? = ClaudeTerminalPane.window
    /// How long each of HUP, TERM and KILL gets before the next one.
    var grace: Duration = .seconds(2)

    private final class Session {
        let view: LocalProcessTerminalView
        let directory: URL
        var pid: pid_t = 0
        var window: NSWindow?
        var exited = false
        var stopping: Task<Bool, Never>?

        init(view: LocalProcessTerminalView, directory: URL) {
            self.view = view
            self.directory = directory
        }
    }

    private var session: Session?

    var state: EngineState { ClaudeLaunch.executable(home: home, environment: environment) == nil ? .missing : .ready }

    /// The running process, for tests and diagnostics.
    var pid: pid_t? {
        guard let session, session.pid > 0, !confirm(session) else { return nil }
        return session.pid
    }

    func presentOfficialCLI(in workspace: URL) throws {
        if let session {
            guard session.stopping == nil else { throw TerminalRefusal.busy }
            if !confirm(session) {
                guard session.directory == workspace.standardizedFileURL else { throw TerminalRefusal.busy }
                session.window?.makeKeyAndOrderFront(nil)
                return
            }
        }
        let launch = try ClaudeLaunch.make(in: workspace, home: home, environment: environment)
        retireWindow()
        let view = LocalProcessTerminalView(frame: NSRect(x: 0, y: 0, width: 880, height: 560))
        view.font = NSFont.monospacedSystemFont(ofSize: 13, weight: .regular)
        view.processDelegate = self
        let session = Session(view: view, directory: launch.directory)
        self.session = session
        view.startProcess(executable: launch.executable.path, args: [], environment: launch.environment,
                          execName: "claude", currentDirectory: launch.directory.path)
        guard view.process.shellPid > 0 else {
            self.session = nil
            throw TerminalRefusal.launch
        }
        session.pid = view.process.shellPid
        session.window = show(view, "Claude Code · \(launch.directory.lastPathComponent)")
        session.window?.delegate = self
    }

    func stop() async -> Bool {
        guard let session else { return true }
        let task = session.stopping ?? Task { await self.end(session) }
        session.stopping = task
        let stopped = await task.value
        session.stopping = nil
        if stopped, self.session === session { retireWindow() }
        return stopped
    }

    /// Hangs up the terminal's process group, then asks it to quit, then kills it,
    /// polling after each signal until Claude is reaped and its group is empty.
    private func end(_ session: Session) async -> Bool {
        for signal in [SIGHUP, SIGTERM, SIGKILL] {
            if confirm(session) { return true }
            // Unreaped, the PID can't belong to anything else; while its group
            // has a member, no other process can take that ID.
            kill(-session.pid, signal)
            if !session.exited { kill(session.pid, signal) }
            let deadline = ContinuousClock.now + grace
            while ContinuousClock.now < deadline {
                try? await Task.sleep(for: .milliseconds(25))
                if confirm(session) { return true }
            }
        }
        return confirm(session)
    }

    /// True once Claude has been reaped and nothing it started is left in its process group.
    private func confirm(_ session: Session) -> Bool {
        exited(session) && Self.vacant(session.pid)
    }

    private func exited(_ session: Session) -> Bool {
        if !session.exited, session.pid > 0 { session.exited = Self.reap(session.pid) }
        return session.exited
    }

    /// True once no process is left in the process group `group`.
    nonisolated static func vacant(_ group: pid_t) -> Bool {
        kill(-group, 0) == -1 && errno == ESRCH
    }

    /// True once `pid`, a child of this process, has exited and been collected,
    /// here or by SwiftTerm's exit handler.
    nonisolated static func reap(_ pid: pid_t) -> Bool {
        var status: Int32 = 0
        let result = waitpid(pid, &status, WNOHANG)
        return result == pid || (result == -1 && errno == ECHILD)
    }

    private func retireWindow() {
        guard let session else { return }
        self.session = nil
        session.window?.delegate = nil
        session.window?.close()
    }

    static func window(_ view: NSView, _ title: String) -> NSWindow? {
        let window = NSWindow(contentRect: view.frame, styleMask: [.titled, .closable, .miniaturizable, .resizable],
                              backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.title = title
        window.contentView = view
        window.contentMinSize = NSSize(width: 480, height: 280)
        if let home = NSApp.keyWindow, let screen = home.screen?.visibleFrame {
            let x = min(home.frame.maxX + 12, screen.maxX - window.frame.width)
            window.setFrameTopLeftPoint(NSPoint(x: max(screen.minX, x), y: home.frame.maxY))
        } else {
            window.center()
        }
        window.makeKeyAndOrderFront(nil)
        window.makeFirstResponder(view)
        return window
    }

    // MARK: Window

    /// Closing the window is a Stop: it closes once the process has exited.
    func windowShouldClose(_ sender: NSWindow) -> Bool {
        guard let session, session.window === sender, !confirm(session) else { return true }
        Task { _ = await stop() }
        return false
    }

    // MARK: LocalProcessTerminalViewDelegate (delivered on the main queue)

    nonisolated func processTerminated(source: TerminalView, exitCode: Int32?) {
        MainActor.assumeIsolated {
            guard let session, session.view === source, exited(session) else { return }
            session.view.feed(text: "\r\n[Claude Code exited]\r\n")
            session.window?.title += " (exited)"
        }
    }

    nonisolated func sizeChanged(source: LocalProcessTerminalView, newCols: Int, newRows: Int) {}
    nonisolated func setTerminalTitle(source: LocalProcessTerminalView, title: String) {}
    nonisolated func hostCurrentDirectoryUpdate(source: TerminalView, directory: String?) {}
}
