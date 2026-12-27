import Foundation
import Testing
@testable import Remy

struct TaskFileDownloadTests {
    @Test(arguments: ["unchanged", "linked", "linkedOnly", "legacyLink", "cacheGone", "swiftChanged", "swiftUnrelated", "swiftProof", "nodePrefix", "nodeLater", "nodeComplete", "edited", "replaced", "renamed", "legacy", "missing"])
    func realDownloadAfterRestart(_ action: String) async throws {
        let fm = FileManager.default
        let root = fm.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? fm.removeItem(at: root) }
        let owner = UUID()
        let base = root.appending(path: "\(owner.uuidString)/Helper")
        let run = "run_" + UUID().uuidString.lowercased()
        let id = "fil_" + UUID().uuidString.lowercased()
        let files = base.appending(path: "harness/files")
        let source = files.appending(path: "\(run)/\(id)/note.txt")
        let other = "fil_" + UUID().uuidString.lowercased()
        let linked = ["cacheGone", "linked", "linkedOnly", "legacyLink"].contains(action)
        let image = base.appending(path: "userdata/attachments/test-\(id.dropFirst(4)).gif")
        let renamed = source.deletingLastPathComponent().appending(path: "another.txt")
        let journal = base.appending(path: "harness/runs/\(run)/run.json")
        let server = URL(filePath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().appending(path: "CodeServer")
        let helper = Process()
        helper.executableURL = URL(filePath: "/usr/bin/env")
        helper.currentDirectoryURL = server
        helper.arguments = ["node", "--input-type=module", "-e", """
            import { join } from "node:path";
            import { Journal } from "./src/core/journal.ts";
            import { SentFiles } from "./src/core/files.ts";
            import fs from "node:fs";
            import { syncBuiltinESMExports } from "node:module";
            const [,base,runId,id,kind,action,other] = process.argv;
            const data = kind === "image" ? Buffer.from("GIF89a") : Buffer.from([1]);
            const files = [{ id, name: "note.txt", type: kind === "image" ? "image/gif" : "text/plain", size: data.length }];
            if (action.startsWith("swift")) files.push({ ...files[0], id: other });
            const journal = Journal.create(join(base,"harness","runs"), runId, { runId, files });
            const store = new SentFiles({ root: join(base,"harness","files"), shown: join(base,"userdata","attachments"),
              journal: () => journal, ask: request => queueMicrotask(() => store.got({ ...request, data: data.toString("base64") })) });
            const text = await store.bring({runId, work: runId, files, text: "", signal: new AbortController().signal});
            if (kind === "image") store.attach("test", text);
            if (action.startsWith("node")) {
              fs.renameSync = (next) => {
                const data = fs.readFileSync(next);
                if (action === "nodePrefix") fs.truncateSync(next, data.indexOf(',"state"'));
                if (action === "nodeLater") fs.truncateSync(next, data.indexOf('"localCopies"') + 17);
                process.exit(0);
              };
              syncBuiltinESMExports();
              journal.save({ seen: 7 });
              process.exit(1);
            }
            """, base.path, run, id, linked ? "image" : "text", action, other]
        try helper.run()
        helper.waitUntilExit()
        try #require(helper.terminationStatus == 0)
        let saved = try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: journal)) as? [String: Any])
        let proofs = try #require(saved["localCopies"] as? [String: [String: String]])
        #expect(proofs[id]?.count == 4)
        try #require(fm.fileExists(atPath: image.path) == linked)
        if ["linkedOnly", "legacyLink"].contains(action) { try fm.removeItem(at: source) }
        let stage = journal.appendingPathExtension("next")
        if action.hasPrefix("node") { try #require(fm.fileExists(atPath: stage.path)) }
        if action == "cacheGone" {
            try fm.removeItem(at: files)
            await MainActor.run {
                let host = CodeHost()
                host.directory = { root }
                host.forgetTaskFiles(of: owner)
            }
            #expect(!fm.fileExists(atPath: files.path))
            #expect(!fm.fileExists(atPath: image.path))
            let result = try JSONSerialization.jsonObject(with: Data(contentsOf: journal)) as? [String: Any]
            #expect(result?["localCopies"] == nil)
            return
        }
        let cache = try #require(try TaskFileCopies(in: root, account: owner))
        try cache.mark()
        if action.hasPrefix("swift") {
            let folder = files.appending(path: "\(run)/\(other)")
            let first = folder.appending(path: "note.txt")
            let second = folder.appending(path: "another.txt")
            try fm.linkItem(at: first, to: second)
            let original = try Data(contentsOf: journal)
            _ = try cache.finish()
            var staged = try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: journal)) as? [String: Any])
            let retained = try #require(staged["localCopies"] as? [String: [String: String]])
            try #require(retained.count == 1 && retained[other] == proofs[other])
            try original.write(to: journal)
            try cache.mark()
            if action == "swiftUnrelated" { staged["seen"] = 42 }
            if action == "swiftProof" { staged["localCopies"] = [other: try #require(proofs[id])] }
            let interrupted = try JSONSerialization.data(withJSONObject: staged, options: [.sortedKeys])
            try interrupted.write(to: stage)
            try fm.setAttributes([.posixPermissions: 0o600], ofItemAtPath: stage.path)
            let handle = try FileHandle(forWritingTo: second)
            try handle.write(contentsOf: Data([9]))
            try handle.close()
            let warnings = await MainActor.run {
                var notices = 0
                let host = CodeHost()
                host.directory = { root }
                host.taskCleanupIncomplete = { notices += 1 }
                host.resumeTaskCleanup()
                host.resumeTaskCleanup()
                return notices
            }
            #expect(warnings == 1)
            #expect(try Data(contentsOf: first) == Data([9]))
            #expect(try Data(contentsOf: second) == Data([9]))
            if action != "swiftChanged" {
                #expect(try cache.pending() != nil)
                #expect(try Data(contentsOf: journal) == original)
                #expect(try Data(contentsOf: stage) == interrupted)
                return
            }
            #expect(try cache.pending() == nil)
            #expect(!fm.fileExists(atPath: stage.path))
            let result = try JSONSerialization.jsonObject(with: Data(contentsOf: journal)) as? [String: Any]
            #expect(result?["localCopies"] == nil)
            #expect(result?["seen"] as? Int == 0)
            return
        }
        switch action {
        case "edited":
            let handle = try FileHandle(forWritingTo: source)
            try handle.write(contentsOf: Data([9]))
            try handle.close()
        case "replaced":
            try fm.removeItem(at: source)
            try Data([1]).write(to: source)
        case "renamed":
            try fm.moveItem(at: source, to: renamed)
            try Data([9]).write(to: source)
        case "legacy", "legacyLink":
            var old = saved
            old.removeValue(forKey: "localCopies")
            try JSONSerialization.data(withJSONObject: old).write(to: journal)
        case "missing": try fm.removeItem(at: source)
        default: break
        }
        let fresh = try #require(try TaskFileCopies(in: root, account: owner))
        let incomplete = try fresh.finish()
        if action == "legacyLink" { #expect(incomplete) }
        #expect(fm.fileExists(atPath: image.path) == (action == "legacyLink"))
        #expect(try fresh.pending() == nil)
        #expect(!fm.fileExists(atPath: renamed.path))
        if linked || action.hasPrefix("node") || ["unchanged", "missing"].contains(action) {
            #expect(!fm.fileExists(atPath: source.path))
        } else {
            #expect(try Data(contentsOf: source) == Data([action == "edited" || action == "renamed" ? 9 : 1]))
        }
        let after = try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: journal)) as? [String: Any])
        #expect(!after.keys.contains("localCopies"))
        #expect(after["spec"] != nil)
        #expect(after["seen"] as? Int == 0)
        #expect(!fm.fileExists(atPath: stage.path))
    }
}
