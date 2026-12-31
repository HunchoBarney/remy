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

/** A picture or file he sent. What is in it is on the Brain until the runner asks for it (src/files.ts). */
export interface FileRef { id: string; name: string; type: string; size: number }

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
  /** Empty only with `files`. */
  prompt: string;
  /** What he sent with it. */
  files?: FileRef[];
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

/** A run on his own computer. It works in one of the folders he chose there, and the device makes the copy and its branch itself. */
export interface FolderSpec extends Omit<RunSpec, "repo" | "base" | "branch"> {
  /** The conversation it is in, and what this run is called. */
  thread: string;
  title: string;
  /** The device's own id for the folder. Left out with a `workspace`, which has its place already. */
  folder?: string;
  repo?: string;
  /** Left out, it starts from what he has checked out. */
  base?: string;
  pinned?: true;
  pair?: { run: string; head: string }[];
  partial?: { run: string; failed: string };
  reportCheckout?: true;
  review?: string;
  resumePiece?: string;
  branch?: string;
  /** Copy his uncommitted changes in. Refuse when `base` isn't what he has checked out. */
  includeUncommitted?: true;
}

/** A folder he chose on this device. `folder` is an id that stays the same, never a path; `repo` is `owner/name` on GitHub. */
export interface Folder { folder: string; name: string; repo?: string; branch?: string }

/** One part of a question. With `options` he picks one, `several` lets him pick more, and `open` lets him write his own. Without, he writes. */
export interface QuestionPart { text: string; options?: string[]; several?: boolean; open?: boolean }

export type EventKind = "state" | "waiting" | "text" | "step" | "request" | "answered" | "check" | "commit" | "verification" | "push" | "pull" | "usage";

/**
 * One entry of a run's append-only log. `seq` counts from 1 with no gaps. Events are summaries: diffs, file
 * contents and command output stay on the runner until `run.read` asks for them, and nothing here is a credential.
 *
 * A `step` with `started` still goes on, and what it prints can be read. The one that ends it, or the `check`, names it in
 * `of` and has its exit `code`. One with `cut` ended because the runner did.
 *
 * A `request` with `questions` (`QuestionPart[]`) asks those instead of for a yes. One for a yes can have `details`, each with
 * a `label` and a `value`, and `yes`, the word on its button. A `text` with `from: "me"` is what he typed on the device
 * itself. A `waiting` says in `reason` what a queued run waits for on its device, and without one that it waits no more. A
 * `state` that ends a run can have `cut`: the device closed while it worked, and he can go on with it. A `pull` is the run's pull request as GitHub has it: `url`, `title`, `state` and `head`, its newest commit.
 */
export interface RunEvent { runId: string; seq: number; at: number; kind: EventKind; data: Record<string, unknown> }

/** Every command is safe to repeat: the same `key` gets the first answer again and does nothing twice. */
export interface Commands {
  "run.start": { params: RunSpec | FolderSpec; result: { state: RunState } };
  /** `stopped` is true only when every process of the run and its children is confirmed gone. */
  "run.stop": { params: { runId: string }; result: { stopped: boolean; unconfirmed: string[] } };
  "run.say": { params: { runId: string; text: string; files?: FileRef[] }; result: { accepted: boolean } };
  /** `answers` has what he chose or wrote for each part of a question, in the order asked. `allow: false` declines one. */
  "run.answer": { params: { runId: string; requestId: string } & ({ allow: boolean } | { answers: string[][] }); result: { accepted: boolean } };
  /**
   * A `step` is the number of the event it began with: what a command printed, so far if it still runs, or what an edit
   * changed. `printed` is what all of a run's commands printed, newest first, a line of JSON for each with its `step` and
   * its `text` or the `error` that says why it isn't here, with `gone` when it never will be again. `next` is the `offset` to go on from.
   */
  "run.read": { params: { runId: string; what: "diff" | "log" | "step" | "printed" | "review"; name?: string; step?: number; offset?: number }; result: { text: string; truncated: boolean; next?: number } };
  /**
   * A run that only merges the pull request at `url`, which is of the work in `workspace`: it looks it up, asks for a yes to
   * exactly that commit, and merges nothing else. Only a computer that says `merges` in its hello gets one.
   */
  "run.merge": { params: { runId: string; workspace: string; url: string }; result: { state: RunState } };
  /** Pushes a finished run's branch again, for one whose push failed. */
  "run.push": { params: { runId: string }; result: { pushed: boolean; reason?: string } };
  /**
   * Deletes the clone, what was printed and the journal. Refused while events are unread or work is unpushed, unless `discard`. With
   * `place`, every run that shares the clone goes too, once none is at work and nothing in it is only there.
   */
  "run.close": { params: { runId: string; discard?: boolean; place?: boolean }; result: { closed: boolean; reason?: string } };
  /** He removed files, or what he sent them to, so this computer's copies go too. */
  "files.forget": { params: { files: string[] }; result: { forgotten: true } };
}
export type Method = keyof Commands;

export type Command = { [M in Method]: { type: "command"; key: string; method: M; params: Commands[M]["params"] } }[Method];
export type ErrorCode = "invalid" | "unknown" | "refused" | "failed";

export type Down =
  /**
   * Answers hello with the last event the Brain has stored for each run, so the runner sends only what is missing. The
   * answers to `commands` go before any of it: a run's end mustn't arrive before the news that it took his message.
   * `live`: it takes the words of a message that is being written.
   */
  | { type: "welcome"; protocol: number; seen: Record<string, number>; commands?: Command[]; live?: true }
  /** Also answers `begin`, with 0 or more. Nothing else does: a welcome's `seen` has a 0 for a run the Brain doesn't know. */
  | { type: "seen"; runId: string; seq: number }
  /** Say hello again. */
  | { type: "again" }
  /** Answers `file`: a part in base64, and where the next one begins if there is one. `error`: it isn't there for this run, now or later. */
  | { type: "file"; read: string; data?: string | undefined; next?: number | undefined; error?: string | undefined }
  | Command;

export type Up =
  /**
   * `folders`: only from his own computer, also when it has none. `merges`: he may merge pull requests from here. `files`: its
   * agents can be given files. `begun`: the run's thread, while its `begin` is unanswered.
   */
  | { type: "hello"; protocol: number; runner: RunnerInfo; folders?: Folder[]; merges?: true; files?: true; runs: { runId: string; state: RunState; seq: number; seen: number; begun?: string }[] }
  /**
   * A run that began on the device: one he started there (`by: "me"`, with his words as `prompt`), or one its own work
   * started (`parentRunId`). It goes after a welcome's commands and before the run's events, until `seen` or a
   * `run.stop` answers it. Repeating it changes nothing. The Brain takes only `run_` and a UUID as `runId`, and `thr_`
   * and a UUID as `thread`.
   */
  | {
      type: "begin"; runId: string; thread: string; title: string; parentRunId?: string; reason?: string;
      by?: "me"; prompt?: string; folder?: string; access?: RunSpec["access"]; model?: string; effort?: string;
    }
  | { type: "event"; event: RunEvent }
  /** Asks for the part of a file that begins at byte `offset`. Only a run that it was sent to gets it, and only until it ends. */
  | { type: "file"; read: string; runId: string; file: string; offset: number }
  | { type: "reply"; key: string; result: unknown }
  | { type: "reply"; key: string; error: { code: ErrorCode; message: string } };

export class RunnerError extends Error {
  readonly code: ErrorCode;
  constructor(code: ErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

/** Why what was kept can't be shown. `gone`: it won't come back, so there is no use in asking again. */
export const whyNot = (error: unknown): { error: string; gone?: true } => ({ error: error instanceof Error ? error.message : String(error), ...(error instanceof RunnerError && error.code === "unknown" && { gone: true as const }) });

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

/** What came with a message, or an `invalid` error. Its name and type are only ever shown. */
export function checkFiles(input: unknown): FileRef[] | undefined {
  if (input === undefined) return undefined;
  const good = (file: Partial<FileRef> | null) => typeof file?.id === "string" && /^[\w-]{1,64}$/.test(file.id) && typeof file.name === "string" && typeof file.type === "string" && Number.isSafeInteger(file.size);
  if (!Array.isArray(input) || input.length > 100 || !input.every(good)) throw new RunnerError("invalid", "Bad files.");
  return input.map(({ id, name, type, size }: FileRef) => ({ id, name, type, size }));
}

/** The spec with only known fields, or an `invalid` error that names the bad one. */
export function checkSpec(input: unknown): RunSpec {
  const spec = (input ?? {}) as Record<string, unknown>;
  const bad = (what: string): never => { throw new RunnerError("invalid", `Bad ${what}.`); };
  const text = (value: unknown, what: string, max: number): string =>
    typeof value === "string" && value.length > 0 && value.length <= max ? value : bad(what);
  const files = checkFiles(spec.files);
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
    prompt: files?.length && spec.prompt === "" ? "" : text(spec.prompt, "prompt", 200_000),
    ...(files?.length && { files }),
    ...(spec.context !== undefined && { context: text(spec.context, "context", 400_000) }),
    ...(spec.instructions !== undefined && { instructions: text(spec.instructions, "instructions", 100_000) }),
    ...(spec.model !== undefined && { model: text(spec.model, "model", 100) }),
    ...(spec.effort !== undefined && { effort: ["low", "medium", "high"].includes(spec.effort as string) ? (spec.effort as NonNullable<RunSpec["effort"]>) : bad("effort") }),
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
