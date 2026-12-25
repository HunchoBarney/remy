import { randomInt } from "node:crypto";
import { CoreWire } from "../../../../../runner/src/core-wire.ts";
import { PROTOCOL, RunnerError, type Command, type Down, type Folder, type FolderSpec, type QuestionPart } from "../../../../../runner/src/protocol.ts";
import type { MergeOffer } from "../harness/merge.ts";
import type { Used } from "../t3results.ts";
import { ProtocolError, type ApprovalKind, type TurnMode, type TurnOutcome } from "../protocol.ts";
import type { Begun, Changes, Host, Standing } from "./host.ts";
import { Journal, type Asking, type Came, type Merging, type Pull, type Said, type Saved } from "./journal.ts";
import type { Step } from "./steps.ts";
import { Writing } from "./writing.ts";
import { CLOSED, CUT, HELPED, MERGE_CUT, MERGE_UNSURE, MOVED_ON, NO_MERGES, NOT_ALLOWED, UNREAD, UNSURE, WANTS, failedOf, waitsFor } from "./words.ts";

interface Found {
  readonly changes: Changes | undefined;
  readonly used: Used | undefined;
  /** The changes couldn't be read. */
  readonly unread: boolean;
}

interface Run {
  readonly journal: Journal;
  readonly work: string;
  threadId?: string;
  /** What goes on now, one step after another. */
  going?: Promise<void> | undefined;
  again?: boolean;
  halting?: Promise<boolean> | undefined;
  /** It takes no more words. */
  ending?: boolean;
  /** What it changed and used is being looked up. */
  counting?: Promise<Found> | undefined;
  /** Goes on without that, for his Stop or his words. */
  letGo?: (() => void) | undefined;
  /** Stops what is being published, for his Stop or once that isn't allowed any more. */
  hold?: (() => void) | undefined;
  /** What to ask him about publishing is being looked up. */
  proposing?: boolean;
  /** What he is asked to publish may not be what is there by now. */
  recheck?: boolean;
  /** Its turn ended, or its helper did, and nobody has looked how yet. */
  fresh: boolean;
  /** Why its folder couldn't be made. */
  why?: string;
  /** What the agent is being told ahead of his words. */
  telling?: string;
  readonly writing: Writing;
  /** Its open requests, by their event's number. */
  readonly asked: Map<number, Asked>;
}

interface Asked {
  readonly params: Record<string, unknown>;
  readonly parts: readonly string[];
  answered?: boolean;
}

interface Shown {
  readonly id: string;
  readonly question: string;
  readonly options: ReadonlyArray<{ readonly label: string; readonly description: string }>;
  readonly multiple: boolean;
  readonly freeText: boolean;
}

const ENGINE = "codex";
const ANSWER_MS = 20_000;
const ANSWER_MAX_MS = 320_000;
/** How soon one hello may follow another. */
const HELLO_GAP_MS = 1_000;
/** What one answer about all commands holds, which is one part of the Brain's too, how many are read at once, and for how long. */
const PRINTED_CHARS = 200_000;
const PRINTED_AT_ONCE = 8;
const PRINTED_MS = 8_000;
const COMMAND_CHARS = 4_000;
const REPORTS = 200;
const REPORTS_CHARS = 256 * 1024;
/** How often a run goes on by itself after it was cut off. */
const ATTEMPTS = 5;
/** How often what waits may fail to begin. */
const STUCK = 3;
/** How often it is tried to publish something while GitHub's answers get lost, and how long that waits in between. */
const PUBLISH_TRIES = 8;
const RETRY_MS = 1_000;
const RETRY_MAX_MS = 60_000;
/** How long a new helper takes at most to answer the Stop that it hears before anything else. */
const STOP_FIRST_MS = 10_000;
/** More than this the Brain would cut, and he would say yes to something he can't see. */
const SHOWN_CHARS = 8_000;
/** T3 takes 120,000 characters in one message. */
const MESSAGE_CHARS = 115_000;
/** How much of a diff goes at once. */
const DIFF_CHARS = 200_000;
/** Offsets into one that is read in parts have the number of that reading above this. */
const READING = 2 ** 32;
/** How long the rest of one is kept for who reads it. */
const DIFF_KEPT_MS = 60_000;
const GO_ON = "Go on.";
/** Each would take seven bytes on its way, and a part has to fit one line. */
const CONTROL = /[\0-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

const nameOf = (id: string) => `core:${id}`;
/** The name of the task that `work` has. */
export const taskName = nameOf;

/**
 * The runs that the Brain's core gives this computer (`runner.v1`, docs/core-protocol.md). A run is on disk before the Brain
 * hears that it is taken, and so is each report before it is sent. Nothing of a run goes on after a start until the Brain has
 * said which ones he stopped meanwhile.
 */
export class CoreRuns {
  private readonly root: string;
  private readonly host: Host;
  private readonly emit: (text: string) => void;
  private readonly runs = new Map<string, Run>();
  private readonly wire: CoreWire;
  private info: { readonly name: string; readonly folders: Folder[] } | undefined;
  /** The app lets runs ask to publish what they did. */
  private publishes = false;
  /** The app lets him merge from the Brain. */
  private merges = false;
  /** Its link to the Brain is there. */
  private linked = false;
  /** The Brain has answered hello, so reports may go. */
  private welcomed = false;
  /** The Brain puts live words where they belong. An older one would add all of a message each time it is sent again. */
  private places = false;
  /** The Brain has said once which runs he stopped. */
  private ready = false;
  private closing = false;
  /** Names this opening of Remy, which can have several helpers one after another. */
  private app: string | undefined;
  private readonly sent = new Map<string, number>();
  private timer: NodeJS.Timeout | undefined;
  private patience = ANSWER_MS;
  private greeted = 0;
  /** Runs that took words since the Brain last said which of its orders nobody has answered. */
  private readonly unsure = new Set<string>();
  private parts = "";
  /** Long diffs that are being read, each as it was when its reading began. */
  private readonly shown = new Map<number, { readonly work: string; readonly text: string; readonly timer: NodeJS.Timeout }>();
  private reading = 0;

  constructor(input: { root: string; host: Host; send: (text: string) => void }) {
    this.root = input.root;
    this.host = input.host;
    this.emit = input.send;
    this.wire = new CoreWire({ engine: ENGINE, spec: (runId) => this.runs.get(runId)?.journal.saved.spec });
    for (const journal of Journal.all(this.root)) {
      const run = this.add(journal);
      run.fresh = true;
      run.recheck = true;
      // The engine asks again if it still needs to know. What he is asked to publish is on disk whole, so that stays.
      if (!journal.ended) this.close(run);
    }
  }

  // ---- the link

  /** The Brain can be reached, or his folders changed. */
  connect(name: string, folders: Folder[], publishes = false, merges = false, app?: string) {
    this.info = { name, folders };
    this.app = app;
    this.merges = merges;
    if (!merges) for (const run of this.runs.values()) if (run.journal.saved.merge) run.hold?.();
    const before = this.publishes;
    this.publishes = publishes;
    if (publishes !== before) {
      for (const run of this.runs.values()) {
        if (run.journal.saved.merge) continue;
        run.recheck = true;
        if (publishes) continue;
        run.hold?.();
        if (run.proposing) run.letGo?.();
      }
    }
    this.linked = true;
    this.parts = "";
    this.patience = ANSWER_MS;
    this.hello();
  }

  disconnect() {
    this.linked = false;
    this.welcomed = false;
    clearTimeout(this.timer);
  }

  /** Whether the helper has to stay for a run, or for a report nobody has yet. */
  get busy() {
    return this.info !== undefined && (this.reading > 0 || this.shown.size > 0 || [...this.runs.values()].some(({ journal, counting }) => journal.live || counting));
  }

  /** This helper closes. What works now is cut off. The next one goes on with it, unless Remy itself closed. */
  shut() {
    this.closing = true;
    this.disconnect();
    for (const run of this.runs.values()) {
      if (run.journal.ended || !run.journal.saved.started) continue;
      const at = this.look(run);
      if ((at?.active && at.sent) || at?.agents) run.journal.save({ cut: true });
    }
  }

  /** A message from the Brain, in parts when it is too long for one line. */
  receive(text: string, more: boolean) {
    this.parts += text;
    if (more) return;
    const whole = this.parts;
    this.parts = "";
    if (!this.linked) return;
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(whole) as Record<string, unknown>;
    } catch {
      return this.host.log("core: dropped a message that isn't JSON");
    }
    const { down, up } = this.wire.down(message);
    for (const said of up) this.send(said);
    for (const one of down) this.hear(one);
    this.arm();
    this.kickAll();
  }

  private hear(message: Down) {
    switch (message.type) {
      case "again":
        return this.hello();
      case "seen":
        return this.acked(message.runId, message.seq);
      case "command":
        return this.take(message);
      case "welcome": {
        for (const { journal } of this.runs.values()) {
          journal.acked(message.seen[journal.runId] ?? 0);
          this.sent.set(journal.runId, journal.saved.seen);
        }
        // Stops first, and every answer before any report: a run's end mustn't arrive before the news that it took his words.
        const commands = message.commands ?? [];
        this.unsure.clear();
        const stops = commands.filter(({ method }) => method === "run.stop");
        for (const command of [...stops, ...commands.filter((one) => !stops.includes(one))]) this.take(command);
        this.welcomed = true;
        this.places = message.live === true;
        // An earlier helper may have gone right after their end.
        if (!this.ready) for (const run of this.runs.values()) if (run.journal.ended) void (run.journal.saved.stale ? this.recount(run) : this.settle(run));
        this.ready = true;
        this.patience = ANSWER_MS;
        for (const run of this.runs.values()) {
          this.report(run);
          run.writing.again();
        }
        this.host.idle();
      }
    }
  }

  private hello() {
    if (!this.linked || !this.info) return;
    this.welcomed = false;
    this.greeted = Date.now();
    const { name, folders } = this.info;
    const runs = [...this.runs.values()].flatMap(({ journal }) => (journal.live ? [{ runId: journal.runId, state: journal.saved.state, seq: journal.seq, seen: journal.saved.seen }] : []));
    const runner = { id: "", kind: "mac" as const, name, os: "", arch: "", cpus: 0, memoryMb: 0, parallel: this.host.parallel, engines: [ENGINE] };
    for (const said of this.wire.up({ type: "hello", protocol: PROTOCOL, runner, folders, ...(this.merges && { merges: true as const }), runs })) this.send(said);
    this.arm();
  }

  /**
   * Says hello again when the Brain doesn't answer, when a run's end waits for one, and now and then anyway: neither side
   * can see otherwise that a message was lost, and it may have been his Stop.
   */
  private arm() {
    clearTimeout(this.timer);
    if (!this.linked || !this.info) return;
    const runs = [...this.runs.values()];
    const holds = this.welcomed && runs.some((run) => this.holds(run));
    const waits = !this.welcomed || runs.some(({ journal }) => journal.owed.length > 0);
    this.timer = setTimeout(() => {
      if (waits && !holds) this.patience = Math.min(this.patience * 2, ANSWER_MAX_MS);
      this.hello();
    }, Math.max(0, this.greeted + (holds ? HELLO_GAP_MS : this.patience) - Date.now()));
    this.timer.unref();
  }

  /** The Brain gives words that it thinks nobody took to a new run when this one ends, unless he stopped it. So it has to know first that they were. */
  private holds({ journal }: Run) {
    return this.unsure.has(journal.runId) && journal.ended && (journal.saved.state !== "stopped" || journal.saved.left !== undefined) && journal.owed.length > 0;
  }

  private acked(runId: string, seq: number) {
    const journal = this.runs.get(runId)?.journal;
    if (!journal || seq <= journal.saved.seen) return;
    journal.acked(seq);
    this.patience = ANSWER_MS;
    if (this.welcomed && [...this.runs.values()].every((run) => run.journal.owed.length === 0)) this.host.idle();
  }

  private send(message: Record<string, unknown>) {
    if (this.linked) this.emit(JSON.stringify(message));
  }

  /** Sends what the Brain hasn't been sent of a run, each report on disk already. */
  private report(run: Run) {
    if (!this.welcomed) return;
    if (this.holds(run)) return this.arm();
    const { journal } = run;
    const { runId } = journal;
    const events = journal.owed.filter(({ seq }) => seq > (this.sent.get(runId) ?? 0));
    if (events.length === 0) return;
    let batch: { seq: number; reports: unknown[]; size: number } | undefined;
    const flush = () => batch && this.send({ type: "runner.report", run: runId, seq: batch.seq, reports: batch.reports });
    for (const event of events) {
      for (const { reports } of this.wire.up({ type: "event", event })) {
        const size = JSON.stringify(reports).length;
        if (batch && (batch.reports.length >= REPORTS || batch.size + size > REPORTS_CHARS)) {
          flush();
          batch = undefined;
        }
        batch ??= { seq: event.seq, reports: [], size: 0 };
        batch.reports.push(...(reports as unknown[]));
        batch.size += size;
      }
      this.sent.set(runId, event.seq);
    }
    flush();
    this.arm();
  }

  // ---- what the Brain asks

  /** Does what is asked and answers it, at once unless it has to wait for something to end. */
  private take(command: Command) {
    const { key } = command;
    const reply = (answer: { result: unknown } | { error: { code: RunnerError["code"]; message: string } }) => {
      for (const said of this.wire.up({ type: "reply", key, ...answer })) this.send(said);
    };
    const refuse = (error: unknown) => {
      const known = error instanceof RunnerError;
      if (!known) this.host.log(`core: ${command.method}: ${messageOf(error)}`);
      reply({ error: { code: known ? error.code : "failed", message: messageOf(error) || "Remy couldn't do that on this computer." } });
    };
    try {
      const result = this.perform(command);
      if (result instanceof Promise) result.then((value) => reply({ result: value }), refuse);
      else reply({ result });
    } catch (error) {
      refuse(error);
    }
  }

  private perform(command: Command): unknown {
    switch (command.method) {
      case "run.start": {
        const spec = command.params as FolderSpec;
        const there = this.runs.get(spec.runId);
        if (there) return { state: there.journal.saved.state };
        const run = this.add(Journal.create(this.root, spec.runId, spec));
        this.overrule(run.work);
        return { state: run.journal.saved.state };
      }
      case "run.merge": {
        const { runId, url, workspace } = command.params;
        const there = this.runs.get(runId);
        if (there) return { state: there.journal.saved.state };
        if (!this.merges) throw new RunnerError("refused", NO_MERGES);
        return { state: this.add(Journal.create(this.root, runId, undefined, { url, work: workspace, state: "new" })).journal.saved.state };
      }
      case "run.say": {
        const run = this.find(command.params.runId);
        const { said, stopping, merge } = run.journal.saved;
        if (merge) return { accepted: false };
        if (!said.some(({ key }) => key === command.key)) {
          // Remy closed while it worked, so it is over, and what he writes since then goes on as a run of its own.
          if (run.journal.ended || run.ending || stopping || this.closedOn(run, this.look(run))) return { accepted: false };
          // At once, because an older yes can be right behind, also for a helper that starts after a crash right here.
          this.withdraw(run, { said: [...said, { key: command.key, text: command.params.text }] });
          run.letGo?.();
        }
        this.unsure.add(command.params.runId);
        return { accepted: true };
      }
      case "run.answer":
        return this.answer(this.find(command.params.runId), command.params);
      case "run.stop": {
        const { runId } = command.params;
        const run = this.runs.get(runId);
        // One that never came here is kept as stopped, so that its start does nothing if it still comes.
        if (run) return this.halt(run).then((stopped) => ({ stopped, unconfirmed: [] }));
        this.end(this.add(Journal.create(this.root, runId)), "stopped");
        return { stopped: true, unconfirmed: [] };
      }
      case "run.read":
        return this.read(this.find(command.params.runId), command.params);
      case "run.close":
        return this.clear(command.params.runId);
      default:
        throw new RunnerError("refused", "This computer can't do that yet.");
    }
  }

  private add(journal: Journal): Run {
    const { runId, saved } = journal;
    const writing = new Writing(journal, (part) => this.welcomed && this.places && this.send({ type: "runner.live", run: runId, ...part }), (work) => this.guard(work));
    const run: Run = { journal, work: saved.merge?.work ?? saved.spec?.workspace ?? runId, fresh: false, writing, asked: new Map() };
    this.runs.set(runId, run);
    this.sent.set(runId, saved.seen);
    if (!journal.ended) this.look(run);
    return run;
  }

  private find(runId: string): Run {
    return this.runs.get(runId) ?? unknownRun();
  }

  /** What one step printed or changed, or what every command before event `offset` printed, the newest first. The engine has it, and nothing of it is kept here. */
  private async opened(run: Run, step: number | undefined, offset: number): Promise<{ text: string; truncated: boolean; next?: number }> {
    const threadId = this.look(run)?.threadId;
    const { steps } = run.journal;
    const read = async (seq: number) => {
      const found = threadId === undefined ? undefined : await this.host.step(threadId, steps.get(seq)!.id);
      if (found === undefined) throw new RunnerError("failed", "This computer doesn't have this any more.");
      return found;
    };
    if (step !== undefined) {
      if (!steps.has(step)) throw new RunnerError("unknown", "This computer didn't keep more about this.");
      return { text: await read(step), truncated: false };
    }
    const until = Date.now() + PRINTED_MS;
    const left = [...steps].filter(([seq, { command }]) => command && (offset === 0 || seq < offset)).map(([seq]) => seq).reverse();
    let text = "";
    let next: number | undefined;
    for (let at = 0; at < left.length; at += PRINTED_AT_ONCE) {
      if (next !== undefined && Date.now() > until) return { text, truncated: true, next };
      const lines = await Promise.all(left.slice(at, at + PRINTED_AT_ONCE).map(async (seq) => [seq, await read(seq).then((shown) => ({ text: shown }), (error: unknown) => ({ error: messageOf(error) }))] as const));
      for (const [seq, what] of lines) {
        const line = `${JSON.stringify({ step: `e${seq}`, ...what })}\n`;
        if (next !== undefined && text.length + line.length > PRINTED_CHARS) return { text, truncated: true, next };
        text += line;
        next = seq;
      }
    }
    return { text, truncated: false };
  }

  /** A part of what its task has changed by now. The later parts are cut from the same text as the first one, which `next` names. */
  private async read(run: Run, { what, step, offset = 0 }: { what: string; step?: number; offset?: number }): Promise<{ text: string; truncated: boolean; next?: number }> {
    if (what !== "diff" && what !== "step" && what !== "printed") throw new RunnerError("refused", "This computer can't do that yet.");
    if (!Number.isSafeInteger(offset) || offset < 0) throw new RunnerError("invalid", "Bad offset.");
    this.reading++;
    try {
      if (what !== "diff") return await this.opened(run, what === "step" ? (step ?? 0) : undefined, offset);
      const at = this.look(run);
      if (!at) throw new RunnerError("failed", "This work's folder isn't on this computer any more.");
      const from = offset % READING;
      let reading = Math.floor(offset / READING);
      while (offset === 0 && (reading === 0 || this.shown.has(reading))) reading = randomInt(1, 2 ** 20);
      const kept = this.shown.get(reading);
      if (offset > 0 && kept?.work !== run.work) throw new RunnerError("failed", "These changes may be different now. Open them again.");
      // What was told about them may be from before he changed something by hand, and has to be right once they show.
      const text = kept?.text ?? (await Promise.all([this.host.diff(at.threadId), this.changed(at.threadId)]))[0].replace(CONTROL, "\uFFFD");
      const end = from + DIFF_CHARS;
      if (text.length <= DIFF_CHARS) return { text, truncated: false };
      clearTimeout(this.shown.get(reading)?.timer);
      // Also after the last part, which may be asked for again.
      const timer = setTimeout(() => {
        this.shown.delete(reading);
        this.host.idle();
      }, DIFF_KEPT_MS).unref();
      this.shown.set(reading, { work: run.work, text, timer });
      return { text: text.slice(from, end), truncated: text.length > end, next: reading * READING + end };
    } finally {
      this.reading--;
      this.host.idle();
    }
  }

  /** The thread was deleted, so its folder goes, unless something in it is only there. */
  private async clear(work: string): Promise<{ closed: boolean; reason?: string }> {
    const runs = [...this.runs.values()].filter((run) => run.work === work);
    const [first] = runs;
    if (!first) return unknownRun();
    if (runs.some(({ journal }) => !journal.ended)) return { closed: false, reason: "Work is still going there." };
    const at = this.host.look(nameOf(work));
    const reason = at && (await this.host.remove(at.threadId));
    if (reason !== undefined) return { closed: false, reason };
    for (const { journal } of runs) {
      this.runs.delete(journal.runId);
      this.sent.delete(journal.runId);
      journal.remove();
    }
    return { closed: true };
  }

  // ---- a run, one step after another

  /** Whether anything of it may begin. */
  private mayGo({ journal }: Run) {
    return this.ready && !this.closing && !journal.ended && !journal.saved.stopping;
  }

  /** Where its task stands. One that merges has no part in that, and nothing that happens there is its own. */
  private look(run: Run): Standing | undefined {
    if (run.journal.saved.merge) return undefined;
    const at = this.host.look(nameOf(run.work));
    if (at) run.threadId = at.threadId;
    return at;
  }

  /** Whether Remy closed while the agent worked on this, and he hasn't gone on with it since. */
  private closedOn({ journal, fresh }: Run, at: Standing | undefined) {
    const { started, state, app, cut } = journal.saved;
    if (!at || at.active || !started || state === "queued" || app === this.app) return false;
    return cut === true || (fresh && (cutOff(at) || at.lost));
  }

  /** Ends such a run. Nothing goes on until he says so, and the next turn there takes along what the agent never read. */
  private async leave(run: Run, threadId: string) {
    run.ending = true;
    try {
      await this.leaving(run, threadId);
    } catch (error) {
      // The engine may still have some, which would run by themselves once this has ended, or the disk is full. The Brain's next word tries again.
      this.host.log(`core: ${messageOf(error)}`);
    } finally {
      run.ending = run.journal.ended;
    }
  }

  private async leaving(run: Run, threadId: string) {
    const { journal } = run;
    if (!journal.saved.left) {
      journal.save({ cut: true });
      const unread = await this.host.unread(threadId);
      if (!this.mayGo(run)) return;
      if (!unread) return journal.save({ app: this.app });
      const his = unread.filter(({ text }) => text !== GO_ON);
      const more = journal.saved.said.filter(({ key, given }) => !given && !this.host.had(nameOf(key)) && !this.host.had(nameOf(`${key}:own`)));
      journal.save({ left: [...his, ...more].map(({ text }) => text), leftTurns: his.map(({ turnId }) => turnId), taken: unread.map(({ turnId }) => turnId) });
    }
    this.host.take(threadId, journal.saved.taken ?? []);
    this.end(run, "stopped", CLOSED, false, true);
  }

  /** Something changed that a run may have waited for. */
  kickAll() {
    for (const run of this.runs.values()) if (!run.journal.ended) this.kick(run);
  }

  private kick(run: Run) {
    if (!this.ready || this.closing || run.journal.ended) return;
    if (run.journal.saved.stopping) return void this.halt(run).catch((error) => this.host.log(`core: stop: ${messageOf(error)}`));
    run.again = true;
    run.going ??= (async () => {
      // `drive` is awaited at least once, so this is never over before it is assigned.
      while (run.again && this.mayGo(run)) {
        run.again = false;
        try {
          await this.drive(run);
        } catch (error) {
          this.host.log(`core: ${messageOf(error)}`);
          if (this.mayGo(run)) await this.fail(run, messageOf(error) || "Remy couldn't go on with this.").catch((failure) => this.host.log(`core: ${messageOf(failure)}`));
        }
      }
      run.going = undefined;
    })();
  }

  /** Goes as far as it can without waiting for the agent. */
  private async drive(run: Run): Promise<void> {
    const { journal } = run;
    const { spec, merge } = journal.saved;
    if (merge) return this.merging(run, merge);
    if (!spec) return;
    const choice = { mode: spec.access === "write" ? ("workspaceWrite" as const) : ("readOnly" as const), model: spec.model, effort: spec.effort };
    const begin = (change: () => void, { threadId, go }: Begun) => {
      run.threadId = threadId;
      // Before the turn begins, so nothing it reports is missed.
      try {
        journal.save({ app: this.app });
        change();
      } finally {
        go();
      }
    };
    for (let stuck = 0; this.mayGo(run); ) {
      const at = this.look(run);
      const { saved } = journal;
      if (!saved.started) {
        if (this.before(run)) return;
        const commandId = nameOf(journal.runId);
        const last = this.newest(run)?.journal;
        const left = at && at.carries === last?.runId ? undefined : last?.saved.left;
        const started = () => {
          journal.save({ started: true, ...(left && { cut: true }) });
          if (left) last?.save({ left: undefined });
        };
        const text = [...(left ?? []), spec.prompt].join("\n\n");
        if (this.host.had(commandId)) started();
        else if (at?.active) return;
        else if (at && (at.queued || at.sent)) stuck = await this.advance(run, at.threadId, stuck);
        else if (!spec.workspace) begin(started, await this.host.begin({ commandId, text: spec.prompt, ...choice }, spec, this.info?.folders.find(({ folder }) => folder === spec.folder)?.repo));
        else if (at) begin(started, await this.host.next(at.threadId, { commandId, text, ...choice }));
        else return this.fail(run, "This work's folder isn't on this computer any more.");
        continue;
      }
      if (!at) return this.fail(run, run.why ?? "This work's folder isn't on this computer any more.");
      if (saved.publish?.state === "yes") {
        if (!saved.publish.check || (await this.stands(run, at.threadId, saved.publish))) await this.publish(run, at.threadId);
        continue;
      }
      if (saved.publish?.state === "came") {
        const { why, newer } = saved.publish;
        // Something newer goes on or is there, from his words or a turn of his.
        if (why !== undefined && !newer && !at.active && !at.queued && !at.sent && !waiting(run)) return this.end(run, "failed", why);
        this.came(run, saved.publish);
        journal.save({ publish: newer ? undefined : { state: "over" } });
        this.report(run);
        continue;
      }
      if (this.closedOn(run, at)) return this.leave(run, at.threadId);
      if (!at.active) {
        if (run.fresh) {
          run.fresh = false;
          if (cutOff(at) || at.lost) {
            if (saved.attempts >= ATTEMPTS) return this.fail(run, "This was cut off too often.");
            journal.save({ cut: true, attempts: saved.attempts + 1 });
          }
        }
        if (at.queued || at.sent) {
          stuck = await this.advance(run, at.threadId, stuck);
          continue;
        }
        if (journal.saved.cut) {
          begin(() => {}, await this.host.next(at.threadId, { text: GO_ON, ...choice }));
          continue;
        }
        if (at.outcome === "stopped") return this.end(run, "stopped");
      }
      const word = saved.said.find(({ given }) => !given);
      if (word) {
        this.withdraw(run);
        if (saved.publish) journal.save({ publish: undefined });
        const commandId = nameOf(word.queue ? `${word.key}:own` : word.key);
        const given = () => this.mark(run, word, { given: true });
        if (this.host.had(commandId)) given();
        else if (!at.active) begin(given, await this.host.next(at.threadId, { commandId, text: word.text, ...choice }));
        else if (word.queue) return;
        else {
          try {
            await this.host.steer(at.threadId, commandId, word.text);
            given();
          } catch (error) {
            this.host.log(`core: ${messageOf(error)}`);
            // The task may have it, and only its mark here couldn't be saved.
            if (this.mayGo(run)) this.mark(run, word, this.host.had(commandId) ? { given: true } : { queue: true });
          }
        }
        continue;
      }
      if (at.active || at.agents || (saved.publish?.state === "asked" && !run.recheck)) return;
      run.recheck = false;
      const found = await Promise.race([this.count(run, at.threadId, true), new Promise<undefined>((resolve) => (run.letGo = () => resolve(undefined)))]);
      run.letGo = undefined;
      // Something may have come meanwhile, also a turn of his that is over by now.
      if (!found || !this.mayGo(run) || run.fresh || !same(this.look(run), at) || waiting(run)) {
        run.recheck = true;
        continue;
      }
      const { publish } = journal.saved;
      if (publish?.state === "yes" || publish?.state === "came") continue;
      if (at.outcome === "completed" && this.publishes && spec.access === "write") {
        if (publish?.state === "asked" && !found.changes) {
          // Nobody knows whether it still holds, so a yes is compared before anything goes out.
          run.recheck = true;
          const id = `unread:${publish.seq}`;
          if (!journal.told.has(id)) journal.add("step", { id, title: "Remy couldn't check whether this question still fits what is there, and looks again after a yes", ok: false });
          return this.report(run);
        }
        if (publish?.state === "asked" && holdsFor(publish, found)) return;
        this.withdraw(run);
        // Also without changes: it can have taken back what was published before.
        if (!journal.saved.publish && found.changes) {
          this.tell(run, found, false);
          await this.propose(run, at.threadId, spec);
          continue;
        }
      }
      this.tell(run, found, true);
      if (at.outcome === "completed") return this.end(run, "done", undefined, true);
      return this.end(run, "failed", failedOf(at.outcome, at.why, run.why), true);
    }
  }

  /** Asks him whether to publish what it did, or says why he can't be. */
  private async propose(run: Run, threadId: string, { title, repo }: FolderSpec) {
    const { journal } = run;
    const left = new AbortController();
    run.letGo = () => left.abort();
    run.proposing = true;
    try {
      const found = await this.host.propose(threadId, { title: title ?? "", words: journal.words, repo }, left.signal);
      if (left.signal.aborted || !this.mayGo(run)) return;
      if (found && "offer" in found) {
        const { offer, question, mark, tests } = found;
        const { seq } = journal.add("request", { ...question });
        journal.save({ publish: { state: "asked", seq, offer, mark, tests } });
        return this.report(run);
      }
      if (found) journal.add("pull", { ...found.pull });
    } catch (error) {
      if (left.signal.aborted || !this.mayGo(run)) return;
      this.host.log(`core: ${messageOf(error)}`);
      journal.add("step", { title: `Remy couldn't ask you to publish this. ${whyOf(error)}`, ok: false });
    } finally {
      run.letGo = undefined;
      run.proposing = false;
    }
    journal.save({ publish: { state: "over" } });
    this.report(run);
  }

  /** Whether he was told what is still so. A yes to anything else is taken back, and what is there now gets its own question. */
  private async stands(run: Run, threadId: string, asking: Asking): Promise<boolean> {
    run.recheck = false;
    const found = await Promise.race([this.count(run, threadId, false), new Promise<undefined>((resolve) => (run.hold = () => resolve(undefined)))]);
    run.hold = undefined;
    // Then it is looked up once more.
    if (!found || !this.mayGo(run) || run.recheck) return false;
    if (!found.changes) {
      const { newer } = run.journal.saved.publish as Asking;
      run.journal.save({ publish: { state: "came", seq: asking.seq, why: UNREAD, ...(newer && { newer }) } });
      return false;
    }
    if (holdsFor(asking, found)) return true;
    run.recheck = true;
    run.journal.save({ publish: undefined });
    return false;
  }

  /**
   * Does what he said yes to, and keeps what became of it. While GitHub's answers get lost nobody can say whether it worked, so
   * it is tried again, by the next helper too, until his words wait or it was tried often enough.
   */
  private async publish(run: Run, threadId: string): Promise<void> {
    const { journal } = run;
    const now = () => journal.saved.publish as Asking;
    const { seq, offer } = now();
    const left = new AbortController();
    run.hold = () => left.abort();
    /** What may have gone out by now. */
    let sent = now().sent ? UNSURE : undefined;
    const come = (what: Pick<Came, "pull" | "why">) => journal.save({ publish: { state: "came", seq, ...(now().newer && { newer: true }), ...what } });
    try {
      for (let last = false, wait = RETRY_MS; ; ) {
        // Counted before each one, so that a helper which dies over it every time doesn't go on forever.
        const tries = (now().tries ?? 0) + 1;
        last ||= tries >= PUBLISH_TRIES;
        try {
          if (!this.publishes) return come({ why: sent ?? NOT_ALLOWED });
          if (tries > PUBLISH_TRIES) return come({ why: UNSURE });
          journal.save({ publish: { ...now(), check: undefined, sent: true, tries } });
          return come(await this.host.publish(threadId, offer, left.signal));
        } catch (error) {
          // The next helper goes on with it when this one was only closed.
          if (this.closing) return;
          const known = error instanceof ProtocolError ? error : undefined;
          const unsent = left.signal.aborted && error === left.signal.reason;
          if (!unsent) this.host.log(`core: ${messageOf(error)}`);
          if (known?.extra.sent) sent = whyOf(error);
          if (unsent && sent === undefined) return this.publishes ? journal.save({ publish: now().newer ? undefined : { state: "over" } }) : come({ why: NOT_ALLOWED });
          const open = known === undefined || known.code === "unavailable" || known.code === "authRequired";
          if (left.signal.aborted || !(known?.code === "unavailable" || known?.code === "busy") || last) return come({ why: (open ? sent : undefined) ?? whyOf(error) });
        }
        // Without a link this computer may be offline, and nobody could be told, so nothing more is sent until it is back.
        while (!waiting(run) && !left.signal.aborted) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, wait).unref();
            run.letGo = () => (clearTimeout(timer), resolve());
            left.signal.addEventListener("abort", run.letGo, { once: true });
          });
          run.letGo = undefined;
          wait = Math.min(wait * 2, RETRY_MAX_MS);
          if (this.linked) break;
        }
        if (waiting(run)) last = true;
      }
    } finally {
      run.hold = undefined;
    }
  }

  /** Asks him whether to merge a pull request as it is now, once, and does it after his yes. Whatever else happens ends it. */
  private async merging(run: Run, merge: Merging): Promise<void> {
    const { journal } = run;
    if (merge.came) return this.merged(run, merge.came);
    if (merge.state === "over") return this.end(run, "stopped");
    const unsure = merge.sent ? MERGE_UNSURE : undefined;
    if (!this.merges) return this.end(run, "failed", unsure ?? NO_MERGES);
    if (merge.state === "asked") return;
    const at = this.host.look(nameOf(run.work));
    if (!at) return this.end(run, "failed", unsure ?? "This work isn't on this computer any more.");
    const left = new AbortController();
    run.hold = () => left.abort();
    try {
      if (merge.state === "yes") return await this.merge(run, at.threadId, merge.offer!, left.signal);
      if (at.active || at.queued || this.before(run)) return this.end(run, "failed", "Work is still going on in this task. Merge once it is done.");
      if (journal.saved.state === "queued") journal.add("state", { state: "running" });
      this.report(run);
      const found = await this.host.proposeMerge(at.threadId, merge.url, left.signal);
      if (left.signal.aborted || !this.mayGo(run) || journal.saved.merge?.state !== "new") return;
      if ("pull" in found) return this.merged(run, found);
      const { seq } = journal.add("request", { ...found.question });
      journal.save({ merge: { ...merge, state: "asked", seq, offer: found.offer } });
      this.report(run);
    } catch (error) {
      if (left.signal.aborted || !this.mayGo(run)) return;
      this.host.log(`core: ${messageOf(error)}`);
      this.end(run, "failed", journal.saved.merge?.sent ? MERGE_UNSURE : whyOf(error));
    } finally {
      run.hold = undefined;
    }
  }

  /**
   * Does what he said yes to, and sends that once. While GitHub's answer to it is missing nobody can say whether it worked, so
   * from then on it is only looked up, by the next helper too, until that is known or it was looked up often enough.
   */
  private async merge(run: Run, threadId: string, offer: MergeOffer, signal: AbortSignal): Promise<void> {
    const { journal } = run;
    const now = () => journal.saved.merge!;
    let wait = RETRY_MS;
    for (;;) {
      const { sent, tries: before = 0 } = now();
      if (signal.aborted) {
        // His Stop ends it itself when nothing went out.
        if (!sent && journal.saved.stopping) return;
        return this.merged(run, { why: sent ? MERGE_UNSURE : NO_MERGES });
      }
      // Counted before each one, so that a helper which dies over it every time doesn't go on forever.
      const tries = before + 1;
      if (tries > PUBLISH_TRIES) return this.merged(run, { why: sent ? MERGE_UNSURE : MERGE_CUT });
      journal.save({ merge: { ...now(), tries } });
      let why = MERGE_UNSURE;
      try {
        const found = sent
          ? await this.host.mergeOutcome(threadId, offer, signal)
          : await this.host.merge(threadId, offer, signal, () => journal.save({ merge: { ...now(), sent: true, tries: 0 } }));
        if (found) return this.merged(run, found);
      } catch (error) {
        // The next helper goes on with it when this one was only closed.
        if (this.closing) return;
        const known = error instanceof ProtocolError ? error : undefined;
        if (!signal.aborted || error !== signal.reason) this.host.log(`core: ${messageOf(error)}`);
        // GitHub's own no says that it isn't merged. Its no to a look says nothing about that.
        const answered = known !== undefined && (known.code !== "unavailable" || known.extra.reason === "rateLimited");
        if (!sent && (!now().sent || answered)) {
          why = whyOf(error);
          if (!signal.aborted && known?.code !== "unavailable" && known?.code !== "busy") return this.merged(run, { why });
          journal.save({ merge: { ...now(), sent: false, tries } });
        }
      }
      if (signal.aborted) continue;
      if (now().tries! >= PUBLISH_TRIES) return this.merged(run, { why });
      // Without a link this computer may be offline, and nobody could be told, so GitHub isn't asked again until it is back.
      do {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, wait).unref();
          signal.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true });
        });
        wait = Math.min(wait * 2, RETRY_MAX_MS);
      } while (!this.linked && !signal.aborted && !this.closing);
      if (this.closing) return;
    }
  }

  /** Keeps what became of a merge and tells it, each part once, also when a crash comes in between. */
  private merged(run: Run, came: Pick<Came, "pull" | "why">) {
    const { journal } = run;
    if (!journal.saved.merge!.came) journal.save({ merge: { ...journal.saved.merge!, came } });
    const { pull, why } = journal.saved.merge!.came!;
    if (pull && !journal.told.has("pull")) journal.add("pull", { id: "pull", ...pull });
    if (why !== undefined) return this.end(run, "failed", why);
    if (!journal.told.has("merged")) journal.add("step", { id: "merged", title: journal.saved.merge?.state === "yes" ? `Merged into ${journal.saved.merge.offer!.base}` : "It was merged already" });
    this.end(run, "done");
  }

  /** Something of his own begins in that task, so a merge he hasn't said yes to is taken back. One he agreed to is for its commit, and goes on. */
  private overrule(work: string) {
    for (const run of this.runs.values()) {
      const { merge, stopping } = run.journal.saved;
      if (!merge || run.work !== work || run.journal.ended || stopping || merge.state === "yes") continue;
      this.end(run, "stopped", MOVED_ON);
      run.hold?.();
    }
  }

  /** Tells what became of his yes, each part once. A run that ends for that reason says so itself. */
  private came({ journal }: Run, { seq, pull, why }: Came, reason?: string) {
    const id = `publish:${seq}`;
    if (pull && !journal.told.has(`${id}:pull`)) journal.add("pull", { id: `${id}:pull`, ...pull });
    if (why !== undefined && why !== reason && !journal.told.has(id)) journal.add("step", { id, title: why, ok: false });
  }

  /** He isn't asked any more to publish what it did. `why` is what takes that back, saved in the same write. */
  private withdraw(run: Run, why: Partial<Saved> = {}) {
    const { publish } = run.journal.saved;
    if (publish?.state !== "asked") return Object.keys(why).length > 0 ? run.journal.save(why) : undefined;
    run.journal.save({ ...why, publish: undefined });
    this.close(run, publish.seq);
  }

  /** Something of his own goes on there, so the run looks again at what is there once his older yes is dealt with. */
  private overtake({ journal }: Run) {
    const { publish } = journal.saved;
    if ((publish?.state === "yes" || publish?.state === "came") && !publish.newer) journal.save({ publish: { ...publish, newer: true } });
  }

  /** He writes, commits, pushes or opens something himself, so a yes from before that counts for nothing. */
  moving(threadId: string) {
    for (const { work, journal } of [...this.runs.values()]) if (journal.saved.merge && !journal.ended && this.host.look(nameOf(work))?.threadId === threadId) this.overrule(work);
    const run = this.at(threadId);
    if (!run) return;
    this.withdraw(run);
    this.overtake(run);
    if (run.proposing) run.letGo?.();
  }

  /** He has done that, so what is left to publish may be done or another. */
  moved(threadId: string) {
    const run = this.at(threadId);
    if (!run) return;
    this.moving(threadId);
    this.kick(run);
  }

  /** What its task has changed and, for its `last` report, used by now. One look after another, so an older one is never told last. */
  private count(run: Run, threadId: string, last: boolean): Promise<Found> {
    const before = run.counting;
    let unread = false;
    const known = <A>(asked: Promise<A>, no?: () => void) => asked.catch((error) => {
      this.host.log(`core: ${messageOf(error)}`);
      no?.();
      return undefined;
    });
    const mine: Promise<Found> = (async () => {
      await before;
      const [changes, used] = await Promise.all([known(this.host.changes(threadId), () => (unread = true)), last ? known(this.host.usage(threadId)) : undefined]);
      return { changes: changes ?? undefined, used: used ?? undefined, unread };
    })().finally(() => {
      if (run.counting === mine) run.counting = undefined;
      this.host.idle();
    });
    return (run.counting = mine);
  }

  /** The run that has begun last in the same place. */
  private newest(run: Run): Run | undefined {
    return [...this.runs.values()].findLast(({ work, journal }) => work === run.work && journal.saved.started);
  }

  /** Tells the Brain what is news of that. What it used is told once, at its end. */
  private tell(run: Run, { changes, used, unread }: Found, last: boolean) {
    const { journal } = run;
    const told = [...this.runs.values()].findLast((other) => other.work === run.work && other.journal.saved.mark !== undefined)?.journal.saved;
    if (unread && last && !journal.told.has("unread")) journal.add("step", { id: "unread", title: "Remy couldn't read what this changed" });
    if (changes && (changes.mark !== (told?.mark ?? "") || changes.tests !== (told?.tests ?? ""))) {
      const { files, additions: added, deletions: removed, mark, tests } = changes;
      journal.add("commit", { files, added, removed, tests });
      journal.save({ mark, tests });
    }
    if (used && last) journal.add("usage", { ...used, session: run.threadId });
    this.report(run);
  }

  /** The same for one that ended early. The Brain takes that after its end too, so a Stop doesn't wait for it. */
  private settle(run: Run) {
    if (!run.journal.saved.counted) void this.recount(run);
  }

  /** Something may have changed in a task, or he tested it. Resolves once that is told. */
  async changed(threadId: string) {
    const run = [...this.runs.values()].findLast((one) => one.journal.saved.started && this.look(one)?.threadId === threadId);
    if (!run) return;
    run.journal.save({ stale: true });
    run.recheck = true;
    if (run.journal.saved.publish?.state === "asked") this.kick(run);
    if (this.ready) await this.recount(run);
  }

  /** Whether the Brain hears of what a task changed. */
  tells(threadId: string): boolean {
    return [...this.runs.values()].some((run) => run.journal.saved.started && this.look(run)?.threadId === threadId);
  }

  private async recount(run: Run) {
    const { journal } = run;
    const threadId = journal.saved.started && this.look(run)?.threadId;
    // A later run in its place says it, with its own.
    const gone = () => this.closing || this.runs.get(journal.runId) !== run || this.newest(run) !== run;
    if (!threadId || gone()) return;
    // One that ends while this looks is counted again after its end.
    const last = journal.ended && !journal.saved.counted;
    try {
      const found = await this.count(run, threadId, last);
      if (gone()) return;
      this.tell(run, found, last);
      journal.save({ stale: found.unread || run.counting !== undefined, ...(last && { counted: true }) });
    } catch (error) {
      this.host.log(`core: ${messageOf(error)}`);
    }
  }

  private async advance(run: Run, threadId: string, stuck: number): Promise<number> {
    await this.host.advance(threadId);
    const at = this.look(run);
    if (!this.mayGo(run) || !at || at.active || !(at.queued || at.sent)) return 0;
    if (stuck + 1 >= STUCK) throw new Error("Remy couldn't go on with this.");
    return stuck + 1;
  }

  /** Whether an earlier run still works in its place. */
  private before(run: Run) {
    for (const other of this.runs.values()) {
      if (other === run) return false;
      if (other.work === run.work && !other.journal.ended) return true;
    }
    return false;
  }

  private mark({ journal }: Run, word: Said, change: Partial<Said>) {
    journal.save({ said: journal.saved.said.map((one) => (one.key === word.key ? { ...one, ...change } : one)) });
  }

  private async fail(run: Run, reason: string) {
    run.ending = true;
    if (run.threadId !== undefined) await this.host.stop(run.threadId);
    if (run.journal.ended) return;
    if (run.journal.saved.stopping) this.end(run, "stopped");
    else this.end(run, "failed", reason);
  }

  /** Ends all of a run. A stop goes ahead of whatever the run waits for, and is on disk before it does anything. */
  private halt(run: Run): Promise<boolean> {
    return (run.halting ??= (async () => {
      const { journal } = run;
      if (journal.ended) return true;
      journal.save({ stopping: true });
      run.letGo?.();
      run.hold?.();
      const begun = journal.saved.started || run.going !== undefined || this.host.had(nameOf(journal.runId));
      if (begun) {
        if (run.threadId !== undefined) await this.host.stop(run.threadId);
        // A step under way may have begun something after that.
        await run.going;
        const at = this.look(run);
        if (at && !(await this.host.stop(at.threadId))) return false;
      }
      const { merge } = journal.saved;
      if (journal.ended) return true;
      // A merge that may have gone out isn't stopped by that.
      if (merge?.came || merge?.sent) this.merged(run, { why: MERGE_UNSURE });
      else this.end(run, "stopped");
      return true;
    })().finally(() => (run.halting = undefined)));
  }

  /** `cut` tells the Brain that he can go on with it. */
  private end(run: Run, state: "done" | "failed" | "stopped", reason?: string, counted = false, cut = false) {
    run.writing.keep();
    this.endSteps(run, state === "done");
    this.withdraw(run);
    const { merge } = run.journal.saved;
    if (merge?.state === "asked") run.journal.save({ merge: { ...merge, state: "over" } });
    this.close(run);
    const { publish } = run.journal.saved;
    if (publish?.state === "came") this.came(run, publish, reason);
    else if (publish?.state === "yes" && publish.sent) this.came(run, { state: "came", seq: publish.seq, why: UNSURE });
    if (counted) run.journal.save({ counted: true });
    run.journal.add("state", { state, ...(reason !== undefined && { reason }), ...(cut && { cut }) });
    this.report(run);
    this.settle(run);
    // One that waited for its place.
    this.kickAll();
  }

  // ---- what happens in its task

  /** The run that has this task now. */
  private at(threadId: string): Run | undefined {
    for (const run of this.runs.values()) if (run.threadId === threadId && !run.journal.ended && run.journal.saved.started) return run;
    return undefined;
  }

  /** Whether a run decides when this task goes on. */
  drives(threadId: string): boolean {
    for (const run of this.runs.values()) if (run.threadId === threadId && !run.journal.ended) return true;
    return false;
  }

  /** Whether the task's turn is a run's, and not one he began here while a run waits. */
  works(threadId: string): boolean {
    for (const run of this.runs.values()) if (run.threadId === threadId && !run.journal.ended && (run.journal.saved.started || run.work === run.journal.runId)) return true;
    return false;
  }

  /** What the last run in a task left there, unless a turn has it already. `turns` are those of it that were messages in the task. */
  left(threadId: string): { readonly run: string; readonly words: readonly string[]; readonly turns: ReadonlyArray<{ readonly turnId: string; readonly text: string }> } | undefined {
    const run = [...this.runs.values()].findLast((one) => one.journal.saved.left?.length && this.look(one)?.threadId === threadId);
    if (!run || this.newest(run) !== run || this.look(run)?.carries === run.journal.runId) return undefined;
    const { left: words = [], leftTurns = [] } = run.journal.saved;
    return { run: run.journal.runId, words, turns: leftTurns.map((turnId, i) => ({ turnId, text: words[i]! })) };
  }

  /** He took back the message that had this turn, so nothing takes it along. False when nothing would have. */
  forget(turnId: string): boolean {
    for (const run of this.runs.values()) {
      const { journal } = run, { left = [], leftTurns = [] } = journal.saved;
      const at = leftTurns.indexOf(turnId);
      if (at < 0 || this.left(this.look(run)?.threadId ?? "")?.run !== journal.runId) continue;
      journal.save({ left: left.toSpliced(at, 1), leftTurns: leftTurns.toSpliced(at, 1) });
      return true;
    }
    return false;
  }

  /** The Brain's conversation that the task with this name is in. */
  thread(work: string): string | undefined {
    return [...this.runs.values()].find(({ journal }) => nameOf(journal.runId) === work)?.journal.saved.spec?.thread;
  }

  /** He stopped the task on this computer. */
  async stop(threadId?: string): Promise<boolean> {
    const runs = this.unended(threadId);
    return (await Promise.all(runs.map((run) => this.halt(run)))).every(Boolean);
  }

  private unended(threadId: string | undefined): Run[] {
    return [...this.runs.values()].filter((run) => !run.journal.ended && (threadId === undefined || run.threadId === threadId));
  }

  /** The same, or every task's, also before this helper heard from the Brain. False while it isn't over, but once this answers it is on disk, and nothing of it goes on. */
  async stopFirst(threadId?: string): Promise<boolean> {
    const runs = this.unended(threadId);
    const over = this.stop(threadId).catch((error) => {
      if (!runs.every(({ journal }) => journal.ended || journal.saved.stopping)) throw error;
      this.host.log(`core: stop: ${messageOf(error)}`);
      return false;
    });
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<false>((resolve) => (timer = setTimeout(() => resolve(false), STOP_FIRST_MS)));
    return Promise.race([over, late]).finally(() => clearTimeout(timer));
  }

  /** A turn of the task is over. */
  ended(threadId: string) {
    for (const run of this.runs.values()) {
      if (run.threadId !== threadId || run.journal.ended) continue;
      run.fresh = true;
      run.recheck = true;
      // What this one did may be asked about again.
      if (run.journal.saved.publish?.state === "over") run.journal.save({ publish: undefined });
      this.overtake(run);
      this.kick(run);
    }
  }

  /** The engine has its message, so the place it works in is settled. `same` when that is the message of a turn that lost the engine. */
  launched(threadId: string, same = false) {
    const run = this.at(threadId);
    const at = run && this.look(run);
    if (!run || !at) return;
    this.guard(() => {
      if (this.app !== undefined && !run.ending && run.journal.saved.app !== this.app) run.journal.save({ app: this.app });
      if (!same) run.writing.keep();
      if (run.journal.saved.state !== "queued") return this.report(run);
      run.journal.save({ spec: { ...run.journal.saved.spec!, branch: at.branch, base: at.base } });
      run.journal.add("state", { state: "queued" });
      run.journal.add("state", { state: "running" });
      this.report(run);
    });
  }

  /** What the agent should know ahead of a message with this many characters. */
  note(threadId: string, taken: number): string | undefined {
    const run = this.at(threadId);
    if (!run) return undefined;
    const { spec, cut } = run.journal.saved;
    const ahead = [spec?.instructions && `How to work:\n${spec.instructions}`, spec?.context && `What this work is about:\n${spec.context}`].filter(Boolean).join("\n\n");
    run.telling = ahead;
    const before = [...this.runs.values()].filter((other) => other.work === run.work).findLast(({ journal }) => journal.saved.gave !== undefined)?.journal.saved.gave;
    const room = MESSAGE_CHARS - taken - CUT.length;
    const fits = ahead.length <= room ? ahead : `${ahead.slice(0, Math.max(0, room))}\n[The rest didn't fit.]`;
    return [ahead !== "" && ahead !== before ? fits : "", cut ? CUT : ""].filter(Boolean).join("\n\n") || undefined;
  }

  /** The agent has read what it was told. What it still says while this helper closes doesn't mean that it got to its end, unless its turn is `over`. */
  private told({ journal, telling, ending }: Run, over = false) {
    if (ending) return;
    const { cut, gave } = journal.saved;
    const news = { ...(cut && (over || !this.closing) && { cut: false }), ...(telling !== undefined && telling !== gave && { gave: telling }) };
    if (Object.keys(news).length > 0) journal.save(news);
  }

  /** How an agent is doing that the task's agent started. */
  helped(taskId: string, { threadId, title, status }: Record<string, unknown>) {
    const run = this.at(taskId);
    const what = HELPED[String(status)];
    const id = `${String(threadId)}:${what}`;
    if (!run || !what || run.journal.told.has(id)) return;
    this.guard(() => {
      run.journal.add("step", { id, title: `${what}: ${String(title)}` });
      this.report(run);
    });
  }

  private guard(note: () => void) {
    try {
      note();
    } catch (error) {
      this.host.log(`core: ${messageOf(error)}`);
    }
  }

  /** A whole message of the agent's. */
  spoke(threadId: string, id: string, text: string) {
    const run = this.at(threadId);
    if (!run || run.journal.told.has(id)) return;
    this.guard(() => {
      if (text.trim() !== "") {
        this.told(run);
        run.journal.add("text", { id, text });
        this.report(run);
      }
      run.writing.finish(id, text);
    });
  }

  /** An event of one of the task's turns, as Code gets it. */
  heard(threadId: string, event: string, params: Record<string, unknown>) {
    const run = this.at(threadId);
    if (!run) return;
    this.guard(() => {
      switch (event) {
        case "turn.setup":
          // Packages that couldn't be installed don't end it.
          if (params.status === "failed" && params.stage !== "install" && typeof params.detail === "string") run.why = params.detail;
          return;
        case "turn.queued":
          // A run that works already has more to show than its next turn's place in line.
          if (run.journal.saved.state !== "queued") return;
          run.journal.add("waiting", waitsFor(Number(params.position), params.why));
          return this.report(run);
        case "turn.delta":
          return run.writing.add(String(params.id), String(params.text), String(params.turnId));
        case "turn.step":
          this.told(run);
          if (run.journal.told.has(params.id)) return;
          run.journal.add("step", { id: params.id, title: params.text });
          return this.report(run);
        case "turn.approval":
          this.told(run);
          return this.ask(run, params);
        case "turn.resolved": {
          const seq = [...run.asked].find(([, { params: { approvalId } }]) => approvalId === params.approvalId)?.[0];
          return seq === undefined ? undefined : this.close(run, seq);
        }
        case "turn.finished": {
          const { outcome } = params;
          // The engine may still be at work on it, and then the task takes that up again.
          if (outcome !== "crashed") {
            run.writing.keep();
            this.endSteps(run, outcome === "completed");
          }
          if (outcome === "completed") this.told(run, true);
          else if (run.journal.saved.cut && outcome !== "crashed" && !this.closing && !run.ending) run.journal.save({ cut: false });
          return this.close(run);
        }
      }
    });
  }

  /** Something the agent does began, goes on or ended. The Brain hears what it is and how it ended, never what it printed. */
  did(threadId: string, { id, doing, done, command, files, tool, ended }: Step) {
    const run = this.at(threadId);
    if (!run) return;
    const { journal } = run;
    const news = !journal.told.has(id);
    if (!news && !(ended && journal.begun.has(id))) return;
    this.guard(() => {
      this.told(run);
      const hide = (text: string) => this.host.hide(text);
      if (news) journal.add("step", { id, title: hide(doing), started: true, ...(command !== undefined && { command: hide(command).slice(0, COMMAND_CHARS) }), ...(files && { files }), ...(tool && { tool }) });
      const begun = ended && journal.begun.get(id);
      if (begun) journal.add("step", { of: begun.seq, title: hide(done), ...ended });
      this.report(run);
    });
  }

  /** The turn is over, and nothing more is heard of what still went on in it. */
  private endSteps({ journal }: Run, ok: boolean) {
    for (const { seq, title } of [...journal.begun.values()]) journal.add("step", { of: seq, title, ok, ...(!ok && { cut: true }) });
  }

  /** Asks him, unless he couldn't see all of what a yes would allow. */
  private ask(run: Run, params: Record<string, unknown>) {
    const { kind, command, changes, reason } = params as { kind: ApprovalKind; command?: string | null; changes?: string | null; reason?: string | null };
    const questions = params.questions as readonly Shown[] | undefined;
    let data: Record<string, unknown>;
    if (questions) {
      const about = questions.flatMap(({ options }) => options.filter(({ description }) => description).map(({ label, description }) => `${label}: ${description}`)).join("\n");
      const parts = questions.map(({ question, options, multiple, freeText }): QuestionPart => ({ text: question, options: options.map(({ label }) => label), several: multiple, open: freeText }));
      data = { questions: parts, ...(about && { detail: about }) };
    } else {
      const what = [command, changes].filter(Boolean).join("\n\n");
      const detail = [what, reason].filter(Boolean).join("\n\n");
      const title = WANTS[kind];
      if (!title || !what || detail.length > SHOWN_CHARS) {
        run.journal.add("step", { title: "Remy said no to something that Codex asked, because it couldn't show you all of it" });
        this.report(run);
        return void this.host.answer({ turnId: String(params.turnId), approvalId: String(params.approvalId), allow: false }).catch((error) => this.host.log(`core: ${messageOf(error)}`));
      }
      data = { title, detail };
    }
    const { seq } = run.journal.add("request", data);
    run.asked.set(seq, { params, parts: questions?.map(({ id }) => id) ?? [] });
    this.report(run);
  }

  /** Closes one request, or all that are open but the one to publish or merge: nobody waits for the answer any more. */
  private close(run: Run, only?: number) {
    const { publish, merge } = run.journal.saved;
    const asked = publish?.state === "asked" ? publish.seq : merge?.state === "asked" ? merge.seq : undefined;
    for (const seq of only === undefined ? [...run.journal.open].filter((one) => one !== asked) : [only]) {
      run.asked.delete(seq);
      if (run.journal.open.has(seq)) run.journal.add("answered", { requestId: `${run.journal.runId}.${seq}` });
    }
    this.report(run);
  }

  private async answer(run: Run, given: { requestId: string } & ({ allow: boolean } | { answers: string[][] })): Promise<{ accepted: boolean }> {
    const seq = Number(given.requestId.split(".").at(-1));
    const { publish, merge, stopping } = run.journal.saved;
    if (merge) {
      if (merge.state !== "asked" || merge.seq !== seq || stopping || run.journal.ended || !("allow" in given)) return { accepted: false };
      run.journal.save({ merge: { ...merge, state: given.allow ? "yes" : "over" } });
      this.close(run, seq);
      if (given.allow) this.kick(run);
      else this.end(run, "done");
      return { accepted: true };
    }
    if (publish?.state === "asked" && publish.seq === seq) {
      if (stopping || !("allow" in given)) return { accepted: false };
      if (this.look(run)?.active || waiting(run)) {
        this.withdraw(run);
        return { accepted: false };
      }
      const check = (run.recheck || run.counting !== undefined) && { check: true as const };
      run.journal.save({ publish: given.allow ? { ...publish, state: "yes", ...check } : { state: "over" } });
      this.close(run, seq);
      this.kick(run);
      return { accepted: true };
    }
    const asked = run.asked.get(seq);
    if (!asked || asked.answered) return { accepted: false };
    asked.answered = true;
    const { turnId, approvalId } = asked.params as { turnId: string; approvalId: string };
    const said = "answers" in given ? { answers: Object.fromEntries(asked.parts.map((id, at) => [id, given.answers[at] ?? []])) } : { allow: given.allow };
    const accepted = await this.host.answer({ turnId, approvalId, ...said }).catch((error) => {
      this.host.log(`core: ${messageOf(error)}`);
      return false;
    });
    // It never arrived, and the Brain won't send it again, so he is asked again.
    if (!accepted && run.asked.get(seq) === asked && this.mayGo(run)) {
      this.close(run, seq);
      this.ask(run, asked.params);
    }
    return { accepted };
  }
}

const unknownRun = (): never => {
  throw new RunnerError("unknown", "This computer doesn't have that run.");
};

const same = (one: unknown, other: unknown) => JSON.stringify(one) === JSON.stringify(other);

/** What he was told about the changes and their tests is still so. */
const holdsFor = ({ mark, tests }: Asking, { changes }: Found) => changes?.mark === mark && changes.tests === tests;

/** Its last turn ended without the agent's doing, or its helper did while the agent had something. */
const cutOff = ({ outcome, sent, queued }: Standing) => (outcome === undefined || outcome === "crashed") && (sent || !queued);

/** Words of his haven't been given to its task yet. */
const waiting = ({ journal }: Run) => journal.saved.said.some(({ given }) => !given);

const messageOf = (error: unknown) => (error instanceof Error ? error.message : "");

/** The same, for him to read. */
const whyOf = (error: unknown) => (error instanceof ProtocolError ? String(error.extra.detail ?? error.message) : "Something went wrong on this computer.");
