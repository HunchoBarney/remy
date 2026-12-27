import Foundation
import Testing
import WebKit
@testable import Remy

@MainActor
struct TaskFileRetirementTests {
    private let fm = FileManager.default
    private let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
    private let run = "run_" + UUID().uuidString.lowercased()
    private let id = UUID().uuidString.lowercased()

    private func fixture() throws -> (link: HomeLink, owner: UUID, files: URL, source: URL, image: URL, part: URL) {
        let store = try #require(UserDefaults(suiteName: UUID().uuidString))
        let link = HomeLink(brain: BrainLink(), defaults: store)
        link.window.forgetStoredPage = {}
        link.localSignIn = { "fixture-sign-in" }
        link.window.codeHost.directory = { root }
        link.savedHome(account: "fixture")
        let owner = try #require(link.codeAccount())
        let base = root.appending(path: "\(owner.uuidString)/Helper")
        let files = base.appending(path: "harness/files")
        let source = files.appending(path: "\(run)/fil_\(id)/test.png")
        let image = base.appending(path: "userdata/attachments/thread-\(id).png")
        let part = files.appending(path: "\(run)/fil_\(id).15.2")
        let saved = base.appending(path: "harness/runs/\(run)/run.json")
        for url in [source, image, saved] { try fm.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true) }
        let file: [String: Any] = ["id": "fil_\(id)", "name": "test.png", "size": 1, "type": "image/png"]
        let journal: [String: Any] = ["spec": ["runId": run, "files": [file]], "said": []]
        try JSONSerialization.data(withJSONObject: journal).write(to: saved)
        try Data([1]).write(to: source)
        try fm.linkItem(at: source, to: image)
        return (link, owner, files, source, image, part)
    }

    @Test(arguments: ["source", "shown", "staged", "last", "replacement"])
    func preserveLocalEdits(_ step: String) throws {
        defer { try? fm.removeItem(at: root) }
        let item = try fixture()
        let restarting = !["source", "shown"].contains(step)
        if restarting {
            let cache = try #require(try TaskFileCopies(in: root, account: item.owner))
            try cache.mark()
            try fm.moveItem(at: item.image, to: item.part)
            if ["last", "replacement"].contains(step) { try fm.removeItem(at: item.source) }
        }
        let target = restarting ? item.part : (step == "shown" ? item.image : item.source)
        if step == "replacement" {
            try fm.removeItem(at: target)
            try Data([9]).write(to: target)
        } else {
            let file = try FileHandle(forWritingTo: target)
            try file.write(contentsOf: Data([9]))
            try file.close()
        }
        if restarting {
            let fresh = CodeHost()
            fresh.directory = { root }
            fresh.resumeTaskCleanup()
        } else {
            item.link.window.codeHost.forgetTaskFiles(of: item.owner)
        }
        #expect((try? Data(contentsOf: target)) == Data([9]))
        if !["last", "replacement"].contains(step) {
            #expect((try? Data(contentsOf: item.source)) == Data([9]))
            #expect((try? Data(contentsOf: restarting ? item.part : item.image)) == Data([9]))
        }
    }

    @Test func cannotMarkBeforeRestart() async throws {
        defer { try? fm.removeItem(at: root) }
        let item = try fixture()
        let marker = item.files.appending(path: ".cleanup-pending")
        try fm.setAttributes([.posixPermissions: 0o500], ofItemAtPath: item.files.path)
        defer { try? fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: item.files.path) }
        var notices = 0
        item.link.window.codeHost.taskCleanupIncomplete = { notices += 1 }
        item.link.held = { true }
        let result = await Account.signOut(home: item.link, install: { "fixture-sign-in" }, request: { _ in (200, ["signed_out": true]) })
        #expect(result == .signedOut)
        #expect(notices == 1)
        item.link.forgetSavedHome()
        #expect(item.link.codeAccount() == nil)
        #expect(!fm.fileExists(atPath: marker.path))
        #expect(throws: (any Error).self) { try item.link.window.codeHost.attach(to: WKWebView(), account: item.owner) }
        #expect(fm.fileExists(atPath: item.source.path))
        try fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: item.files.path)
        let fresh = CodeHost()
        fresh.directory = { root }
        fresh.helperExecutable = { nil }
        fresh.resumeTaskCleanup()
        #expect(throws: (any Error).self) { try fresh.attach(to: WKWebView(), account: item.owner) }
        #expect(await fresh.shutdown())
    }
}
