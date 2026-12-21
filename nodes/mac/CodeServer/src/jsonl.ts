import { MAX_LINE_BYTES } from "./protocol.ts";

const NEWLINE = 0x0a;
const ID_PROBE_BYTES = 4096;

export type Line =
  | { readonly kind: "line"; readonly text: string }
  | { readonly kind: "tooLong"; readonly id: number | undefined };

/** Splits a byte stream into lines, refusing any longer than the limit without buffering it. */
export class LineSplitter {
  private chunks: Buffer[] = [];
  private size = 0;
  private overflowHead: Buffer | undefined;

  private readonly limit: number;

  constructor(limit = MAX_LINE_BYTES) {
    this.limit = limit;
  }

  push(chunk: Buffer): Line[] {
    const lines: Line[] = [];
    let start = 0;
    while (start < chunk.length) {
      const end = chunk.indexOf(NEWLINE, start);
      const piece = chunk.subarray(start, end === -1 ? chunk.length : end);
      this.append(piece);
      if (end === -1) break;
      lines.push(this.take());
      start = end + 1;
    }
    return lines;
  }

  /** What is left when the stream ends without a final newline. */
  finish(): Line[] {
    return this.size === 0 && this.overflowHead === undefined ? [] : [this.take()];
  }

  private append(piece: Buffer) {
    if (this.overflowHead !== undefined) return;
    if (this.size + piece.length > this.limit) {
      this.overflowHead = Buffer.concat([...this.chunks, piece]).subarray(0, ID_PROBE_BYTES);
      this.chunks = [];
      this.size = 0;
      return;
    }
    this.chunks.push(piece);
    this.size += piece.length;
  }

  private take(): Line {
    const head = this.overflowHead;
    const text = Buffer.concat(this.chunks).toString("utf8");
    this.chunks = [];
    this.size = 0;
    this.overflowHead = undefined;
    if (head !== undefined) return { kind: "tooLong", id: probeId(head.toString("utf8")) };
    return { kind: "line", text };
  }
}

/** The request id of a line too long or too broken to parse, when it is plainly visible. */
export const probeId = (text: string): number | undefined => {
  const match = /"id"\s*:\s*(-?\d{1,15})\s*[,}]/.exec(text);
  return match ? Number(match[1]) : undefined;
};

const byteLength = (value: string) => Buffer.byteLength(value, "utf8");

/** Cuts a string to at most `bytes` UTF-8 bytes without splitting a character. */
export const truncateUtf8 = (value: string, bytes: number): string => {
  if (byteLength(value) <= bytes) return value;
  const cut = Buffer.from(value, "utf8").subarray(0, Math.max(0, bytes)).toString("utf8");
  return cut.endsWith("\uFFFD") ? cut.slice(0, -1) : cut;
};

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

const longestString = (value: Json, path: (string | number)[] = []): { path: (string | number)[]; length: number } | undefined => {
  if (typeof value === "string") return { path, length: byteLength(value) };
  if (value === null || typeof value !== "object") return undefined;
  let best: { path: (string | number)[]; length: number } | undefined;
  for (const [key, entry] of Array.isArray(value) ? value.entries() : Object.entries(value)) {
    const found = longestString(entry, [...path, key]);
    if (found && (!best || found.length > best.length)) best = found;
  }
  return best;
};

/**
 * Serializes one protocol message as a line no longer than the limit. Oversized
 * messages lose text from their longest string fields and gain `truncated:true`.
 */
export const encodeLine = (message: Record<string, unknown>, limit = MAX_LINE_BYTES): string => {
  let text = JSON.stringify(message);
  if (byteLength(text) <= limit) return text + "\n";
  const copy = structuredClone(message) as { [key: string]: Json };
  const holder = (copy.params ?? copy.result ?? copy) as { [key: string]: Json };
  holder.truncated = true;
  for (let guard = 0; guard < 64; guard++) {
    text = JSON.stringify(copy);
    const excess = byteLength(text) - limit;
    if (excess <= 0) return text + "\n";
    const target = longestString(holder);
    if (!target || target.path.length === 0) break;
    let parent: Json = holder;
    for (const key of target.path.slice(0, -1)) parent = (parent as Record<string, Json>)[key as string] as Json;
    const last = target.path.at(-1)! as string;
    const current = (parent as Record<string, string>)[last]!;
    (parent as Record<string, Json>)[last] = truncateUtf8(current, target.length - excess - 64);
  }
  return JSON.stringify({ ...("id" in message ? { id: message.id } : {}), error: { code: "unavailable", message: "Reply too large." } }) + "\n";
};
