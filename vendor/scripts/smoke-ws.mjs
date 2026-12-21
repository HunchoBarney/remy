#!/usr/bin/env node
// Starts the vendored code server headless on loopback, authenticates with a
// one-time bootstrap token passed on fd 3, and makes one RPC over /ws.
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const [entryArg, ...entryArgs] = process.argv.slice(2);
const entry = entryArg && resolve(entryArg);
if (!entry) {
  console.error("usage: smoke-ws.mjs <server entry: bin.mjs or executable>");
  process.exit(2);
}

const freePort = () =>
  new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });


const IDLE_SECONDS = Number(process.env.SMOKE_IDLE_SECONDS ?? 30);
const cpuSeconds = (t) => {
  const [rest, frac = "0"] = t.trim().split(".");
  const parts = rest.split(/[-:]/).map(Number).reverse();
  const mult = [1, 60, 3600, 86400];
  return parts.reduce((sum, v, i) => sum + v * mult[i], 0) + Number(`0.${frac}`);
};
// The helper and every descendant: resident memory and CPU time so far.
const treeUsage = (rootPid) => {
  const rows = execFileSync("ps", ["-A", "-o", "pid=,ppid=,rss=,time="], { encoding: "utf8" })
    .trim()
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .map(([pid, ppid, rss, time]) => ({ pid: +pid, ppid: +ppid, rssKiB: +rss, cpu: cpuSeconds(time) }));
  const pids = new Set([rootPid]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const r of rows) if (pids.has(r.ppid) && !pids.has(r.pid)) pids.add(r.pid), (grew = true);
  }
  const mine = rows.filter((r) => pids.has(r.pid));
  for (const r of mine) {
    try {
      const fields = readFileSync(`/proc/${r.pid}/stat`, "utf8").split(") ")[1].split(" ");
      r.cpu = (Number(fields[11]) + Number(fields[12])) / 100;
    } catch {}
  }
  return {
    pids: mine.map((r) => r.pid),
    processes: mine.length,
    rssMiB: mine.reduce((a, r) => a + r.rssKiB, 0) / 1024,
    cpuSeconds: mine.reduce((a, r) => a + r.cpu, 0),
  };
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const port = await freePort();
const baseDir = mkdtempSync(join(tmpdir(), "code-server-smoke-"));
const token = randomBytes(32).toString("base64url");
const base = `http://127.0.0.1:${port}`;

const command = entry.endsWith(".mjs") || entry.endsWith(".js") ? process.execPath : entry;
const args = [
  // The shipped helper serves T3 only behind --remy-t3; without it, it runs the adapter.
  ...(command === process.execPath ? [entry] : ["--remy-t3"]),
  ...entryArgs,
  "--mode", "desktop",
  "--host", "127.0.0.1",
  "--port", String(port),
  "--no-browser",
  "--base-dir", baseDir,
  "--bootstrap-fd", "3",
];
const child = spawn(command, args, {
  cwd: baseDir,
  env: { ...process.env, HOME: baseDir, T3CODE_TELEMETRY_ENABLED: "false", NO_COLOR: "1" },
  stdio: ["ignore", "pipe", "pipe", "pipe"],
});
let log = "";
child.stdout.on("data", (d) => (log += d));
child.stderr.on("data", (d) => (log += d));
child.stdio[3].on("error", () => {});
child.stdio[3].end(
  JSON.stringify({
    mode: "desktop",
    noBrowser: true,
    port,
    host: "127.0.0.1",
    t3Home: baseDir,
    desktopBootstrapToken: token,
    shellEnvironmentPrepared: true,
    tailscaleServeEnabled: false,
    tailscaleServePort: 443,
  }) + "\n",
);
let exited = null;
child.on("exit", (code, signal) => (exited = { code, signal }));

const fail = (message) => {
  console.error(`smoke: FAIL ${message}`);
  console.error(log.slice(-4000));
  child.kill("SIGKILL");
  rmSync(baseDir, { recursive: true, force: true });
  process.exit(1);
};

const started = Date.now();
let ready = false;
while (Date.now() - started < 90_000) {
  if (exited) fail(`server exited early ${JSON.stringify(exited)}`);
  try {
    const res = await fetch(`${base}/.well-known/t3/environment`);
    if (res.ok) {
      ready = true;
      break;
    }
  } catch {}
  await sleep(250);
}
if (!ready) fail("server did not become ready in 90 s");
console.log(`smoke: ready in ${Date.now() - started} ms on 127.0.0.1:${port}`);

const unauth = await fetch(`${base}/ws?orchestrationProtocol=2`);
if (unauth.status !== 401 && unauth.status !== 403) fail(`unauthenticated /ws returned ${unauth.status}`);
console.log(`smoke: unauthenticated /ws refused with ${unauth.status}`);
for (const query of ["", "&wsTicket=invalid"]) {
  const outcome = await new Promise((resolve) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?orchestrationProtocol=2${query}`);
    const timer = setTimeout(() => resolve("no answer in 15 s"), 15_000);
    socket.onopen = () => {
      clearTimeout(timer);
      socket.close();
      resolve("accepted");
    };
    socket.onerror = () => {
      clearTimeout(timer);
      resolve("refused");
    };
  });
  if (outcome !== "refused") fail(`WebSocket upgrade with ${query ? "an invalid" : "no"} ticket was ${outcome}`);
}
console.log("smoke: WebSocket upgrade without a valid ticket refused");

const tokenRes = await fetch(`${base}/oauth/token`, {
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({
    grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
    subject_token: token,
    subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
    requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
  }),
});
if (!tokenRes.ok) fail(`token exchange returned ${tokenRes.status} ${await tokenRes.text()}`);
const { access_token: accessToken } = await tokenRes.json();

const ticketRes = await fetch(`${base}/api/auth/websocket-ticket/rpc`, {
  method: "POST",
  headers: { authorization: `Bearer ${accessToken}` },
});
if (!ticketRes.ok) fail(`websocket ticket returned ${ticketRes.status}`);
const { ticket } = await ticketRes.json();

const ws = new WebSocket(
  `ws://127.0.0.1:${port}/ws?orchestrationProtocol=2&wsTicket=${encodeURIComponent(ticket)}`,
);
const reply = await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error("no RPC reply in 15 s")), 15_000);
  ws.onerror = (e) => reject(new Error(`websocket error ${e.message ?? ""}`));
  ws.onopen = () =>
    ws.send(JSON.stringify({ _tag: "Request", id: "1", tag: "server.probe", payload: {}, headers: [] }));
  ws.onmessage = (ev) => {
    for (const line of String(ev.data).split("\n").filter(Boolean)) {
      const msg = JSON.parse(line);
      const msgs = Array.isArray(msg) ? msg : [msg];
      for (const m of msgs) {
        if (m._tag === "Ping") ws.send(JSON.stringify({ _tag: "Pong" }));
        if (m._tag === "Exit" && m.requestId === "1") {
          clearTimeout(timer);
          resolve(m);
        }
      }
    }
  };
}).catch((e) => fail(e.message));
if (reply.exit?._tag !== "Success") fail(`server.probe failed ${JSON.stringify(reply)}`);
console.log(`smoke: /ws answered server.probe ${JSON.stringify(reply.exit.value)}`);
ws.close();

const before = treeUsage(child.pid);
await sleep(IDLE_SECONDS * 1000);
const after = treeUsage(child.pid);
const idle = {
  idleSeconds: IDLE_SECONDS,
  processes: after.processes,
  rssMiB: Math.round(after.rssMiB * 10) / 10,
  cpuSecondsWhileIdle: Math.round((after.cpuSeconds - before.cpuSeconds) * 100) / 100,
  cpuPercentWhileIdle: Math.round(((after.cpuSeconds - before.cpuSeconds) / IDLE_SECONDS) * 1000) / 10,
};
console.log(`smoke: idle ${JSON.stringify(idle)}`);
if (process.env.SMOKE_REPORT) writeFileSync(process.env.SMOKE_REPORT, JSON.stringify(idle, null, 2) + "\n");

const helperPids = new Set(treeUsage(child.pid).pids);
const survivors = () =>
  execFileSync("ps", ["-A", "-o", "pid=,stat="], { encoding: "utf8" })
    .trim()
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter(([pid, stat]) => helperPids.has(+pid) && !stat.startsWith("Z"))
    .map(([pid]) => +pid);
child.kill("SIGTERM");
const stopStart = Date.now();
while ((!exited || survivors().length > 0) && Date.now() - stopStart < 15_000) await sleep(100);
if (!exited) fail("server did not exit within 15 s of SIGTERM");
if (survivors().length > 0) fail(`helper processes ${survivors().join(", ")} outlived SIGTERM by 15 s`);
console.log(`smoke: server exited ${JSON.stringify(exited)}`);
rmSync(baseDir, { recursive: true, force: true });
console.log("smoke: PASS");
