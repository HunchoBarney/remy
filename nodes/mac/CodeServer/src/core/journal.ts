import { appendFileSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { readJournal, writeJournal } from "./journalWrite.ts";
import { join } from "node:path";
import type { LocalCopy } from "./localCopies.ts";
import type { MergeOffer } from "../harness/merge.ts";
import type { Offer } from "../harness/publish.ts";
import { ENDED, checkRunId, type EventKind, type FileRef, type FolderSpec, type RunEvent, type RunState } from "../../../../../runner/src/protocol.ts";

/** What there is of a message that isn't finished. */
export interface Unfinished {
  readonly id: string;
  readonly text: string;
}

/** A pull request as GitHub has it. */
export interface Pull {
  readonly url: string;
  readonly title: string;
  readonly state: "draft" | "open" | "merged" | "closed";
  readonly head: string;
}

/** What he wrote to a run that was going, by the Brain's name for it. */
export interface Said {
  readonly key: string;
  readonly text: string;
  /** What he sent with it. */
  readonly files?: readonly FileRef[];
  /** The running turn wouldn't take it, so it goes as one of its own. */
  readonly queue?: true;
  /** The task has it, and keeps it from here on. */
  readonly given?: true;
}

export const saidCommand = ({ key, queue }: Said) => `core:${key}${queue ? ":own" : ""}`;

/** The question whether to publish what a run did. His yes is on disk before the Brain hears that it came, and is for `offer` alone. */
export interface Asking {
  readonly state: "asked" | "yes";
  /** Its request's number. */
  readonly seq: number;
  readonly offer: Offer;
  /** What the task had changed then, and what he was told about his tests of that. */
  readonly mark: string;
  readonly tests: string;
  /** His yes came while it was being looked up whether this still holds, so that is compared before anything goes out. */
  readonly check?: true | undefined;
  /** Something of it may have gone out. */
  readonly sent?: true;
  /** How often it was tried, by every helper together. */
  readonly tries?: number;
  /** He did something of his own there since his yes, so what is there then is looked at again. */
  readonly newer?: true;
}

/** What became of his yes to that request. It is on disk before any of it is told, so a crash meanwhile changes nothing. */
export interface Came {
  readonly state: "came";
  readonly seq: number;
  readonly pull?: Pull;
  /** Why it isn't what he said yes to. */
  readonly why?: string;
  readonly newer?: true;
}

/** A run that only merges one pull request, after his yes to exactly what it is then. It never has a turn. */
export interface Merging {
  readonly url: string;
  /** The task whose pull request it is, by the first run in it. */
  readonly work: string;
  /** `over` once his answer or anything else ended it before a yes. His yes is on disk before the Brain hears that it came. */
  readonly state: "new" | "asked" | "yes" | "over";
  /** Its request's number. */
  readonly seq?: number;
  readonly offer?: MergeOffer;
  /** How often it was tried, by every helper together. */
  readonly tries?: number;
  /** The merge may have gone out, and its answer isn't here. No other one goes out from then on. */
  readonly sent?: boolean;
  /** What became of it. It is on disk before any of it is told, so a crash meanwhile changes nothing. */
  readonly came?: Pick<Came, "pull" | "why">;
}

export interface Saved {
  readonly localCopies?: Readonly<Record<string, LocalCopy>> | undefined;
  readonly at: number;
  /** Missing for a run that was stopped before it ever came here, and for one that merges. */
  readonly spec?: FolderSpec;
  readonly state: RunState;
  /** The last report the Brain has. */
  readonly seen: number;
  readonly said: readonly Said[];
  /** Its first message is with the task. */
  readonly started?: true;
  /** He stopped it. Nothing of it begins any more. */
  readonly stopping?: true;
  /** The opening of Remy that it last worked in. */
  readonly app?: string | undefined;
  /** It was cut off, and the agent hasn't been told yet. */
  readonly cut?: boolean;
  /** It ended because Remy closed. These words of his never reached the agent, and go with the next run there. */
  readonly left?: readonly string[] | undefined;
  /** The turns that the first of those had, one each. */
  readonly leftTurns?: readonly string[];
  readonly leftFrom?: Readonly<Record<string, readonly string[]>> | undefined;
  readonly pinnedLeft?: { readonly words: readonly string[]; readonly turnId: string } | undefined;
  readonly pinRefused?: true;
  /** The turns those waited for in the task, which may still have them. */
  readonly taken?: readonly string[];
  /** What the agent was writing when this was last saved. */
  readonly writing?: readonly Unfinished[] | undefined;
  /** How often it went on after it was cut off. */
  readonly attempts: number;
  /** What it was told ahead of his words. */
  readonly gave?: string;
  /** Tells apart what its task had changed when the Brain was last told. */
  readonly mark?: string | null;
  readonly verification?: string;
  /** What it was told then about his tests of that. */
  readonly tests?: string;
  /** Something may be different since then. */
  readonly stale?: boolean;
  /** The Brain was told all that it changed and used. */
  readonly counted?: true;
  /** `over` once it was published, refused or couldn't be asked. The next turn may ask again. */
  readonly publish?: Asking | Came | { readonly state: "over" } | undefined;
  readonly merge?: Merging;
}

/**
 * One run of the Brain's on disk: `run.json` says where it stands, `events.jsonl` has what it reports, each written before it
 * is sent. A run that has ended stays, so that a repeated start does nothing, until its thread is deleted.
 */
export class Journal {
  readonly runId: string;
  saved: Saved;
  /** The last event's number. */
  seq = 0;
  /** What the Brain doesn't have yet. */
  owed: RunEvent[] = [];
  /** Requests that nothing has closed, by their event's number. */
  readonly open = new Set<number>();
  /** What the engine calls the things it reported, which it can tell again after a crash. */
  readonly told = new Set<unknown>();
  /** What he can open, by its event's number: the engine's name for it, and whether it is a command. */
  readonly steps = new Map<number, { readonly id: string; readonly command: boolean }>();
  /** Those that nothing has ended, by that name. */
  readonly begun = new Map<string, { readonly seq: number; readonly title: string }>();
  /** The last thing the agent said. */
  words = "";
  checkout: { workspace: string; folder: string; head: string | null } | undefined;
  private readonly folder: string;

  private committed: string | undefined;

  private constructor(folder: string, runId: string, saved: Saved, creating = false) {
    this.committed = creating ? undefined : JSON.stringify(saved);
    this.folder = folder;
    this.runId = runId;
    this.saved = saved;
  }

  static create(root: string, runId: string, spec?: FolderSpec, merge?: Merging): Journal {
    const folder = join(root, checkRunId(runId));
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const journal = new Journal(folder, runId, { at: Date.now(), ...(spec && { spec }), ...(merge && { merge }), state: "queued", seen: 0, said: [], attempts: 0 }, true);
    journal.save({});
    return journal;
  }

  /** The runs an earlier helper had, oldest first. One whose files can't be read is left alone. */
  static all(root: string): Journal[] {
    let names: string[];
    try {
      names = readdirSync(root);
    } catch {
      return [];
    }
    return names
      .flatMap((name) => {
        try {
          const folder = join(root, name);
          const bytes = readJournal(folder);
          if (!bytes) return [];
          const journal = new Journal(folder, name, JSON.parse(bytes.toString()) as Saved);
          journal.read();
          return [journal];
        } catch {
          return [];
        }
      })
      .sort((a, b) => a.saved.at - b.saved.at);
  }

  static forFiles(root: string, current: (id: string) => Journal | undefined) {
    const journals: Journal[] = [];
    const info = lstatSync(root, { throwIfNoEntry: false });
    if (!info) return journals;
    if (!info.isDirectory()) throw new Error("The task records are unavailable.");
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      const run = entry.name;
      if (!entry.isDirectory() || !/^run_[0-9a-f-]{36}$/.test(run)) continue;
      const live = current(run);
      if (live) {
        journals.push(live);
        continue;
      }
      const folder = join(root, run);
      const bytes = readJournal(folder);
      if (!bytes) continue;
      const saved = JSON.parse(bytes.toString()) as Saved;
      if (saved.spec?.runId === run && saved.localCopies) journals.push(new Journal(folder, run, saved));
    }
    return journals;
  }

  get ended() {
    return ENDED.has(this.saved.state);
  }

  /** It works, or has something to say. */
  get live() {
    return !this.ended || this.owed.length > 0;
  }

  setCopy(id: string, proof: LocalCopy | undefined) {
    const localCopies = { ...this.saved.localCopies };
    if (proof) localCopies[id] = proof;
    else delete localCopies[id];
    this.save({ localCopies: Object.keys(localCopies).length ? localCopies : undefined });
  }

  save(change: Partial<Saved>) {
    const { at, spec, ...rest } = { ...this.saved, ...change };
    const saved = { at, ...(spec && { spec: Object.assign({ runId: spec.runId }, spec) }), ...rest };
    this.committed = writeJournal(this.folder, this.committed, saved, "localCopies" in change);
    this.saved = saved;
  }

  add(kind: EventKind, data: Record<string, unknown>): RunEvent {
    const event = { runId: this.runId, seq: this.seq + 1, at: Date.now(), kind, data };
    // A line that a crash cut short ends here, and spoils nothing but itself.
    appendFileSync(join(this.folder, "events.jsonl"), `\n${JSON.stringify(event)}`, { mode: 0o600 });
    this.note(event);
    if (event.seq > this.saved.seen) this.owed.push(event);
    if (kind === "state" && data.state !== "queued") this.save({ state: data.state as RunState });
    return event;
  }

  /** The Brain has everything up to this one. */
  acked(seq: number) {
    if (seq <= this.saved.seen) return;
    // It can have more than this disk kept. Numbers it knows would be passed over, so the next ones come after them.
    this.seq = Math.max(this.seq, seq);
    this.owed = this.owed.filter((event) => event.seq > seq);
    this.save({ seen: seq });
  }

  remove() {
    rmSync(this.folder, { recursive: true, force: true });
  }

  /** The turn is over, and nothing more is heard of what still went on in it. */
  endSteps(ok: boolean) {
    for (const { seq, title } of [...this.begun.values()]) this.add("step", { of: seq, title, ok, ...(!ok && { cut: true }) });
  }

  private note({ seq, kind, data }: RunEvent) {
    this.seq = Math.max(this.seq, seq);
    if (data.id !== undefined) this.told.add(data.id);
    if (kind === "step" && data.started === true) {
      const id = String(data.id);
      this.steps.set(seq, { id, command: data.command !== undefined });
      this.begun.set(id, { seq, title: String(data.title) });
    }
    if (kind === "step" && data.of !== undefined) this.begun.delete(this.steps.get(Number(data.of))?.id ?? "");
    if (kind === "state" && data.state === "done" && data.checkout) this.checkout = data.checkout as Journal["checkout"];
    if (kind === "text" && data.from !== "me") this.words = String(data.text);
    if (kind === "request") this.open.add(seq);
    if (kind === "answered") this.open.delete(Number(String(data.requestId).split(".").at(-1)));
  }

  private read() {
    this.seq = this.saved.seen;
    let text = "";
    try {
      text = readFileSync(join(this.folder, "events.jsonl"), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    for (const line of text.split("\n")) {
      let event: RunEvent;
      try {
        event = JSON.parse(line) as RunEvent;
      } catch {
        continue;
      }
      this.note(event);
      if (event.seq > this.saved.seen) this.owed.push(event);
      // It may have ended right before `run.json` could say so.
      if (event.kind === "state" && event.data.state !== "queued") this.saved = { ...this.saved, state: event.data.state as RunState };
    }
  }
}
