import RemyCode
import WebKit
import XCTest
@testable import Remy

final class CodeHostTests: XCTestCase {
    @MainActor func testOnlyTrustedHomeDocument() {
        XCTAssertTrue(CodeHost.trusted(URL(string: "remy-home://app/index.html")))
        for url in ["remy-home://other/index.html", "https://app/index.html", "remy-home://app/index.html?remote",
                    "remy-home://app/redirect", "remy-home://app@other/index.html"] {
            XCTAssertFalse(CodeHost.trusted(URL(string: url)))
        }
    }

    @MainActor func testCodeHistoryFollowsTheAccountNotTheSignIn() throws {
        let suite = "CodeHostTests-\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        func link(_ token: String) -> HomeLink {
            let home = HomeLink(brain: BrainLink(tools: NodeTools(consent: LocalConsent())), defaults: defaults)
            home.localSignIn = { token }
            home.window.forgetStoredPage = {}
            return home
        }
        let first = link("install-a")
        XCTAssertNil(first.codeAccount())
        first.savedHome(account: "person-a")
        let original = try XCTUnwrap(first.codeAccount())
        let again = link("install-b")
        XCTAssertNil(again.codeAccount(), "a new sign-in waits for its account")
        again.savedHome(account: "person-a")
        XCTAssertEqual(again.codeAccount(), original)
        again.savedHome(account: "person-b")
        XCTAssertNotNil(again.codeAccount())
        XCTAssertNotEqual(again.codeAccount(), original)
        again.held = { true }
        XCTAssertNil(again.codeAccount())
    }

    @MainActor func testAttachingCodeStartsNoHelperUntilCodeWakesIt() async throws {
        let directory = FileManager.default.temporaryDirectory.appending(path: "CodeHostTests-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let marker = directory.appending(path: "spawned")
        let helper = directory.appending(path: "remy-code-server")
        try "#!/bin/sh\n: > '\(marker.path)'\nexec cat\n".write(to: helper, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: helper.path)
        let host = HomeWindow(appOnly: true).codeHost
        host.directory = { directory }
        host.helperExecutable = { helper }
        let account = UUID()
        let made = try CodeSessions.copies(in: directory, account: account).deletingLastPathComponent().appending(path: "Helper")
        try FileManager.default.createDirectory(at: made, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o755])
        try host.attach(to: WKWebView(), account: account)
        try await Task.sleep(for: .milliseconds(200))
        XCTAssertFalse(FileManager.default.fileExists(atPath: marker.path), "Home attaching Code starts no helper")
        let copies = try CodeSessions.copies(in: directory, account: account)
        let base = copies.deletingLastPathComponent().appending(path: "Helper")
        let mode = try FileManager.default.attributesOfItem(atPath: base.path)[.posixPermissions] as? Int
        XCTAssertEqual(mode, 0o700, "the helper's base directory is owner-only, even one made earlier")
        let stopped = await host.shutdown()
        XCTAssertTrue(stopped, "with no helper running, Code closes at once")
        XCTAssertFalse(FileManager.default.fileExists(atPath: marker.path))
    }

    @MainActor func testUnconfirmedStopKeepsSessionsForTheirAccountAndHoldsRemoval() async throws {
        let directory = FileManager.default.temporaryDirectory.appending(path: "CodeHostTests-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: directory) }
        let window = HomeWindow(appOnly: true)
        let host = window.codeHost
        host.directory = { directory }
        window.retryStop = { false }
        let tally = Tally()
        host.close = { sessions in
            guard tally.refusals == 0 else {
                tally.refusals -= 1
                return false
            }
            return await sessions.close()
        }
        let page = WKWebView()
        let owner = UUID()
        let other = UUID()
        try host.attach(to: page, account: owner)
        XCTAssertTrue(host.serves(owner, on: page))
        XCTAssertThrowsError(try host.attach(to: page, account: owner))
        func settle() async {
            for _ in 0..<100 where host.installed && tally.removed == 0 { try? await Task.sleep(for: .milliseconds(20)) }
            try? await Task.sleep(for: .milliseconds(50))
        }
        window.closeBeforeRemoval { tally.removed += 1 }
        await settle()
        XCTAssertEqual(tally.removed, 0, "nothing is removed while a Stop is unconfirmed")
        XCTAssertTrue(host.installed)
        XCTAssertFalse(host.serves(owner, on: page))
        XCTAssertThrowsError(try host.attach(to: page, account: other), "kept sessions never serve another account")
        try host.attach(to: page, account: owner)
        XCTAssertTrue(host.serves(owner, on: page))
        window.closeBeforeRemoval { tally.removed += 1 }
        await settle()
        XCTAssertEqual(tally.removed, 1)
        XCTAssertFalse(host.installed)
        try host.attach(to: page, account: other)
        XCTAssertTrue(host.serves(other, on: page))
        let stopped = await host.shutdown()
        XCTAssertTrue(stopped)
    }

    @MainActor private func stops(_ host: CodeHost) async {
        let stopped = await host.shutdown()
        XCTAssertTrue(stopped)
    }

    @MainActor private func staged(_ refusals: Int) throws -> (HomeWindow, Tally, URL) {
        let directory = FileManager.default.temporaryDirectory.appending(path: "CodeHostTests-\(UUID().uuidString)")
        let window = HomeWindow(appOnly: true)
        let tally = Tally()
        tally.refusals = refusals
        window.codeHost.directory = { directory }
        window.codeHost.close = { sessions in
            tally.closes += 1
            try? await Task.sleep(for: .milliseconds(tally.delay))
            guard tally.refusals == 0 else {
                tally.refusals -= 1
                return false
            }
            return await sessions.close()
        }
        window.retryStop = {
            tally.retries += 1
            return tally.retry
        }
        return (window, tally, directory)
    }

    @MainActor func testQuitSealsCodeUntilItHappens() async throws {
        let (window, tally, directory) = try staged(0)
        defer { try? FileManager.default.removeItem(at: directory) }
        let host = window.codeHost
        let page = WKWebView()
        let owner = UUID()
        try host.attach(to: page, account: owner)
        var answers: [Bool] = []
        XCTAssertEqual(window.requestQuit { answers.append($0) }, .terminateLater)
        XCTAssertThrowsError(try host.attach(to: WKWebView(), account: owner), "nothing reconnects once quit starts")
        for _ in 0..<100 where answers.isEmpty { try await Task.sleep(for: .milliseconds(20)) }
        XCTAssertEqual(answers, [true])
        XCTAssertFalse(host.installed)
        XCTAssertTrue(host.sealed)
        XCTAssertThrowsError(try host.attach(to: page, account: owner), "nothing reconnects between Stop and quit")
        XCTAssertEqual(window.requestQuit { answers.append($0) }, .terminateCancel)
        window.closeBeforeRemoval { tally.removed += 1 }
        try await Task.sleep(for: .milliseconds(100))
        XCTAssertEqual(tally.removed, 0)
        window.resumeAfterQuitCheck()
        XCTAssertFalse(host.sealed)
        try host.attach(to: page, account: owner)
        _ = await host.shutdown()
    }

    @MainActor func testARefusedStopCanBeTriedAgainWithNoCodePage() async throws {
        let (window, tally, directory) = try staged(2)
        defer { try? FileManager.default.removeItem(at: directory) }
        let host = window.codeHost
        try host.attach(to: WKWebView(), account: UUID())
        tally.retry = true
        var answers: [Bool] = []
        XCTAssertEqual(window.requestQuit { answers.append($0) }, .terminateLater)
        for _ in 0..<100 where answers.isEmpty { try await Task.sleep(for: .milliseconds(20)) }
        XCTAssertEqual(answers, [true])
        XCTAssertEqual(tally.closes, 3)
        XCTAssertEqual(tally.retries, 2)
        XCTAssertFalse(host.installed)
    }

    @MainActor func testDecliningTryAgainKeepsTheTaskForItsAccountOnlyAndAnswersRefreshAndStop() async throws {
        let (window, tally, directory) = try staged(1)
        defer { try? FileManager.default.removeItem(at: directory) }
        let host = window.codeHost
        let owner = UUID()
        try host.attach(to: WKWebView(), account: owner)
        var answers: [Bool] = []
        XCTAssertEqual(window.requestQuit { answers.append($0) }, .terminateLater)
        for _ in 0..<100 where answers.isEmpty { try await Task.sleep(for: .milliseconds(20)) }
        XCTAssertEqual(answers, [false])
        XCTAssertEqual(tally.retries, 1)
        XCTAssertTrue(host.installed)
        XCTAssertTrue(host.kept)
        XCTAssertFalse(host.sealed)
        XCTAssertFalse(window.leaving)
        XCTAssertThrowsError(try host.attach(to: WKWebView(), account: UUID()))
        try host.attach(to: WKWebView(), account: owner)
        XCTAssertTrue(CodeHost.allowedWhileKept(.refresh))
        XCTAssertTrue(CodeHost.allowedWhileKept(.stop(threadId: "t")))
        XCTAssertTrue(CodeHost.allowedWhileKept(.stopAll))
        XCTAssertFalse(CodeHost.allowedWhileKept(.chooseFolder))
        XCTAssertFalse(CodeHost.allowedWhileKept(.mode(folderId: "f", mode: .ask)))
        XCTAssertFalse(CodeHost.allowedWhileKept(.send(folderId: "f", threadId: nil, text: "x", context: nil)))
        XCTAssertFalse(CodeHost.allowedWhileKept(.answer(threadId: "t", approvalId: "a", allow: true)))
        XCTAssertFalse(CodeHost.allowedWhileKept(.review(threadId: "t")))
        XCTAssertFalse(CodeHost.allowedWhileKept(.forget(threadId: "t")))
        await stops(host)
    }

    @MainActor func testStopEverythingStopsCodeAndOffersAnotherTryUntilConfirmed() async throws {
        let (window, tally, directory) = try staged(0)
        defer { try? FileManager.default.removeItem(at: directory) }
        let nothing = await window.stopCode()
        XCTAssertTrue(nothing, "with no Code open there is nothing to stop")
        let host = window.codeHost
        let page = WKWebView()
        let owner = UUID()
        try host.attach(to: page, account: owner)
        var answers = [false, false, true]
        host.stopAll = { _ in answers.removeFirst() }
        tally.retry = true
        let stopped = await window.stopCode()
        XCTAssertTrue(stopped)
        XCTAssertEqual(tally.retries, 2)
        XCTAssertTrue(host.serves(owner, on: page), "Code stays open")
        answers = [false]
        tally.retry = false
        let declined = await window.stopCode()
        XCTAssertFalse(declined, "a Stop that wasn't confirmed is never reported as done")
        XCTAssertEqual(tally.closes, 0)
        await stops(host)
    }

    @MainActor func testRemovalStartsOnceAndOnlyAfterStop() async throws {
        let (window, tally, directory) = try staged(0)
        defer { try? FileManager.default.removeItem(at: directory) }
        tally.delay = 150
        try window.codeHost.attach(to: WKWebView(), account: UUID())
        window.closeBeforeRemoval { tally.removed += 1 }
        window.closeBeforeRemoval { tally.removed += 1 }
        XCTAssertEqual(window.requestQuit { _ in }, .terminateCancel, "quit waits for the removal already under way")
        XCTAssertEqual(tally.removed, 0)
        for _ in 0..<100 where tally.removed == 0 { try await Task.sleep(for: .milliseconds(20)) }
        try await Task.sleep(for: .milliseconds(200))
        XCTAssertEqual(tally.removed, 1)
        XCTAssertEqual(tally.closes, 1)
        XCTAssertFalse(window.leaving)
    }

    @MainActor func testSignOutWaitsForStopAndKeepsCodeSealedUntilItFinishes() async throws {
        let (window, tally, directory) = try staged(1)
        defer { try? FileManager.default.removeItem(at: directory) }
        let host = window.codeHost
        let owner = UUID()
        try host.attach(to: WKWebView(), account: owner)
        let refused = await window.prepareSignOut()
        XCTAssertEqual(refused, "Code couldn’t confirm its task stopped, so you’re still signed in.")
        XCTAssertTrue(host.installed)
        XCTAssertFalse(host.sealed)
        XCTAssertEqual(tally.retries, 1)
        let ready = await window.prepareSignOut()
        XCTAssertNil(ready)
        XCTAssertFalse(host.installed)
        XCTAssertTrue(host.sealed)
        XCTAssertThrowsError(try host.attach(to: WKWebView(), account: owner))
        window.signOutFinished()
        XCTAssertFalse(host.sealed)
        try host.attach(to: WKWebView(), account: owner)
        await stops(host)
    }

    @MainActor func testADocumentServedOneAccountNeverAnswersAnother() async throws {
        let (window, _, directory) = try staged(0)
        defer { try? FileManager.default.removeItem(at: directory) }
        let host = window.codeHost
        let page = WKWebView()
        let first = UUID()
        try host.attach(to: page, account: first)
        XCTAssertFalse(host.needsNewDocument)
        host.served()
        await stops(host)
        try host.attach(to: page, account: first)
        XCTAssertFalse(host.needsNewDocument, "the same account keeps its document")
        await stops(host)
        try host.attach(to: page, account: UUID())
        XCTAssertTrue(host.needsNewDocument)
        host.documentChanged(WKWebView())
        XCTAssertTrue(host.needsNewDocument, "another page's document changes nothing")
        host.documentChanged(page)
        XCTAssertFalse(host.needsNewDocument)
        let other = WKWebView()
        await stops(host)
        try host.attach(to: other, account: first)
        XCTAssertFalse(host.needsNewDocument, "a new page starts with no account")
        await stops(host)
    }

    @MainActor func testCancellingAtNotesLeavesRunningCodeUntouched() async throws {
        let (window, tally, directory) = try staged(0)
        defer { try? FileManager.default.removeItem(at: directory) }
        let host = window.codeHost
        let page = WKWebView()
        let owner = UUID()
        try host.attach(to: page, account: owner)
        window.closeNotes = { $0(false) }
        var answers: [Bool] = []
        XCTAssertEqual(window.requestQuit { answers.append($0) }, .terminateLater)
        XCTAssertEqual(answers, [false])
        window.closeBeforeRemoval { tally.removed += 1 }
        let signOut = await window.prepareSignOut()
        XCTAssertEqual(signOut, "Notes is still open, so you’re still signed in.")
        try await Task.sleep(for: .milliseconds(100))
        XCTAssertEqual(tally.closes, 0, "no Stop was asked for")
        XCTAssertEqual(tally.removed, 0)
        XCTAssertTrue(host.serves(owner, on: page))
        XCTAssertFalse(host.sealed)
        XCTAssertFalse(window.leaving)
        await stops(host)
    }

    @MainActor func testNotesSavesBeforeCodeIsSealedAndStopped() async throws {
        let (window, _, directory) = try staged(0)
        defer { try? FileManager.default.removeItem(at: directory) }
        let host = window.codeHost
        try host.attach(to: WKWebView(), account: UUID())
        var events: [String] = []
        window.closeNotes = { finish in
            events.append(host.sealed ? "notes sealed" : "notes")
            finish(true)
        }
        let close = host.close
        host.close = { sessions in
            events.append(host.sealed ? "stop sealed" : "stop")
            return await close(sessions)
        }
        var answers: [Bool] = []
        XCTAssertEqual(window.requestQuit { answers.append($0) }, .terminateLater)
        for _ in 0..<100 where answers.isEmpty { try await Task.sleep(for: .milliseconds(20)) }
        XCTAssertEqual(answers, [true])
        XCTAssertEqual(events, ["notes", "stop sealed"])
    }

    @MainActor func testOverlappingExitsKeepTheSealUntilTheLastEnds() async throws {
        let (window, tally, directory) = try staged(0)
        defer { try? FileManager.default.removeItem(at: directory) }
        let host = window.codeHost
        try host.attach(to: WKWebView(), account: UUID())
        let ready = await window.prepareSignOut()
        XCTAssertNil(ready)
        XCTAssertTrue(host.sealed)
        window.closeBeforeRemoval { tally.removed += 1 }
        for _ in 0..<100 where tally.removed == 0 { try await Task.sleep(for: .milliseconds(20)) }
        XCTAssertEqual(tally.removed, 1)
        XCTAssertTrue(host.sealed, "a finished removal leaves sign-out's seal on")
        var answers: [Bool] = []
        window.closeNotes = { $0(false) }
        _ = window.requestQuit { answers.append($0) }
        XCTAssertEqual(answers, [false])
        XCTAssertTrue(host.sealed, "a cancelled quit leaves sign-out's seal on")
        window.signOutFinished()
        XCTAssertFalse(host.sealed)
        window.signOutFinished()
        XCTAssertFalse(host.sealed)
        try host.attach(to: WKWebView(), account: UUID())
        await stops(host)
    }

    @MainActor func testClaudeTerminalStopsWithCodeAndQuitWaitsForIt() async throws {
        let (window, tally, directory) = try staged(0)
        defer { try? FileManager.default.removeItem(at: directory) }
        let terminal = FakeTerminal()
        terminal.refusals = 1
        window.codeHost.terminal = terminal
        tally.retry = true
        var answers: [Bool] = []
        XCTAssertEqual(window.requestQuit { answers.append($0) }, .terminateLater, "a terminal alone still holds quit")
        for _ in 0..<100 where answers.isEmpty { try await Task.sleep(for: .milliseconds(20)) }
        XCTAssertEqual(answers, [true])
        XCTAssertEqual(terminal.stops, 2)
        XCTAssertEqual(tally.retries, 1)
        window.resumeAfterQuitCheck()
        try window.codeHost.attach(to: WKWebView(), account: UUID())
        terminal.refusals = 1
        let refused = await window.codeHost.shutdown()
        XCTAssertFalse(refused, "Code isn't stopped while its terminal runs")
        let stopped = await window.codeHost.shutdown()
        XCTAssertTrue(stopped)
        XCTAssertEqual(terminal.stops, 4)
    }

    @MainActor func testAnUnstoppedTerminalKeepsCodeClosedUntilARetryStopsIt() async throws {
        let (window, _, directory) = try staged(0)
        defer { try? FileManager.default.removeItem(at: directory) }
        let terminal = FakeTerminal()
        window.codeHost.terminal = terminal
        let first = UUID()
        try window.codeHost.attach(to: WKWebView(), account: first)
        terminal.refusals = 1
        let refused = await window.codeHost.shutdown()
        XCTAssertFalse(refused, "the terminal's Stop wasn't confirmed")
        XCTAssertFalse(window.codeHost.installed, "the Code sessions themselves closed")
        XCTAssertThrowsError(try window.codeHost.attach(to: WKWebView(), account: UUID()))
        XCTAssertThrowsError(try window.codeHost.attach(to: WKWebView(), account: first),
                             "nothing attaches while the terminal may still run in a copy")
        let stopped = await window.codeHost.shutdown()
        XCTAssertTrue(stopped)
        XCTAssertEqual(terminal.stops, 2)
        try window.codeHost.attach(to: WKWebView(), account: UUID())
        let again = await window.codeHost.shutdown()
        XCTAssertTrue(again)
    }
}

@MainActor private final class Tally {
    var refusals = 1
    var removed = 0
    var closes = 0
    var retries = 0
    var retry = false
    var delay = 0
}

@MainActor private final class FakeTerminal: ClaudeTerminal {
    var state: EngineState = .ready
    var workspace: URL?
    var opened: [URL] = []
    var refusals = 0
    var stops = 0
    func presentOfficialCLI(in workspace: URL) throws { opened.append(workspace) }
    func stop() async -> Bool {
        stops += 1
        guard refusals == 0 else {
            refusals -= 1
            return false
        }
        return true
    }
}
