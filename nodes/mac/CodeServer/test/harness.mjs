// Drives the bundled adapter over stdio exactly as Swift does, against the real
// T3 server and a fake `codex` that replays T3's recorded Codex transcripts.
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
export const packageDir = resolve(here, "..");
const vendor = resolve(packageDir, "../../../vendor/t3code");
export const adapterBundle = process.env.REMY_ADAPTER_BUNDLE ?? join(packageDir, "dist/remy-code-server-adapter.mjs");
export const serverEntry = process.env.T3_SERVER_ENTRY ?? join(vendor, "apps/server/dist/bin.mjs");
const fixtures = join(vendor, "apps/server/testkit/fixtures");
const fakeCodexDir = join(here, "fake-codex");

export const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** A throwaway account: base dir, HOME and a git working copy. Never the real home. */
export const makeScratch = () => {
  // Canonical, so paths match what Codex reports on macOS, where the temp dir sits behind /var -> /private/var.
  const root = realpathSync(mkdtempSync(join(process.env.REMY_TEST_TMPDIR ?? tmpdir(), "remy-code-server-")));
  const scratch = { root, base: join(root, "base"), home: join(root, "home"), roots: join(root, "copies") };
  scratch.workspace = join(scratch.roots, "copy-1");
  for (const dir of [scratch.base, scratch.home, scratch.workspace]) mkdirSync(dir, { recursive: true });
  const git = (...args) => execFileSync("git", args, { cwd: scratch.workspace, env: { PATH: process.env.PATH, HOME: scratch.home } });
  git("init", "-q");
  writeFileSync(join(scratch.workspace, "README.md"), "fixture working copy\n");
  git("add", ".");
  git("-c", "user.name=Replay", "-c", "user.email=replay@example.invalid", "commit", "-qm", "init");
  seedManagedCodex(scratch.base);
  return scratch;
};

/**
 * Synthetic managed ChatGPT state in T3's own stores: settings pick managed Codex,
 * and the credential file holds obviously fake values that never leave this machine.
 */
export const seedManagedCodex = (base) => {
  const userdata = join(base, "userdata");
  const secrets = join(userdata, "secrets");
  mkdirSync(secrets, { recursive: true, mode: 0o700 });
  chmodSync(userdata, 0o700);
  writeFileSync(
    join(userdata, "settings.json"),
    JSON.stringify({ providerInstances: { codex: { driver: "codex", config: { setupMode: "managed" } } } }),
  );
  const driver = "codex-chatgpt";
  const key = createHash("sha256").update(`${driver.length}:${driver}codex`).digest("hex");
  const session = {
    clientId: "oaiapp_synthetic_replay",
    accessToken: "synthetic-replay-access-token-not-a-secret",
    refreshToken: null,
    expiresAt: Date.now() + 30 * 24 * 3600 * 1000,
    earliestRefreshAt: null,
    scopes: ["chatgpt.tokens.use.direct"],
    subject: "synthetic-replay-subject",
    email: "replay@example.invalid",
  };
  writeFileSync(
    join(secrets, `provider-auth-${key}.bin`),
    JSON.stringify({ activeClientId: session.clientId, sessions: [session] }),
    { mode: 0o600 },
  );
};

/** The helper's environment: scratch HOME, fake codex first on PATH, and no way out to the network. */
const helperEnv = (scratch, extra) => ({
  PATH: `${fakeCodexDir}:${dirname(process.execPath)}:/usr/bin:/bin`,
  HOME: scratch.home,
  TMPDIR: process.env.TMPDIR ?? tmpdir(),
  LANG: "C.UTF-8",
  FAKE_CODEX_FIXTURES: fixtures,
  FAKE_CODEX_SCENARIOS: "tool_call_read_only_on_request,turn_interrupt",
  FAKE_CODEX_LOG: join(scratch.root, "codex.ndjson"),
  NODE_USE_ENV_PROXY: "1",
  HTTPS_PROXY: "http://127.0.0.1:9",
  HTTP_PROXY: "http://127.0.0.1:9",
  NO_PROXY: "127.0.0.1,localhost",
  ...extra,
});

export const startHelper = (scratch, { idleExitSeconds = 0, args = [], env = {} } = {}) => {
  const child = spawn(
    process.execPath,
    [
      adapterBundle,
      "--base-dir", scratch.base,
      "--allowed-root", scratch.roots,
      "--server-entry", serverEntry,
      "--idle-exit-seconds", String(idleExitSeconds),
      ...args,
    ],
    { cwd: scratch.root, env: helperEnv(scratch, env), stdio: ["pipe", "pipe", "pipe"] },
  );
  const helper = {
    child,
    pid: child.pid,
    lines: [],
    stderr: "",
    nextId: 1,
    waiters: new Set(),
    exited: new Promise((done) => child.once("exit", (code, signal) => done({ code, signal }))),
  };
  let pending = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    pending += chunk;
    const parts = pending.split("\n");
    pending = parts.pop();
    for (const part of parts) {
      const message = JSON.parse(part);
      helper.lines.push(message);
      for (const waiter of helper.waiters) waiter();
    }
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => (helper.stderr += chunk));
  child.stdin.on("error", () => {});

  helper.send = (message) => child.stdin.write(`${typeof message === "string" ? message : JSON.stringify(message)}\n`);
  helper.waitFor = (predicate, label, timeoutMs = 30_000) =>
    new Promise((done, fail) => {
      const check = () => {
        const found = helper.lines.find(predicate);
        if (found === undefined) return false;
        helper.waiters.delete(check);
        clearTimeout(timer);
        done(found);
        return true;
      };
      const timer = setTimeout(() => {
        helper.waiters.delete(check);
        fail(new Error(`timed out waiting for ${label}; stderr tail:\n${helper.stderr.slice(-3000)}`));
      }, timeoutMs);
      helper.waiters.add(check);
      check();
    });
  helper.request = async (method, params = {}, timeoutMs) => {
    const id = helper.nextId++;
    helper.send({ id, method, params });
    const reply = await helper.waitFor((line) => line.id === id, `reply to ${method}`, timeoutMs);
    return reply;
  };
  helper.ok = async (method, params, timeoutMs) => {
    const reply = await helper.request(method, params, timeoutMs);
    if (reply.error) throw new Error(`${method} failed: ${JSON.stringify(reply.error)}`);
    return reply.result;
  };
  helper.events = (name, turnId) =>
    helper.lines.filter((line) => line.event === name && (turnId === undefined || line.params.turnId === turnId));
  helper.event = (name, filter = () => true, timeoutMs) =>
    helper.waitFor((line) => line.event === name && filter(line.params), `event ${name}`, timeoutMs);
  helper.turnLines = (turnId) => helper.lines.filter((line) => line.params?.turnId === turnId);
  return helper;
};

/** `rootPid` and every process descended from it, from `ps`. */
export const descendants = (rootPid) => {
  const rows = execFileSync("ps", ["-A", "-o", "pid=,ppid=,pgid="], { encoding: "utf8" })
    .trim()
    .split("\n")
    .map((line) => line.trim().split(/\s+/).map(Number));
  const pids = new Set([rootPid]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const [pid, ppid] of rows) if (pids.has(ppid) && !pids.has(pid)) pids.add(pid), (grew = true);
  }
  return [...pids];
};

export const isAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Pids of every fake codex the run started, from its own trace. */
export const codexPids = (scratch) => {
  const log = join(scratch.root, "codex.ndjson");
  if (!existsSync(log)) return [];
  return [...new Set(readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line).pid))];
};

export const codexFrames = (scratch) => {
  const log = join(scratch.root, "codex.ndjson");
  if (!existsSync(log)) return [];
  return readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
};

export const removeScratch = (scratch) => rmSync(scratch.root, { recursive: true, force: true });
