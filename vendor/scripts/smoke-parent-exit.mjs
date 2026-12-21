#!/usr/bin/env node
// Checks that a helper started with REMY_EXIT_ON_STDIN_CLOSE=1 exits, with its whole process tree,
// when the parent holding its stdin closes the pipe or is SIGKILLed.
//
//   node vendor/scripts/smoke-parent-exit.mjs <remy-code-server | dist/bin.mjs>
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const entry = resolve(process.argv[2] ?? "");
const command = entry.endsWith(".mjs") || entry.endsWith(".js") ? process.execPath : entry;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () =>
  new Promise((r) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(() => r(p));
    });
  });
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const descendants = (pid) => {
  let out = "";
  try {
    out = execFileSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" });
  } catch {
    return [];
  }
  const rows = out.trim().split("\n").map((l) => l.trim().split(/\s+/).map(Number));
  const found = [];
  const walk = (p) => {
    for (const [child, parent] of rows) if (parent === p) found.push(child), walk(child);
  };
  walk(pid);
  return found;
};

const run = async (how) => {
  const port = await freePort();
  const baseDir = mkdtempSync(join(tmpdir(), "code-server-parent-"));
  const args = [
    ...(command === process.execPath ? [entry] : ["--remy-t3"]),
    "--mode", "desktop", "--host", "127.0.0.1", "--port", String(port),
    "--no-browser", "--base-dir", baseDir, "--bootstrap-fd", "3",
  ];
  const bootstrap =
    JSON.stringify({
      mode: "desktop", noBrowser: true, port, host: "127.0.0.1", t3Home: baseDir,
      desktopBootstrapToken: "smoke-parent-exit-token-000000000000000000", shellEnvironmentPrepared: true,
      tailscaleServeEnabled: false, tailscaleServePort: 443,
    }) + "\n";
  const env = { ...process.env, HOME: baseDir, NO_COLOR: "1", T3CODE_TELEMETRY_ENABLED: "false", REMY_EXIT_ON_STDIN_CLOSE: "1" };
  // A stand-in for the adapter: it holds the helper's stdin open and never writes to it.
  const parentSource = `
    const { spawn } = require("node:child_process");
    const c = spawn(${JSON.stringify(command)}, ${JSON.stringify(args)}, { cwd: ${JSON.stringify(baseDir)}, env: ${JSON.stringify(env)}, stdio: ["pipe", "inherit", "inherit", "pipe"] });
    c.stdio[3].end(${JSON.stringify(bootstrap)});
    console.log("HELPER " + c.pid);
    process.stdin.on("data", () => c.stdin.end());
  `;
  const parent = spawn(process.execPath, ["-e", parentSource], { stdio: ["pipe", "pipe", "inherit"] });
  let log = "";
  parent.stdout.on("data", (d) => (log += d));
  for (let i = 0; i < 600 && !/Listening on/.test(log); i++) await sleep(100);
  const helper = Number(log.match(/HELPER (\d+)/)?.[1]);
  if (!/Listening on/.test(log) || !helper) throw new Error(`${how}: helper never listened\n${log.slice(-2000)}`);
  const tree = [helper, ...descendants(helper)];
  const started = Date.now();
  if (how === "stdin closed") parent.stdin.write("close\n");
  else parent.kill("SIGKILL");
  while (Date.now() - started < 10_000 && tree.some(alive)) await sleep(100);
  const left = tree.filter(alive);
  for (const pid of left) process.kill(pid, "SIGKILL");
  parent.kill("SIGKILL");
  rmSync(baseDir, { recursive: true, force: true });
  if (left.length > 0) throw new Error(`${how}: ${left.length} of ${tree.length} helper processes still running after 10 s`);
  console.log(`smoke: ${how}: all ${tree.length} helper processes gone in ${Date.now() - started} ms`);
};

await run("stdin closed");
await run("parent SIGKILLed");
console.log("smoke: PASS");
