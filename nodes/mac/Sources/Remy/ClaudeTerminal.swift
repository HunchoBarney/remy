import AppKit
import RemyCode
import SwiftTerm

/// Claude Code in Remy: the person's own `claude` in a SwiftTerm terminal, in
/// a window beside Home. It runs as its own responsible process (ClaudeSpawn),
/// so Remy's privacy grants don't extend to it. Remy shows the terminal and
/// nothing else: it doesn't type into it, read its output or files, or answer
/// its prompts. Stop counts only once Claude has been reaped and nothing is
/// left in its process group.
@MainActor
final class ClaudeTerminalPane: NSObject, ClaudeTerminal, TerminalViewDelegate, NSWindowDelegate {
    var home: URL = FileManager.default.homeDirectoryForCurrentUser
    var environment: [String: String] = ProcessInfo.processInfo.environment
    /// Remy's own executable, which runs first to give `claude` its terminal. Tests point it at the built product.
    var trampoline: URL? = Bundle.main.executableURL
    /// Puts the terminal on screen. Tests replace it so no window opens.
    var show: @MainActor (NSView, String) -> NSWindow? = ClaudeTerminalPane.window
    /// How long each of HUP, TERM and KILL gets before the next one.
    var grace: Duration = .seconds(2)

    private final class Session {
        let view: TerminalView
        let directory: URL
        let pid: pid_t
        let claude: pid_t
        let io: DispatchIO
        var monitor: DispatchSourceProcess?
        var window: NSWindow?
        var exited = false
        /// Once Claude is reaped and its group empty, its IDs may be reused: never signal them again.
        var vacant = false
        var announced = false
        var stopping: Task<Bool, Never>?

        init(view: TerminalView, directory: URL, child: ClaudeSpawn.Child) {
            self.view = view
            self.directory = directory
            pid = child.pid
            claude = child.claude
            let master = child.master
            io = DispatchIO(type: .stream, fileDescriptor: master, queue: .main) { _ in close(master) }
        }
    }

    private var session: Session?

    var state: EngineState { ClaudeLaunch.executable(home: home, environment: environment) == nil ? .missing : .ready }

    /// The working copy Claude is still running in, until it's reaped and its group is empty.
    var workspace: URL? {
        guard let session, !confirm(session) else { return nil }
        return session.directory
    }

    /// The running process, for tests and diagnostics: the session leader whose group Claude is in.
    var pid: pid_t? {
        guard let session, !confirm(session) else { return nil }
        return session.pid
    }

    /// `claude` itself, for tests and diagnostics.
    var claudePID: pid_t? {
        guard let session, !confirm(session) else { return nil }
        return session.claude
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
        guard let trampoline else { throw TerminalRefusal.launch }
        retireWindow()
        let view = TerminalView(frame: NSRect(x: 0, y: 0, width: 880, height: 560))
        view.font = NSFont.monospacedSystemFont(ofSize: 13, weight: .regular)
        let child = try ClaudeSpawn.start(launch, trampoline: trampoline, size: Self.size(of: view))
        let session = Session(view: view, directory: launch.directory, child: child)
        self.session = session
        view.terminalDelegate = self
        read(session)
        watch(session)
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

    /// Hangs up Claude's process group, then asks it to quit, then kills it,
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
        if !session.vacant { session.vacant = exited(session) && Self.vacant(session.pid) }
        return session.vacant
    }

    private func exited(_ session: Session) -> Bool {
        if !session.exited { session.exited = Self.reap(session.pid) }
        return session.exited
    }

    /// True once no process is left in the process group `group`.
    nonisolated static func vacant(_ group: pid_t) -> Bool {
        kill(-group, 0) == -1 && errno == ESRCH
    }

    /// True once `pid`, a child of this process, has exited and been collected.
    nonisolated static func reap(_ pid: pid_t) -> Bool {
        var status: Int32 = 0
        let result = waitpid(pid, &status, WNOHANG)
        return result == pid || (result == -1 && errno == ECHILD)
    }

    /// Shows what Claude writes until its terminal closes.
    private func read(_ session: Session) {
        let pid = session.pid
        session.io.setLimit(lowWater: 1)
        session.io.read(offset: 0, length: Int.max, queue: .main) { [weak self] done, data, _ in
            MainActor.assumeIsolated {
                guard let self, let session = self.session, session.pid == pid else { return }
                if let data, !data.isEmpty { session.view.feed(byteArray: ArraySlice(data)) }
                if done { self.announce(session) }
            }
        }
    }

    private func watch(_ session: Session) {
        let pid = session.pid
        let monitor = DispatchSource.makeProcessSource(identifier: pid, eventMask: .exit, queue: .main)
        monitor.setEventHandler { [weak self] in
            MainActor.assumeIsolated {
                guard let self, let session = self.session, session.pid == pid, self.exited(session) else { return }
                session.monitor?.cancel()
                session.monitor = nil
            }
        }
        session.monitor = monitor
        monitor.activate()
    }

    private func announce(_ session: Session) {
        guard !session.announced else { return }
        session.announced = true
        session.view.feed(text: "\r\n[Claude Code exited]\r\n")
        session.window?.title += " (exited)"
    }

    private func retireWindow() {
        guard let session else { return }
        self.session = nil
        session.monitor?.cancel()
        session.io.close(flags: .stop)
        session.view.terminalDelegate = nil
        session.window?.delegate = nil
        session.window?.close()
    }

    private static func size(of view: TerminalView) -> winsize {
        let terminal = view.getTerminal()
        return winsize(ws_row: UInt16(clamping: terminal.rows), ws_col: UInt16(clamping: terminal.cols), ws_xpixel: 0, ws_ypixel: 0)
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

    /// Closing the window is a Stop: it closes once Claude has exited.
    func windowShouldClose(_ sender: NSWindow) -> Bool {
        guard let session, session.window === sender, !confirm(session) else { return true }
        Task { _ = await stop() }
        return false
    }

    // MARK: TerminalViewDelegate (called on the main thread)

    /// The person's keystrokes, as the view encodes them, go to Claude's terminal unchanged.
    nonisolated func send(source: TerminalView, data: ArraySlice<UInt8>) {
        MainActor.assumeIsolated {
            guard let session, session.view === source, !session.announced else { return }
            let bytes = data.withUnsafeBytes { DispatchData(bytes: $0) }
            session.io.write(offset: 0, data: bytes, queue: .main) { _, _, _ in }
        }
    }

    nonisolated func sizeChanged(source: TerminalView, newCols: Int, newRows: Int) {
        MainActor.assumeIsolated {
            guard let session, session.view === source, !session.announced else { return }
            var size = Self.size(of: source)
            _ = ioctl(session.io.fileDescriptor, TIOCSWINSZ, &size)
        }
    }

    nonisolated func setTerminalTitle(source: TerminalView, title: String) {}
    nonisolated func hostCurrentDirectoryUpdate(source: TerminalView, directory: String?) {}
    nonisolated func scrolled(source: TerminalView, position: Double) {}
    nonisolated func rangeChanged(source: TerminalView, startY: Int, endY: Int) {}
}
