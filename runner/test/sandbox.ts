import { execFile } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { RunSpec } from "../src/protocol.ts";
import { Brain } from "./brain.ts";
import { GitHub } from "./github.ts";
import { makeRemote } from "./harness.ts";
import { Model } from "./model.ts";

const exec = promisify(execFile);
const compose = fileURLToPath(new URL("../sandbox/compose.yaml", import.meta.url));
const HOST = "host.docker.internal";

/**
 * The real sandbox (sandbox/compose.yaml) with the real Codex, and stand-ins outside it for the Brain, GitHub, the
 * token broker and OpenAI's API.
 */
export async function sandbox(scripts: ConstructorParameters<typeof Model>[0], options: { parallel?: number; memory?: string; cpus?: number; seed?: Record<string, string> } = {}) {
  const root = mkdtempSync(join(tmpdir(), "remy-sandbox-"));
  const remote = makeRemote(root, options.seed);
  mkdirSync(join(root, "hub", "owner"), { recursive: true });
  const repo = join(root, "hub", "owner", "app.git");
  renameSync(remote, repo);
  cpSync(repo, join(root, "hub", "owner", "other.git"), { recursive: true });
  const brain = await new Brain().listen(0, "0.0.0.0");
  const github = await new GitHub(join(root, "hub")).listen("0.0.0.0");
  const model = await new Model(scripts).listen(0, "0.0.0.0");
  model.key = "sk-standin";
  for (const [who, name, text] of [["runner", "ticket", "ticket"], ["runner", "key", "gateway-key"], ["gateway", "broker", "broker-secret"], ["gateway", "key", "gateway-key"]] as const) {
    mkdirSync(join(root, "secrets", who), { recursive: true, mode: 0o755 });
    writeFileSync(join(root, "secrets", who, name), text, { mode: who === "runner" ? 0o600 : 0o644 });
  }
  const env = {
    PATH: process.env.PATH!, DOCKER_CONFIG: join(root, "docker"), REMY_IMAGE: process.env.REMY_IMAGE!, REMY_SECRETS: join(root, "secrets"),
    REMY_MEMORY: options.memory ?? "8g", REMY_CPUS: String(options.cpus ?? 4),
    REMY_GATEWAY: JSON.stringify({
      git: `http://${HOST}:${github.port}`, broker: `http://${HOST}:${github.port}/broker`, model: `http://${HOST}:${model.port}/v1`,
      allow: [{ host: HOST, port: brain.port, private: true }, { host: "registry.npmjs.org", port: 443 }, { host: "169.254.169.254", port: 80 }],
    }),
    REMY_RUNNER: JSON.stringify({
      id: "sandbox", name: "Sandbox", brain: `ws://${HOST}:${brain.port}/v1/runner`, gateway: "http://gateway:8080", parallel: options.parallel ?? 4,
      author: { name: "Remy", email: "remy@example.invalid" }, model: "stand-in",
      codexConfig: ['model_provider="stand_in"', 'model_providers.stand_in={name="stand-in",base_url="http://gateway:8080/model",wire_api="responses",requires_openai_auth=false,supports_websockets=false}'],
    }),
  };
  const project = `remy-${root.slice(-6).toLowerCase()}`;
  const docker = async (...args: string[]) => (await exec("docker", args, { env, maxBuffer: 16 * 2 ** 20 })).stdout.trim();
  const dc = (...args: string[]) => docker("compose", "-f", process.env.REMY_COMPOSE ?? compose, "-p", project, ...args);
  await dc("up", "-d", "--quiet-pull");
  return {
    root, repo, brain, github, model, project, docker, dc,
    /** A command in the runner's container, as root. */
    inside: (command: string) => dc("exec", "-T", "runner", "sh", "-c", command),
    /** Starts a run as the Brain does, which is also when the broker learns of it. */
    go: (runId: string, script: string, change: Partial<RunSpec> = {}) => {
      const job: RunSpec = { runId, repo: "owner/app", base: "main", branch: `remy/${runId}`, engine: "codex", prompt: `Do the work. script: ${script}`, access: "write", ...change };
      github.runs.set(runId, { repo: job.repo, branch: job.branch, access: job.access });
      return brain.command("run.start", job);
    },
    async down() {
      await dc("down", "-v", "--timeout", "5");
      model.close();
      github.close();
      await brain.down();
      rmSync(root, { recursive: true, force: true });
    },
  };
}
