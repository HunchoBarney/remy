import type { Journal } from "./journal.ts";

/** How long the words of a message are gathered before they go out together. */
const EVERY_MS = 250;
/** The Brain takes no more than this at once. */
const PART_CHARS = 16_000;
/** More of a message than this isn't shown before it is finished. */
const SHOWN_CHARS = 64_000;

/** What there is of a message that isn't finished. */
export interface Unfinished {
  readonly id: string;
  readonly text: string;
}

/**
 * The messages that a run's agent hasn't finished. The newest is shown while it is written, and all are on disk, both a few
 * times a second. Only what the agent says to him comes here, never a file, a diff or what a command printed.
 */
export class Writing {
  private readonly parts: Map<string, string>;
  private readonly journal: Journal;
  /** Each part says where in the message it begins, so one that comes again changes nothing. */
  private readonly send: (part: { readonly from: number; readonly text: string }) => void;
  private readonly guard: (work: () => void) => void;
  private shown: { readonly id: string; readonly to: number } | undefined;
  private timer: NodeJS.Timeout | undefined;

  constructor(journal: Journal, send: Writing["send"], guard: Writing["guard"]) {
    this.journal = journal;
    this.send = send;
    this.guard = guard;
    this.parts = new Map(journal.saved.writing?.map(({ id, text }) => [id, text]));
  }

  private get left(): readonly Unfinished[] {
    return [...this.parts].map(([id, text]) => ({ id, text }));
  }

  /** There is more of one. */
  add(id: string, text: string) {
    // A finished one is told whole, before its last words come here.
    if (this.journal.told.has(id)) return;
    this.parts.set(id, (this.parts.get(id) ?? "") + text);
    this.timer ??= setTimeout(() => {
      this.timer = undefined;
      this.show();
      this.guard(() => this.journal.save({ writing: this.left }));
    }, EVERY_MS).unref();
  }

  /** The Brain may not have what it was sent. */
  again() {
    this.shown = undefined;
    this.show();
  }

  /** Sends what the newest one has beyond what was shown. */
  private show() {
    const newest = this.left.at(-1);
    if (!newest) return;
    const text = newest.text.slice(0, SHOWN_CHARS);
    if (text.trim() === "") return;
    let from = this.shown?.id === newest.id ? this.shown.to : 0;
    while (from < text.length) {
      let to = Math.min(from + PART_CHARS, text.length);
      // Half of a character that takes two can't be sent.
      if (/[\uD800-\uDBFF]/.test(text[to - 1]!)) to--;
      if (to === from) break;
      this.send({ from, text: text.slice(from, to) });
      from = to;
    }
    this.shown = { id: newest.id, to: from };
  }

  /** It is finished. One that ends without any words is taken back. */
  finish(id: string, text: string) {
    this.parts.delete(id);
    if (this.shown?.id !== id) return;
    this.shown = undefined;
    if (text.trim() === "") this.send({ from: 0, text: "" });
  }

  /** Nothing more comes. Whatever ended it, he keeps what the agent had written by then. */
  keep() {
    for (const { id, text } of this.left) if (text.trim() !== "" && !this.journal.told.has(id)) this.journal.add("text", { id, text });
    this.parts.clear();
    this.shown = undefined;
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.journal.saved.writing) this.journal.save({ writing: undefined });
  }
}
