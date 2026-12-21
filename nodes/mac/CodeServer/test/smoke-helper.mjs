// Runs the staged helper the way Swift does (CodeHelper.swift, CONTRACT.md):
// `remy-code-server --base-dir <dir> --allowed-root <path>` with HOME set to the
// base dir, a fixed PATH and LANG. The executable runs the adapter beside it, which
// serves T3 from that same executable behind --remy-t3.
// Checks hello and shutdown over stdio JSONL in scratch directories. With --codex,
// hello must find the pinned Codex staged beside the helper: signed out, not unavailable.
//   node test/smoke-helper.mjs <staged-helper-dir>/remy-code-server [--codex]
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const [helper, ...flags] = process.argv.slice(2);
const expectCodex = flags.includes("--codex");
if (!helper) {
  console.error("usage: smoke-helper.mjs <remy-code-server>");
  process.exit(2);
}
const root = mkdtempSync(join(tmpdir(), "remy-adapter-smoke-"));
for (const dir of ["base", "workspace"]) mkdirSync(join(root, dir));
const child = spawn(resolve(helper), ["--base-dir", join(root, "base"), "--allowed-root", join(root, "workspace")], {
  cwd: join(root, "base"),
  env: { HOME: join(root, "base"), PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LANG: "en_US.UTF-8" },
  stdio: ["pipe", "pipe", "inherit"],
});
const fail = (message) => {
  console.error(`smoke-helper: ${message}`);
  child.kill("SIGKILL");
  rmSync(root, { recursive: true, force: true });
  process.exit(1);
};
const timer = setTimeout(() => fail("timed out"), 120_000);

const replies = new Map();
let buffer = "";
child.stdout.setEncoding("utf8").on("data", (chunk) => {
  buffer += chunk;
  for (let end; (end = buffer.indexOf("\n")) !== -1; ) {
    const line = JSON.parse(buffer.slice(0, end));
    buffer = buffer.slice(end + 1);
    console.log(JSON.stringify(line));
    if (line.id !== undefined) replies.get(line.id)?.(line);
  }
});
const request = (id, method, params) =>
  new Promise((resolve) => {
    replies.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
  });

const hello = await request(1, "hello", { protocol: 1 });
if (hello.result?.protocol !== 1 || !hello.result.upstream) fail("hello did not report protocol 1 and upstream");
if (expectCodex && hello.result.auth?.state !== "signedOut") fail(`hello reported Codex ${hello.result.auth?.state}, not signedOut: T3 did not find the staged Codex`);
const shutdown = await request(2, "shutdown", {});
if (shutdown.result?.stopped !== true) fail("shutdown was not confirmed");
const code = await new Promise((resolve) => child.once("exit", resolve));
clearTimeout(timer);
rmSync(root, { recursive: true, force: true });
if (code !== 0) fail(`helper exited ${code}`);
console.log("adapter in the helper: hello and shutdown ok, exit 0");
