import { RunnerError } from "../../../../../runner/src/protocol.ts";
import type { Journal } from "./journal.ts";

type Steps = Journal["steps"];
type Read = (id: string) => Promise<string | undefined>;
/** What one answer about all commands holds, which is one part of the Brain's too, how many are read at once, and for how long. */
const PRINTED_CHARS = 200_000;
const PRINTED_AT_ONCE = 8;
const PRINTED_MS = 8_000;

const kept = (text: string | undefined): string => {
  if (text === undefined) throw new RunnerError("failed", "This computer doesn't have this any more.");
  return text;
};

/** What one step printed or changed. The engine has it, and nothing of it is kept here. */
export const readOne = async (steps: Steps, read: Read, seq: number): Promise<{ text: string; truncated: boolean }> => {
  const step = steps.get(seq);
  if (!step) throw new RunnerError("unknown", "This computer didn't keep more about this.");
  return { text: kept(await read(step.id)), truncated: false };
};

/** What every command before event `offset` printed, the newest first. */
export const readAll = async (steps: Steps, read: Read, offset: number): Promise<{ text: string; truncated: boolean; next?: number }> => {
  const until = Date.now() + PRINTED_MS;
  const left = [...steps].filter(([seq, { command }]) => command && (offset === 0 || seq < offset)).reverse();
  let text = "";
  let next: number | undefined;
  for (let at = 0; at < left.length; at += PRINTED_AT_ONCE) {
    if (next !== undefined && Date.now() > until) return { text, truncated: true, next };
    const lines = await Promise.all(left.slice(at, at + PRINTED_AT_ONCE).map(async ([seq, { id }]) => {
      const what = await read(id).then((shown) => ({ text: kept(shown) })).catch((error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }));
      return [seq, `${JSON.stringify({ step: `e${seq}`, ...what })}\n`] as const;
    }));
    for (const [seq, line] of lines) {
      if (next !== undefined && text.length + line.length > PRINTED_CHARS) return { text, truncated: true, next };
      text += line;
      next = seq;
    }
  }
  return { text, truncated: false };
};
