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

    @MainActor func testUnconfirmedStopKeepsSessionsForTheirAccountAndHoldsRemoval() async throws {
        let directory = FileManager.default.temporaryDirectory.appending(path: "CodeHostTests-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: directory) }
        let window = HomeWindow(appOnly: true)
        let host = window.codeHost
        host.directory = { directory }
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
}

@MainActor private final class Tally {
    var refusals = 1
    var removed = 0
}
