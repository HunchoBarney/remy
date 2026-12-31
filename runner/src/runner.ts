import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { Command as Began, Engine } from "./engine.ts";
import { FileStore } from "./files.ts";
import { PcFiles } from "./pc-files.ts";
import { Journal, replace, type Words } from "./journal.ts";
import { CoreWire, type CoreWireOptions } from "./core-wire.ts";
import { Link, type LinkOptions } from "./link.ts";
import { Mask, plain, Printed } from "./output.ts";
import { run, RUN_MARK, sweep, type RunOptions } from "./proc.ts";
import {
  checkFiles, checkRunId, checkSpec, type Command, type Commands, type Down, ENDED, type ErrorCode, type EventKind, PROTOCOL, type RunEvent, RunnerError, type RunnerInfo, type RunSpec, type RunState, whyNot,
} from "./protocol.ts";
import { type Author, type Users, Workspaces } from "./workspace.ts";

export interface RunnerOptions {
  /** The runner's own folder: journals, repositories and clones. */
  root: string;
  info: Omit<RunnerInfo, "engines">;
  engines: Record<string, Engine>;
  link: LinkOptions;
  /** Speaks the Brain's `runner.v1` instead of the messages in protocol.ts. */
  core?: Omit<CoreWireOptions, "spec">;
  remote: (spec: RunSpec) => string;
  author: Author;
  /** The whole environment runs get. The runner's own is never passed on. */
  env: Record<string, string>;
  /** Where the runner is root in a container of its own: each run gets a user of its own. */
  users?: Users;
  /** Settings for the git commands that reach `remote`. A run can't see them. */
  remoteEnv?: Record<string, string>;
  /** The runner's own credentials, to take out of everything a command prints. */
  secrets?: ReadonlySet<string>;
}

const ATTEMPTS = 3;
/** The most kept on disk of what one thread's commands printed. Beyond it the oldest go. */
const THREAD_KEEPS = 8 * 1024 * 1024;
/** What one answer to `printed` holds, which is one part of the Brain's too. */
const PRINTED_PART = 200_000;
const READ_LIMIT = 512 * 1024;
const CLOSED_KEPT = 2_000;
const ANSWERS_KEPT = 1_000;

type Answer = { result: unknown } | { error: { code: ErrorCode; message: string } };

class Stopped extends Error {
  readonly why: "stop" | "time" | "exit";
  constructor(why: Stopped["why"]) { super(why); this.why = why; }
}

interface Live {
  journal: Journal;
  abort: AbortController;
  /** Settles once the run has ended and nothing of it is left running. */
  finished: Promise<void>;
  settle: () => void;
  questions: Map<string, (allow: boolean) => void>;
  /** `done` once the engine takes no more messages. */
  heard?: ((words: Words) => void) | "done";
  /** Messages that came before the engine could take them. */
  waiting: Words[];
  /** What he had said before the runner restarted. */
  said: Words[];
  /** What the commands under way print, by the number of the event each began with. */
  printing: Map<number, { printed: Printed; end: Began["ended"] }>;
  /** What the engine said to hide, besides the runner's own. */
  secrets: Set<string>;
  /** The last runner process left it unfinished, so its processes may have outlived that one. */
  cleanup?: Promise<boolean>;
}

/** Takes runs from the Brain, does each in its own clone and process group, and reports them. */
export class Runner {
  private readonly options: RunnerOptions;
  private readonly runs = new Map<string, Journal>();
  private readonly live = new Map<string, Live>();
  private readonly queue: Live[] = [];
  /** Answers given, refusals too, by command key. */
  private readonly answers: Map<string, Answer>;
  private readonly answering = new Map<string, Promise<Answer>>();
  private readonly workspaces: Workspaces;
  private readonly files: FileStore;
  private readonly link: Link;
  private readonly closedRuns: string[];
  /** Conversations of deleted threads that their engine still has. */
  private readonly unwanted: { engine: string; session: string }[];
  private working = 0;
  private closing = false;
  /** Events wait for the welcome, which says what to send first. */
  private welcomed = false;
  private hellos = 0;

  constructor(options: RunnerOptions) {
    this.options = options;
    mkdirSync(options.root, { recursive: true });
    chmodSync(options.root, options.users ? 0o711 : 0o700);
    this.workspaces = new Workspaces({ root: join(options.root, "work"), remote: options.remote, remoteEnv: options.remoteEnv, author: options.author, env: options.env, users: options.users });
    const files = join(options.root, "files");
    const ask: ConstructorParameters<typeof FileStore>[1] = (message) => this.link.send(message);
    this.files = options.core && options.info.kind === "pc" ? new PcFiles(files, ask, this.runs) : new FileStore(files, ask);
    const kept = (name: string) => (existsSync(join(options.root, name)) ? JSON.parse(readFileSync(join(options.root, name), "utf8")) : []);
    this.closedRuns = kept("closed.json");
    this.answers = new Map(kept("answers.json"));
    this.unwanted = kept("unwanted.json");
    for (const journal of Journal.open(join(options.root, "runs"))) this.runs.set(journal.id, journal);
    const wire = options.core && new CoreWire({ ...options.core, spec: (runId) => this.runs.get(runId)?.saved.spec });
    this.link = new Link({ ...options.link, wire }, {
      hello: () => {
        this.welcomed = false;
        this.hellos++;
        return {
          type: "hello", protocol: PROTOCOL, runner: { ...options.info, engines: Object.keys(options.engines) }, files: true,
          runs: [...this.runs.values()].map((run) => ({ runId: run.id, state: run.saved.state, seq: run.seq, seen: run.saved.seen })),
        };
      },
      receive: (message) => this.receive(message),
      removed: (gone) => {
        for (const live of this.live.values()) live.abort.abort(new Stopped("stop"));
        // Nothing will ask for them to go later. One that is still open is deleted when the Brain next says so.
        if (gone) try { this.files.clear(); } catch { /* It says so at every try to connect. */ }
      },
      active: () => this.live.size > 0 || [...this.runs.values()].some((run) => run.saved.seen < run.seq),
    });
    for (const journal of this.runs.values()) {
      if (journal.ended) continue;
      // Nobody can answer what the last process asked. The engine asks again if it still needs to.
      const answered = new Set(journal.events.filter((event) => event.kind === "answered").map((event) => event.data.requestId));
      for (const { kind, data } of [...journal.events]) if (kind === "request" && !answered.has(data.requestId)) this.emit(journal, "answered", { requestId: data.requestId, allow: false });
      const over = new Set(journal.events.map((event) => event.data.of));
      for (const { seq, data } of [...journal.events]) if (data.started && !over.has(seq)) this.emit(journal, "step", { title: String(data.title), of: seq, ok: false, cut: true });
      this.state(journal, "queued", { reason: "The runner restarted." });
      this.begin(journal, true);
    }
    // A deletion that couldn't be noted before the restart.
    for (const { ended, saved } of this.runs.values()) if (ended && saved.forgotten && saved.session) try { this.noteTalks(saved.spec); } catch { /* The next start tries again. */ }
    void this.forgetTalks().catch(() => {});
  }

  /** Stops taking work and ends what is running here. The runs carry on when the runner starts again. */
  async close(): Promise<void> {
    this.closing = true;
    this.link.close();
    for (const live of this.live.values()) live.abort.abort(new Stopped("exit"));
    await Promise.all([...this.live.values()].map((live) => live.finished));
    await Promise.all(Object.values(this.options.engines).flatMap((engine) => engine.close ? [engine.close()] : []));
  }

  // The Brain's side

  private receive(message: Down): void {
    if (message.type === "file") this.files.got(message);
    else if (message.type === "welcome") {
      this.files.again();
      const hello = this.hellos;
      const ready = () => {
        if (this.hellos !== hello) return;
        this.welcomed = true;
        for (const journal of this.runs.values()) {
          const seen = message.seen[journal.id] ?? 0;
          journal.update({ seen: Math.min(seen, journal.seq) });
          for (const event of journal.events.slice(seen)) this.link.send({ type: "event", event });
        }
        this.next();
      };
      if (message.commands?.length) void Promise.all(message.commands.map((command) => this.answer(command))).then(ready);
      else ready();
    } else if (message.type === "seen") {
      const journal = this.runs.get(message.runId);
      if (journal && message.seq > journal.saved.seen && message.seq <= journal.seq) journal.update({ seen: message.seq });
    } else if (message.type === "again") {
      this.link.hello();
    } else if (message.type === "command") {
      void this.answer(message);
    }
  }

  private async answer(command: Command): Promise<void> {
    const { key } = command;
    if (typeof key !== "string" || !key || key.length > 200) return;
    const removal = command.method === "files.forget" && this.files instanceof PcFiles;
    let answer = this.answers.get(key);
    if (removal && answer && "error" in answer) {
      this.answers.delete(key);
      answer = undefined;
    }
    if (!answer) {
      // A repeat that arrives while the first is still working waits for the same answer.
      let working = this.answering.get(key);
      if (!working) {
        working = this.perform(command).then((result) => ({ result }), (error: Error) => ({
          error: { code: error instanceof RunnerError ? error.code : "failed", message: String(error?.message ?? error) },
        }));
        this.answering.set(key, working);
      }
      answer = await working;
      this.answering.delete(key);
      if (command.method !== "run.read" && !(removal && "error" in answer) && !this.answers.has(key)) this.remember(key, answer);
    }
    this.link.send({ type: "reply", key, ...answer });
  }

  private remember(key: string, answer: Answer): void {
    this.answers.set(key, answer);
    for (const old of this.answers.keys()) {
      if (this.answers.size <= ANSWERS_KEPT) break;
      this.answers.delete(old);
    }
    replace(join(this.options.root, "answers.json"), JSON.stringify([...this.answers]));
  }

  private async perform(command: Command): Promise<unknown> {
    switch (command.method) {
      case "run.start": return this.start(checkSpec(command.params));
      case "run.stop": {
        const runId = checkRunId(command.params.runId);
        // Its start may still be on the way, and must find it stopped.
        if (!this.runs.has(runId)) this.shut(runId);
        return this.stop(runId);
      }
      case "run.say": {
        const journal = this.find(command.params.runId);
        const live = this.live.get(journal.id);
        const { said = [] } = journal.saved;
        // Kept before a kill that lost the answer. The run may have ended since.
        if (said.some(({ key }) => key === command.key)) return { accepted: true };
        const { text } = command.params;
        const files = checkFiles(command.params.files);
        if (!live || live.heard === "done" || typeof text !== "string" || !(text || files?.length)) return { accepted: false };
        const words: Words = { text, ...(files?.length && { files }) };
        journal.update({ said: [...said, { key: command.key, ...words }] });
        if (live.heard) live.heard(words);
        else live.waiting.push(words);
        return { accepted: true };
      }
      case "run.answer": {
        if ("answers" in command.params) throw new RunnerError("refused", "This runner only asks for a yes or a no.");
        const live = this.live.get(this.find(command.params.runId).id);
        const settle = live?.questions.get(command.params.requestId);
        settle?.(command.params.allow === true);
        return { accepted: settle !== undefined };
      }
      case "run.read": return this.read(this.find(command.params.runId), command.params);
      case "run.push": return this.pushAgain(this.find(command.params.runId));
      case "run.close": return command.params.place === true ? this.clear(command.params.runId) : this.discard(command.params.runId, command.params.discard === true);
      case "files.forget": {
        this.files.forget(command.params.files);
        return { forgotten: true };
      }
      default: throw new RunnerError("invalid", "Unknown method.");
    }
  }

  private find(runId: unknown): Journal {
    const journal = this.runs.get(checkRunId(runId));
    if (!journal) throw new RunnerError("unknown", "This runner doesn't have that run.");
    return journal;
  }

  // Commands

  private start(spec: RunSpec): { state: RunState } {
    const existing = this.runs.get(spec.runId);
    if (existing) {
      if (JSON.stringify(existing.saved.spec) !== JSON.stringify(spec)) throw new RunnerError("refused", "That run id is already used for other work.");
      return { state: existing.saved.state };
    }
    if (this.closedRuns.includes(spec.runId)) throw new RunnerError("refused", "That run was closed.");
    if (!this.options.engines[spec.engine]) throw new RunnerError("refused", "This runner doesn't have that engine.");
    const parent = spec.parentRunId === undefined ? undefined : this.runs.get(spec.parentRunId);
    if (parent) {
      if (parent.ended) throw new RunnerError("refused", "The run that asked for this one has ended.");
      if (parent.saved.spec.access === "read" && spec.access !== "read") throw new RunnerError("refused", "A run can't give another more access than it has.");
    }
    for (const other of this.runs.values()) {
      if (!other.ended && other.saved.spec.repo.toLowerCase() === spec.repo.toLowerCase() && other.saved.spec.branch === spec.branch) {
        throw new RunnerError("refused", "Another run is working on that branch.");
      }
    }
    const journal = Journal.create(join(this.options.root, "runs"), spec);
    this.runs.set(journal.id, journal);
    this.state(journal, "queued");
    this.begin(journal);
    return { state: journal.saved.state };
  }

  private async stop(runId: string): Promise<{ stopped: boolean; unconfirmed: string[] }> {
    // Its children first come from the journal, so one that hasn't begun is stopped too.
    const family = [this.find(runId)];
    for (const one of family) family.push(...[...this.runs.values()].filter((run) => run.saved.spec.parentRunId === one.id && !family.includes(run)));
    const unconfirmed = (await Promise.all(family.map(async (journal) => {
      const live = this.live.get(journal.id);
      live?.abort.abort(new Stopped("stop"));
      await live?.finished;
      // A later run may be at work in the same place. It ended what this one left before it began.
      if (!live && this.busy(journal.saved.spec)) return [];
      return (await this.sweep(journal.saved.spec)) ? [] : [journal.id];
    }))).flat();
    return { stopped: unconfirmed.length === 0, unconfirmed };
  }

  private async read(journal: Journal, params: Commands["run.read"]["params"]): Promise<{ text: string; truncated: boolean; next?: number }> {
    const { offset = 0 } = params;
    if (!Number.isSafeInteger(offset) || offset < 0) throw new RunnerError("invalid", "Bad offset.");
    if (params.what === "printed") return this.readPrinted(journal, offset || Infinity);
    const end = offset + READ_LIMIT;
    const cut = (text: string) => ({ text: text.slice(offset, end), truncated: text.length > end });
    if (params.what === "diff") {
      if (!journal.saved.from || !existsSync(this.workspaces.tree(journal.saved.spec))) return cut("");
      return cut(await this.workspaces.diff(journal.saved.spec, journal.saved.from, end + 1, AbortSignal.timeout(60_000)));
    }
    if (params.what === "step") {
      const event = journal.events[params.step! - 1];
      if (event?.data.started) return cut(this.printed(journal, event));
      if (!Array.isArray(event?.data.files) || !journal.saved.from || !existsSync(this.workspaces.tree(journal.saved.spec))) throw new RunnerError("unknown", "This computer didn't keep more about this.");
      const diff = await this.workspaces.diff(journal.saved.spec, journal.saved.from, end + 1, AbortSignal.timeout(60_000), event.data.files as string[]);
      return cut(diff && `What the task has changed in ${event.data.files.length === 1 ? "this file" : "these files"} so far:\n\n${diff}`);
    }
    const names = ["setup", ...(journal.saved.spec.checks ?? []).map((check) => check.name)];
    if (params.what !== "log" || !names.includes(params.name ?? "")) throw new RunnerError("invalid", "Bad log name.");
    const title = params.name === "setup" ? "Setting up" : `Check: ${params.name}`;
    const event = journal.events.findLast(({ data }) => data.started && data.title === title);
    return cut(event ? this.printed(journal, event) : "");
  }

  /** What a command printed so far, or all of it. */
  private printed(journal: Journal, { seq }: RunEvent): string {
    const now = this.live.get(journal.id)?.printing.get(seq);
    if (now) return this.shown(journal, now.printed.text);
    if (journal.printed.has(seq)) return this.shown(journal, journal.readPrinted(seq));
    const cut = journal.events.find(({ data }) => data.of === seq)?.data.cut;
    throw new RunnerError("unknown", cut ? "The computer restarted while this ran, so what it printed is gone." : `What this printed isn't here any more. This computer keeps the newest ${THREAD_KEEPS / 2 ** 20} MB of each task.`);
  }

  /** A terminal code can split a secret, so they come out again once the codes are gone. */
  private shown(journal: Journal, text: string): string {
    const mask = this.mask(this.live.get(journal.id));
    return mask.add(plain(text)) + mask.end();
  }

  /** What every command before event `below` printed, the newest first: a line of JSON for each, as many as fit. */
  private readPrinted(journal: Journal, below: number): { text: string; truncated: boolean; next?: number } {
    let text = "";
    let next: number | undefined;
    for (const event of journal.events.toReversed()) if (event.seq < below && event.data.started) {
      const step = `e${event.seq}`;
      let line: string;
      try { line = JSON.stringify({ step, text: this.printed(journal, event) }); } catch (error) { line = JSON.stringify({ step, ...whyNot(error) }); }
      if (text && text.length + line.length >= PRINTED_PART) return { text, truncated: true, next };
      text += `${line}\n`;
      next = event.seq;
    }
    return { text, truncated: false };
  }

  private async pushAgain(journal: Journal): Promise<{ pushed: boolean; reason?: string }> {
    const { spec, commit, pushed } = journal.saved;
    if (!journal.ended) throw new RunnerError("refused", "The run is still working.");
    if (!commit) return { pushed: false, reason: "The run has no commit." };
    if (pushed === commit) return { pushed: true };
    try {
      await this.workspaces.push(spec, journal.saved.from!, commit, AbortSignal.timeout(120_000));
      journal.update({ pushed: commit });
      this.emit(journal, "push", { branch: spec.branch, commit, ok: true });
      return { pushed: true };
    } catch (error) {
      return { pushed: false, reason: (error as Error).message };
    }
  }

  private async discard(runId: string, anyway: boolean): Promise<{ closed: boolean; reason?: string }> {
    if (this.closedRuns.includes(checkRunId(runId))) return { closed: true };
    const journal = this.find(runId);
    if (this.live.has(journal.id)) return { closed: false, reason: "The run is still working." };
    if (!anyway && journal.saved.seen < journal.seq) return { closed: false, reason: "Some of its events haven't been stored yet." };
    const { spec } = journal.saved;
    if (!anyway && await this.unsaved(spec)) return { closed: false, reason: "Its work isn't pushed yet." };
    if (this.sharing(spec).length === 1) {
      await this.sweep(spec);
      this.workspaces.remove(spec);
      this.files.clear(basename(this.workspaces.tree(spec)));
    } else if (this.files instanceof PcFiles) this.files.pruneRun(journal);
    this.shut(journal.id);
    this.runs.delete(journal.id);
    journal.delete();
    return { closed: true };
  }

  /** Forgets a place and every run in it. What was printed there goes even when the work has to stay. */
  private async clear(runId: string): Promise<{ closed: boolean; reason?: string }> {
    const { spec } = this.find(runId).saved;
    for (const run of this.sharing(spec)) run.forget();
    this.dropTalks(spec);
    if (this.busy(spec)) return { closed: false, reason: "Work is still going there." };
    if (await this.unsaved(spec)) return { closed: false, reason: "Some of its work isn't pushed, so this computer kept its copy." };
    for (const run of this.sharing(spec)) await this.discard(run.id, true);
    return { closed: true };
  }

  /** Has the engine delete the conversations of a deleted thread. While a run is still in one, its end does this. */
  private dropTalks(spec: RunSpec): void {
    this.noteTalks(spec);
    // Nothing waits for the engine, which can take long.
    void this.forgetTalks().catch(() => {});
  }

  private noteTalks(spec: RunSpec): void {
    if (this.busy(spec)) return;
    const runs = this.sharing(spec).filter((run) => run.saved.forgotten && run.saved.session);
    for (const { saved: { session, spec: { engine } } } of runs) {
      if (!this.unwanted.some((talk) => talk.session === session)) this.unwanted.push({ engine, session: session! });
    }
    this.saveUnwanted();
    for (const run of runs) run.update({ session: undefined });
  }

  /** One that an engine can't delete now is tried again with the next, and when the runner starts. */
  private async forgetTalks(): Promise<void> {
    for (const talk of [...this.unwanted]) {
      const engine = this.options.engines[talk.engine];
      if (this.closing || !engine) continue;
      try { await engine.forget?.(talk.session); } catch { continue; }
      const at = this.unwanted.indexOf(talk);
      if (at >= 0) this.unwanted.splice(at, 1);
      this.saveUnwanted();
    }
  }
  private saveUnwanted(): void { replace(join(this.options.root, "unwanted.json"), JSON.stringify(this.unwanted)); }

  /** Whether something in a run's place is nowhere else: an edit, or a commit nobody pushed. */
  private async unsaved(spec: RunSpec): Promise<boolean> {
    const runs = this.sharing(spec);
    const delivered = runs.findLast((run) => run.saved.pushed)?.saved.pushed ?? runs.find((run) => run.saved.from)?.saved.from;
    return delivered !== undefined && runs.some((run) => run.saved.spec.access === "write") && this.workspaces.unsaved(spec, delivered, AbortSignal.timeout(60_000));
  }

  /** The runs that work, or worked, in that run's place, oldest first. */
  private sharing(spec: RunSpec): Journal[] {
    return [...this.runs.values()].filter((run) => this.together(run, spec)).sort((a, b) => a.events[0]!.at - b.events[0]!.at);
  }

  /** Refuses the run from now on. */
  private shut(runId: string): void {
    if (this.closedRuns.includes(runId)) return;
    this.closedRuns.push(runId);
    this.closedRuns.splice(0, this.closedRuns.length - CLOSED_KEPT);
    replace(join(this.options.root, "closed.json"), JSON.stringify(this.closedRuns));
  }

  /** Whether a run works, or worked, in that run's place. */
  private together(run: Journal, spec: RunSpec): boolean { return this.workspaces.tree(run.saved.spec) === this.workspaces.tree(spec); }
  private busy(spec: RunSpec): boolean { return [...this.live.values()].some((live) => this.together(live.journal, spec)); }

  private sweep(spec: RunSpec): Promise<boolean> { return sweep(this.workspaces.tree(spec), this.workspaces.user(spec)); }

  // One run

  private begin(journal: Journal, recovered = false): void {
    const { promise: finished, resolve: settle } = Promise.withResolvers<void>();
    const { said = [], summary } = journal.saved;
    const live: Live = {
      journal, abort: new AbortController(), finished, settle, questions: new Map(), waiting: [], printing: new Map(), secrets: new Set(),
      ...(recovered && journal.saved.attempts > 0 && { cleanup: this.sweep(journal.saved.spec).catch(() => false) }),
      said, ...(summary !== undefined && { heard: "done" }),
    };
    this.live.set(journal.id, live);
    this.queue.push(live);
    live.abort.signal.addEventListener("abort", () => {
      const at = this.queue.indexOf(live);
      if (at < 0) return;
      this.queue.splice(at, 1);
      void this.finish(live, live.abort.signal.reason);
    }, { once: true });
    this.next();
  }

  private next(): void {
    while (this.welcomed && !this.closing && this.working < this.options.info.parallel && this.queue.length) {
      const live = this.queue.shift()!;
      this.working++;
      void this.work(live).then((summary) => ({ summary }), (error: unknown) => error).then(async (outcome) => {
        const { spec, from } = live.journal.saved;
        if (from) await this.workspaces.keep(spec).catch(() => {});
        await this.finish(live, outcome);
        this.working--;
        this.next();
      });
    }
  }

  /** Nothing a run started outlives it, however it ended. */
  private async finish(live: Live, outcome: unknown): Promise<void> {
    await live.cleanup;
    const clean = await this.sweep(live.journal.saved.spec);
    if (!clean) this.emit(live.journal, "step", { title: "Something it started may still be running" });
    // `stopped` promises that nothing is left.
    this.end(live, !clean && outcome instanceof Stopped && outcome.why === "stop" ? new Error("It was stopped, but something it started may still be running.") : outcome);
  }

  private end(live: Live, outcome: unknown): void {
    this.live.delete(live.journal.id);
    if (outcome instanceof Stopped) {
      // The runner is closing: the run stays unfinished in its journal and carries on next time.
      if (outcome.why === "stop") this.state(live.journal, "stopped");
      else if (outcome.why === "time") this.state(live.journal, "failed", { reason: "It reached its time limit." });
    } else if (outcome instanceof Error) {
      this.state(live.journal, "failed", { reason: outcome.message.slice(0, 1_000) });
    } else {
      this.state(live.journal, "done", outcome as { summary: string });
    }
    if (live.journal.ended && live.journal.saved.forgotten) try { this.dropTalks(live.journal.saved.spec); } catch { /* The next start tries again. */ }
    live.settle();
  }

  /** Resolves with the engine's summary, or rejects with why the run didn't finish. */
  private async work(live: Live): Promise<string> {
    const { journal, abort } = live;
    const { spec } = journal.saved;
    const { signal } = abort;
    const limit = setTimeout(() => abort.abort(new Stopped("time")), (spec.minutes ?? 240) * 60_000);
    const cwd = this.workspaces.tree(spec);
    const as = this.workspaces.user(spec);
    const env = { ...this.options.env, ...this.workspaces.env(spec), [RUN_MARK]: cwd };
    try {
      if (journal.saved.attempts >= ATTEMPTS) throw new Error("The runner restarted too many times during this run.");
      const cleanup = live.cleanup ?? (existsSync(cwd) && this.sweep(spec));
      if (cleanup && !(await cleanup)) throw new Error("Something an earlier run started wouldn't stop.");
      signal.throwIfAborted();
      journal.update({ attempts: journal.saved.attempts + 1 });
      this.state(journal, "running");
      const from = await this.workspaces.prepare(spec, signal);
      if (!journal.saved.from) {
        if (spec.setup) {
          const step = this.began(live, "Setting up", spec.setup);
          const setup = await run(spec.setup, { cwd, env, signal, as, heard: step.printed });
          step.ended(setup);
          if (setup.code !== 0) throw new Error(`Setup failed (exit ${setup.code}).`);
        }
        journal.update({ from });
      }
      const { session, gave } = this.conversation(journal);
      const bring = ({ text, files }: Words, late: boolean) => this.files.bring({ runId: spec.runId, work: basename(cwd), text, files, as, late, signal });
      // He is heard in the order he spoke, also when one message waits for its files.
      let last: Promise<string> = Promise.resolve("");
      const inOrder = (words: Words, late = true) => {
        last = last.then(() => bring(words, late));
        last.catch(() => {});
        return last;
      };
      const previousSummary = journal.saved.summary;
      const summary = previousSummary ?? (await this.options.engines[spec.engine]!.run({
        spec: { ...spec, prompt: await inOrder({ text: spec.prompt, files: spec.files }, false) }, cwd, env, as, signal,
        session,
        ...(spec.context !== gave && { context: spec.context }),
        again: journal.saved.session !== undefined,
        said: await Promise.all(live.said.map((words) => inOrder(words))),
        pictures: (text) => this.files.pictures(text, basename(cwd)),
        saveSession: (session) => journal.update({ session }),
        gaveContext: () => { if (spec.context !== undefined) journal.update({ gave: spec.context }); },
        emit: (kind, data) => this.emit(journal, kind, data),
        began: (command) => this.began(live, "Running a command", command, "Ran a command"),
        hide: (secret) => live.secrets.add(secret),
        ask: (question) => this.ask(live, question),
        onSay: (heard) => {
          const hear = heard && ((words: Words) => heard(inOrder(words)));
          live.heard = hear ?? "done";
          if (hear) for (const words of live.waiting.splice(0)) hear(words);
        },
      })).summary;
      live.heard = "done";
      signal.throwIfAborted();
      // From here on a restart carries on with what is left, and doesn't repeat what the Brain was told.
      journal.update({ summary });
      const interrupted = previousSummary !== undefined && spec.checks?.some(({ name }) =>
        journal.events.some(({ kind, data }) =>
          (kind === "check" && data.name === name) ||
          (kind === "step" && data.started === true && data.title === `Check: ${name}`)));
      const checked = !interrupted && spec.checks?.length ? await this.verify(live, { cwd, env, signal, as }) : undefined;
      const { commit } = journal.saved;
      if (interrupted && commit && journal.saved.pushed !== commit &&
          journal.events.some(({ kind, data }) => kind === "push" && data.ok === true && data.commit === commit))
        journal.update({ pushed: commit });
      const alreadyPushed = interrupted && journal.saved.pushed !== undefined;
      const delivered = spec.access === "write" && !alreadyPushed
        ? await this.deliver(live, journal.saved.from!, summary, checked !== undefined)
        : undefined;
      signal.throwIfAborted();
      if (interrupted) throw new Error(spec.access === "write"
        ? "Checks were interrupted and not repeated. Delivered files are unverified."
        : "Checks were interrupted and not repeated.");
      if (checked) {
        const failing = checked.results.filter(({ code }) => code !== 0).map(({ name }) => name);
        const failed = failing.length ? `Failing: ${failing.join(", ")}.` : "";
        if (spec.access === "write") {
          const changed = checked.results.some(({ changed }) => changed) ||
            (delivered !== undefined && checked.input !== undefined && delivered !== checked.input.bytes);
          const touched = checked.results.some(({ touched }) => touched);
          const missing = delivered === undefined || checked.input === undefined || checked.results.some(({ observed }) => !observed);
          const title = changed ? "Check inputs differed; delivered files are unverified."
            : touched ? "Check inputs may have changed; delivered files are unverified."
            : missing ? "Check inputs could not be established; delivered files are unverified."
            : "Checks ran on working files; delivered files are unverified.";
          if (!journal.events.some(({ kind, data }) => kind === "step" && data.title === title))
            this.emit(journal, "step", { title, ok: false });
        }
        if (failed) throw new Error(failed);
      }
      return summary;
    } catch (error) {
      // A command cut short by a stop reports its own error; the stop is the reason.
      throw signal.aborted ? signal.reason : error;
    } finally {
      clearTimeout(limit);
      for (const { end } of [...live.printing.values()]) end();
    }
  }

  private async verify(live: Live, options: RunOptions & { signal: AbortSignal }) {
    const { journal } = live;
    const { spec } = journal.saved;
    const input = await this.workspaces.checkInput(spec, options.signal);
    let snapshot = Promise.resolve(input);
    const results = await Promise.all(spec.checks!.map(async ({ name, command }) => {
      const step = this.began(live, `Check: ${name}`, command);
      const ran = await run(command, { ...options, heard: step.printed });
      const after = await (snapshot = snapshot.then(() => this.workspaces.checkInput(spec, options.signal)));
      this.keepPrinted(live, step.seq);
      this.emit(journal, "check", { name, of: step.seq, ok: ran.code === 0, code: ran.code, ms: ran.ms });
      return { name, code: ran.code, observed: after !== undefined,
        changed: input !== undefined && after !== undefined && after.bytes !== input.bytes,
        touched: input !== undefined && after !== undefined && after.stamps !== input.stamps };
    }));
    return { input, results };
  }

  /** Says that a command began, and keeps what it prints here until it ends. */
  private began(live: Live, title: string, command: string, after = title): Began & { seq: number } {
    const { journal } = live;
    const mask = this.mask(live);
    const { seq } = this.emit(journal, "step", { title, command: (mask.add(command) + mask.end()).slice(0, 4_000), started: true });
    const ended: Began["ended"] = (how) => {
      const { code, ms, all } = how ?? {};
      const now = live.printing.get(seq);
      if (!now) return;
      if (all && all.length > now.printed.length) {
        now.printed = new Printed(this.secrets(live));
        now.printed.add(all);
      }
      this.keepPrinted(live, seq);
      this.emit(journal, "step", { title: after, of: seq, ...(!how && { ok: false }), ...(typeof code === "number" && { code }), ...(typeof ms === "number" && { ms }) });
    };
    live.printing.set(seq, { printed: new Printed(this.secrets(live)), end: ended });
    return { seq, printed: (text) => live.printing.get(seq)?.printed.add(text), ended };
  }

  /** What an ended command printed goes to disk, and the oldest of its thread's makes room. */
  private keepPrinted(live: Live, seq: number): void {
    const { journal } = live;
    const now = live.printing.get(seq);
    live.printing.delete(seq);
    if (!now) return;
    // A full disk loses what it printed, never the run.
    try { journal.print(seq, this.shown(journal, now.printed.end().text)); } catch { return; }
    const runs = this.sharing(journal.saved.spec);
    let over = runs.reduce((total, run) => [...run.printed.values()].reduce((sum, bytes) => sum + bytes, total), -THREAD_KEEPS);
    for (const run of runs) for (const [old, bytes] of [...run.printed].sort(([a], [b]) => a - b)) {
      if (over <= 0) return;
      run.dropPrinted(old);
      over -= bytes;
    }
  }

  private secrets(live?: Live): string[] { return [...(this.options.secrets ?? []), ...(live?.secrets ?? [])]; }
  private mask(live?: Live): Mask { return new Mask(this.secrets(live)); }

  /** The conversation a run goes on in, its own or the last one in its workspace, and the context that was given there last. A run that ended early may not have given its own. */
  private conversation(run: Journal): { session?: string; gave?: string } {
    const { spec } = run.saved;
    const all = [...this.sharing(spec).filter((one) => one !== run && one.saved.spec.engine === spec.engine), run].map(({ saved }) => saved);
    const session = all.findLast((saved) => saved.session)?.session;
    return { session, gave: all.findLast((saved) => saved.session === session && saved.gave !== undefined)?.gave };
  }

  private async deliver(live: Live, from: string, summary: string, checked: boolean): Promise<string | undefined> {
    const { journal, abort: { signal } } = live;
    const { spec } = journal.saved;
    const commit = await this.workspaces.commit(spec, from, summary, signal);
    const bytes = checked ? await this.workspaces.deliveredBytes(spec, signal, commit ?? from) : undefined;
    if (!commit) return bytes;
    const told = (kind: EventKind) => journal.events.some((event) => event.kind === kind && event.data.commit === commit && event.data.ok !== false);
    if (!told("commit")) this.emit(journal, "commit", { branch: spec.branch, commit, ...(await this.workspaces.stat(spec, from, signal)) });
    journal.update({ commit });
    if (told("push")) {
      journal.update({ pushed: commit });
      return bytes;
    }
    try {
      await this.workspaces.push(spec, from, commit, signal);
    } catch (error) {
      signal.throwIfAborted();
      this.emit(journal, "push", { branch: spec.branch, commit, ok: false });
      throw new Error(`The work is committed on the runner, but it couldn't be pushed. ${(error as Error).message}`);
    }
    this.emit(journal, "push", { branch: spec.branch, commit, ok: true });
    journal.update({ pushed: commit });
    return bytes;
  }

  private ask(live: Live, question: { title: string; detail?: string }): Promise<boolean> {
    const { journal, abort: { signal } } = live;
    const requestId = `${journal.id}.${journal.seq + 1}`;
    return new Promise((resolve, reject) => {
      const drop = () => { live.questions.delete(requestId); reject(signal.reason); };
      if (signal.aborted) return drop();
      signal.addEventListener("abort", drop, { once: true });
      live.questions.set(requestId, (allow) => {
        signal.removeEventListener("abort", drop);
        live.questions.delete(requestId);
        this.emit(journal, "answered", { requestId, allow });
        if (!live.questions.size) this.state(journal, "running");
        resolve(allow);
      });
      this.emit(journal, "request", { requestId, ...question });
      if (journal.saved.state !== "needs_you") this.state(journal, "needs_you");
    });
  }

  private state(journal: Journal, state: RunState, data: Record<string, unknown> = {}): void {
    if (ENDED.has(journal.saved.state)) return;
    this.emit(journal, "state", { state, ...data });
    journal.update({ state });
  }

  private emit(journal: Journal, kind: EventKind, data: Record<string, unknown>): RunEvent {
    const event = journal.append(kind, data);
    if (this.welcomed) this.link.send({ type: "event", event });
    return event;
  }
}
