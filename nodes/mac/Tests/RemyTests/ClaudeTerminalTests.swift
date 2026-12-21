import RemyCode
import XCTest
@testable import Remy

/// Claude Code's terminal, run against a stand-in `claude` script in scratch
/// directories. The real CLI, its login and its data are never touched.
final class ClaudeTerminalTests: XCTestCase {
    private var root: URL!
    private var home: URL { root.appending(path: "home") }
    private var bin: URL { root.appending(path: "bin") }
    private var copy: URL { root.appending(path: "copy") }

    override func setUpWithError() throws {
        let scratch = FileManager.default.temporaryDirectory.appending(path: "ClaudeTerminalTests-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: scratch, withIntermediateDirectories: true)
        let real = try XCTUnwrap(realpath(scratch.path, nil))
        defer { free(real) }
        root = URL(fileURLWithPath: String(cString: real))
        for directory in [home, bin, copy] {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        }
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: root)
    }

    /// Writes the stand-in. It records how it was started into its working directory,
    /// starts a grandchild, and waits; `trap` names signals it ignores, `childTrap` those only the grandchild ignores.
    private func standIn(at directory: URL? = nil, trap: String? = nil, childTrap: String? = nil, exitAtOnce: Bool = false) throws -> URL {
        let url = (directory ?? bin).appending(path: "claude")
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        let script = """
        #!/bin/sh
        \(trap.map { "trap '' \($0)" } ?? "")
        {
          echo "args=$#"
          echo "pwd=$(pwd -P)"
          if [ -t 0 ] && [ -t 2 ]; then echo "tty=yes"; else echo "tty=no"; fi
          echo "ctty=$(ps -o tty= -p $$ | tr -d ' ')"
          env | cut -d= -f1 | sort | sed 's/^/env=/'
        } > started.tmp
        \(exitAtOnce ? "mv started.tmp started; exit 3" : "")
        \(childTrap.map { "( trap '' \($0); exec sleep 600 ) &" } ?? "sleep 600 &")
        echo "$!" > grandchild
        mv started.tmp started
        while :; do sleep 1; done
        """
        try script.write(to: url, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: url.path)
        return url
    }

    @MainActor private func pane(path: String? = nil) -> ClaudeTerminalPane {
        let pane = ClaudeTerminalPane()
        pane.home = home
        pane.environment = ["HOME": home.path, "USER": "tester", "PATH": path ?? bin.path,
                            "ANTHROPIC_API_KEY": "sk-ant-fake", "REMY_TOKEN": "fake", "LANG": "en_US.UTF-8"]
        pane.show = { _, _ in nil }
        pane.trampoline = Self.remy
        pane.grace = .milliseconds(400)
        return pane
    }

    private static func started(in directory: URL) async throws -> [String] {
        let file = directory.appending(path: "started")
        for _ in 0..<200 where !FileManager.default.fileExists(atPath: file.path) {
            try await Task.sleep(for: .milliseconds(25))
        }
        return try String(contentsOf: file, encoding: .utf8).split(separator: "\n").map(String.init)
    }

    /// The built Remy executable, which the terminal runs first as its trampoline.
    private static var remy: URL {
        Bundle(for: ClaudeTerminalTests.self).bundleURL.deletingLastPathComponent().appending(path: "Remy")
    }

    private static func real(_ url: URL?) -> String? {
        guard let url, let resolved = realpath(url.path, nil) else { return nil }
        defer { free(resolved) }
        return String(cString: resolved)
    }

    private static func gone(_ pid: pid_t) async throws -> Bool {
        for _ in 0..<200 {
            if kill(pid, 0) == -1, errno == ESRCH { return true }
            try await Task.sleep(for: .milliseconds(25))
        }
        return false
    }

    @MainActor func testReadyOnlyWithAUsableClaude() throws {
        let pane = pane()
        XCTAssertEqual(pane.state, .missing)
        XCTAssertThrowsError(try pane.presentOfficialCLI(in: copy)) { XCTAssertEqual($0 as? TerminalRefusal, .missing) }

        let claude = try standIn()
        try FileManager.default.setAttributes([.posixPermissions: 0o644], ofItemAtPath: claude.path)
        XCTAssertEqual(pane.state, .missing, "not executable")
        try FileManager.default.setAttributes([.posixPermissions: 0o775], ofItemAtPath: claude.path)
        XCTAssertEqual(pane.state, .missing, "others can rewrite it")
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: claude.path)
        XCTAssertEqual(pane.state, .ready)
        XCTAssertEqual(Self.real(ClaudeLaunch.executable(home: home, environment: pane.environment)), Self.real(bin.appending(path: "claude")))
    }

    @MainActor func testNothingInsideTheCLIsOwnDataDirectoryIsUsed() throws {
        let data = home.appending(path: ".claude/local")
        _ = try standIn(at: data)
        let linked = root.appending(path: "linked")
        try FileManager.default.createDirectory(at: linked, withIntermediateDirectories: true)
        try FileManager.default.createSymbolicLink(at: linked.appending(path: "claude"), withDestinationURL: data.appending(path: "claude"))
        XCTAssertEqual(pane(path: "\(data.path):\(linked.path)").state, .missing)
    }

    @MainActor func testTheInstallersPathsComeFirst() throws {
        _ = try standIn()
        let native = try standIn(at: home.appending(path: ".local/bin"))
        XCTAssertEqual(Self.real(ClaudeLaunch.executable(home: home, environment: ["PATH": bin.path])), Self.real(native))
    }

    @MainActor func testRunsTheCLIUnmodifiedInTheWorkingCopyWithItsOwnLogin() async throws {
        _ = try standIn()
        let pane = pane()
        try pane.presentOfficialCLI(in: copy)
        let lines = try await Self.started(in: copy)
        XCTAssertTrue(lines.contains("args=0"), "no flags, prompt or -p")
        XCTAssertTrue(lines.contains("pwd=\(copy.path)"))
        XCTAssertTrue(lines.contains("tty=yes"), "a real terminal, so its own prompts work")
        let ctty = try XCTUnwrap(lines.first { $0.hasPrefix("ctty=") })
        XCTAssertFalse(["ctty=", "ctty=??"].contains(ctty), "the terminal is its controlling terminal")
        let names = Set(lines.filter { $0.hasPrefix("env=") }.map { String($0.dropFirst(4)) })
        XCTAssertFalse(names.contains("ANTHROPIC_API_KEY"))
        XCTAssertFalse(names.contains("REMY_TOKEN"))
        XCTAssertTrue(names.isSubset(of: ClaudeLaunch.inherited.union(["TERM", "COLORTERM", "PATH", "PWD", "SHLVL", "_", "OLDPWD", "__CF_USER_TEXT_ENCODING"])),
                      "unexpected: \(names.subtracting(ClaudeLaunch.inherited))")
        let stopped = await pane.stop()
        XCTAssertTrue(stopped)
    }

    /// Remy's privacy grants don't reach Claude: macOS holds Claude itself responsible.
    @MainActor func testClaudeIsItsOwnResponsibleProcess() async throws {
        XCTAssertTrue(FileManager.default.isExecutableFile(atPath: Self.remy.path), "built Remy at \(Self.remy.path)")
        _ = try standIn()
        let pane = pane()
        try pane.presentOfficialCLI(in: copy)
        _ = try await Self.started(in: copy)
        let claude = try XCTUnwrap(pane.claudePID)
        XCTAssertEqual(ClaudeSpawn.responsible(for: claude), claude)
        XCTAssertNotEqual(ClaudeSpawn.responsible(for: claude), ClaudeSpawn.responsible(for: getpid()))
        let stopped = await pane.stop()
        XCTAssertTrue(stopped)
    }

    /// macOS judges Claude's privacy requests as Claude's own, never as Remy's or the test host's:
    /// its TCC log names the stand-in as the responsible process. Live: it reads the unified log
    /// and lets syspolicyd see a freshly signed binary, so it runs only with JARA_LIVE_TCC_ATTRIBUTION=1.
    @MainActor func testTCCAttributesClaudeToItself() async throws {
        try XCTSkipUnless(ProcessInfo.processInfo.environment["JARA_LIVE_TCC_ATTRIBUTION"] == "1", "live TCC log check")
        let source = root.appending(path: "claude.c")
        try """
        #include <stdio.h>
        #include <unistd.h>
        int main(void) { FILE *f = fopen("started", "w"); if (f) { fputs("args=0\\n", f); fclose(f); } for (;;) pause(); }
        """.write(to: source, atomically: true, encoding: .utf8)
        let claude = bin.appending(path: "claude")
        for command in [["xcrun", "clang", "-o", claude.path, source.path], ["codesign", "-s", "-", "-i", "claude", claude.path]] {
            let tool = Process()
            tool.executableURL = URL(fileURLWithPath: "/usr/bin/env")
            tool.arguments = command
            try tool.run()
            tool.waitUntilExit()
            XCTAssertEqual(tool.terminationStatus, 0, command.joined(separator: " "))
        }
        let pane = pane()
        try pane.presentOfficialCLI(in: copy)
        _ = try await Self.started(in: copy)
        try await Task.sleep(for: .seconds(2))
        let log = Process()
        let out = Pipe()
        log.executableURL = URL(fileURLWithPath: "/usr/bin/log")
        log.arguments = ["show", "--last", "1m", "--style", "compact", "--predicate",
                         "subsystem == \"com.apple.TCC\" AND (eventMessage CONTAINS \"AUTHREQ_ATTRIBUTION\" OR eventMessage CONTAINS \"AUTHREQ_SUBJECT\")"]
        log.standardOutput = out
        try log.run()
        let text = String(decoding: out.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
        log.waitUntilExit()
        let verdicts = Self.tccVerdicts(in: text, for: claude.path)
        XCTAssertFalse(verdicts.isEmpty, "no TCC request for the stand-in to judge")
        for verdict in verdicts {
            XCTAssertTrue(Self.judgedItself(verdict, path: claude.path), "TCC judged Claude as someone else: \(verdict)")
        }
        let stopped = await pane.stop()
        XCTAssertTrue(stopped)
    }

    /// TCC's attribution requests that name the stand-in, each with the subject logged under its msgID.
    static func tccVerdicts(in log: String, for path: String) -> [(request: String, subject: String?)] {
        let lines = log.split(separator: "\n").map(String.init)
        func field(_ name: String, in line: String) -> String? {
            line.range(of: "\(name)=").map { String(line[$0.upperBound...].prefix { $0 != "," && $0 != " " }) }
        }
        return lines.filter { $0.contains("AUTHREQ_ATTRIBUTION") && $0.contains(path) }.map { request in
            let id = field("msgID", in: request)
            let subject = lines.first { $0.contains("AUTHREQ_SUBJECT") && id != nil && field("msgID", in: $0) == id }
            return (request, subject.flatMap { field("subject", in: $0) })
        }
    }

    /// TCC leaves out `responsible={…}` when the process is its own responsible process, so a request
    /// passes when its subject is the stand-in's path and any responsible block names the stand-in too.
    static func judgedItself(_ verdict: (request: String, subject: String?), path: String) -> Bool {
        guard let subject = verdict.subject, subject.contains(path) else { return false }
        guard let block = verdict.request.range(of: "responsible={") else { return true }
        let responsible = verdict.request[block.upperBound...].prefix { $0 != "}" }
        return responsible.contains("responsible_path=\(path)") || responsible.contains("identifier=claude,")
    }

    func testTCCVerdictReadsASelfResponsibleClaudeAsItself() {
        let path = "/var/folders/ab/T/ClaudeTerminalTests-1/bin/claude"
        let own = """
        2026-12-21 21:40:01.1 E tccd[180:1] [com.apple.TCC:access] AUTHREQ_ATTRIBUTION: msgID=519.30, attribution={accessing={TCCDProcess: identifier=claude, pid=23027, auid=501, euid=501, binary_path=/private\(path)}, requesting={TCCDProcess: identifier=com.apple.syspolicyd, pid=404, auid=0, euid=0, binary_path=/usr/libexec/syspolicyd}, },
        2026-12-21 21:40:01.1 E tccd[180:1] [com.apple.TCC:access] AUTHREQ_SUBJECT: msgID=519.30, subject=/private\(path),
        """
        let remy = """
        2026-12-21 18:10:01.1 E tccd[180:1] [com.apple.TCC:access] AUTHREQ_ATTRIBUTION: msgID=402.11, attribution={responsible={TCCDProcess: identifier=com.karanvirkang.remy, pid=900, auid=501, euid=501, responsible_path=/Applications/Remy.app/Contents/MacOS/Remy, binary_path=/Applications/Remy.app/Contents/MacOS/Remy}, accessing={TCCDProcess: identifier=claude, pid=901, auid=501, euid=501, binary_path=/private\(path)}, requesting={TCCDProcess: identifier=com.apple.syspolicyd, pid=404, auid=0, euid=0, binary_path=/usr/libexec/syspolicyd}, },
        2026-12-21 18:10:01.1 E tccd[180:1] [com.apple.TCC:access] AUTHREQ_SUBJECT: msgID=402.11, subject=com.karanvirkang.remy,
        """
        let mine = Self.tccVerdicts(in: own, for: path)
        XCTAssertEqual(mine.count, 1)
        XCTAssertTrue(mine.allSatisfy { Self.judgedItself($0, path: path) })
        let theirs = Self.tccVerdicts(in: remy, for: path)
        XCTAssertEqual(theirs.count, 1)
        XCTAssertFalse(theirs.contains { Self.judgedItself($0, path: path) })
        XCTAssertFalse(Self.judgedItself((request: own, subject: nil), path: path), "no subject is no verdict")
    }

    func testClaudeWaitsForTheLaunchChecksAndNeverRunsWhenTheyRefuse() async throws {
        let claude = try standIn()
        let launch = ClaudeLaunch(executable: claude, directory: copy, environment: ["HOME=\(home.path)", "PATH=/usr/bin:/bin"])
        var group: pid_t = 0
        XCTAssertThrowsError(try ClaudeSpawn.start(launch, trampoline: Self.remy, size: winsize(ws_row: 24, ws_col: 80, ws_xpixel: 0, ws_ypixel: 0)) { child in
            group = child.pid
            Thread.sleep(forTimeInterval: 1)
            return false
        }) { XCTAssertEqual($0 as? TerminalRefusal, .launch) }
        XCTAssertGreaterThan(group, 0)
        for name in ["started.tmp", "started"] {
            XCTAssertFalse(FileManager.default.fileExists(atPath: copy.appending(path: name).path), "Claude ran before the checks passed")
        }
        var empty = false
        for _ in 0..<200 where !empty {
            empty = kill(-group, 0) == -1 && errno == ESRCH
            if !empty { try await Task.sleep(for: .milliseconds(25)) }
        }
        XCTAssertTrue(empty, "a refused launch leaves nothing in its group")
    }

    @MainActor func testStopConfirmsTheProcessAndItsChildrenExited() async throws {
        _ = try standIn()
        let pane = pane()
        try pane.presentOfficialCLI(in: copy)
        _ = try await Self.started(in: copy)
        let pid = try XCTUnwrap(pane.pid)
        let grandchild = try XCTUnwrap(pid_t(String(contentsOf: copy.appending(path: "grandchild"), encoding: .utf8)
            .trimmingCharacters(in: .whitespacesAndNewlines)))
        let stopped = await pane.stop()
        XCTAssertTrue(stopped)
        XCTAssertNil(pane.pid)
        XCTAssertTrue(ClaudeTerminalPane.reap(pid), "already collected")
        let grandchildGone = try await Self.gone(grandchild)
        XCTAssertTrue(grandchildGone)
        let again = await pane.stop()
        XCTAssertTrue(again, "nothing running is a confirmed Stop")
    }

    @MainActor func testStopEscalatesPastIgnoredHangUpAndTerminate() async throws {
        _ = try standIn(trap: "HUP TERM")
        let pane = pane()
        try pane.presentOfficialCLI(in: copy)
        _ = try await Self.started(in: copy)
        let pid = try XCTUnwrap(pane.pid)
        let clock = ContinuousClock()
        let began = clock.now
        let stopped = await pane.stop()
        XCTAssertTrue(stopped)
        XCTAssertGreaterThanOrEqual(clock.now - began, .milliseconds(800), "HUP and TERM each got their grace")
        XCTAssertTrue(ClaudeTerminalPane.reap(pid))
    }

    @MainActor func testStopWaitsForAChildThatOutlivesClaude() async throws {
        _ = try standIn(childTrap: "HUP")
        let pane = pane()
        try pane.presentOfficialCLI(in: copy)
        _ = try await Self.started(in: copy)
        let pid = try XCTUnwrap(pane.pid)
        let grandchild = try XCTUnwrap(pid_t(String(contentsOf: copy.appending(path: "grandchild"), encoding: .utf8)
            .trimmingCharacters(in: .whitespacesAndNewlines)))
        let stopped = await pane.stop()
        XCTAssertTrue(stopped)
        XCTAssertTrue(ClaudeTerminalPane.reap(pid))
        XCTAssertTrue(ClaudeTerminalPane.vacant(pid), "nothing is left in Claude's process group")
        let grandchildGone = try await Self.gone(grandchild)
        XCTAssertTrue(grandchildGone, "a child that ignored the hang-up was stopped too")
    }

    /// ^C and ^\ in a cooked terminal signal its whole foreground group, the trampoline with it.
    /// Claude decides what they do: the trampoline survives them, so its session doesn't hang up.
    @MainActor func testTerminalInterruptsAreClaudesToHandle() async throws {
        _ = try standIn(trap: "INT QUIT")
        let pane = pane()
        try pane.presentOfficialCLI(in: copy)
        _ = try await Self.started(in: copy)
        let pid = try XCTUnwrap(pane.pid)
        let claude = try XCTUnwrap(pane.claudePID)
        XCTAssertEqual(kill(-pid, SIGINT), 0)
        XCTAssertEqual(kill(-pid, SIGQUIT), 0)
        try await Task.sleep(for: .milliseconds(500))
        XCTAssertFalse(ClaudeTerminalPane.reap(pid), "the trampoline still holds Claude's session")
        XCTAssertEqual(kill(claude, 0), 0, "Claude kept running in its terminal")
        XCTAssertEqual(pane.claudePID, claude)
        let stopped = await pane.stop()
        XCTAssertTrue(stopped)
    }

    @MainActor func testOneTerminalAtATime() async throws {
        _ = try standIn()
        let other = root.appending(path: "other")
        try FileManager.default.createDirectory(at: other, withIntermediateDirectories: true)
        let pane = pane()
        try pane.presentOfficialCLI(in: copy)
        _ = try await Self.started(in: copy)
        let pid = pane.pid
        XCTAssertEqual(pane.workspace, copy.standardizedFileURL, "Code keeps this copy's thread while Claude runs in it")
        try pane.presentOfficialCLI(in: copy)
        XCTAssertEqual(pane.pid, pid, "the same copy brings the running terminal forward")
        XCTAssertThrowsError(try pane.presentOfficialCLI(in: other)) { XCTAssertEqual($0 as? TerminalRefusal, .busy) }
        let stopped = await pane.stop()
        XCTAssertTrue(stopped)
        XCTAssertNil(pane.workspace)
        try pane.presentOfficialCLI(in: other)
        _ = try await Self.started(in: other)
        let second = await pane.stop()
        XCTAssertTrue(second)
    }

    @MainActor func testAnExitOnItsOwnIsSeen() async throws {
        _ = try standIn(exitAtOnce: true)
        let pane = pane()
        try pane.presentOfficialCLI(in: copy)
        _ = try await Self.started(in: copy)
        for _ in 0..<200 where pane.pid != nil { try await Task.sleep(for: .milliseconds(25)) }
        XCTAssertNil(pane.pid)
        let other = root.appending(path: "other")
        try FileManager.default.createDirectory(at: other, withIntermediateDirectories: true)
        try pane.presentOfficialCLI(in: other)
        let stopped = await pane.stop()
        XCTAssertTrue(stopped)
    }

    @MainActor func testAMissingWorkingCopyIsRefused() throws {
        _ = try standIn()
        XCTAssertThrowsError(try pane().presentOfficialCLI(in: root.appending(path: "absent"))) {
            XCTAssertEqual($0 as? TerminalRefusal, .folder)
        }
    }

    /// Remy never opens the CLI's credentials or data, or the Keychain, for Claude.
    func testTheTerminalSourceReadsNoCredentials() throws {
        let sources = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().appending(path: "Sources/Remy")
        for name in ["ClaudeTerminal.swift", "ClaudeTerminalLaunch.swift", "ClaudeTerminalSpawn.swift"] {
            let text = try String(contentsOf: sources.appending(path: name), encoding: .utf8)
            for word in ["credentials", "Keychain", "SecItem", "auth.json", "oauth", "apiKey", "settings.json", "send(txt", "send(data"] {
                XCTAssertFalse(text.localizedCaseInsensitiveContains(word), "\(name) mentions \(word)")
            }
        }
    }
}
