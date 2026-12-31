#!/usr/bin/env node
import { spawnSync } from "node:child_process";

const expected = ["related", "--run", "--reporter=default", "./src/model/note.ts"];
const args = process.argv.slice(2);
if (args.length !== expected.length || args.some((arg, i) => arg !== expected[i])) {
  console.error("The rig's Vitest stand-in only runs the affected note tests.");
  process.exit(2);
}

const run = spawnSync(process.execPath, ["--test", "--test-reporter=tap", "test/note.test.ts"], { encoding: "utf8" });
const output = run.stdout ?? "";
process.stdout.write(output);
process.stderr.write(run.stderr ?? "");
const passed = Number(output.match(/^# pass (\d+)$/m)?.[1] ?? 0);
const failed = Number(output.match(/^# fail (\d+)$/m)?.[1] ?? 0);
if (passed || failed) console.log(`Tests  ${passed} passed, ${failed} failed`);
process.exitCode = run.status || (run.status === 0 && passed > 0 && failed === 0 ? 0 : 1);
