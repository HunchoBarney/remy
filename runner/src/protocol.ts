/**
 * What a runner and the Brain say to each other over one WebSocket the runner opens. Every kind of runner
 * (this Mac, a paired computer, a cloud sandbox) speaks only this. JSON, one message per frame, plus the bare
 * text frames "ping" and "pong", which a Durable Object can answer without waking.
 */
export const PROTOCOL = 1;

/** The states of the shared Run object. */
export type RunState = "queued" | "running" | "needs_you" | "done" | "failed" | "stopped";
export const ENDED: ReadonlySet<RunState> = new Set(["done", "failed", "stopped"]);

export interface RunnerInfo {
  id: string;
  kind: "mac" | "pc" | "cloud";
  name: string;
  os: string;
  arch: string;
  cpus: number;
  memoryMb: number;
  /** Runs at once; later ones wait in order. */
  parallel: number;
  engines: string[];
}

export interface Check { name: string; command: string }

export interface RunSpec {
  runId: string;
  parentRunId?: string;
  /** `owner/name` on GitHub. */
  repo: string;
  /** The branch the work starts from. */
  base: string;
  /** The task branch the runner commits to and pushes. Never `base`. */
  branch: string;
  engine: string;
  prompt: string;
  /** What the task is about, such as an issue. It isn't something he said. */
  context?: string;
  /** How the agent should work, apart from this task. */
  instructions?: string;
  model?: string;
  effort?: "low" | "medium" | "high";
  /** The first run whose worktree and conversation this one goes on in. Without it, both are new. */
  workspace?: string;
  /** A read run may not change the repository: nothing is committed or pushed. */
  access: "read" | "write";
  /** Prepares a fresh clone, such as an install. */
  setup?: string;
  /** Run at the same time once the agent finishes. */
  checks?: Check[];
  /** Wall clock limit, 240 when absent. */
  minutes?: number;
}

export type EventKind = "state" | "text" | "step" | "request" | "answered" | "check" | "commit" | "push" | "usage";

/**
 * One entry of a run's append-only log. `seq` counts from 1 with no gaps. Events are summaries: diffs, file
 * contents and command output stay on the runner until `run.read` asks for them, and nothing here is a credential.
 */
export interface RunEvent { runId: string; seq: number; at: number; kind: EventKind; data: Record<string, unknown> }

/** Every command is safe to repeat: the same `key` gets the first answer again and does nothing twice. */
export interface Commands {
  "run.start": { params: RunSpec; result: { state: RunState } };
  /** `stopped` is true only when every process of the run and its children is confirmed gone. */
  "run.stop": { params: { runId: string }; result: { stopped: boolean; unconfirmed: string[] } };
  "run.say": { params: { runId: string; text: string }; result: { accepted: boolean } };
  "run.answer": { params: { runId: string; requestId: string; allow: boolean }; result: { accepted: boolean } };
  "run.read": { params: { runId: string; what: "diff" | "log"; name?: string; offset?: number }; result: { text: string; truncated: boolean } };
  /** Pushes a finished run's branch again, for one whose push failed. */
  "run.push": { params: { runId: string }; result: { pushed: boolean; reason?: string } };
  /**
   * Deletes the clone, logs and journal. Refused while events are unread or work is unpushed, unless `discard`. With
   * `place`, every run that shares the clone goes too, once none is at work and nothing in it is only there.
   */
  "run.close": { params: { runId: string; discard?: boolean; place?: boolean }; result: { closed: boolean; reason?: string } };
}
export type Method = keyof Commands;

export type Command = { [M in Method]: { type: "command"; key: string; method: M; params: Commands[M]["params"] } }[Method];
export type ErrorCode = "invalid" | "unknown" | "refused" | "failed";

export type Down =
  /**
   * Answers hello with the last event the Brain has stored for each run, so the runner sends only what is missing. The
   * answers to `commands` go before any of it: a run's end mustn't arrive before the news that it took his message.
   */
  | { type: "welcome"; protocol: number; seen: Record<string, number>; commands?: Command[] }
  | { type: "seen"; runId: string; seq: number }
  /** Say hello again. */
  | { type: "again" }
  | Command;

export type Up =
  | { type: "hello"; protocol: number; runner: RunnerInfo; runs: { runId: string; state: RunState; seq: number; seen: number }[] }
  | { type: "event"; event: RunEvent }
  | { type: "reply"; key: string; result: unknown }
  | { type: "reply"; key: string; error: { code: ErrorCode; message: string } };

export class RunnerError extends Error {
  readonly code: ErrorCode;
  constructor(code: ErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const REPO = /^[A-Za-z0-9][A-Za-z0-9_-]*\/[A-Za-z0-9_-][A-Za-z0-9_.-]*$/;
const CHECK_NAME = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,63}$/;

/** A branch name git accepts and that no command line or path can read as something else. */
export function isBranch(name: unknown): name is string {
  return typeof name === "string" && name.length <= 200 && /^[A-Za-z0-9][A-Za-z0-9/_.-]*$/.test(name)
    && !/\.\.|\/\/|\/$|\.$|\.lock(?:\/|$)|\/\./.test(name) && name !== "HEAD" && !name.startsWith("refs/");
}

export function checkRunId(id: unknown): string {
  if (typeof id !== "string" || !RUN_ID.test(id)) throw new RunnerError("invalid", "Bad run id.");
  return id;
}

/** The spec with only known fields, or an `invalid` error that names the bad one. */
export function checkSpec(input: unknown): RunSpec {
  const spec = (input ?? {}) as Record<string, unknown>;
  const bad = (what: string): never => { throw new RunnerError("invalid", `Bad ${what}.`); };
  const text = (value: unknown, what: string, max: number): string =>
    typeof value === "string" && value.length > 0 && value.length <= max ? value : bad(what);
  const checks = spec.checks ?? [];
  if (!Array.isArray(checks) || checks.length > 32) bad("checks");
  // A check's result and log are found by its name.
  if (new Set((checks as { name?: unknown }[]).map((check) => check?.name)).size < (checks as unknown[]).length) throw new RunnerError("invalid", "Two checks have the same name.");
  const minutes = spec.minutes ?? 240;
  if (typeof minutes !== "number" || !(minutes > 0 && minutes <= 24 * 60)) bad("minutes");
  const repo = text(spec.repo, "repo", 200);
  if (!REPO.test(repo) || repo.endsWith(".git")) bad("repo");
  if (!isBranch(spec.base)) bad("base");
  if (!isBranch(spec.branch) || spec.branch === spec.base) bad("branch");
  if (spec.access !== "read" && spec.access !== "write") bad("access");
  return {
    runId: checkRunId(spec.runId),
    ...(spec.parentRunId !== undefined && { parentRunId: checkRunId(spec.parentRunId) }),
    repo,
    base: spec.base as string,
    branch: spec.branch as string,
    engine: text(spec.engine, "engine", 64),
    prompt: text(spec.prompt, "prompt", 200_000),
    ...(spec.context !== undefined && { context: text(spec.context, "context", 400_000) }),
    ...(spec.instructions !== undefined && { instructions: text(spec.instructions, "instructions", 100_000) }),
    ...(spec.model !== undefined && { model: text(spec.model, "model", 100) }),
    ...(spec.effort !== undefined && { effort: ["low", "medium", "high"].includes(spec.effort as string) ? (spec.effort as RunSpec["effort"]) : bad("effort") }),
    ...(spec.workspace !== undefined && { workspace: checkRunId(spec.workspace) }),
    access: spec.access as RunSpec["access"],
    ...(spec.setup !== undefined && { setup: text(spec.setup, "setup", 4_000) }),
    checks: (checks as Record<string, unknown>[]).map((check) => {
      if (typeof check?.name !== "string" || !CHECK_NAME.test(check.name)) bad("check name");
      return { name: check.name as string, command: text(check.command, "check command", 4_000) };
    }),
    minutes: minutes as number,
  };
}
