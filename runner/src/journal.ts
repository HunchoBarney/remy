import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ENDED, type EventKind, type RunEvent, type RunSpec, type RunState } from "./protocol.ts";

interface Saved {
  spec: RunSpec;
  state: RunState;
  /** The last event the Brain has stored. */
  seen: number;
  /** How often the run began, counting restarts of the runner. */
  attempts: number;
  /** The engine's own id for the conversation, to carry on after a restart. */
  session?: string;
  /** What the work branched from, and what of it is committed and pushed. */
  from?: string;
  commit?: string;
  pushed?: string;
  /** Answers already given, by command key. */
  answers: Record<string, unknown>;
}

const ANSWERS_KEPT = 200;

/** One run on disk: `run.json` for where it stands and `events.jsonl`, which is written before an event is sent. */
export class Journal {
  readonly dir: string;
  readonly saved: Saved;
  readonly events: RunEvent[] = [];

  private constructor(dir: string, saved: Saved) {
    this.dir = dir;
    this.saved = saved;
  }

  static create(root: string, spec: RunSpec): Journal {
    const journal = new Journal(join(root, spec.runId), { spec, state: "queued", seen: 0, attempts: 0, answers: {} });
    mkdirSync(join(journal.dir, "logs"), { recursive: true, mode: 0o700 });
    journal.save();
    return journal;
  }

  /** Every run a runner that stopped left behind. One whose files can't be read is skipped, not guessed at. */
  static open(root: string): Journal[] {
    if (!existsSync(root)) return [];
    return readdirSync(root).flatMap((name) => {
      try {
        const journal = new Journal(join(root, name), JSON.parse(readFileSync(join(root, name, "run.json"), "utf8")));
        const file = join(journal.dir, "events.jsonl");
        let torn = false;
        for (const line of existsSync(file) ? readFileSync(file, "utf8").split("\n") : []) {
          if (!line) continue;
          try { journal.events.push(JSON.parse(line)); } catch { torn = true; break; }
        }
        // The log is written first, so it knows better than run.json where a crash left the run.
        const state = journal.events.findLast((event) => event.kind === "state")?.data.state;
        if (state) journal.saved.state = state as RunState;
        // A crash can cut the last line short. It was never sent, so its number is free again.
        if (torn) replace(file, journal.events.map((event) => `${JSON.stringify(event)}\n`).join(""));
        return [journal];
      } catch { return []; }
    });
  }

  get id(): string { return this.saved.spec.runId; }
  get seq(): number { return this.events.length; }
  get ended(): boolean { return ENDED.has(this.saved.state); }

  append(kind: EventKind, data: Record<string, unknown>): RunEvent {
    const event: RunEvent = { runId: this.id, seq: this.seq + 1, at: Date.now(), kind, data };
    appendFileSync(join(this.dir, "events.jsonl"), `${JSON.stringify(event)}\n`, { mode: 0o600 });
    this.events.push(event);
    return event;
  }

  update(change: Partial<Omit<Saved, "spec" | "answers">>): void {
    Object.assign(this.saved, change);
    this.save();
  }

  remember(key: string, answer: unknown): void {
    this.saved.answers[key] = answer;
    const keys = Object.keys(this.saved.answers);
    for (const old of keys.slice(0, Math.max(0, keys.length - ANSWERS_KEPT))) delete this.saved.answers[old];
    this.save();
  }

  log(name: string): string { return join(this.dir, "logs", `${name.replaceAll(" ", "_")}.log`); }

  delete(): void { rmSync(this.dir, { recursive: true, force: true, maxRetries: 5 }); }

  private save(): void { replace(join(this.dir, "run.json"), JSON.stringify(this.saved)); }
}

/** Never leaves half a file behind. */
function replace(file: string, text: string): void {
  writeFileSync(`${file}.next`, text, { mode: 0o600 });
  renameSync(`${file}.next`, file);
}
