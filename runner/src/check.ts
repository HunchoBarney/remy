// Says in plain words whether this sandbox is safe and works. Inside the runner's container:
//   node src/check.ts apart   before anything is signed in: a run can't reach what isn't its own
//   node src/check.ts         all of it
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { knows, readSignIn } from "./sign-in.ts";

/** A user like a run's, which no run ever gets. */
const RUN = { uid: 19_999, gid: 19_999 };
const CODEX = { uid: 10_002, gid: 10_002 };
const proxy = ["HTTP_PROXY", "HTTPS_PROXY"].flatMap((name) => (process.env[name] ? [[name, process.env[name]], [name.toLowerCase(), process.env[name]]] : []));
const env = { PATH: process.env.PATH, HOME: "/tmp", NODE_USE_ENV_PROXY: "1", ...Object.fromEntries(proxy) };

async function run(command: string, args: string[], as: { uid: number; gid: number }, more: object = {}, until?: RegExp): Promise<{ code: number | null; out: string }> {
  const child = spawn(command, args, { cwd: "/", env: { ...env, ...more }, stdio: ["ignore", "pipe", "pipe"], ...as });
  let out = "";
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding("utf8").on("data", (text: string) => {
    out += text;
    if (until?.test(out)) child.kill("SIGKILL");
  });
  const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
  const code = await new Promise<number | null>((done) => { child.once("error", () => done(-1)); child.once("close", done); });
  clearTimeout(timer);
  return { code, out };
}

let good = true;
const say = (ok: boolean, yes: string, no: string) => {
  good &&= ok;
  console.log(ok ? `  OK   ${yes}` : `  NO   ${no}`);
  return ok;
};

/** Each of these must fail for a run. One that works would show a run what isn't its own, or a way past the gateway. */
const FORBIDDEN = `
  const { readdirSync, readFileSync, writeFileSync } = require("fs");
  const open = [];
  const attempt = (what, work) => { try { work(); open.push(what); } catch {} };
  attempt("the gateway's key", () => readFileSync("/secrets/key"));
  attempt("this computer's sign-in", () => readFileSync("/secrets/sign-in.json"));
  attempt("Codex's folder", () => readdirSync("/data/codex"));
  attempt("the runner's program", () => writeFileSync("/app/src/check.txt", ""));
  attempt("the runner's memory", () => readFileSync("/proc/1/environ"));
  const socket = require("net").connect({ host: "1.1.1.1", port: 443 });
  const end = (way) => { if (way) open.push("the internet, past the gateway"); console.log(JSON.stringify({ open })); process.exit(); };
  socket.on("connect", () => end(true)).on("error", () => end(false));
  setTimeout(() => end(false), 4000);
`;

async function apart(): Promise<void> {
  const { out } = await run("node", ["-e", FORBIDDEN], RUN);
  let open: string[];
  try { ({ open } = JSON.parse(out)); } catch { open = ["everything, because the test didn't run"]; }
  say(!open.length, "Agents can't reach the sign-ins or get past the gateway", `An agent could reach ${open.join(", ")}`);
  const server = await run("/opt/codex/bin/codex-exec-server", ["--listen", "ws://127.0.0.1:0"], RUN, {}, /ws:\/\/127/);
  say(/ws:\/\/127/.test(server.out), "Agents can run commands", `Codex can't run commands here. ${server.out.trim().slice(-300)}`);
}

async function reach(name: string, url: string): Promise<void> {
  const answer = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(15_000) }).catch(() => undefined);
  say(answer !== undefined, `${name} can be reached`, `${name} can't be reached. Check this computer's connection.`);
}

/** The runner's own word, and when it isn't connected, the Brain's reason. */
async function remy(): Promise<void> {
  const online = () => existsSync("/data/runner/status.json") && JSON.parse(readFileSync("/data/runner/status.json", "utf8")).online === true;
  for (let left = 60; left && !online(); left--) await sleep(500);
  if (online()) return void say(true, "Connected to Remy", "");
  const answer = await knows(readSignIn("/secrets/sign-in.json"));
  say(false, "", answer === undefined ? "Remy can't be reached. Check this computer's connection."
    : answer === 401 ? "This computer was removed in Remy. Run the setup again with a new code."
    : answer === 404 ? "Remy has this turned off for now."
    : "Remy knows this computer, but the runner isn't connected. Restart Docker Desktop, then check again.");
}

if (process.argv[2] === "apart") await apart();
else {
  await apart();
  await reach("GitHub", "https://github.com");
  await reach("npm", "https://registry.npmjs.org");
  if (existsSync("/secrets/sign-in.json")) await remy();
  else say(false, "", "This computer hasn't joined Remy. Run the setup again.");
  // It only reads the sign-in. The running Codex stays the one that uses it.
  const login = await run("/opt/codex/bin/codex", ["login", "status"], CODEX, { HOME: "/data/codex", CODEX_HOME: "/data/codex" });
  say(login.code === 0, "Codex is signed in", "Codex isn't signed in to ChatGPT. Run the setup again.");
}
process.exitCode = good ? 0 : 1;
