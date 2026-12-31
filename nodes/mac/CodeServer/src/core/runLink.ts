import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { RunnerCommand, RunnerOutbound } from "../../../../../brain/src/core-contract.ts";
import { CoreWire } from "../../../../../runner/src/core-wire.ts";
import { PROTOCOL, RunnerError, type Command, type Down, type Folder } from "../../../../../runner/src/protocol.ts";
import { SentFiles } from "./files.ts";
import type { Host } from "./host.ts";
import type { CodexRoute } from "../plan.ts";
import { messageOf, type Run } from "./run.ts";

const ENGINE = "codex";
const ANSWER_MS = 20_000;
const ANSWER_MAX_MS = 320_000;
/** How soon one hello may follow another. */
const HELLO_GAP_MS = 1_000;
const REPORTS = 200;
const REPORTS_CHARS = 256 * 1024;

interface Context {
  readonly root: string;
  readonly shown: string;
  readonly host: Host;
  readonly runs: ReadonlyMap<string, Run>;
  readonly send: (text: string) => void;
  readonly perform: (command: Command) => unknown;
  readonly ready: (connected: boolean) => void;
}

export class RunLink {
  private readonly context: Context;
  private readonly wire: CoreWire;
  /** What he sent to work here. */
  readonly files: SentFiles;
  info: { readonly name: string; readonly folders: Folder[] } | undefined;
  /** The app lets him merge from the Brain. */
  merges = false;
  /** Its link to the Brain is there. */
  linked = false;
  /** The Brain has answered hello, so reports may go. */
  private welcomed = false;
  private connected = false;
  private reviewEpoch = "";
  private continuing = false;
  private codex: CodexRoute;
  /** The Brain puts live words where they belong. An older one would add all of a message each time it is sent again. */
  private places = false;
  readonly sent = new Map<string, number>();
  private timer: NodeJS.Timeout | undefined;
  private patience = ANSWER_MS;
  private greeted = 0;
  /** Runs that took words since the Brain last said which of its orders nobody has answered. */
  readonly unsure = new Set<string>();
  private readonly missed = new Set<string>();
  readonly unmade = new Set<string>();
  private parts = "";

  constructor(context: Context) {
    this.context = context;
    this.wire = new CoreWire({ engine: ENGINE, planPairs: !!context.host.combine,
      inFlight: (runId) => this.context.runs.get(runId)?.inFlight || undefined,
      spec: (runId) => this.context.runs.get(runId)?.journal.saved.spec });
    this.files = new SentFiles({
      root: join(context.root, "..", "files"),
      shown: context.shown,
      journal: (id) => this.context.runs.get(id)?.journal,
      ask: (message) => {
        for (const said of this.wire.up(message)) this.send(said);
      },
    });
  }

  connect(name: string, folders: Folder[], merges: boolean) {
    this.info = { name, folders };
    this.merges = merges;
    if (!this.linked) this.reviewEpoch = randomUUID();
    this.connected = !this.linked || this.connected;
    this.linked = true;
    this.continuing = false;
    this.parts = "";
    this.patience = ANSWER_MS;
    this.hello();
  }

  disconnect() {
    this.linked = false;
    this.missed.clear();
    this.unmade.clear();
    this.welcomed = false;
    clearTimeout(this.timer);
  }

  planChanged(route: CodexRoute) {
    this.codex = route;
    this.hello();
  }

  review(run: string, stamp: number) {
    if (this.welcomed) this.send({ type: "runner.review", run, stamp });
  }

  live(runId: string, part: { readonly from: number; readonly text: string }) {
    if (this.welcomed && this.places) this.send({ type: "runner.live", run: runId, ...part });
  }

  /** A message from the Brain, in parts when it is too long for one line. */
  receive(text: string, more: boolean): boolean {
    this.parts += text;
    if (more) return false;
    const whole = this.parts;
    this.parts = "";
    if (!this.linked) return false;
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(whole) as Record<string, unknown>;
    } catch {
      this.context.host.log("core: dropped a message that isn't JSON");
      return false;
    }
    const frame = message as RunnerOutbound;
    const receipts = frame.type === "runner.ready" ? frame.receipts ?? [] : [];
    const deliver = (order: RunnerCommand) => {
      if (order.op !== "message") return true;
      const { run, command } = order;
      const owner = this.context.runs.get(run);
      const journal = owner?.journal;
      const spec = journal?.saved.spec;
      const newFolder = spec && !spec.workspace;
      if (this.missed.has(command) || journal?.saved.state === "failed" || owner?.held) {
        receipts.push({ run, command });
        return false;
      }
      const fresh = journal ? newFolder && journal.saved.state === "queued"
        : frame.type === "runner.ready" && frame.commands.some((one) => one.op === "start" && one.run === run && !one.workspace);
      if (!fresh) return true;
      this.unmade.add(run);
      return false;
    };
    if (frame.type === "runner.command" && !deliver(frame.command)) {
      for (const { run, command } of receipts) this.receipt(run, command);
      return true;
    }
    if (frame.type === "runner.ready") {
      this.unmade.clear();
      frame.commands = frame.commands.filter(deliver);
    }
    const { down, up } = this.wire.down(message);
    for (const said of up) this.send(said);
    for (const one of down) this.hear(one, receipts);
    this.arm();
    return true;
  }

  private hear(message: Down, receipts: { run: string; command: string }[]) {
    switch (message.type) {
      case "again":
        return this.hello();
      case "seen":
        return this.acked(message.runId, message.seq);
      case "command":
        return this.take(message);
      case "file":
        return this.files.got(message);
      case "welcome": {
        for (const { journal } of this.context.runs.values()) {
          journal.acked(message.seen[journal.runId] ?? 0);
          this.sent.set(journal.runId, journal.saved.seen);
        }
        // Stops first, and every answer before any report: a run's end mustn't arrive before the news that it took his words.
        const commands = message.commands ?? [];
        this.unsure.clear();
        const stops = commands.filter(({ method }) => method === "run.stop");
        for (const command of [...stops, ...commands.filter((one) => !stops.includes(one))]) this.take(command);
        for (const { run, command } of receipts) this.receipt(run, command);
        this.welcomed = true;
        this.continuing = true;
        this.places = message.live === true;
        const connected = this.connected;
        this.connected = false;
        this.context.ready(connected);
        this.patience = ANSWER_MS;
        for (const run of this.context.runs.values()) {
          this.report(run);
          run.writing.again();
        }
        this.files.again();
        this.context.host.idle();
      }
    }
  }

  private hello() {
    if (!this.linked || !this.info) return;
    this.welcomed = false;
    this.greeted = Date.now();
    const { name, folders } = this.info;
    const runs = [...this.context.runs.values()].flatMap(({ journal }) => (journal.live ? [{ runId: journal.runId, state: journal.saved.state, seq: journal.seq, seen: journal.saved.seen }] : []));
    const runner = { id: "", kind: "mac" as const, name, os: "", arch: "", cpus: 0, memoryMb: 0, parallel: this.context.host.parallel, engines: [ENGINE] };
    for (const said of this.wire.up({ type: "hello", protocol: PROTOCOL, runner, folders, ...(this.merges && { merges: true as const }), files: true, runs })) this.send({ ...said, codex: this.codex, receipts: true, queue_review: true, review_epoch: this.reviewEpoch, ...(this.continuing && { queue_continues: true }) });
    this.arm();
  }

  /**
   * Says hello again when the Brain doesn't answer, when a run's end waits for one, and now and then anyway: neither side
   * can see otherwise that a message was lost, and it may have been his Stop.
   */
  private arm() {
    clearTimeout(this.timer);
    if (!this.linked || !this.info) return;
    const runs = [...this.context.runs.values()];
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
    const journal = this.context.runs.get(runId)?.journal;
    if (!journal || seq <= journal.saved.seen) return;
    journal.acked(seq);
    this.patience = ANSWER_MS;
    if (this.welcomed && [...this.context.runs.values()].every((run) => run.journal.owed.length === 0)) this.context.host.idle();
  }

  private send(message: Record<string, unknown>) {
    if (this.linked) this.context.send(JSON.stringify(message));
  }

  /** Sends what the Brain hasn't been sent of a run, each report on disk already. */
  report(run: Run) {
    if (!this.welcomed) return;
    if (run.journal.saved.state !== "queued" && this.unmade.has(run.journal.runId)) return this.hello();
    if (this.holds(run)) return this.arm();
    const { journal } = run;
    const { runId } = journal;
    const events = journal.owed.filter(({ seq }) => seq > (this.sent.get(runId) ?? 0));
    if (events.length === 0) return;
    let batch: { seq: number; reports: unknown[]; size: number } | undefined;
    const flush = () => batch && this.send({ type: "runner.report", run: runId, seq: batch.seq, reports: batch.reports });
    for (const event of events) {
      for (const { reports } of this.wire.up({ type: "event", event })) {
        if (run.held && event.kind === "state" && (event.data.state === "done" || event.data.state === "failed")) {
          for (const report of reports as Record<string, unknown>[]) report.held = true;
        }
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

  private receipt(run: string, command: string) {
    const taken = this.context.runs.get(run)?.journal.saved.said.some(({ key }) => key === command);
    this.unsure.add(run);
    if (!taken) this.missed.add(command);
    this.send({ type: "runner.accept", command, ...(!taken && { missed: true, error: "This didn't reach the task. Reconnect ChatGPT in Create and send it again." }) });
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
      if (!known) this.context.host.log(`core: ${command.method}: ${messageOf(error)}`);
      reply({ error: { code: known ? error.code : "failed", message: messageOf(error) || "Remy couldn't do that on this computer." } });
    };
    try {
      if (!this.continuing && command.method === "run.start" && "review" in command.params && !this.context.runs.has(command.params.runId))
        throw new RunnerError("refused", "The Mac reconnected. Review the waiting messages again.");
      const result = this.context.perform(command);
      if (result instanceof Promise) result.then((value) => reply({ result: value }), refuse);
      else reply({ result });
    } catch (error) {
      refuse(error);
    }
  }
}
