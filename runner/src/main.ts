// The runner inside its sandbox (sandbox/compose.yaml). REMY_RUNNER holds its settings and nothing secret. Its sign-in is
// a file that only root can read, read again for every connection so it can be replaced, and so is the key that lets it
// use the gateway's Git.
import { mkdirSync, readFileSync } from "node:fs";
import { cpus, totalmem } from "node:os";
import { Codex } from "./codex.ts";
import { replace } from "./journal.ts";
import { Runner } from "./runner.ts";
import { knows, readSignIn } from "./sign-in.ts";

const GATEWAY = "http://gateway:8080";
const SIGN_IN = "/secrets/sign-in.json";
const ROOT = "/data/runner";
const memoryMb = Math.round(Math.min(process.constrainedMemory() || Infinity, totalmem()) / 2 ** 20);
/** `core: false` speaks the messages in protocol.ts instead of the Brain's. */
const { parallel = Math.max(1, Math.min(8, Math.floor(cpus().length / 2), Math.floor(memoryMb / 2_048))), author = { name: "Remy", email: "noreply@heyremy.net" }, model, codexConfig = [], core = true } = JSON.parse(process.env.REMY_RUNNER || "{}");
const { brain, runner: id, name, kind, secret } = readSignIn(SIGN_IN);
const key = readFileSync("/secrets/key", "utf8").trim();
const secrets = new Set([secret, key]);
const proxy = Object.fromEntries(["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY"].map((key) => [key, GATEWAY]));
const env = { PATH: process.env.PATH!, LANG: "C.UTF-8", CI: "1", ...proxy, NO_PROXY: "localhost,127.0.0.1,gateway", no_proxy: "localhost,127.0.0.1,gateway", NODE_USE_ENV_PROXY: "1" };

/** For src/check.ts. */
const online = (is: boolean) => replace(`${ROOT}/status.json`, JSON.stringify({ online: is, since: Date.now() }));
mkdirSync(ROOT, { recursive: true });
online(false);

// What a run writes is its own, even in /tmp.
process.umask(0o077);
const runner = new Runner({
  root: ROOT,
  info: { id, kind, name, os: process.platform, arch: process.arch, cpus: cpus().length, memoryMb, parallel },
  engines: {
    codex: new Codex({
      dir: "/opt/codex", home: "/data/codex", scratch: "/data/codex-commands", env, config: codexConfig, model,
      self: { uid: 10_002, gid: 10_002 },
    }),
  },
  link: { url: `${brain.replace(/^http/, "ws")}/v1/runner`, online, removed: async () => (await knows(readSignIn(SIGN_IN))) === 401, token: () => { const { runner, secret } = readSignIn(SIGN_IN); secrets.add(secret); return `${runner}.${secret}`; } },
  ...(core && { core: { engine: "codex" } }),
  remote: (spec) => `${GATEWAY}/git/${spec.runId}/${spec.repo}.git`,
  // Seen only by the git that fetches and pushes, so a run can't use the gateway's Git itself.
  remoteEnv: { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `http.${GATEWAY}/.extraHeader`, GIT_CONFIG_VALUE_0: `Authorization: Bearer ${key}` },
  secrets,
  author,
  env,
  users: { git: 10_001, first: 20_000 },
});
for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => void runner.close().then(() => process.exit(0)));
