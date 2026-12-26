import { isActive } from "../core/work.ts";
import type { Runner as CoreRunner, RunnerInbound, Run as CoreRun } from "../core-contract.ts";
import { GATED, type RunnerGrant, type RunnerRefusal } from "../runner-gate.ts";
import type { GitHubApp } from "../github.ts";
import { RATES, RUNNER_PLACES, RUNNERS_CONNECTED } from "./constants.ts";
import type { runnerGate } from "./helpers.ts";
import type { RunnerPlace } from "./types.ts";
import type { AnswerHost } from "./answer-precheck.ts";

interface RunnerHost extends Pick<AnswerHost, "core" | "homeCtx" | "wiped"> {
  readonly coreOn: boolean;
  readonly runnerGate: ReturnType<typeof runnerGate>;
  announce(text: string): Promise<void>;
  allow(kind: keyof typeof RATES): Promise<boolean>;
  gitHub(home: string | undefined): GitHubApp | undefined;
}

/** The runners connected through the gate, each with its last hello, kept so a restart still knows them. */
export function gated(host: RunnerHost): Record<string, string> { return (host.runnerGate && host.homeCtx.storage.kv.get<Record<string, string>>(RUNNERS_CONNECTED)) ?? {}; }

export function runnerLeft(host: RunnerHost, runner: string): void {
  const { [runner]: known, ...rest } = gated(host);
  if (known) host.homeCtx.storage.kv.put(RUNNERS_CONNECTED, rest);
  if (!host.wiped && host.coreOn) host.core().runners.gone(runner);
}

export async function runnerAdded(host: RunnerHost, runner: string, name: string, kind: CoreRunner["kind"]): Promise<void> {
  if (host.wiped || !host.runnerGate) throw new Error("runners are off");
  if (host.core().runners.added(runner, name, kind)) await host.announce(`${name} was added to your home. It can now do coding work for you.`);
}

export async function runnerSays(host: RunnerHost, runner: string, kind: CoreRunner["kind"], message: RunnerInbound): Promise<boolean> {
  if (host.wiped || !host.runnerGate || !(await host.allow("runner"))) return false;
  if (message.type === "runner.hello") host.homeCtx.storage.kv.put(RUNNERS_CONNECTED, { ...gated(host), [runner]: crypto.randomUUID() });
  else if (!gated(host)[runner]) return false;
  host.core().runners.handle(runner, kind, message);
  return true;
}

/** Where each gated runner's work is going on: the first place its own run names, which it can't change after that. */
function runnerPlaces(host: RunnerHost): Record<string, RunnerPlace> { return host.homeCtx.storage.kv.get<Record<string, RunnerPlace>>(RUNNER_PLACES) ?? {}; }

function runnerWorks(host: RunnerHost, runner: string, id: string): CoreRun | undefined {
  const run = host.wiped ? undefined : host.core().store.get("run", id);
  return run?.runner === runner && run.sent && isActive(run) && !run.stopping ? run : undefined;
}

export function runnerPlaced(host: RunnerHost, { id, runner }: CoreRun, { repo, branch, base }: { repo?: string; branch?: string; base?: string }): void {
  if (!runner?.startsWith(GATED) || !repo || !branch || !base) return;
  const places = runnerPlaces(host);
  if (places[id] || !runnerWorks(host, runner, id)) return;
  const going = Object.entries(places).filter(([other]) => { const run = host.core().store.get("run", other); return run && isActive(run); });
  host.homeCtx.storage.kv.put(RUNNER_PLACES, { ...Object.fromEntries(going), [id]: { repo, branch, base } });
}

/** What the home has on record for one run's Git, or why it gets none. The branch is the runner's word, and never one that work starts from. */
function runnerMay(host: RunnerHost, runner: string, id: string): { repo: string; branch: string; access: "read" | "write" } | RunnerRefusal {
  const { store } = host.core();
  const run = runnerWorks(host, runner, id);
  if (!run) return { status: 404, detail: "Remy isn't running that." };
  const place = runnerPlaces(host)[id];
  // Its first report says where, and may still be on the way.
  if (!place) return { status: 503, detail: "Remy doesn't know the branch yet." };
  const thread = store.need("thread", run.thread);
  const repo = thread.project && store.get("project", thread.project)?.repos.find((one) => one.repo.toLowerCase() === place.repo.toLowerCase());
  if (!repo) return { status: 403, detail: "That repository isn't in this project." };
  if ([place.base, thread.base, repo.default_branch].includes(place.branch)) return { status: 403, detail: "Work goes on a branch of its own." };
  return { repo: repo.repo, branch: place.branch, access: run.access ?? "read" };
}

/** What the gateway beside a runner may do with Git for one run, asked before every push. */
export async function runnerGit(host: RunnerHost, runner: string, id: string, refused: boolean): Promise<RunnerGrant> {
  const may = runnerMay(host, runner, id);
  if ("status" in may) return may;
  const github = host.gitHub(await host.homeCtx.storage.get<string>("homeName"));
  if (!github) return { status: 403, detail: "Connect GitHub in Remy first." };
  const live = () => !host.wiped && host.core().store.get("runner", runner) !== undefined;
  const reply = await github.answer({ type: "github.token", id, repository: may.repo, ...(refused ? { refused: true } : {}) }, { node: runner, live, git: may.access });
  // He may have stopped it or changed the project while GitHub answered.
  const still = runnerMay(host, runner, id);
  if ("status" in still) return still;
  if (still.repo !== may.repo) return { status: 503, detail: "The project just changed." };
  if (typeof reply.token !== "string") return { status: reply.error === "unavailable" || reply.error === "rate_limited" ? 503 : 403, detail: String(reply.detail) };
  return { ...still, token: reply.token, expiresAt: Date.parse(String(reply.expires_at)) };
}
