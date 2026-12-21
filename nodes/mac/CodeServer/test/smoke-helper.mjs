// Runs the adapter the way Swift will: through the staged helper's hidden entry,
// `remy-code-server --remy-adapter`, which serves T3 from that same executable.
// Checks hello and shutdown over stdio JSONL in a scratch HOME.
//   node test/smoke-helper.mjs <staged-helper-dir>/remy-code-server
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const [helper] = process.argv.slice(2);
if (!helper) {
  console.error("usage: smoke-helper.mjs <remy-code-server>");
  process.exit(2);
}
const root = mkdtempSync(join(tmpdir(), "remy-adapter-smoke-"));
for (const dir of ["home", "base", "workspace"]) mkdirSync(join(root, dir));
const child = spawn(helper, ["--remy-adapter", "--base-dir", join(root, "base"), "--allowed-root", join(root, "workspace")], {
  env: { PATH: process.env.PATH, HOME: join(root, "home") },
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
const shutdown = await request(2, "shutdown", {});
if (shutdown.result?.stopped !== true) fail("shutdown was not confirmed");
const code = await new Promise((resolve) => child.once("exit", resolve));
clearTimeout(timer);
rmSync(root, { recursive: true, force: true });
if (code !== 0) fail(`helper exited ${code}`);
console.log("adapter in the helper: hello and shutdown ok, exit 0");
