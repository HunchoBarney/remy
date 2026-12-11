// Times the Home window's reads against a local Brain under wrangler dev (workerd). A fake jarvis-keys on 127.0.0.1
// answers the install check; no real account, key or service is used. Run: node scripts/home-reads-bench.mjs [--runs 20]
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

const brain = dirname(dirname(fileURLToPath(import.meta.url)));
const argument = (name, fallback) => {
  const at = process.argv.indexOf(name);
  return at > 0 ? process.argv[at + 1] : fallback;
};
const RUNS = Number(argument("--runs", "20"));
const OUT = argument("--out");
const TOKEN = "jv1_" + randomBytes(32).toString("base64url").slice(0, 43);
const INSTALL = createHash("sha256").update(TOKEN).digest("hex");
const CAPABILITIES = ["request.receipts.v1", "window.layout.v1", "mail.actions.v1", "consent.tiers.v1", "remy.views.v1", "typing.verify.v1", "clarification-reply-v1"];
const WINDOW = { burst: 60, perSecond: 1 };

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const reads = () => {
  const from = new Date();
  from.setHours(0, 0, 0, 0);
  return [
    { type: "history.get", limit: 20 },
    { type: "memory.list" },
    { type: "apps.list" },
    { type: "devices.list" },
    { type: "feed.get" },
    { type: "suggestions.get", shape: 2 },
    { type: "tasks.get" },
    { type: "calendar.get", from: from.getTime(), to: from.getTime() + 3 * 86_400_000 },
    { type: "weather.get" },
  ];
};

const keysCalls = {};
const keys = createServer((request, response) => {
  request.resume();
  request.on("end", () => {
    const path = new URL(request.url, "http://keys").pathname;
    keysCalls[path] = (keysCalls[path] ?? 0) + 1;
    response.setHeader("content-type", "application/json");
    response.end(path === "/v1/usage" ? JSON.stringify({ tier: "developer" }) : "{}");
  });
});
await new Promise((resolve) => keys.listen(0, "127.0.0.1", resolve));
const KEYS_URL = "http://127.0.0.1:" + keys.address().port;

const state = await mkdtemp(join(tmpdir(), "remy-home-bench-"));
const toml = (value) => JSON.stringify(value);

async function brainConfig(file, vars) {
  const source = await readFile(join(brain, "wrangler.toml"), "utf8");
  const kept = [];
  let table = "";
  for (const line of source.split("\n")) {
    const header = /^\s*(\[\[?[^\]]+\]\]?)/.exec(line);
    if (header) table = header[1];
    if (table === "[[services]]" || table === "[[ratelimits]]") continue;
    if (/^\s*main\s*=/.test(line)) { kept.push("main = " + toml(entry)); continue; }
    if (table === "[vars]" && Object.keys(vars).some((name) => new RegExp("^\\s*" + name + "\\s*=").test(line))) continue;
    kept.push(line);
    if (header && table === "[vars]") kept.push(...Object.entries(vars).map(([name, value]) => name + " = " + toml(value)));
  }
  await writeFile(file, kept.join("\n"));
  return file;
}

// workerd takes every export of the main module as an entrypoint and refuses src/index.ts's CONTESTED_YES string, so the
// bench boots a module that re-exports only the Worker, its Durable Objects and its entrypoints.
const entry = join(state, "entry.ts");
await writeFile(entry, "export { default, Home, Directory, BrainAdmin, BillingSite } from " + toml(join(brain, "src", "index.ts")) + ";\n");
const cf = join(state, "cf.json");
await writeFile(cf, JSON.stringify({ colo: "LAX", country: "US", continent: "NA", timezone: "America/Los_Angeles", httpProtocol: "HTTP/1.1", asn: 0, clientTcpRtt: 0 }));
const persist = join(state, "persist");
const vars = { KEYS_URL, ENVIRONMENT: "local" };
const benchConfig = await brainConfig(join(state, "brain.toml"), vars);
const setupConfig = await brainConfig(join(state, "brain-setup.toml"), { ...vars, ADMIN_OWNER_GRANT: "on" });
await writeFile(join(state, "shim.js"), "export default { fetch: (request, env) => env.ADMIN.fetch(request) };\n");
const shimConfig = join(state, "shim.toml");
await writeFile(shimConfig, [
  'name = "home-bench-admin"', "main = " + toml(join(state, "shim.js")), 'compatibility_date = "2026-11-01"',
  "[[services]]", 'binding = "ADMIN"', 'service = "remy-brain"', 'entrypoint = "BrainAdmin"', "",
].join("\n"));

const running = new Set();
async function boot(configs) {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const wrangler = spawn(process.execPath, [
    join(brain, "node_modules", "wrangler", "bin", "wrangler.js"), "dev", ...configs.flatMap((config) => ["-c", config]),
    "--local", "--ip", "127.0.0.1", "--port", String(port), "--persist-to", persist, "--show-interactive-dev-session=false",
  ], {
    cwd: state, detached: true, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, WRANGLER_SEND_METRICS: "false", CLOUDFLARE_CF_FETCH_PATH: cf, WRANGLER_LOG_PATH: join(state, "logs"), WRANGLER_REGISTRY_PATH: join(state, "registry"), NO_UPDATE_NOTIFIER: "1" },
  });
  running.add(wrangler);
  let log = "";
  wrangler.stdout.on("data", (chunk) => (log += chunk));
  wrangler.stderr.on("data", (chunk) => (log += chunk));
  const base = "http://127.0.0.1:" + port;
  const started = performance.now();
  for (;;) {
    if (performance.now() - started > 120_000 || wrangler.exitCode !== null) throw new Error("wrangler dev did not start:\n" + log);
    try {
      await fetch(base + "/");
      return { base, port, wrangler, log: () => log, bootMs: performance.now() - started };
    } catch {}
    await sleep(250);
  }
}

async function stop(wrangler) {
  running.delete(wrangler);
  if (!wrangler.pid || wrangler.exitCode !== null || wrangler.signalCode !== null) return;
  const exited = once(wrangler, "close");
  process.kill(-wrangler.pid, "SIGTERM");
  await exited;
}

async function connect(port) {
  const started = performance.now();
  const ws = new WebSocket("ws://127.0.0.1:" + port + "/v1/node", { headers: { authorization: "Bearer " + TOKEN } });
  const waiting = new Map();
  const pushed = {};
  let ready;
  const readyAt = new Promise((resolve) => (ready = resolve));
  ws.addEventListener("message", (event) => {
    const at = performance.now();
    const text = typeof event.data === "string" ? event.data : Buffer.from(event.data).toString();
    const message = JSON.parse(text);
    if (message.type === "ready") ready(at);
    const pending = message.id !== undefined && waiting.get(message.id);
    if (pending) {
      waiting.delete(message.id);
      pending({ at, bytes: Buffer.byteLength(text), type: message.type, error: message.type === "error" ? message.error : undefined, message });
    } else pushed[message.type] = (pushed[message.type] ?? 0) + 1;
  });
  const closed = new Promise((resolve) => ws.addEventListener("close", (event) => resolve({ code: event.code, reason: event.reason })));
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", () => reject(new Error("socket refused")), { once: true });
  });
  const openMs = performance.now() - started;
  const helloAt = performance.now();
  ws.send(JSON.stringify({ type: "hello", device: "mac", remote_requester: true, tools: [], time_zone: "America/Los_Angeles", screen: false, runs: true, phone: false, tv: false, tv_paired: false, capabilities: CAPABILITIES, onboarded: true }));
  const readyMs = (await Promise.race([readyAt, closed.then((why) => { throw new Error("socket closed before ready: " + JSON.stringify(why)); }), sleep(30_000).then(() => { throw new Error("no ready in 30s"); })])) - helloAt;
  return {
    ws, openMs, readyMs, pushed, closed,
    reply: (id) => new Promise((resolve) => waiting.set(id, resolve)),
  };
}

let tokens = WINDOW.burst;
let tokensAt = performance.now();
async function spend(count) {
  const refill = () => {
    const now = performance.now();
    tokens = Math.min(WINDOW.burst, tokens + ((now - tokensAt) / 1000) * WINDOW.perSecond);
    tokensAt = now;
  };
  refill();
  if (tokens < count + 2) await sleep(((count + 2 - tokens) / WINDOW.perSecond) * 1000);
  refill();
  tokens -= count;
}

let runNumber = 0;
async function burst(link, label) {
  const messages = reads();
  await spend(messages.length);
  const run = ++runNumber;
  const pending = [];
  const first = performance.now();
  for (const [index, read] of messages.entries()) {
    const id = "bench-" + run + "-" + index;
    const sent = performance.now();
    pending.push(link.reply(id).then((reply) => ({ read: read.type, ms: reply.at - sent, sentAt: sent, bytes: reply.bytes, reply: reply.type, error: reply.error, at: reply.at, message: reply.message })));
    link.ws.send(JSON.stringify({ ...read, id }));
  }
  const replies = await Promise.race([Promise.all(pending), sleep(60_000).then(() => { throw new Error(label + ": a read got no reply in 60s"); })]);
  const totalMs = Math.max(...replies.map((reply) => reply.at)) - first;
  for (const reply of replies) reply.stepMs = reply.at - Math.max(reply.sentAt, ...replies.filter((other) => other.at < reply.at).map((other) => other.at));
  return { label, totalMs, reads: replies.map(({ at, sentAt, message, ...rest }) => rest), sample: Object.fromEntries(replies.map((reply) => [reply.read, reply.message])) };
}

const percentile = (values, p) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
};
const round = (value) => Math.round(value * 100) / 100;

try {
  const setup = await boot([shimConfig, setupConfig]);
  const bound = await fetch(setup.base + "/admin/installs/" + INSTALL + "/owner?kind=mac", { method: "POST" });
  const boundBody = await bound.text();
  if (bound.status !== 200) throw new Error("binding the fixture install failed: " + bound.status + " " + boundBody + "\n" + setup.log());
  await stop(setup.wrangler);

  const server = await boot([benchConfig]);
  const coldLink = await connect(server.port);
  const cold = await burst(coldLink, "cold");
  const warm = [];
  for (let index = 0; index < RUNS; index++) warm.push(await burst(coldLink, "warm"));
  coldLink.ws.close(1000, "bench reconnect");
  await coldLink.closed;
  const reLink = await connect(server.port);
  const reconnect = await burst(reLink, "reconnect");
  reLink.ws.close(1000, "bench done");
  await reLink.closed;
  const log = server.log();
  await stop(server.wrangler);

  const rows = cold.reads.map((coldRead, index) => {
    const warmReads = warm.map((run) => run.reads[index]).filter((read) => !/Too many/.test(read.error ?? ""));
    const warmMs = warmReads.map((read) => read.ms);
    return {
      read: coldRead.read, coldMs: round(coldRead.ms), warmP50: round(percentile(warmMs, 50)), warmP95: round(percentile(warmMs, 95)),
      warmStepP50: round(percentile(warmReads.map((read) => read.stepMs), 50)), reconnectMs: round(reconnect.reads[index].ms), bytes: coldRead.bytes, reply: coldRead.reply + (coldRead.error ? ": " + coldRead.error : ""),
    };
  });
  const warmTotals = warm.map((run) => run.totalMs);
  rows.push({ read: "burst total", coldMs: round(cold.totalMs), warmP50: round(percentile(warmTotals, 50)), warmP95: round(percentile(warmTotals, 95)), warmStepP50: null, reconnectMs: round(reconnect.totalMs), bytes: cold.reads.reduce((sum, read) => sum + read.bytes, 0), reply: "" });
  const tooFast = [cold, ...warm, reconnect].flatMap((run) => run.reads).filter((read) => /Too many/.test(read.error ?? "")).length;
  const result = {
    at: new Date().toISOString(), node: process.version, wrangler: JSON.parse(await readFile(join(brain, "node_modules", "wrangler", "package.json"), "utf8")).version,
    home: "owner", warmRuns: RUNS, bootMs: round(server.bootMs),
    connect: { cold: { openMs: round(coldLink.openMs), helloToReadyMs: round(coldLink.readyMs) }, reconnect: { openMs: round(reLink.openMs), helloToReadyMs: round(reLink.readyMs) } },
    rows, tooFast, keysCalls, pushedAfterHello: coldLink.pushed,
    runs: { cold, warm: warm.map(({ sample, ...run }) => run), reconnect: { ...reconnect, sample: undefined } },
    workerErrors: log.split("\n").filter((line) => /window_failed|Error|error/.test(line)).slice(0, 20),
  };
  if (OUT) {
    await mkdir(dirname(OUT), { recursive: true });
    await writeFile(OUT, JSON.stringify(result, null, 2));
  }
  console.log("wrangler " + result.wrangler + ", node " + result.node + ", " + RUNS + " warm runs, owner home, empty fixture data");
  console.log("connect: cold open " + result.connect.cold.openMs + " ms, hello->ready " + result.connect.cold.helloToReadyMs + " ms; reconnect open " + result.connect.reconnect.openMs + " ms, hello->ready " + result.connect.reconnect.helloToReadyMs + " ms");
  console.table(rows);
  if (tooFast) console.log(tooFast + " reads were refused as too fast");
  console.log("jarvis-keys calls: " + JSON.stringify(keysCalls) + (OUT ? "\nsaved " + OUT : ""));
} finally {
  await Promise.all([...running].map(stop));
  keys.close();
  await rm(state, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
