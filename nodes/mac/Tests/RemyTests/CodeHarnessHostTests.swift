import RemyCode
import WebKit
import XCTest
@testable import Remy

final class CodeHarnessHostTests: XCTestCase {
    /// A helper that says hello, notes how it was started, and has nothing else to tell.
    private static let helper = #"""
    #!/bin/sh
    printf '%s\n' "$@" > "$2/launch"
    say() { printf '%s\n' "$1"; }
    while read -r line; do
      id=${line#*\"id\":}; id=${id%%[,\}]*}
      case "$line" in
        *'"hello"'*) say "{\"id\":$id,\"result\":{\"protocol\":1,\"version\":\"1\",\"upstream\":\"t3\",\"auth\":{\"state\":\"connected\"},\"features\":[\"harness\"]}}";;
        *'"models.list"'*) say "{\"id\":$id,\"result\":{\"models\":[]}}";;
        *'"thread.list"'*) say "{\"id\":$id,\"result\":{\"threads\":[],\"more\":false}}";;
        *'"shutdown"'*) say "{\"id\":$id,\"result\":{\"stopped\":true}}"; exit 0;;
        *) say "{\"id\":$id,\"error\":{\"code\":\"unsupported\",\"message\":\"no\"}}";;
      esac
    done
    """#

    @MainActor private func serve(harness: Bool) async throws -> (launch: String, whole: [String: Any], next: [String: Any]) {
        let directory = FileManager.default.temporaryDirectory.appending(path: "CodeHarnessHostTests-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let helper = directory.appending(path: "remy-code-server")
        try Self.helper.write(to: helper, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: helper.path)
        let host = HomeWindow(appOnly: true).codeHost
        host.directory = { directory }
        host.helperExecutable = { helper }
        host.worktrees = { _ in directory.appending(path: "worktrees") }
        if harness { host.harness = { true } }
        let configuration = WKWebViewConfiguration()
        let pages = Pages()
        configuration.setURLSchemeHandler(pages, forURLScheme: "remy-home")
        let page = WKWebView(frame: .zero, configuration: configuration)
        page.load(URLRequest(url: try XCTUnwrap(URL(string: "remy-home://app/index.html"))))
        for _ in 0..<250 where page.isLoading || page.url == nil { try await Task.sleep(for: .milliseconds(20)) }
        let account = UUID()
        try host.attach(to: page, account: account)
        func post(_ type: String) async throws -> [String: Any] {
            let reply = try await page.callAsyncJavaScript(
                "return await window.webkit.messageHandlers.remyCode.postMessage({command: {type}, revision: 0})",
                arguments: ["type": type], in: nil, contentWorld: .page)
            return try XCTUnwrap(reply as? [String: Any])
        }
        _ = try await post("wake")
        let whole = try await post("refresh")
        let next = try await post("wake")
        let base = try CodeSessions.copies(in: directory, account: account).deletingLastPathComponent().appending(path: "Helper")
        let launch = try String(contentsOf: base.appending(path: "launch"), encoding: .utf8)
        let stopped = await host.shutdown()
        XCTAssertTrue(stopped)
        return (launch, whole, next)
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
