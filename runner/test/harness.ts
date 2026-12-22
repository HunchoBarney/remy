import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import type { RunSpec } from "../src/protocol.ts";
import { Runner, type RunnerOptions } from "../src/runner.ts";
import { Brain } from "./brain.ts";
import { scripted, type Step } from "./scripted.ts";

export const node = JSON.stringify(process.execPath);

/** Only what a program needs to start, so a test never sees the machine's own settings. */
export const env: Record<string, string> = Object.fromEntries(["PATH", "SystemRoot", "ComSpec", "PATHEXT", "TEMP", "TMP"]
  .flatMap((name) => (process.env[name] === undefined ? [] : [[name, process.env[name]]])));

export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: { ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(cwd, "no-such-config") }, stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** A bare repository with one commit on main: a sum that subtracts, and a test that notices. */
export function makeRemote(root: string, extra: Record<string, string> = {}): string {
  const remote = join(root, "remote.git");
  const seed = join(root, "seed");
  git(root, "init", "--quiet", "--bare", "--initial-branch=main", remote);
  git(root, "init", "--quiet", "--initial-branch=main", seed);
  for (const [name, text] of Object.entries({
    "sum.js": "exports.sum = (a, b) => a - b;\n",
    "sum.test.js": 'require("node:test")("adds", () => require("node:assert").equal(require("./sum.js").sum(2, 3), 5));\n',
    ".gitignore": "node_modules/\n",
    ...extra,
  })) {
    mkdirSync(dirname(join(seed, name)), { recursive: true });
    writeFileSync(join(seed, name), text);
  }
  git(seed, "add", "--all");
  git(seed, "-c", "user.name=Seed", "-c", "user.email=seed@example.invalid", "commit", "--quiet", "-m", "Seed");
  git(seed, "push", "--quiet", remote, "main");
  return remote;
}

/** A scratch folder, a bare `owner/app` remote and a stand-in Brain. */
export async function setUp(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "remy-runner-")));
  const remote = makeRemote(root);
  const brain = await new Brain().listen();
  const runners: Runner[] = [];
  t.after(async () => {
    await Promise.all(runners.map((runner) => runner.close()));
    await brain.down();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });
  const start = (change: Partial<RunnerOptions> = {}): Runner => {
    const runner = new Runner({
      root: join(root, "runner"),
      info: { id: "r1", kind: "pc", name: "Test", os: process.platform, arch: process.arch, cpus: 4, memoryMb: 8192, parallel: 4 },
      engines: { scripted },
      link: { url: brain.url, token: () => "ticket" },
      remote: () => pathToFileURL(remote).href,
      author: { name: "Remy", email: "remy@example.invalid" },
      env,
      ...change,
    });
    runners.push(runner);
    return runner;
  };
  return { root, remote, brain, start };
}

export function spec(runId: string, steps: Step[], change: Partial<RunSpec> = {}): RunSpec {
  return { runId, repo: "owner/app", base: "main", branch: `remy/${runId}`, engine: "scripted", prompt: JSON.stringify(steps), access: "write", ...change };
}

export const fix: Step = { write: "sum.js", text: "exports.sum = (a, b) => a + b;\n" };
export const test = { name: "test", command: `${node} --test` };
