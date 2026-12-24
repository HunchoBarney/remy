// Remy's real Mac Code stack on Linux, for tests: README.md says how to use it.
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, createWriteStream, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { startOpenAI } from "./openai.mjs";
import { built } from "./setup.mjs";

export { makeRepo, repoKinds } from "./repos.mjs";

const fakeCodex = join(dirname(fileURLToPath(import.meta.url)), "fake-codex");
const CLOSE_LIMIT_MS = 60_000;

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const descendants = (root) => {
  const rows = execFileSync("ps", ["-A", "-ww", "-o", "pid=,ppid=,stat=,args="], { encoding: "utf8" })
    .split("\n")
    .map((line) => /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line))
    .filter((row) => row && !row[3].startsWith("Z"))
    .map(([, pid, ppid, , args]) => ({ pid: Number(pid), ppid: Number(ppid), args }));
  const found = [];
  const queue = [root];
  while (queue.length > 0) {
    const parent = queue.shift();
    for (const row of rows) if (row.ppid === parent) queue.push(found[found.push(row) - 1].pid);
  }
  return found;
};

/** Obviously fake ChatGPT credentials in T3's own stores, as nodes/mac/CodeServer/test/harness.mjs seeds them. */
const seedSignIn = (base, email) => {
  const userdata = join(base, "userdata");
  if (existsSync(userdata)) return;
  mkdirSync(join(userdata, "secrets"), { recursive: true, mode: 0o700 });
  writeFileSync(join(userdata, "settings.json"), JSON.stringify({ providerInstances: { codex: { driver: "codex", config: { setupMode: "managed" } } } }));
  const driver = "codex-chatgpt";
  const key = createHash("sha256").update(driver.length + ":" + driver + "codex").digest("hex");
  const session = {
    clientId: "oaiapp_rig", accessToken: "synthetic-access-not-a-secret", refreshToken: null, expiresAt: Date.now() + 30 * 24 * 3600 * 1000,
    earliestRefreshAt: null, scopes: ["chatgpt.tokens.use.direct"], subject: "rig-subject", email,
  };
  writeFileSync(join(userdata, "secrets", "provider-auth-" + key + ".bin"), JSON.stringify({ activeClientId: session.clientId, sessions: [session] }), { mode: 0o600 });
};

const quote = (value) => "'" + String(value).replaceAll("'", "'\\''") + "'";

export async function startCode({
  dir, account, signedIn = false, onSnapshot = () => {}, onUpdate = () => {}, onTerminal = () => {}, harness = false, githubToken, pickFolder = () => null, confirm = () => false, onOpen = () => {}, onBrain = () => {}, log = () => {},
  email = "person@example.invalid", editing = false, idleExitSeconds, slowSeconds, maxRunning,
}) {
  const at = built();
  mkdirSync(dir, { recursive: true });
  const root = realpathSync(dir);
  const rig = join(root, "rig");
  const directory = join(root, "Code");
  mkdirSync(join(rig, "home"), { recursive: true });
  const paths = {
    directory, codexLog: join(rig, "codex.ndjson"), helperLog: join(rig, "helper.log"),
    helperBase: join(directory, account.toUpperCase(), "Helper"), workspaces: join(directory, account.toUpperCase(), "workspaces"),
  };
  if (signedIn) seedSignIn(paths.helperBase, email);
  const home = join(rig, "home");
  paths.worktrees = join(root, "worktrees");
  if (harness && !existsSync(join(home, ".gitconfig"))) writeFileSync(join(home, ".gitconfig"), "[user]\n\tname = Rig Person\n\temail = " + email + "\n");

  const openai = await startOpenAI({ tls: at.tls, email, log: (line) => appendFileSync(join(rig, "network.log"), line + "\n") });
  const helper = join(rig, "remy-code-server");
  const environment = {
    PATH: [fakeCodex, join(at.nodeDir, "bin"), "/usr/bin", "/bin"].join(":"),
    NODE_USE_ENV_PROXY: "1", HTTPS_PROXY: openai.url, HTTP_PROXY: openai.url, NO_PROXY: "127.0.0.1,localhost",
    NODE_EXTRA_CA_CERTS: join(at.tls, "ca.crt"), FAKE_CODEX_LOG: paths.codexLog, FAKE_CODEX_SLOW_SECONDS: slowSeconds ?? "",
  };
  // Swift runs this as remy-code-server with a fixed environment; it adds the stand-ins and becomes the adapter.
  writeFileSync(helper, [
    "#!/bin/sh",
    ...Object.entries(environment).map(([name, value]) => "export " + name + "=" + quote(value)),
    "exec " + quote(at.node) + " " + quote(at.adapter) + ' "$@" --server-entry ' + quote(at.serverEntry) +
      (idleExitSeconds === undefined ? "" : " --idle-exit-seconds " + Number(idleExitSeconds)) +
      (maxRunning === undefined ? "" : " --max-running " + Number(maxRunning)) + " 2>>" + quote(paths.helperLog),
  ].join("\n") + "\n");
  chmodSync(helper, 0o755);

  const place = harness ? ["--worktrees", paths.worktrees, "--user-home", home, ...(githubToken ? ["--github-token", githubToken] : [])] : [];
  const bridge = spawn(at.bridge, ["--directory", directory, "--account", account, "--helper", helper, ...(editing ? ["--editing"] : []), ...place], {
    cwd: rig, env: { PATH: "/usr/bin:/bin", HOME: home, LANG: "C.UTF-8" }, stdio: ["pipe", "pipe", "pipe"],
  });
  bridge.stderr.pipe(createWriteStream(join(rig, "bridge.log"), { flags: "a" }));
  let complaint = "";
  bridge.stderr.on("data", (chunk) => (complaint = (complaint + chunk).slice(-2000)));
  bridge.stdin.on("error", () => {});

  const waiting = new Map();
  let next = 0;
  let link;
  let closed;
  let ended = false;
  let ready;
  const opened = new Promise((done, fail) => (ready = { done, fail }));
  const exited = new Promise((done) => {
    const end = (code, signal) => {
      if (ended) return;
      ended = true;
      const error = new Error("Code stopped (" + (signal ?? code) + "). " + complaint.trim());
      ready.fail(error);
      for (const { fail } of waiting.values()) fail(error);
      waiting.clear();
      done();
    };
    bridge.once("exit", end);
    bridge.once("error", (error) => end(error.message));
  });

  const send = (message) => {
    log({ to: "bridge", message });
    bridge.stdin.write(JSON.stringify(message) + "\n");
  };
  const ask = async ({ ask: id, kind, detail }) => {
    if (kind === "pick") {
      const path = await Promise.resolve().then(pickFolder).catch(() => null);
      return send({ answer: id, path: path ?? null });
    }
    send({ answer: id, allow: (await Promise.resolve(detail).then(confirm).catch(() => false)) === true });
  };
  createInterface({ input: bridge.stdout }).on("line", (line) => {
    const message = JSON.parse(line);
    log({ from: "bridge", message });
    if (message.ready) ready.done();
    else if (message.ask !== undefined) void ask(message);
    else if (message.brain) onBrain(message.brain);
    else if (message.open) onOpen((link = message.open));
    else if (message.closed !== undefined) closed = message.closed;
    else if (message.id !== undefined) {
      const reply = waiting.get(message.id);
      waiting.delete(message.id);
      if (message.error) reply?.fail(new Error(message.error));
      else reply?.done({ ...message.snapshot, ...(message.rejection === undefined ? {} : { rejection: message.rejection }) });
    } else if (message.snapshot) onSnapshot(message.snapshot);
    else if (message.update) onUpdate(message.update);
    else if (message.terminals) for (const output of message.terminals) onTerminal(output);
  });

  const processes = () => {
    const tree = ended ? [] : descendants(bridge.pid);
    const pids = (test) => tree.filter(({ args }) => test(args)).map(({ pid }) => pid);
    return {
      bridge: ended ? [] : [bridge.pid],
      helper: pids((args) => args.includes(at.adapter)),
      t3: pids((args) => args.includes(at.serverEntry) && args.includes("--bootstrap-fd")),
      codex: pids((args) => args.includes(join(fakeCodex, "codex")) && args.includes("app-server")),
      all: ended ? [] : [bridge.pid, ...tree.map(({ pid }) => pid)],
    };
  };

  const settle = async (pids, limit) => {
    const deadline = Date.now() + limit;
    while (pids.some(alive) && Date.now() < deadline) await sleep(50);
    return pids.filter(alive);
  };

  let closing;
  const close = () =>
    (closing ??= (async () => {
      const { all } = processes();
      if (!ended) send({ op: "close" });
      await Promise.race([exited, sleep(CLOSE_LIMIT_MS, undefined, { ref: false })]);
      const left = await settle(all, 15_000);
      for (const pid of left) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
      }
      openai.close();
      return { confirmed: closed === true, leftRunning: left.length };
    })());

  try {
    await opened;
  } catch (error) {
    openai.close();
    throw error;
  }

  return {
    paths,
    processes,
    close,
    /** A page that has seen nothing yet is open now, so the next state goes out whole. */
    documentChanged: () => { if (!ended) send({ op: "document" }); },
    /** The Brain's coding work, as BrainLink hands it to the app's BrainRunner. Only with the harness. */
    brain: harness ? {
      features: (features) => { if (!ended) send({ op: "brain", features }); },
      hear: (frame) => { if (!ended) send({ op: "brain", frame }); },
      gone: () => { if (!ended) send({ op: "brain", down: true }); },
      /** What he calls this Mac, and its hidden defaults: { name, publish, merge }. */
      terms: (terms) => send({ op: "brain", ...terms }),
    } : undefined,
    /** One page request, {command, revision, turnId?}: the snapshot, with a rejection when Code refused it. */
    perform: (request) =>
      new Promise((done, fail) => {
        if (ended) return fail(new Error("Code stopped."));
        const id = ++next;
        waiting.set(id, { done, fail });
        send({ id, request });
      }),
    /** Finishes the sign-in page Code last opened, as the browser would; { deny: true } declines it. */
    signIn: async (options) => {
      if (!link) throw new Error("Code has not opened a sign-in page.");
      const page = await openai.browse(link, options);
      link = undefined;
      return page;
    },
    /** Kills one part without warning: "helper", "t3", "bridge" or "codex". */
    kill: async (what) => {
      const pids = processes()[what];
      if (!pids?.length || what === "all") throw new Error("No " + what + " is running.");
      for (const pid of pids) process.kill(pid, "SIGKILL");
      const left = await settle(pids, 5_000);
      if (left.length > 0) throw new Error(what + " did not die.");
      return pids;
    },
    /** Every frame the fake Codex read or wrote so far, oldest first. */
    codexFrames: () => (existsSync(paths.codexLog) ? readFileSync(paths.codexLog, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []),
  };
}
