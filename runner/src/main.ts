// The runner inside its sandbox (sandbox/compose.yaml). REMY_RUNNER holds its settings and nothing secret. Its ticket
// for the Brain is a file that only root can read, read again for every connection so it can be replaced, and so is the
// key that lets it use the gateway's Git.
import { readFileSync } from "node:fs";
import { cpus, totalmem } from "node:os";
import { Codex } from "./codex.ts";
import { Runner } from "./runner.ts";

const { id, name, kind = "cloud", brain, gateway, parallel, author, model, codexConfig = [] } = JSON.parse(process.env.REMY_RUNNER!);
const secret = (name: string) => readFileSync(process.env[name]!, "utf8").trim();
const proxy = Object.fromEntries(["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY"].map((key) => [key, gateway]));
const env = { PATH: process.env.PATH!, LANG: "C.UTF-8", CI: "1", ...proxy, NO_PROXY: "localhost,127.0.0.1,gateway", no_proxy: "localhost,127.0.0.1,gateway", NODE_USE_ENV_PROXY: "1" };

// What a run writes is its own, even in /tmp.
process.umask(0o077);
const runner = new Runner({
  root: "/data/runner",
  info: { id, kind, name, os: process.platform, arch: process.arch, cpus: cpus().length, memoryMb: Math.round(totalmem() / 2 ** 20), parallel },
  engines: {
    codex: new Codex({
      dir: "/opt/codex", home: "/data/codex", scratch: "/data/codex-commands", env, config: codexConfig, model,
      self: { uid: 10_002, gid: 10_002 },
    }),
  },
  link: { url: brain, token: () => secret("REMY_TICKET_FILE") },
  remote: (spec) => `${gateway}/git/${spec.runId}/${spec.repo}.git`,
  // Seen only by the git that fetches and pushes, so a run can't use the gateway's Git itself.
  remoteEnv: { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `http.${gateway}/.extraHeader`, GIT_CONFIG_VALUE_0: `Authorization: Bearer ${secret("REMY_GATEWAY_KEY_FILE")}` },
  author,
  env,
  users: { git: 10_001, first: 20_000 },
});
for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => void runner.close().then(() => process.exit(0)));
