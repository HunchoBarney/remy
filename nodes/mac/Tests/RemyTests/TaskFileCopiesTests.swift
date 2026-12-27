import CryptoKit
import Darwin
import Foundation
import Testing
import WebKit
@testable import Remy

@MainActor
struct TaskFileCopiesTests {
    private let fm = FileManager.default
    private let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
    private let defaults = UserDefaults(suiteName: "TaskFileCopiesTests-\(UUID().uuidString)")
    private let run = "run_" + UUID().uuidString.lowercased()
    private let id = UUID().uuidString.lowercased()

    private func home(_ device: String, account: String) throws -> HomeLink {
        let link = HomeLink(brain: BrainLink(), defaults: try #require(defaults))
        link.window.forgetStoredPage = {}
        link.localSignIn = { device + account }
        link.window.codeHost.directory = { root.appending(path: device) }
        link.savedHome(account: account)
        return link
    }

    private func fingerprint(_ url: URL) throws -> [String: String] {
        var info = stat()
        let status = lstat(url.path, &info)
        try #require(status == 0)
        let created = info.st_birthtimespec
        let digest = SHA256.hash(data: try Data(contentsOf: url)).map { String(format: "%02x", $0) }.joined()
        return ["volume": String(UInt32(bitPattern: info.st_dev)), "inode": String(info.st_ino),
                "createdNs": String(Int64(created.tv_sec) * 1_000_000_000 + Int64(created.tv_nsec)), "sha256": digest]
    }

    private func fixture(_ link: HomeLink) throws -> (helper: URL, picture: URL, image: URL, partial: URL) {
        let owner = try #require(link.codeAccount())
        let helper = try link.window.codeHost.directory().appending(path: "\(owner.uuidString)/Helper")
        let copies = helper.appending(path: "harness/files/\(run)")
        let picture = copies.appending(path: "fil_\(id)/test.png")
        let image = helper.appending(path: "userdata/attachments/thread-\(id).png")
        let partialID = "fil_" + UUID().uuidString.lowercased()
        let partial = copies.appending(path: "\(partialID).15.2")
        for url in [picture, image] { try fm.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true) }
        try Data([1]).write(to: picture)
        try fm.linkItem(at: picture, to: image)
        try Data([2]).write(to: partial)
        let journal = helper.appending(path: "harness/runs/\(run)/run.json")
        try fm.createDirectory(at: journal.deletingLastPathComponent(), withIntermediateDirectories: true)
        let file: [String: Any] = ["id": "fil_\(id)", "name": "test.png", "size": 1, "type": "image/png"]
        let pending: [String: Any] = ["id": partialID, "name": "part.txt", "size": 1, "type": "text/plain"]
        let saved: [String: Any] = ["spec": ["runId": run, "files": [file, pending]], "said": [],
                                    "localCopies": ["fil_\(id)": try fingerprint(picture), partialID: try fingerprint(partial)]]
        try JSONSerialization.data(withJSONObject: saved).write(to: journal)
        return (helper, picture, image, partial)
    }

    @Test func copiesNeedAMatchingJournalEntryAndSize() throws {
        defer { try? fm.removeItem(at: root) }
        let link = try home("two", account: "same")
        let copy = try fixture(link)
        try Data([4, 5]).write(to: copy.picture)
        let work = copy.picture.deletingLastPathComponent().deletingLastPathComponent()
        let unknown = "fil_" + UUID().uuidString.lowercased()
        let output = work.appending(path: "\(unknown)/test.png")
        let partial = work.appending(path: "\(unknown).15.2")
        try fm.createDirectory(at: output.deletingLastPathComponent(), withIntermediateDirectories: true)
        for url in [output, partial] { try Data([6]).write(to: url) }
        let owner = try #require(link.codeAccount())
        link.window.codeHost.forgetTaskFiles(of: owner)
        for url in [copy.picture, copy.image, output, partial] { #expect(fm.fileExists(atPath: url.path)) }
        #expect(!fm.fileExists(atPath: copy.partial.path))
    }

    @Test func attachmentNamesFollowTheHelperByteLimit() {
        let long = String(repeating: "é", count: 110)
        for (name, expected) in [(" .  ", "file"), ("a\u{2028}/b", "a__b"), ("e\u{301}", "é"),
                                 (long + ".txt", String(repeating: "é", count: 98) + ".txt")] {
            #expect(TaskFileCopies.Input(id: id, name: name, size: 1).diskName == expected)
        }
    }

    @Test func taskInputsAndOutputsCanShareAFolder() throws {
        defer { try? fm.removeItem(at: root) }
        let link = try home("two", account: "same")
        let copy = try fixture(link)
        let notes = copy.picture.deletingLastPathComponent().appending(path: "notes.txt")
        try Data([4]).write(to: notes)
        let later = "run_" + UUID().uuidString.lowercased()
        let laterID = "fil_" + UUID().uuidString.lowercased()
        let laterCopy = copy.helper.appending(path: "harness/files/\(run)/\(laterID)/report_.txt")
        try fm.createDirectory(at: laterCopy.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data([5]).write(to: laterCopy)
        let laterImage = copy.image.deletingLastPathComponent().appending(path: "more-\(laterID.dropFirst(4)).png")
        try fm.linkItem(at: laterCopy, to: laterImage)
        let journal = copy.helper.appending(path: "harness/runs/\(later)/run.json")
        try fm.createDirectory(at: journal.deletingLastPathComponent(), withIntermediateDirectories: true)
        let file: [String: Any] = ["id": laterID, "name": " report?.txt ", "size": 1, "type": "text/plain"]
        let saved: [String: Any] = ["spec": ["runId": later, "workspace": run], "said": [["files": [file]]],
                                    "localCopies": [laterID: try fingerprint(laterCopy)]]
        try JSONSerialization.data(withJSONObject: saved).write(to: journal)
        try Data([0xff]).write(to: journal.deletingLastPathComponent().appending(path: "events.jsonl"))

        let owner = try #require(link.codeAccount())
        link.window.codeHost.forgetTaskFiles(of: owner)
        #expect(try Data(contentsOf: notes) == Data([4]))
        for url in [copy.picture, copy.image, copy.partial, laterCopy, laterImage, copy.helper.appending(path: "harness/files/.cleanup-pending")] {
            #expect(!fm.fileExists(atPath: url.path))
        }
        #expect(fm.fileExists(atPath: journal.path))
    }

    @Test func retryWithAMovedInputAndANeighbor() throws {
        defer { try? fm.removeItem(at: root) }
        let link = try home("two", account: "same")
        let copy = try fixture(link)
        let notes = copy.picture.deletingLastPathComponent().appending(path: "notes.txt")
        try Data([4]).write(to: notes)
        let marker = copy.helper.appending(path: "harness/files/.cleanup-pending")
        let shown = copy.image.deletingLastPathComponent()
        try fm.setAttributes([.posixPermissions: 0o500], ofItemAtPath: shown.path)
        defer { try? fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: shown.path) }
        let owner = try #require(link.codeAccount())
        link.window.codeHost.forgetTaskFiles(of: owner)
        try #require(fm.fileExists(atPath: marker.path))
        try #require(fm.fileExists(atPath: notes.path))
        try fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: shown.path)
        let moved = root.appending(path: "moved.png")
        try fm.moveItem(at: copy.picture, to: moved)
        let fresh = CodeHost()
        fresh.directory = { root.appending(path: "two") }
        fresh.resumeTaskCleanup()
        #expect(fm.fileExists(atPath: notes.path))
        #expect(try Data(contentsOf: moved) == Data([1]))
        #expect(!fm.fileExists(atPath: marker.path))
        #expect(!fm.fileExists(atPath: copy.partial.path))
    }

    @Test func onlyTheRevokedMacLosesThisOwnersCopiesAfterReconnecting() async throws {
        defer { try? fm.removeItem(at: root) }
        let other = try fixture(home("two", account: "other"))
        let first = try fixture(home("one", account: "same"))
        let link = try home("two", account: "same")
        let second = try fixture(link)
        let unrelated = second.image.deletingLastPathComponent().appending(path: "else-\(id).png")
        try Data([3]).write(to: unrelated)
        let original = root.appending(path: "test.png")
        try Data([4]).write(to: original)
        let work = second.helper.appending(path: "harness/files/\(run)")
        let alias = work.appending(path: "fil_" + UUID().uuidString.lowercased())
        try fm.createSymbolicLink(at: alias, withDestinationURL: other.picture.deletingLastPathComponent())
        let output = work.appending(path: "notes.txt")
        try Data([5]).write(to: output)

        for result in [Account.Status.unknown, .signedIn, .moved(nil), .invalidated] {
            _ = await link.checkAccount(status: { _ in result }, revoked: { _ in false })
            #expect(fm.fileExists(atPath: second.picture.path))
        }
        _ = await link.checkAccount(status: { _ in .invalidated }, revoked: { _ in true })
        for copy in [second.picture, second.image, second.partial] { #expect(!fm.fileExists(atPath: copy.path)) }
        for kept in [other.picture, other.image, other.partial, first.picture, first.image, first.partial, unrelated, original, output, alias] {
            #expect(fm.fileExists(atPath: kept.path))
        }
    }

    @Test nonisolated func aRegisteredDeviceNeedsPositiveConfirmationAfterItsProof() async {
        let required = (401, ["error": "device_proof_required"] as [String: Any])
        for state in ["revoked", "moved", "unavailable"] {
            let confirmed = await Account.confirmedRevocation(ask: { headers in
                headers["proof"] == "synthetic" ? (410, ["state": state]) : required
            }, proof: { ["proof": "synthetic"] })
            #expect(confirmed == (state == "revoked"))
        }
        let unavailable = await Account.confirmedRevocation(ask: { _ in required }, proof: { nil })
        #expect(!unavailable)
    }

    @Test func signedOutOnAnotherDeviceWhileThisMacWasClosed() async throws {
        defer { try? fm.removeItem(at: root) }
        let copy = try fixture(home("two", account: "same"))
        let launch = HomeLink(brain: BrainLink(), defaults: try #require(defaults))
        launch.window.codeHost.directory = { root.appending(path: "two") }
        launch.localSignIn = { "twosame" }
        _ = await launch.checkAccount(status: { _ in .signedOut }, revoked: { _ in false })
        #expect(!fm.fileExists(atPath: copy.picture.path))
        #expect(!fm.fileExists(atPath: copy.partial.path))
        #expect(!fm.fileExists(atPath: copy.image.path))
    }

    @Test func aLateAnswerDoesNotCleanEitherAccount() async throws {
        defer { try? fm.removeItem(at: root) }
        let link = try home("two", account: "same")
        let old = try fixture(link)
        _ = await link.checkAccount(status: { _ in .invalidated }, revoked: { _ in
            link.localSignIn = { "new-sign-in" }
            link.savedHome(account: "other")
            return true
        })
        #expect(fm.fileExists(atPath: old.picture.path))
        #expect(fm.fileExists(atPath: old.image.path))
        link.localSignIn = { "unrecognized" }
        #expect(link.taskFileOwner() == nil)
    }

    @Test func aPendingSignOutUsesTheAttemptThatCouldReadTheSignIn() async throws {
        defer { try? fm.removeItem(at: root) }
        let original = try home("two", account: "same")
        let copy = try fixture(original)
        let store = try #require(defaults)
        let initial = SignOutIntent(defaults: store) { _ in .unconfirmed }
        #expect(await initial.begin() == .unconfirmed)

        let launch = HomeLink(brain: BrainLink(), defaults: store)
        launch.held = { true }
        launch.window.codeHost.directory = { root.appending(path: "two") }
        var reads = 0
        launch.localSignIn = { reads < 2 ? nil : "twosame" }
        #expect(launch.taskFileOwner() == nil)
        let retry = SignOutIntent(defaults: store, retryAfter: .milliseconds(1)) { retrying in
            await Account.signOut(retrying: retrying, home: launch, install: {
                reads += 1
                guard let token = launch.localSignIn() else { throw CocoaError(.fileReadNoPermission) }
                return token
            }, request: { token in
                #expect(token == "twosame")
                #expect(fm.fileExists(atPath: copy.picture.path))
                return (200, ["signed_out": true])
            })
        }
        #expect(await retry.finish() == .signedOut)
        #expect(reads == 2)
        #expect(!fm.fileExists(atPath: copy.picture.path))
        #expect(!fm.fileExists(atPath: copy.image.path))
    }

    @Test func aReceiptNeedsTheSuccessfulAttemptsOwnBinding() async throws {
        defer { try? fm.removeItem(at: root) }
        let link = try home("two", account: "same")
        let copy = try fixture(link)
        _ = await Account.signOut(home: link, install: { "twosame" }, request: { _ in (200, ["signed_out": false]) })
        _ = await Account.signOut(home: link, install: { "twosame" }, request: { _ in
            (401, ["error": "unknown_install"])
        }, checkRevocation: { _ in false })
        #expect(fm.fileExists(atPath: copy.picture.path))
        let response = await Account.signOut(home: link, install: { "other" }, request: { _ in (200, ["signed_out": true]) })
        #expect(response == .signedOut)
        #expect(fm.fileExists(atPath: copy.picture.path))
        _ = await Account.signOut(home: link, install: { "twosame" }, request: { _ in
            link.localSignIn = { "later" }
            link.savedHome(account: "same")
            return (200, ["signed_out": true])
        })
        #expect(fm.fileExists(atPath: copy.picture.path))
        #expect(fm.fileExists(atPath: copy.image.path))
    }

    @Test func denialPrecedesTheRevocationCheck() async throws {
        defer { try? fm.removeItem(at: root) }
        let link = try home("two", account: "same")
        let copy = try fixture(link)
        await link.checkAccount(status: { _ in .invalidated }, revoked: { _ in
            #expect(link.held?() == true)
            #expect(link.taskFileOwner() == nil)
            #expect(fm.fileExists(atPath: copy.picture.path))
            return true
        }, deny: { _ in
            link.held = { true }
            link.forgetSavedHome()
            return true
        })
        #expect(!fm.fileExists(atPath: copy.picture.path))
    }

    @Test func aConfirmedSignOutWaitsForTheHelperAndKeepsCodeHistory() async throws {
        defer { try? fm.removeItem(at: root) }
        let link = try home("two", account: "same")
        let copy = try fixture(link)
        let owner = try #require(link.codeAccount())
        let host = link.window.codeHost
        host.helperExecutable = { nil }
        try host.attach(to: WKWebView(), account: owner)
        link.held = { true }
        #expect(link.codeAccount() == nil)
        let relaunched = HomeLink(brain: BrainLink(), defaults: try #require(defaults))
        relaunched.held = { true }
        relaunched.localSignIn = { "twosame" }
        let leaving = try #require(relaunched.taskFileOwner())
        #expect(leaving == owner)
        host.forgetTaskFiles(of: leaving)
        #expect(fm.fileExists(atPath: copy.picture.path))
        #expect(await host.shutdown())
        #expect(!fm.fileExists(atPath: copy.picture.path))
        #expect(!fm.fileExists(atPath: copy.image.path))
        #expect(fm.fileExists(atPath: copy.helper.path))
    }

    @Test func restartWithoutASignInWaitsForTheOtherProcessAndBlocksRejoin() async throws {
        defer { try? fm.removeItem(at: root) }
        let other = try fixture(home("two", account: "other"))
        let link = try home("two", account: "same")
        let owner = try #require(link.codeAccount())
        let copy = try fixture(link)
        let harness = copy.helper.appending(path: "harness")
        let marker = harness.appending(path: "files/.cleanup-pending")
        let helper = Process()
        let input = Pipe()
        helper.executableURL = URL(filePath: "/usr/bin/sqlite3")
        helper.currentDirectoryURL = harness
        helper.arguments = ["-batch", "-cmd", "BEGIN EXCLUSIVE;", "-cmd", ".once ready", "-cmd", "SELECT 1;", "helper-owner.sqlite"]
        helper.standardInput = input
        try helper.run()
        defer { if helper.isRunning { helper.terminate() } }
        let ready = harness.appending(path: "ready")
        for _ in 0..<200 {
            if (try? String(contentsOf: ready, encoding: .utf8)) == "1\n" { break }
            try await Task.sleep(for: .milliseconds(10))
        }
        try #require(helper.isRunning && fm.fileExists(atPath: ready.path))

        _ = await Account.signOut(home: link, install: { "twosame" }, request: { _ in (200, ["signed_out": true]) })
        link.forgetSavedHome()
        #expect(try Data(contentsOf: marker).isEmpty)
        let fresh = CodeHost()
        fresh.directory = { root.appending(path: "two") }
        fresh.helperExecutable = { nil }
        fresh.resumeTaskCleanup()
        #expect(throws: (any Error).self) { try fresh.attach(to: WKWebView(), account: owner) }
        #expect(fm.fileExists(atPath: copy.picture.path))
        #expect(fm.fileExists(atPath: marker.path))

        try input.fileHandleForWriting.close()
        helper.waitUntilExit()
        #expect(helper.terminationStatus == 0)
        fresh.resumeTaskCleanup()
        for url in [marker, copy.picture, copy.image, copy.partial] { #expect(!fm.fileExists(atPath: url.path)) }
        for url in [other.picture, other.image, other.partial] { #expect(fm.fileExists(atPath: url.path)) }

        try fresh.attach(to: WKWebView(), account: owner)
        let rejoined = try fixture(home("two", account: "same"))
        link.window.codeHost.resumeTaskCleanup()
        #expect(fm.fileExists(atPath: rejoined.picture.path))
        #expect(await fresh.shutdown())
        #expect(fm.fileExists(atPath: rejoined.image.path))
    }

    @Test func incompleteCleanupKeepsTheFlagAndTheSourceForRetry() throws {
        defer { try? fm.removeItem(at: root) }
        let link = try home("two", account: "same")
        let owner = try #require(link.codeAccount())
        let copy = try fixture(link)
        let marker = copy.helper.appending(path: "harness/files/.cleanup-pending")
        let shown = copy.image.deletingLastPathComponent()
        try fm.setAttributes([.posixPermissions: 0o500], ofItemAtPath: shown.path)
        defer { try? fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: shown.path) }
        link.window.codeHost.forgetTaskFiles(of: owner)
        #expect(fm.fileExists(atPath: marker.path))
        #expect(fm.fileExists(atPath: copy.picture.path))
        #expect(fm.fileExists(atPath: copy.image.path))
        try fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: shown.path)
        let fresh = CodeHost()
        fresh.directory = { root.appending(path: "two") }
        fresh.resumeTaskCleanup()
        for url in [marker, copy.picture, copy.image, copy.partial] { #expect(!fm.fileExists(atPath: url.path)) }
    }

    @Test func aRenamedPictureAndItsReplacementAcrossInterruption() throws {
        defer { try? fm.removeItem(at: root) }
        let link = try home("two", account: "same")
        let copy = try fixture(link)
        let folder = copy.picture.deletingLastPathComponent()
        let renamed = folder.appending(path: "renamed.png")
        let neighbor = folder.appending(path: "other.png")
        try fm.moveItem(at: copy.picture, to: renamed)
        try Data([7]).write(to: copy.picture)
        try Data([8]).write(to: neighbor)
        let owner = try #require(link.codeAccount())
        let marker = copy.helper.appending(path: "harness/files/.cleanup-pending")
        try fm.setAttributes([.posixPermissions: 0o500], ofItemAtPath: folder.path)
        defer { try? fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: folder.path) }
        link.window.codeHost.forgetTaskFiles(of: owner)
        try #require(fm.fileExists(atPath: marker.path))
        try #require(!fm.fileExists(atPath: copy.image.path))
        try #require(fm.fileExists(atPath: renamed.path))
        try fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: folder.path)
        let fresh = CodeHost()
        fresh.directory = { root.appending(path: "two") }
        fresh.resumeTaskCleanup()
        #expect(!fm.fileExists(atPath: renamed.path))
        #expect(!fm.fileExists(atPath: marker.path))
        let work = folder.deletingLastPathComponent()
        #expect(try fm.contentsOfDirectory(atPath: work.path) == ["fil_\(id)"])
        fresh.forgetTaskFiles(of: owner)
        #expect(try Data(contentsOf: copy.picture) == Data([7]))
        #expect(try Data(contentsOf: neighbor) == Data([8]))
        #expect(!fm.fileExists(atPath: marker.path))
    }

    @Test func aStandaloneFileIsNotProofAndDoesNotHoldUpRejoin() async throws {
        defer { try? fm.removeItem(at: root) }
        let link = try home("two", account: "same")
        let copy = try fixture(link)
        let owner = try #require(link.codeAccount())
        try fm.removeItem(at: copy.image)
        try fm.removeItem(at: copy.picture)
        try Data([9]).write(to: copy.picture)
        link.window.codeHost.forgetTaskFiles(of: owner)
        let fresh = CodeHost()
        fresh.directory = { root.appending(path: "two") }
        fresh.helperExecutable = { nil }
        fresh.resumeTaskCleanup()
        #expect(throws: (any Error).self) { try fresh.attach(to: WKWebView(), account: owner) }
        fresh.signedInOwner = { link.codeAccount() }
        try fresh.attach(to: WKWebView(), account: owner)
        #expect(await fresh.shutdown())
        #expect(try Data(contentsOf: copy.picture) == Data([9]))
        #expect(!fm.fileExists(atPath: copy.helper.appending(path: "harness/files/.cleanup-pending").path))
        let other = try home("two", account: "other")
        let otherOwner = try #require(other.codeAccount())
        #expect(otherOwner != owner)
        let otherRoot = try fresh.directory().appending(path: "\(otherOwner.uuidString)/Helper/harness/files")
        #expect(!fm.fileExists(atPath: otherRoot.path))
    }

    @Test(arguments: ["source", "shown", "staged", "singleton", "retry", "replaced", "neighbor"])
    func changedBytesRetireOnlyTheirRecord(_ step: String) throws {
        defer { try? fm.removeItem(at: root) }
        let link = try home("two", account: "same")
        let owner = try #require(link.codeAccount())
        let copy = try fixture(link)
        let directory = root.appending(path: "two")
        let cache = try #require(try TaskFileCopies(in: directory, account: owner))
        let saved = copy.helper.appending(path: "harness/runs/\(run)/run.json")
        func recorded() throws -> Bool {
            let json = try JSONSerialization.jsonObject(with: Data(contentsOf: saved)) as? [String: Any]
            return (json?["localCopies"] as? [String: Any])?["fil_\(id)"] != nil
        }
        try cache.mark()
        let folder = copy.picture.deletingLastPathComponent()
        let stage = folder.deletingLastPathComponent().appending(path: "fil_\(id).1.2")
        let neighbor = folder.appending(path: "another.png")
        if step == "neighbor" { try fm.linkItem(at: copy.picture, to: neighbor) }
        var target = step == "shown" ? copy.image : copy.picture
        if ["staged", "singleton", "replaced"].contains(step) {
            try fm.moveItem(at: copy.image, to: stage)
            if step != "staged" { try fm.removeItem(at: copy.picture) }
            target = stage
        }
        if step == "retry" {
            try fm.setAttributes([.posixPermissions: 0o500], ofItemAtPath: folder.path)
            defer { try? fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: folder.path) }
            #expect(throws: (any Error).self) { _ = try cache.finish() }
            #expect(!fm.fileExists(atPath: copy.image.path))
            #expect(try recorded())
        }
        if step == "replaced" {
            try fm.removeItem(at: target)
            try Data([1]).write(to: target)
        } else {
            let handle = try FileHandle(forWritingTo: target)
            try handle.write(contentsOf: Data([9]))
            try handle.close()
        }
        let fresh = try #require(try TaskFileCopies(in: directory, account: owner))
        _ = try fresh.finish()
        #expect(try !recorded())
        #expect(try Data(contentsOf: target) == Data([step == "replaced" ? 1 : 9]))
        if step == "neighbor" { #expect(try Data(contentsOf: neighbor) == Data([9])) }
        if ["source", "shown", "staged", "neighbor"].contains(step) {
            #expect(try Data(contentsOf: copy.picture) == Data([9]))
            #expect(try Data(contentsOf: step == "staged" ? stage : copy.image) == Data([9]))
        }
    }

    @Test(arguments: ["empty", "prefix", "complete", "unrelated", "hardlink", "symlink"])
    func restartDuringRecordRemoval(_ step: String) async throws {
        defer { try? fm.removeItem(at: root) }
        let link = try home("two", account: "same")
        let owner = try #require(link.codeAccount())
        let copy = try fixture(link)
        let directory = root.appending(path: "two")
        let cache = try #require(try TaskFileCopies(in: directory, account: owner))
        try cache.mark()
        let journal = copy.helper.appending(path: "harness/runs/\(run)/run.json")
        let next = journal.appendingPathExtension("next")
        let original = try Data(contentsOf: journal)
        var saved = try #require(try JSONSerialization.jsonObject(with: original) as? [String: Any])
        saved.removeValue(forKey: "localCopies")
        let intended = try JSONSerialization.data(withJSONObject: saved, options: [.sortedKeys])
        for url in [copy.image, copy.picture, copy.partial] { try fm.removeItem(at: url) }
        let neighbor = root.appending(path: "neighbor")
        let content = step == "empty" ? Data() : step == "unrelated" ? Data([9])
            : step == "complete" ? intended : Data(intended.prefix(21))
        let aliased = ["hardlink", "symlink"].contains(step)
        let target = aliased ? neighbor : next
        try content.write(to: target)
        try fm.setAttributes([.posixPermissions: 0o600], ofItemAtPath: target.path)
        if step == "hardlink" { try fm.linkItem(at: neighbor, to: next) }
        if step == "symlink" { try fm.createSymbolicLink(at: next, withDestinationURL: neighbor) }
        let fresh = try #require(try TaskFileCopies(in: directory, account: owner))
        if aliased || step == "unrelated" {
            #expect(throws: (any Error).self) { _ = try fresh.finish() }
            #expect(try Data(contentsOf: target) == content)
            #expect(try Data(contentsOf: journal) == original)
            #expect(fm.fileExists(atPath: next.path))
            #expect(try fresh.pending() != nil)
            return
        }
        _ = try fresh.finish()
        #expect(try fresh.pending() == nil)
        #expect(try Data(contentsOf: journal) == intended)
        #expect(!fm.fileExists(atPath: next.path))
        let host = CodeHost()
        host.directory = { directory }
        host.helperExecutable = { nil }
        host.signedInOwner = { link.codeAccount() }
        try host.attach(to: WKWebView(), account: owner)
        #expect(await host.shutdown())
    }

    @Test(arguments: ["unchanged", "edited", "unreadable", "lostMarker"])
    func missingTaskCache(_ action: String) async throws {
        defer { try? fm.removeItem(at: root) }
        let link = try home("two", account: "same")
        let owner = try #require(link.codeAccount())
        let copy = try fixture(link)
        let host = link.window.codeHost
        let files = copy.helper.appending(path: "harness/files")
        let journal = copy.helper.appending(path: "harness/runs/\(run)/run.json")
        let original = try Data(contentsOf: journal)
        let neighbor = copy.image.deletingLastPathComponent().appending(path: "other.gif")
        try Data([7]).write(to: neighbor)
        var notices = 0
        host.taskCleanupIncomplete = { notices += 1 }
        if action == "lostMarker" {
            host.helperExecutable = { nil }
            try host.attach(to: WKWebView(), account: owner)
        } else {
            try fm.removeItem(at: files)
        }
        if action == "edited" {
            let file = try FileHandle(forWritingTo: copy.image)
            try file.write(contentsOf: Data([3]))
            try file.close()
        }
        if action == "unreadable" { try fm.setAttributes([.posixPermissions: 0], ofItemAtPath: copy.image.path) }
        link.held = { true }
        let result = await Account.signOut(home: link, install: { "twosame" }, request: { _ in (200, ["signed_out": true]) })
        #expect(result == .signedOut)
        if action == "lostMarker" {
            try #require(fm.fileExists(atPath: files.appending(path: ".cleanup-pending").path))
            try fm.removeItem(at: files)
            #expect(await host.shutdown())
        }
        if action == "unreadable" {
            #expect(notices == 1)
            #expect(try Data(contentsOf: journal) == original)
            #expect(fm.fileExists(atPath: copy.image.path))
            try fm.setAttributes([.posixPermissions: 0o600], ofItemAtPath: copy.image.path)
            let fresh = CodeHost()
            fresh.directory = { root.appending(path: "two") }
            fresh.helperExecutable = { nil }
            fresh.resumeTaskCleanup()
            #expect(throws: (any Error).self) { try fresh.attach(to: WKWebView(), account: owner) }
            #expect(try Data(contentsOf: copy.image) == Data([1]))
            host.resumeTaskCleanup()
        }
        if action == "edited" {
            #expect(notices == 1)
            #expect(try Data(contentsOf: copy.image) == Data([3]))
        } else {
            #expect(!fm.fileExists(atPath: copy.image.path))
        }
        #expect(try Data(contentsOf: neighbor) == Data([7]))
        #expect(!fm.fileExists(atPath: files.path))
        let after = try JSONSerialization.jsonObject(with: Data(contentsOf: journal)) as? [String: Any]
        #expect(after?["localCopies"] == nil)
    }

    @Test(arguments: ["missing", "sameRun", "sameID", "unwritable", "blocked", "cleared"])
    func retryBelongsToOriginalDownloads(_ action: String) async throws {
        defer { try? fm.removeItem(at: root) }
        let link = try home("two", account: "same")
        let owner = try #require(link.codeAccount())
        let old = try fixture(link)
        let host = link.window.codeHost
        let harness = old.helper.appending(path: "harness")
        let files = harness.appending(path: "files")
        let marker = files.appending(path: ".cleanup-pending")
        let journal = harness.appending(path: "runs/\(run)/run.json")
        let marked = action == "blocked" || action == "cleared"
        if action == "unwritable" {
            try fm.setAttributes([.posixPermissions: 0o500], ofItemAtPath: files.path)
        } else if !marked {
            try fm.removeItem(at: files)
            try fm.setAttributes([.posixPermissions: 0], ofItemAtPath: old.image.path)
        }
        let lock = Process()
        let input = Pipe()
        lock.executableURL = URL(filePath: "/usr/bin/sqlite3")
        lock.currentDirectoryURL = harness
        lock.arguments = ["-batch", "-cmd", "BEGIN EXCLUSIVE;", "-cmd", ".once ready", "-cmd", "SELECT 1;", "helper-owner.sqlite"]
        lock.standardInput = input
        defer { if lock.isRunning { lock.terminate() } }
        func hold() async throws {
            try lock.run()
            let ready = harness.appending(path: "ready")
            for _ in 0..<200 {
                if (try? String(contentsOf: ready, encoding: .utf8)) == "1\n" { return }
                try await Task.sleep(for: .milliseconds(10))
            }
            Issue.record("Helper did not start")
        }
        if marked { try await hold() }
        var notices = 0
        host.taskCleanupIncomplete = { notices += 1 }
        link.held = { true }
        _ = await Account.signOut(home: link, install: { "twosame" }, request: { _ in (200, ["signed_out": true]) })
        #expect(notices == 1)
        try #require(fm.fileExists(atPath: marker.path) == marked)
        if marked { try fm.removeItem(at: files) }
        if action == "unwritable" { try fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: files.path) }
        var later: [URL: Data] = [:]
        if action != "blocked" {
            let second = try home("two", account: "same")
            let signedIn = second.window.codeHost
            signedIn.signedInOwner = { owner }
            signedIn.helperExecutable = { nil }
            try signedIn.attach(to: WKWebView(), account: owner)
            let other = TaskFileCopiesTests()
            let fresh = try other.fixture(second)
            let record = harness.appending(path: "runs/\(other.run)/run.json")
            for url in [fresh.picture, fresh.image, record] { later[url] = try Data(contentsOf: url) }
            if !marked { try await hold() }
            host.resumeTaskCleanup()
            #expect(!fm.fileExists(atPath: marker.path))
            #expect(await signedIn.shutdown())
        }
        try input.fileHandleForWriting.close()
        lock.waitUntilExit()
        try fm.setAttributes([.posixPermissions: 0o600], ofItemAtPath: old.image.path)
        let key = action == "sameID" ? "fil_\(id)" : "fil_\(UUID().uuidString.lowercased())"
        let added = files.appending(path: "\(run)/\(key)/new.png")
        let append = action == "sameRun" || action == "sameID"
        if append {
            try fm.createDirectory(at: added.deletingLastPathComponent(), withIntermediateDirectories: true)
            try Data([1]).write(to: added)
            var saved = try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: journal)) as? [String: Any])
            var proofs = try #require(saved["localCopies"] as? [String: [String: String]])
            proofs[key] = try fingerprint(added)
            saved["localCopies"] = proofs
            let file: [String: Any] = ["id": key, "name": "new.png", "size": 1]
            saved["said"] = [["files": [file]]]
            try JSONSerialization.data(withJSONObject: saved).write(to: journal)
        }
        host.resumeTaskCleanup()
        #expect(!fm.fileExists(atPath: marker.path))
        #expect(fm.fileExists(atPath: old.image.path) == (action == "sameID"))
        let after = try JSONSerialization.jsonObject(with: Data(contentsOf: journal)) as? [String: Any]
        if append {
            let proof = try #require(after?["localCopies"] as? [String: [String: String]])
            #expect(try proof == [key: fingerprint(added)])
        } else {
            #expect(after?["localCopies"] == nil)
        }
        for (url, bytes) in later { #expect(try Data(contentsOf: url) == bytes) }
    }

    @Test(arguments: ["released", "busy", "replaced", "unwritable"])
    func rejoinDuringCapture(_ phase: String) async throws {
        defer { try? fm.removeItem(at: root) }
        let home = try self.home("two", account: "same")
        let owner = try #require(home.codeAccount())
        let old = try fixture(home)
        let base = root.appending(path: "two")
        let cache = try #require(try TaskFileCopies(in: base, account: owner))
        let unmarked = phase == "unwritable"
        if unmarked {
            try fm.setAttributes([.posixPermissions: 0o500], ofItemAtPath: old.helper.appending(path: "harness/files").path)
        } else { try cache.mark() }
        let marker = old.helper.appending(path: "harness/files/.cleanup-pending")
        let first = CodeHost()
        first.directory = { base }
        let second = home.window.codeHost
        second.signedInOwner = { owner }
        second.helperExecutable = { nil }
        let next = "run_" + UUID().uuidString.lowercased()
        let key = "fil_" + UUID().uuidString.lowercased()
        let source = old.helper.appending(path: "harness/files/\(next)/\(key)/new.gif")
        let image = old.helper.appending(path: "userdata/attachments/test-\(key.dropFirst(4)).gif")
        let journal = old.helper.appending(path: "harness/runs/\(next)/run.json")
        let helper = Process()
        let input = Pipe(), ready = Pipe()
        helper.standardInput = input
        helper.standardOutput = ready
        helper.executableURL = URL(filePath: "/usr/bin/env")
        helper.currentDirectoryURL = URL(filePath: #filePath).deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent().appending(path: "CodeServer")
        helper.arguments = ["node", "--input-type=module", "-e", """
            import fs from "node:fs";
            import { join } from "node:path";
            import { own } from "./src/owner.ts";
            import { Journal } from "./src/core/journal.ts";
            import { SentFiles } from "./src/core/files.ts";
            import assert from "node:assert/strict";
            const [,base,runId,id,phase] = process.argv;
            const lock = await own(base, assert.fail);
            const files = [{id, name:"new.gif", type:"image/gif", size:6}];
            const journal = Journal.create(join(base,"harness","runs"), runId, {runId,files});
            const store = new SentFiles({root:join(base,"harness","files"), shown:join(base,"userdata","attachments"),
                journal:() => journal, ask:part => queueMicrotask(() => store.got({...part,data:"R0lGODlh"}))});
            const text = await store.bring({runId,work:runId,files,text:"",signal:new AbortController().signal});
            assert.equal(store.attach("test",text).length, 1);
            fs.writeSync(1, "!");
            if (phase === "busy") assert.equal(fs.readSync(0, Buffer.alloc(1)), 1);
            lock.close();
            """, old.helper.path, next, key, phase]
        defer { if helper.isRunning { helper.terminate() } }
        var saved: Data?
        var scans = 0
        first.taskRunNames = { runs in
            scans += 1
            try #require(scans == 1)
            try #require((try cache.pending() != nil) == !unmarked)
            second.resumeTaskCleanup()
            try #require(try cache.pending() == nil)
            try #require(fm.fileExists(atPath: old.picture.path) == unmarked)
            try second.attach(to: WKWebView(), account: owner)
            try helper.run()
            try #require(ready.fileHandleForReading.readData(ofLength: 1) == Data([33]))
            if phase != "busy" { helper.waitUntilExit() }
            if phase == "replaced" { try cache.mark() }
            saved = try Data(contentsOf: journal)
            return try runs.names()
        }
        if unmarked { first.forgetTaskFiles(of: owner) } else { first.resumeTaskCleanup() }
        let original = try #require(saved)
        if phase == "busy" {
            try input.fileHandleForWriting.write(contentsOf: Data([1]))
            helper.waitUntilExit()
        }
        try #require(helper.terminationStatus == 0)
        if phase == "replaced" {
            try #require(try cache.pending() != nil)
            try fm.removeItem(at: marker)
        }
        #expect(await second.shutdown())
        first.resumeTaskCleanup()
        #expect(scans == 1)
        #expect(try cache.pending() == nil)
        #expect((try? Data(contentsOf: source)) == Data("GIF89a".utf8))
        #expect((try? Data(contentsOf: image)) == Data("GIF89a".utf8))
        #expect(try Data(contentsOf: journal) == original)
    }

    private func holdHelper(in harness: URL) throws -> () throws -> Void {
        let lock = Process()
        let input = Pipe(), ready = Pipe()
        lock.standardInput = input
        lock.standardOutput = ready
        lock.executableURL = URL(filePath: "/usr/bin/env")
        lock.currentDirectoryURL = harness
        lock.arguments = ["node", "--input-type=module", "-e", """
            import fs from "node:fs";
            import { DatabaseSync } from "node:sqlite";
            const db = new DatabaseSync("helper-owner.sqlite");
            db.exec("BEGIN EXCLUSIVE");
            fs.writeSync(1, "!");
            fs.readSync(0, Buffer.alloc(1));
            db.close();
            """]
        try lock.run()
        try #require(ready.fileHandleForReading.readData(ofLength: 1) == Data([33]))
        return {
            if lock.isRunning {
                try input.fileHandleForWriting.close()
                lock.waitUntilExit()
            }
            try #require(lock.terminationStatus == 0)
        }
    }

    @Test(arguments: [true, false])
    func unmarkedCaptureNeedsAnIdleHelper(_ active: Bool) throws {
        defer { try? fm.removeItem(at: root) }
        let link = try home("two", account: "same")
        let owner = try #require(link.codeAccount())
        let copy = try fixture(link)
        let host = link.window.codeHost
        let harness = copy.helper.appending(path: "harness")
        let files = harness.appending(path: "files")
        let journal = harness.appending(path: "runs/\(run)/run.json")
        let original = try Data(contentsOf: journal)
        try fm.setAttributes([.posixPermissions: 0o500], ofItemAtPath: files.path)
        defer { try? fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: files.path) }
        let release = try holdHelper(in: harness)
        defer { try? release() }
        if !active { try release() }
        var scans = 0, warnings = 0
        host.taskCleanupIncomplete = { warnings += 1 }
        host.taskRunNames = { runs in
            scans += 1
            let contender = Process()
            contender.currentDirectoryURL = harness
            contender.executableURL = URL(filePath: "/usr/bin/env")
            contender.arguments = ["node", "--input-type=module", "-e", """
                import { DatabaseSync } from "node:sqlite";
                import assert from "node:assert/strict";
                const db = new DatabaseSync("helper-owner.sqlite", {timeout:0});
                assert.throws(() => db.exec("BEGIN EXCLUSIVE"), {errcode:5});
                db.close();
                """]
            try contender.run()
            contender.waitUntilExit()
            try #require(contender.terminationStatus == 0)
            return try runs.names()
        }
        host.forgetTaskFiles(of: owner)
        #expect(warnings == 1)
        #expect(scans == (active ? 0 : 1))
        if active { try release() }
        try fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: files.path)
        host.resumeTaskCleanup()
        #expect(scans == (active ? 0 : 1))
        for url in [copy.picture, copy.image, copy.partial] { #expect(fm.fileExists(atPath: url.path) == active) }
        if active { #expect(try Data(contentsOf: journal) == original) }
    }

    @Test(arguments: [true, false])
    func anotherRemovalWhileRetrying(_ confirmed: Bool) async throws {
        defer { try? fm.removeItem(at: root) }
        let link = try home("two", account: "same")
        let owner = try #require(link.codeAccount())
        let old = try fixture(link)
        let first = link.window.codeHost
        let cache = try #require(try TaskFileCopies(in: first.directory(), account: owner))
        let release = try holdHelper(in: old.helper.appending(path: "harness"))
        defer { try? release() }
        var scans = 0
        first.taskRunNames = { runs in scans += 1; return try runs.names() }
        first.forgetTaskFiles(of: owner)
        let original = try #require(try cache.pending())
        try #require(scans == 1)
        try release()
        let second = try home("two", account: "same")
        let host = second.window.codeHost
        host.resumeTaskCleanup()
        try #require(try cache.pending() == nil)
        try #require(!fm.fileExists(atPath: old.picture.path))
        host.helperExecutable = { nil }
        try host.attach(to: WKWebView(), account: owner)
        let later = TaskFileCopiesTests()
        let copy = try later.fixture(second)
        let journal = old.helper.appending(path: "harness/runs/\(later.run)/run.json")
        let before = try Data(contentsOf: journal)
        second.held = { true }
        _ = await Account.signOut(home: second, install: { "twosame" }, request: { _ in (200, ["signed_out": confirmed]) })
        let next = try cache.pending()
        try #require((next != nil) == confirmed)
        try #require(next != original)
        first.resumeTaskCleanup()
        first.resumeTaskCleanup()
        #expect(try cache.pending() == nil)
        #expect(scans == (confirmed ? 2 : 1))
        for url in [copy.picture, copy.image, copy.partial] {
            #expect(fm.fileExists(atPath: url.path) == !confirmed)
        }
        let after = try Data(contentsOf: journal)
        if confirmed {
            let saved = try JSONSerialization.jsonObject(with: after) as? [String: Any]
            #expect(saved?["localCopies"] == nil)
        } else {
            #expect(after == before)
        }
        first.helperExecutable = { nil }
        first.signedInOwner = { owner }
        try first.attach(to: WKWebView(), account: owner)
        #expect(await first.shutdown())
        #expect(await host.shutdown())
    }

    @Test func aLookalikeFlagCannotAuthorizeRemoval() throws {
        defer { try? fm.removeItem(at: root) }
        let link = try home("two", account: "same")
        let copy = try fixture(link)
        let marker = copy.helper.appending(path: "harness/files/.cleanup-pending")
        try fm.createSymbolicLink(at: marker, withDestinationURL: copy.picture)
        link.window.codeHost.resumeTaskCleanup()
        #expect(fm.fileExists(atPath: copy.picture.path))
        try fm.removeItem(at: marker)
        try Data([1]).write(to: marker)
        try fm.setAttributes([.posixPermissions: 0o600], ofItemAtPath: marker.path)
        link.window.codeHost.resumeTaskCleanup()
        #expect(fm.fileExists(atPath: copy.picture.path))
        #expect(fm.fileExists(atPath: copy.image.path))
    }
}
