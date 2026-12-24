import RemyCode
import WebKit
import XCTest
@testable import Remy

final class CodeHarnessHostTests: XCTestCase {
    /// A helper that says hello, notes how it was started, and has nothing else to tell.
    private static let helper = #"""
    #!/bin/sh
    printf '%s\n' "$@" > "$2/launch"
    echo started >> "$2/starts"
    say() { printf '%s\n' "$1"; }
    while read -r line; do
      id=${line#*\"id\":}; id=${id%%[,\}]*}
      case "$line" in
        *'"hello"'*) say "{\"id\":$id,\"result\":{\"protocol\":1,\"version\":\"1\",\"upstream\":\"t3\",\"auth\":{\"state\":\"connected\"},\"features\":[\"harness\"]}}";;
        *'"models.list"'*) say "{\"id\":$id,\"result\":{\"models\":[]}}";;
        *'"project.open"'*) say "{\"id\":$id,\"result\":{\"projectId\":\"p\",\"root\":\"/tmp/shop\",\"name\":\"shop\",\"branch\":\"main\",\"linkedWorktree\":false,\"dirty\":{\"staged\":0,\"unstaged\":0,\"untracked\":0},\"submodules\":0,\"lfs\":\"none\",\"hooks\":[],\"setup\":{},\"warnings\":[]}}";;
        *'"thread.list"'*) say "{\"id\":$id,\"result\":{\"more\":false,\"threads\":[{\"threadId\":\"t\",\"projectId\":\"p\",\"title\":\"Fix the cart\",\"status\":\"running\",\"turnId\":\"u\",\"createdAt\":\"2026-12-21T10:00:00Z\",\"updatedAt\":\"2026-12-21T10:00:00Z\",\"workspaceMissing\":false}]}}"
          [ -e "$2/asks" ] && say '{"event":"turn.approval","params":{"turnId":"u","approvalId":"a","kind":"command","command":"npm publish","cwd":"/tmp/shop"}}';;
        *'"turn.answer"'*) printf '%s\n' "$line" >> "$2/answers"; say "{\"id\":$id,\"result\":{\"accepted\":true}}";;
        *'"thread.read"'*) say "{\"id\":$id,\"result\":{\"items\":[],\"more\":false}}"
          for word in One two three; do sleep 0.3; say "{\"event\":\"turn.delta\",\"params\":{\"turnId\":\"u\",\"text\":\"$word \"}}"; done;;
        *'"thread.stop"'*) say "{\"id\":$id,\"result\":{\"stopped\":true,\"unconfirmed\":[]}}";;
        *'"runner.connect"'*) printf '%s\n' "$line" >> "$2/joined"; link=${line#*\"link\":\"}; link=${link%%\"*}
          say "{\"id\":$id,\"result\":{\"folders\":[]}}"
          say "{\"event\":\"runner.send\",\"params\":{\"text\":\"{\\\"type\\\":\\\"runner.hello\\\"}\",\"link\":\"$link\"}}";;
        *'"runner.receive"'*) printf '%s\n' "$line" >> "$2/heard"; say "{\"id\":$id,\"result\":{}}"
          case "$line" in *finish*) say '{"event":"turn.finished","params":{"turnId":"u","outcome":"completed"}}';; esac;;
        *'"runner.disconnect"'*) say "{\"id\":$id,\"result\":{}}";;
        *'"shutdown"'*) say "{\"id\":$id,\"result\":{\"stopped\":true}}"; exit 0;;
        *) say "{\"id\":$id,\"error\":{\"code\":\"unsupported\",\"message\":\"no\"}}";;
      esac
    done
    """#

    /// A host with this helper, and an account that already has a project.
    @MainActor private func made(_ directory: URL, harness: Bool) throws -> (host: CodeHost, account: UUID, base: URL) {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let helper = directory.appending(path: "remy-code-server")
        try Self.helper.write(to: helper, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: helper.path)
        let host = HomeWindow(appOnly: true).codeHost
        host.directory = { directory }
        host.helperExecutable = { helper }
        host.worktrees = { _ in directory.appending(path: "worktrees") }
        if harness { host.harness = { true } }
        let account = UUID()
        let home = try CodeSessions.copies(in: directory, account: account).deletingLastPathComponent()
        try Data(#"{"version":1,"folders":[{"id":"f","aliases":[],"path":"/tmp/shop","mode":"edit","removed":false}],"tasks":[]}"#.utf8)
            .write(to: home.appending(path: "harness.json"))
        return (host, account, home.appending(path: "Helper"))
    }

    @MainActor private func open() async throws -> WKWebView {
        let configuration = WKWebViewConfiguration()
        let pages = Pages()
        configuration.setURLSchemeHandler(pages, forURLScheme: "remy-home")
        let page = WKWebView(frame: .zero, configuration: configuration)
        page.load(URLRequest(url: try XCTUnwrap(URL(string: "remy-home://app/index.html"))))
        for _ in 0..<250 where page.isLoading || page.url == nil { try await Task.sleep(for: .milliseconds(20)) }
        return page
    }

    @MainActor private func post(_ type: String, to page: WKWebView) async throws -> [String: Any] {
        let reply = try await page.callAsyncJavaScript(
            "return await window.webkit.messageHandlers.remyCode.postMessage({command: {type}, revision: 0})",
            arguments: ["type": type], in: nil, contentWorld: .page)
        return try XCTUnwrap(reply as? [String: Any])
    }

    @MainActor private func serve(harness: Bool) async throws -> (launch: String, whole: [String: Any], next: [String: Any]) {
        let directory = FileManager.default.temporaryDirectory.appending(path: "CodeHarnessHostTests-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: directory) }
        let (host, account, base) = try made(directory, harness: harness)
        let page = try await open()
        try host.attach(to: page, account: account)
        _ = try await post("wake", to: page)
        let whole = try await post("refresh", to: page)
        let next = try await post("refresh", to: page)
        let update = try await post("wake", to: page)
        let launch = try String(contentsOf: base.appending(path: "launch"), encoding: .utf8)
        let stopped = await host.shutdown()
        XCTAssertTrue(stopped)
        XCTAssertNotNil(next["folders"], "a refresh is always whole")
        return (launch, whole, update)
    }

    @MainActor func testTheHarnessIsOffUnlessItsSwitchIsOn() async throws {
        let served = try await serve(harness: false)
        XCTAssertFalse(served.launch.contains("--worktrees") || served.launch.contains("--user-home"), served.launch)
        XCTAssertNil(served.whole["harness"])
        XCTAssertEqual(served.whole["codex"] as? String, "ready")
        XCTAssertNotNil(served.next["folders"], "every reply is a whole snapshot, as before")
    }

    @MainActor func testWithTheSwitchOnThePageGetsTheHarnessAndThenOnlyWhatChanged() async throws {
        let served = try await serve(harness: true)
        XCTAssertTrue(served.launch.contains("--worktrees\n") && served.launch.contains("--user-home\n"), served.launch)
        XCTAssertEqual(served.whole["harness"] as? Bool, true)
        XCTAssertNotNil(served.whole["folders"])
        XCTAssertNil(served.whole["since"])
        XCTAssertNotNil(served.next["since"])
        XCTAssertNil(served.next["folders"])
    }

    @MainActor func testTasksGoOnWhileTheWindowIsClosedAndShowWhenItOpensAgain() async throws {
        let directory = FileManager.default.temporaryDirectory.appending(path: "CodeHarnessHostTests-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: directory) }
        let (host, account, base) = try made(directory, harness: true)
        let first = try await open()
        try host.attach(to: first, account: account)
        _ = try await post("wake", to: first)
        host.pageClosed()
        try await Task.sleep(for: .milliseconds(200))
        XCTAssertTrue(host.installed)
        XCTAssertFalse(host.serves(account, on: first))
        let again = try await open()
        XCTAssertThrowsError(try host.attach(to: again, account: UUID()), "another account never gets these tasks")
        try host.attach(to: again, account: account)
        let shown = try await post("refresh", to: again)
        let tasks = try XCTUnwrap(shown["threads"] as? [[String: Any]])
        XCTAssertEqual(tasks.map { $0["title"] as? String }, ["Fix the cart"])
        XCTAssertEqual(tasks.first?["status"] as? String, "running")
        XCTAssertEqual(try String(contentsOf: base.appending(path: "starts"), encoding: .utf8), "started\n", "the same helper all along")
        host.seal()
        host.pageClosed()
        let stopped = await host.shutdown()
        XCTAssertTrue(stopped, "quit, sign-out and removal still stop everything")
        XCTAssertFalse(host.installed)
    }

    @MainActor func testWithoutAWindowTheMenuBarShowsTheTaskAndStopEverythingReachesIt() async throws {
        let directory = FileManager.default.temporaryDirectory.appending(path: "CodeHarnessHostTests-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: directory) }
        let (host, account, base) = try made(directory, harness: true)
        let bar = CodingTasksItem()
        var stops = 0
        bar.stop = { stops += 1 }
        host.tasksChanged = { bar.show($0) }
        let first = try await open()
        try host.attach(to: first, account: account)
        _ = try await post("wake", to: first)
        for _ in 0..<250 where host.tasks.isEmpty { try await Task.sleep(for: .milliseconds(20)) }
        host.pageClosed()
        XCTAssertEqual(bar.item?.isVisible, true)
        let menu = try XCTUnwrap(bar.item?.menu)
        XCTAssertEqual(menu.items.map(\.title), ["1 coding task running", "Fix the cart", "", "Open Remy", "Stop Task"])
        XCTAssertEqual(bar.item?.button?.accessibilityLabel(), "Remy, 1 coding task running")
        let stop = try XCTUnwrap(menu.items.last)
        _ = (stop.target as? NSObject)?.perform(try XCTUnwrap(stop.action))
        XCTAssertEqual(stops, 1)

        let stopped = await host.stopTasks()
        XCTAssertTrue(stopped)
        for _ in 0..<250 where !host.tasks.isEmpty { try await Task.sleep(for: .milliseconds(20)) }
        XCTAssertEqual(bar.item?.isVisible, false, "nothing runs, so nothing shows")
        let again = try await open()
        try host.attach(to: again, account: account)
        let shown = try await post("stopAll", to: again)
        XCTAssertNil(shown["rejection"], "Stop everything in the window works too")
        let whole = try await post("refresh", to: again)
        XCTAssertEqual((whole["threads"] as? [[String: Any]])?.first?["status"] as? String, "interrupted")
        XCTAssertEqual(try String(contentsOf: base.appending(path: "starts"), encoding: .utf8), "started\n")
        let closed = await host.shutdown()
        XCTAssertTrue(closed)
    }

    @MainActor func testTheAnswerReachesThePageAsItIsWritten() async throws {
        let directory = FileManager.default.temporaryDirectory.appending(path: "CodeHarnessHostTests-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: directory) }
        let (host, account, _) = try made(directory, harness: true)
        let page = try await open()
        try host.attach(to: page, account: account)
        _ = try await post("wake", to: page)
        _ = try await page.callAsyncJavaScript(
            """
            window.heard = []
            addEventListener("remy:code-update", ({detail}) => { for (const thread of detail.threads ?? []) for (const step of thread.steps ?? []) heard.push(step.text) })
            await window.webkit.messageHandlers.remyCode.postMessage({command: {type: "open", threadId: "t"}, revision: 0})
            """, arguments: [:], in: nil, contentWorld: .page)
        var heard: [String] = []
        for _ in 0..<250 where heard.last != "One two three " {
            try await Task.sleep(for: .milliseconds(20))
            heard = try await page.callAsyncJavaScript("return window.heard", arguments: [:], in: nil, contentWorld: .page) as? [String] ?? []
        }
        XCTAssertEqual(heard, ["One ", "One two ", "One two three "], "each piece shows when it comes, not at the end")
        let stopped = await host.shutdown()
        XCTAssertTrue(stopped)
    }

    @MainActor func testOneYesInThePageAnswersACommandWithNoPanel() async throws {
        let directory = FileManager.default.temporaryDirectory.appending(path: "CodeHarnessHostTests-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: directory) }
        let (host, account, base) = try made(directory, harness: true)
        try FileManager.default.createDirectory(at: base, withIntermediateDirectories: true)
        try Data().write(to: base.appending(path: "asks"))
        let page = try await open()
        try host.attach(to: page, account: account)
        _ = try await post("wake", to: page)
        var waiting: [String: Any]?
        for _ in 0..<250 where waiting?["approval"] is [String: Any] == false {
            waiting = (try await post("refresh", to: page)["threads"] as? [[String: Any]])?.first
            try await Task.sleep(for: .milliseconds(20))
        }
        XCTAssertEqual(waiting?["status"] as? String, "waiting")
        let reply = try await page.callAsyncJavaScript(
            """
            return await window.webkit.messageHandlers.remyCode.postMessage(
                {command: {type: "answer", threadId: "t", approvalId: "a", allow: true}, revision: 0, turnId: "u"})
            """, arguments: [:], in: nil, contentWorld: .page) as? [String: Any]
        XCTAssertNotNil(reply)
        XCTAssertNil(reply?["rejection"], "this page is in no window, so a panel could never get its yes")
        let answers = try String(contentsOf: base.appending(path: "answers"), encoding: .utf8).split(separator: "\n")
        XCTAssertEqual(answers.count, 1)
        XCTAssertTrue(answers.first?.contains("\"allow\":true") == true)
        let stopped = await host.shutdown()
        XCTAssertTrue(stopped)
    }

    @MainActor func testWithTheHarnessOffClosingTheWindowStopsCodeAsBefore() async throws {
        let directory = FileManager.default.temporaryDirectory.appending(path: "CodeHarnessHostTests-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: directory) }
        let (host, account, _) = try made(directory, harness: false)
        try host.attach(to: WKWebView(), account: account)
        host.pageClosed()
        for _ in 0..<100 where host.installed { try await Task.sleep(for: .milliseconds(20)) }
        XCTAssertFalse(host.installed)
    }

    @MainActor private func features(_ types: String..., to brain: BrainLink) {
        brain.handle(.object(["type": .string("ready")]))
        brain.handle(.object(["type": .string("features"), "types": .array(types.map(JSONValue.string))]))
    }

    private func text(_ base: URL, _ name: String) -> String { (try? String(contentsOf: base.appending(path: name), encoding: .utf8)) ?? "" }

    @MainActor private func wait(_ what: String, _ check: () -> Bool) async throws {
        for _ in 0..<400 where !check() { try await Task.sleep(for: .milliseconds(20)) }
        XCTAssertTrue(check(), what)
    }

    @MainActor func testTheBrainsWorkRunsWithoutAWindowAndForItsAccountOnly() async throws {
        let directory = FileManager.default.temporaryDirectory.appending(path: "CodeHarnessHostTests-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: directory) }
        let (host, account, base) = try made(directory, harness: true)
        let brain = BrainLink()
        var sent: [String] = [], shown: [JSONValue] = [], signedIn: UUID? = account
        brain.frames = { sent.append($0["type"] as? String ?? "") }
        brain.onHome = { shown.append($0) }
        let before = await brain.hello()
        XCTAssertFalse(try XCTUnwrap(before["capabilities"] as? [String]).contains(BrainRunner.capability))
        let work = brain.offerWork { .init(name: "Studio Mac", publish: false, merge: false) }
        work.account = { signedIn }
        host.brain = work
        let after = await brain.hello()
        XCTAssertTrue(try XCTUnwrap(after["capabilities"] as? [String]).contains(BrainRunner.capability))

        features("core.v1", to: brain)
        XCTAssertFalse(host.installed, "the Brain gives this Mac no work")
        features("core.v1", BrainRunner.capability, to: brain)
        XCTAssertTrue(host.installed)
        try await wait("the helper says hello") { sent.contains("runner.hello") }
        XCTAssertTrue(text(base, "joined").contains("Studio Mac"))
        XCTAssertEqual(host.tasks, ["Fix the cart"], "the menu bar shows what runs")
        shown = []
        brain.handle(.object(["type": .string("runner.command"), "command": .object(["n": .number(1)])]))
        try await wait("the helper hears it") { text(base, "heard").contains("runner.command") }
        XCTAssertTrue(shown.isEmpty, "the page never sees these")

        let page = try await open()
        try host.attach(to: page, account: account)
        XCTAssertEqual(text(base, "starts"), "started\n", "the window shows the same helper's tasks")
        host.pageClosed()

        host.seal()
        let stopped = await host.shutdown()
        XCTAssertTrue(stopped)
        XCTAssertFalse(host.installed, "nothing opens Code again while Remy quits")
        host.unseal()
        XCTAssertTrue(host.installed, "he didn't quit after all")

        let other = UUID()
        signedIn = other
        work.accountChanged()
        XCTAssertNil(work.serving, "this connection was the first account's")
        brain.disconnect(message: "Gone")
        features("core.v1", BrainRunner.capability, to: brain)
        try await wait("the other account's Code opens once the first one's stopped") { host.account == other }
        let closed = await host.shutdown()
        XCTAssertTrue(closed)
    }

    @MainActor func testAfterAQuitHeCancelledTheBrainsWorkComesAgainOnceNothingRuns() async throws {
        try await cancelledQuit(page: nil)
    }

    @MainActor func testAnOpenPageShowsWhatComesAfterAQuitHeCancelled() async throws {
        try await cancelledQuit(page: open())
    }

    @MainActor private func cancelledQuit(page: WKWebView?) async throws {
        let directory = FileManager.default.temporaryDirectory.appending(path: "CodeHarnessHostTests-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: directory) }
        let (host, account, base) = try made(directory, harness: true)
        let brain = BrainLink()
        brain.frames = { _ in }
        let work = brain.offerWork { .init(name: "Studio Mac", publish: false, merge: false) }
        work.account = { account }
        host.brain = work
        features("core.v1", BrainRunner.capability, to: brain)
        try await wait("a task runs") { host.tasks == ["Fix the cart"] }

        host.close = { _ in false }
        host.seal()
        let stopped = await host.shutdown()
        XCTAssertFalse(stopped)
        host.close = { await $0.close() }
        host.unseal()
        XCTAssertTrue(host.kept, "its task still runs")
        func status(_ page: WKWebView) async throws -> String? {
            (try await post("refresh", to: page)["threads"] as? [[String: Any]])?.first?["status"] as? String
        }
        if let page {
            try host.attach(to: page, account: account)
            for _ in 0..<20 { _ = try await status(page) }
        }
        try await wait("the helper is there") { text(base, "joined").contains("Studio Mac") }
        brain.handle(.object(["type": .string("runner.command"), "command": .string("finish")]))
        try await wait("Code opens again") { !host.kept && text(base, "starts") == "started\nstarted\n" }
        if let page {
            var shown: String?
            for _ in 0..<250 where shown != "running" {
                shown = try await status(page)
                try await Task.sleep(for: .milliseconds(20))
            }
            XCTAssertEqual(shown, "running", "the new helper's task, not what the page had before")
        }
        let closed = await host.shutdown()
        XCTAssertTrue(closed)
    }

    @MainActor func testPublishingAndMergingAreOffUntilEachIsTurnedOn() {
        let suite = "remy.codeTerms.\(UUID().uuidString)", defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        XCTAssertFalse(CodeHost.terms(defaults).publish || CodeHost.terms(defaults).merge)
        defaults.set(true, forKey: "code.publish")
        XCTAssertTrue(CodeHost.terms(defaults).publish && !CodeHost.terms(defaults).merge)
        defaults.set(false, forKey: "code.publish")
        defaults.set(true, forKey: "code.merge")
        XCTAssertTrue(CodeHost.terms(defaults).merge && !CodeHost.terms(defaults).publish)
    }

    @MainActor func testGitHubFramesStopAtTheLinkAndAreOfferedOnlyWithTheHarness() async throws {
        let brain = BrainLink()
        var sent: [[String: Any]] = [], shown: [JSONValue] = []
        brain.frames = { sent.append($0) }
        brain.onHome = { shown.append($0) }
        let before = await brain.hello()
        XCTAssertFalse(try XCTUnwrap(before["capabilities"] as? [String]).contains(GitHubRelay.capability))
        let relay = brain.offerGitHub()
        let after = await brain.hello()
        XCTAssertTrue(try XCTUnwrap(after["capabilities"] as? [String]).contains(GitHubRelay.capability))
        brain.handle(.object(["type": .string("ready")]))
        brain.handle(.object(["type": .string("features"), "types": .array([.string(GitHubRelay.feature)])]))
        for _ in 0..<100 where sent.isEmpty { try await Task.sleep(for: .milliseconds(10)) }
        XCTAssertEqual(sent.last?["type"] as? String, "github.status")
        shown = []
        let asking = Task { try await relay.connect() }
        for _ in 0..<100 where sent.count < 2 { try await Task.sleep(for: .milliseconds(10)) }
        let id = try XCTUnwrap(sent.last?["id"] as? String)
        brain.handle(.object(["type": .string("github.connect"), "id": .string(id), "url": .string("https://github.com/login")]))
        let url = try await asking.value
        XCTAssertEqual(url.host, "github.com")
        brain.handle(.object(["type": .string("github.token"), "id": .string("late"), "token": .string("not-a-token")]))
        XCTAssertTrue(shown.isEmpty, "the page never sees these")
    }
}

private final class Pages: NSObject, WKURLSchemeHandler {
    func webView(_ webView: WKWebView, start task: any WKURLSchemeTask) {
        guard let url = task.request.url else { return }
        task.didReceive(URLResponse(url: url, mimeType: "text/html", expectedContentLength: -1, textEncodingName: "utf-8"))
        task.didReceive(Data("<!doctype html><title>Home</title>".utf8))
        task.didFinish()
    }

    func webView(_ webView: WKWebView, stop task: any WKURLSchemeTask) {}
}
