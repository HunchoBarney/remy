import { execFile } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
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
 * The real sandbox (sandbox/compose.yaml) with the real Codex, set up as on his computer, and stand-ins outside it for
 * the Brain, GitHub and OpenAI's API.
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
  brain.grant = github.grant;
  const env = {
    PATH: process.env.PATH!, DOCKER_CONFIG: join(root, "docker"), REMY_IMAGE: process.env.REMY_IMAGE!,
    REMY_MEMORY: options.memory ?? "8g", REMY_CPUS: String(options.cpus ?? 4),
    REMY_GATEWAY: JSON.stringify({
      git: `http://${HOST}:${github.port}`, model: `http://${HOST}:${model.port}/v1`,
      allow: [{ host: "github.com", port: 443 }, { host: "registry.npmjs.org", port: 443 }, { host: "169.254.169.254", port: 80 }],
    }),
    REMY_RUNNER: JSON.stringify({
      core: false, parallel: options.parallel ?? 4,
      author: { name: "Remy", email: "remy@example.invalid" }, model: "stand-in",
      codexConfig: ['model_provider="stand_in"', 'model_providers.stand_in={name="stand-in",base_url="http://gateway:8080/model",wire_api="responses",requires_openai_auth=false,supports_websockets=false}'],
    }),
  };
  const project = `remy-${root.slice(-6).toLowerCase()}`;
  const docker = async (...args: string[]) => (await exec("docker", args, { env, maxBuffer: 16 * 2 ** 20 })).stdout.trim();
  const dc = (...args: string[]) => docker("compose", "-f", process.env.REMY_COMPOSE ?? compose, "-p", project, ...args);
  const setup = (...command: string[]) => dc("run", "--rm", "-T", "setup", ...command);
  await setup();
  const apart = await dc("run", "--rm", "-T", "runner", "node", "src/check.ts", "apart");
  await setup("node", "src/setup.ts", "join", `http://${HOST}:${brain.port}`, "His PC", brain.code, "cloud");
  await setup("sh", "-c", "umask 077; echo sk-standin > /secrets/gateway/model && chown 10003:10003 /secrets/gateway/model");
  await dc("up", "-d", "--quiet-pull");
  return {
    apart, setup,
    /** What setting up shows him at the end. */
    check: () => dc("exec", "-T", "runner", "node", "src/check.ts"),
   
    root, repo, brain, github, model, project, docker, dc,
    /** A command in the runner's container, as root. */
    inside: (command: string) => dc("exec", "-T", "runner", "sh", "-c", command),
    /** Starts a run as the Brain does, which is also when its Git is allowed. */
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
