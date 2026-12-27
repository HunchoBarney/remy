import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { LocalCopy } from "./pc-copy.ts";
import { ENDED, type EventKind, type FileRef, type RunEvent, type RunSpec, type RunState } from "./protocol.ts";

/** Something he said, with what he sent along. */
export interface Words { text: string; files?: FileRef[] }

interface Saved {
  localCopies?: Record<string, LocalCopy>;
  spec: RunSpec;
  state: RunState;
  /** The last event the Brain has stored. */
  seen: number;
  /** How often the run began, counting restarts of the runner. */
  attempts: number;
  /** The engine's own id for the conversation, to carry on after a restart. */
  session?: string;
  /** The context this run gave that conversation. */
  gave?: string;
  /** What the person added while it ran, by command key. A restart may lose what the engine didn't get to. */
  said?: ({ key: string } & Words)[];
  /** The engine's summary, once it is done. What is left is to check and deliver the work. */
  summary?: string;
  /** What the work branched from, and what of it is committed and pushed. */
  from?: string;
  commit?: string;
  pushed?: string;
  /** Its thread is gone, so nothing its commands print is kept any more, though its work still is. */
  forgotten?: true;
}

/** One run on disk: `run.json` for where it stands and `events.jsonl`, which is written before an event is sent. */
export class Journal {
  readonly dir: string;
  readonly saved: Saved;
  readonly events: RunEvent[] = [];
  /** How many bytes are kept of what each command printed, by the number of the event it began with. */
  readonly printed = new Map<number, number>();

  private constructor(dir: string, saved: Saved) {
    this.dir = dir;
    this.saved = saved;
  }

  static create(root: string, spec: RunSpec): Journal {
    const journal = new Journal(join(root, spec.runId), { spec, state: "queued", seen: 0, attempts: 0 });
    mkdirSync(journal.dir, { recursive: true, mode: 0o700 });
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
        for (const name of existsSync(join(journal.dir, "printed")) ? readdirSync(join(journal.dir, "printed")) : []) {
          if (name.endsWith(".txt")) journal.printed.set(parseInt(name), statSync(join(journal.dir, "printed", name)).size);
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

  setCopy(id: string, proof: LocalCopy | undefined): void {
    const copies = { ...this.saved.localCopies };
    if (proof) copies[id] = proof;
    else delete copies[id];
    const localCopies = Object.keys(copies).length ? copies : undefined;
    replace(join(this.dir, "run.json"), JSON.stringify({ ...this.saved, localCopies }), true);
    this.saved.localCopies = localCopies;
  }

  update(change: Partial<Omit<Saved, "spec">>): void {
    Object.assign(this.saved, change);
    this.save();
  }

  /** Keeps what a command printed: only for the user the runner runs as, and outside the clone, where the agent's Git can't add it. */
  print(seq: number, text: string): void {
    if (this.saved.forgotten) return;
    mkdirSync(join(this.dir, "printed"), { recursive: true, mode: 0o700 });
    replace(this.printedFile(seq), text);
    this.printed.set(seq, Buffer.byteLength(text));
  }
  readPrinted(seq: number): string { return readFileSync(this.printedFile(seq), "utf8"); }
  dropPrinted(seq: number): void {
    rmSync(this.printedFile(seq), { force: true });
    this.printed.delete(seq);
  }
  /** Deletes what its commands and checks printed, and keeps nothing more of it. */
  forget(): void {
    this.update({ forgotten: true });
    // An older runner kept some of it in logs.
    for (const name of ["printed", "logs"]) rmSync(join(this.dir, name), { recursive: true, force: true, maxRetries: 5 });
    this.printed.clear();
  }
  private printedFile(seq: number): string { return join(this.dir, "printed", `${seq}.txt`); }

  delete(): void { rmSync(this.dir, { recursive: true, force: true, maxRetries: 5 }); }

  private save(): void { replace(join(this.dir, "run.json"), JSON.stringify(this.saved)); }
}

/** Never leaves half a file behind. */
export function replace(file: string, text: string, flush = false): void {
  writeFileSync(`${file}.next`, text, { mode: 0o600, flush });
  renameSync(`${file}.next`, file);
}
