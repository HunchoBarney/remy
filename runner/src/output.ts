/**
 * What a command printed, as the computer that ran it keeps it and shows it. Nothing here knows about a run or a disk, so
 * his Mac uses it too.
 */

/** The most kept of one command: its first half from the start, the rest from the end. */
export const KEPT = 64_000;
const HIDDEN = "[hidden]";

/** Takes known secrets out of text that comes in pieces, also one that is split between two of them. */
export class Mask {
  private readonly secrets: string[];
  /** The end of what came so far, while it could be the start of a secret. */
  private held = "";

  /** A short one would hide ordinary words. */
  constructor(secrets: Iterable<string>) { this.secrets = [...new Set(secrets)].filter((secret) => secret.length >= 8).sort((a, b) => b.length - a.length); }

  add(text: string): string {
    let all = this.held + text;
    for (const secret of this.secrets) all = all.replaceAll(secret, HIDDEN);
    let keep = 0;
    for (const secret of this.secrets) {
      for (let length = Math.min(secret.length - 1, all.length); length > keep; length--) if (all.endsWith(secret.slice(0, length))) keep = length;
    }
    this.held = all.slice(all.length - keep);
    return all.slice(0, all.length - keep);
  }
  end(): string {
    const rest = this.held;
    this.held = "";
    return rest;
  }
}

/** One command's output as it comes: known secrets out first, then no more than `KEPT` of it. */
export class Printed {
  private readonly mask: Mask;
  private first = "";
  private last = "";
  /** Everything it printed, also what isn't kept. */
  length = 0;

  constructor(secrets: Iterable<string>) { this.mask = new Mask(secrets); }

  add(text: string): void { this.keep(this.mask.add(text)); }
  end(): this { this.keep(this.mask.end()); return this; }
  get text(): string { return join(this.first, this.last, this.length); }

  private keep(text: string): void {
    const room = Math.max(0, KEPT / 2 - this.first.length);
    this.first += text.slice(0, room);
    this.last = (this.last + text.slice(room)).slice(-KEPT / 2);
    this.length += text.length;
  }
}

/** The same for output that is all there. */
export function clip(text: string): string {
  return text.length <= KEPT ? text : join(text.slice(0, KEPT / 2), text.slice(-KEPT / 2), text.length);
}

function join(first: string, last: string, length: number): string {
  const out = length - first.length - last.length;
  return out > 0 ? `${first}\n… ${out.toLocaleString("en-US")} characters left out …\n${last}` : first + last;
}

/** The command itself, when an engine says which shell it gave it to: `/bin/zsh -lc 'npm test'`. */
export function bare(command: string): string {
  const quoted = /^(?:\/\S*\/)?(?:ba|z|da)?sh -l?c (.+)$/s.exec(command)?.[1];
  if (quoted === undefined) return command;
  const part = /'([^']*)'|"((?:[^"\\]|\\.)*)"|\\(.)|([^\s'"\\]+)/sy;
  let word = "";
  while (part.lastIndex < quoted.length) {
    const found = part.exec(quoted);
    // More than one word: the rest are arguments, so what it is given isn't all of it.
    if (!found) return command;
    word += found[1] ?? found[2]?.replace(/\\([$`"\\\n])/g, (_, one: string) => (one === "\n" ? "" : one)) ?? found[3] ?? found[4];
  }
  return word;
}

// Colors, cursor moves, window titles, and every control character but the tab, the line end and the return.
const CODES = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[P_^X][^\x1b]*\x1b\\|[\x1b\x9b][[()#;?]*(?:\d{1,4}(?:[;:]\d{0,4})*)?[\dA-PR-TZcf-nq-uy=><~]/g;
const CONTROLS = /[\0-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g;

/** As it would read on paper: no terminal codes, and a line that was written over shows what it ended as. */
export function plain(text: string): string {
  // By line, since one pattern for all of it takes minutes on a long line.
  return text.replace(CODES, "").replace(CONTROLS, "").split("\n").map((line) => line.split("\r").findLast(Boolean) ?? "").join("\n");
}
