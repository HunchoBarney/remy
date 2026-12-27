import Foundation
import Testing
@testable import Remy

@MainActor
struct TaskFilePublicationTests {
    @Test(arguments: ["verify", "commit", "recorded", "link", "normal"])
    func cleanupDuringPublication(_ phase: String) throws {
        let fm = FileManager.default
        let root = fm.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? fm.removeItem(at: root) }
        let owner = UUID()
        let run = "run_" + UUID().uuidString.lowercased()
        let id = "fil_" + UUID().uuidString.lowercased()
        let base = root.appending(path: "\(owner.uuidString)/Helper")
        let files = base.appending(path: "harness/files")
        let folder = files.appending(path: run)
        let copy = folder.appending(path: "\(id)/note.txt")
        let marker = files.appending(path: ".cleanup-pending")
        let record = base.appending(path: "harness/runs/\(run)/run.json")
        func recorded() throws -> Bool {
            let saved = try JSONSerialization.jsonObject(with: Data(contentsOf: record)) as? [String: Any]
            return (saved?["localCopies"] as? [String: Any])?[id] != nil
        }
        func staged() throws -> Bool {
            try fm.contentsOfDirectory(atPath: folder.path).contains { $0.hasPrefix(id + ".") }
        }
        let host = CodeHost()
        host.directory = { root }
        let helper = Process()
        let input = Pipe(), ready = Pipe()
        helper.standardInput = input
        helper.standardOutput = ready
        helper.executableURL = URL(filePath: "/usr/bin/env")
        helper.currentDirectoryURL = URL(filePath: #filePath).deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent().appending(path: "CodeServer")
        helper.arguments = ["node", "--input-type=module", "-e", """
            import fs from "node:fs";
            import { syncBuiltinESMExports } from "node:module";
            import { join } from "node:path";
            import { own } from "./src/owner.ts";
            import { Journal } from "./src/core/journal.ts";
            import { SentFiles } from "./src/core/files.ts";
            import assert from "node:assert/strict";
            const [,base,runId,id,phase] = process.argv;
            const lock = await own(base, assert.fail);
            const files = [{id, name:"note.txt", type:"text/plain", size:1}];
            const journal = Journal.create(join(base,"harness","runs"), runId, {runId,files});
            const root = join(base,"harness","files");
            const store = new SentFiles({ root, shown:join(base,"userdata","attachments"), journal:() => journal,
                ask: part => queueMicrotask(() => store.got({...part,data:"AQ=="})) });
            const { readSync, linkSync } = fs;
            const set = journal.setCopy.bind(journal);
            let paused = false;
            function pause(at) {
                if (paused || phase !== at) return;
                paused = true;
                fs.writeSync(1, "!");
                assert.equal(readSync(0, Buffer.alloc(1)), 1);
            }
            fs.readSync = (...args) => {
                const n = readSync(...args);
                if (!paused && phase === "verify" && n === 1) {
                    const work = join(root,runId);
                    const stage = fs.readdirSync(work).find(name => name.startsWith(id + "."));
                    if (stage && fs.statSync(join(work,stage)).ino === fs.fstatSync(args[0]).ino) pause("verify");
                }
                return n;
            };
            journal.setCopy = (key, proof) => {
                if (proof) pause("commit");
                set(key, proof);
                if (proof) pause("recorded");
            };
            fs.linkSync = (...args) => { pause("link"); linkSync(...args); };
            syncBuiltinESMExports();
            const result = store.bring({runId,work:runId,files,text:"",signal:new AbortController().signal});
            if (phase === "normal") {
                assert.ok((await result).includes("note.txt"));
                pause("normal");
            } else {
                await assert.rejects(result, /not available/);
            }
            assert.ok(paused);
            lock.close();
            """, base.path, run, id, phase]
        try helper.run()
        defer { if helper.isRunning { helper.terminate() } }
        try #require(ready.fileHandleForReading.readData(ofLength: 1) == Data([33]))
        let normal = phase == "normal"
        #expect(try staged() == !normal)
        #expect(try recorded() == (normal || phase == "recorded" || phase == "link"))
        #expect(fm.fileExists(atPath: copy.path) == normal)
        if !normal { host.forgetTaskFiles(of: owner) }
        #expect(fm.fileExists(atPath: marker.path) == !normal)
        try input.fileHandleForWriting.write(contentsOf: Data([1]))
        helper.waitUntilExit()
        try #require(helper.terminationStatus == 0)
        #expect(try !staged())
        #expect(fm.fileExists(atPath: marker.path) == !normal)
        if phase != "link" {
            #expect(fm.fileExists(atPath: copy.path) == normal)
            #expect(try recorded() == normal)
        }
        host.resumeTaskCleanup()
        #expect(!fm.fileExists(atPath: marker.path))
        #expect(try !staged())
        #expect(try recorded() == normal)
        #expect(fm.fileExists(atPath: copy.path) == normal)
        if normal { #expect(try Data(contentsOf: copy) == Data([1])) }
    }
}
