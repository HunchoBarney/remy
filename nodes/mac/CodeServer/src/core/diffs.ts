import { randomInt } from "node:crypto";
import { RunnerError } from "../../../../../runner/src/protocol.ts";

/** How much of a diff goes at once. */
const DIFF_CHARS = 200_000;
/** Offsets into one that is read in parts have the number of that reading above this. */
const READING = 2 ** 32;
/** How long the rest of one is kept for who reads it. */
const DIFF_KEPT_MS = 60_000;
/** Each would take seven bytes on its way, and a part has to fit one line. */
const CONTROL = /[\0-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

/** Hands out what a task has changed. A long one goes in parts, all cut from the same text as the first one, which `next` names. */
export class Diffs {
  /** Long ones that are being read, each as it was when its reading began. */
  private readonly shown = new Map<number, { readonly work: string; readonly text: string; readonly timer: NodeJS.Timeout }>();
  private readonly over: () => void;

  /** `over` hears when nobody reads one any more. */
  constructor(over: () => void) {
    this.over = over;
  }

  get open() {
    return this.shown.size > 0;
  }

  async read(work: string, offset: number, now: () => Promise<string>): Promise<{ text: string; truncated: boolean; next?: number }> {
    const from = offset % READING;
    let reading = Math.floor(offset / READING);
    while (offset === 0 && (reading === 0 || this.shown.has(reading))) reading = randomInt(1, 2 ** 20);
    const kept = this.shown.get(reading);
    if (offset > 0 && kept?.work !== work) throw new RunnerError("failed", "These changes may be different now. Open them again.");
    const text = kept?.text ?? (await now()).replace(CONTROL, "\uFFFD");
    const end = from + DIFF_CHARS;
    if (text.length <= DIFF_CHARS) return { text, truncated: false };
    clearTimeout(this.shown.get(reading)?.timer);
    // Also after the last part, which may be asked for again.
    const timer = setTimeout(() => {
      this.shown.delete(reading);
      this.over();
    }, DIFF_KEPT_MS).unref();
    this.shown.set(reading, { work, text, timer });
    return { text: text.slice(from, end), truncated: text.length > end, next: reading * READING + end };
  }
}
