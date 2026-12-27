import type { CoreFile, FileRef, Run } from "../core-contract.ts";
import { decode } from "../phone/audio.ts";
import { untrusted } from "../untrusted.ts";
import { BRAIN_RUNNER, isActive } from "./states.ts";
import { firstLine } from "./line.ts";
import { CoreError, type CoreStore } from "./store.ts";

/**
 * The pictures and files he sends agents. This file is all there is to where they are kept and for how long: in the home's own storage, until he
 * removes the file or deletes the thread or goal it was sent to (docs/core-protocol.md, "Files").
 */
export const CORE_FILES = "core.files.v1";
const MB = 1024 * 1024;
export const MAX_FILES = 10;
export const MAX_PICTURE = 10 * MB;
export const MAX_FILE = 25 * MB;
/** All of a home's files together. */
export const MAX_KEPT = 1024 * MB;
/** A home's storage ends at 10 GB. The last of it is for his messages and everything else. */
const MAX_HOME = 9 * 1024 * MB;
/** One part, as bytes. Its base64 fits a message the Mac takes, and every part but the last divides by 3, so joined parts are still base64. */
export const PART = 480 * 1024;
/** How long an upload waits for its message. */
const WAIT_MS = 24 * 60 * 60 * 1000;
/** What Remy and the bots on the Brain can read. A longer text belongs with an agent that has it as a file. */
export const MAX_READ_TEXT = 200 * 1024;
/** The most of the pictures in a conversation that goes into one model call, newest first. */
const MAX_CALL = 12 * MB;

/** What is left for an agent of a message that had only files. */
const TAKEN_BACK = "(He sent only files here, without a word, and removed them again.)";
/** What a thread or run that was named after a file is called once he removed that. */
const REMOVED = "Removed file";

export const isPicture = (type: string) => /^image\/(?:png|jpeg|gif|webp)$/.test(type);
export const sized = (bytes: number) => (bytes >= MB ? `${(bytes / MB).toFixed(bytes < 10 * MB ? 1 : 0).replace(/\.0$/, "")} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`);

/** What the first bytes say it is. Its name and what the sender calls it can say anything. */
function pictureIn(bytes: Uint8Array): string | undefined {
  const text = String.fromCharCode(...bytes.subarray(0, 12));
  if (text.startsWith("\x89PNG\r\n\x1a\n")) return "image/png";
  if (text.startsWith("\xff\xd8\xff")) return "image/jpeg";
  if (/^GIF8[79]a/.test(text)) return "image/gif";
  if (/^RIFF[^]{4}WEBP/.test(text)) return "image/webp";
  return undefined;
}

function isText(bytes: Uint8Array): boolean {
  if (bytes.includes(0)) return false;
  try { return Boolean(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes, { stream: true })); } catch { return false; }
}

export interface Part { file: string; name: string; type: string; size: number; at: number; data: string }

/** What may happen to files. Each method that changes something belongs inside `store.change`, like those of `Work`. */
export class Files {
  constructor(private readonly store: CoreStore) {}

  private row(id: string): { name: string; type: string; size: number; got: number; text: boolean; claimed: boolean } | undefined {
    const row = this.store.sql.exec("SELECT name, type, size, got, text, claimed FROM core_files WHERE id = ?", id).toArray()[0];
    return row && { name: String(row.name), type: String(row.type), size: Number(row.size), got: Number(row.got), text: Boolean(row.text), claimed: Boolean(row.claimed) };
  }

  removals(logs: readonly string[]): Record<string, number[]> {
    const threads = logs.filter((id) => id.startsWith("thr_"));
    const pending: Record<string, number[]> = Object.fromEntries(threads.map((id) => [id, []]));
    const { sql } = this.store;
    if (!threads.length || !sql.exec("SELECT 1 FROM core_commands WHERE op = 'forget' LIMIT 1").toArray().length) return pending;
    const rows = sql.exec(`SELECT DISTINCT e.log, e.seq FROM core_events e, json_each(e.body, '$.files') f
      WHERE e.log IN (${threads.map(() => "?").join(",")}) AND f.value IN (SELECT run FROM core_commands WHERE op = 'forget')`, ...threads);
    for (const { log, seq } of rows.toArray()) pending[String(log)].push(Number(seq));
    return pending;
  }

  /** How many more bytes of files the home takes. */
  room(): number {
    const kept = Number(this.store.sql.exec("SELECT coalesce(sum(size), 0) AS kept FROM core_files").toArray()[0].kept);
    return Math.max(0, Math.min(MAX_KEPT - kept, MAX_HOME - (this.store.sql.databaseSize ?? 0)));
  }

  /** Keeps one part, and answers how much of the file there is. A part that comes again or too early changes nothing. */
  put({ file, name, type, size, at, data }: Part): number {
    const { sql, now } = this.store;
    const bytes = decode(data);
    const known = this.row(file);
    if (known && (known.size !== size || known.name !== name)) throw new CoreError("invalid", "That is another file.");
    if (known ? known.got !== at : at !== 0) return known?.got ?? 0;
    if (bytes.length !== Math.min(PART, size - at)) throw new CoreError("invalid", `${name} didn't arrive whole. Try again.`);
    if (!known) {
      if (this.store.removed("file", file)) throw new CoreError("not_found", `${name} was removed.`);
      this.sweep();
      const picture = pictureIn(bytes);
      const most = picture ? MAX_PICTURE : MAX_FILE;
      if (size > most) throw new CoreError("limit", `${name} is too big. ${picture ? "A picture" : "A file"} can be up to ${sized(most)}.`);
      const room = this.room();
      if (size > room) throw new CoreError("limit", `There's no room for ${name}. Remy keeps up to 1 GB of files, and ${room < 1024 ? "none of that" : sized(room)} is left. Remove files or delete tasks you no longer need.`);
      sql.exec("INSERT INTO core_files (id, name, type, size, got, text, claimed, at) VALUES (?, ?, ?, ?, 0, ?, 0, ?)",
        file, name, picture ?? (isPicture(type) ? "application/octet-stream" : type), size, isText(bytes) ? 1 : 0, now);
    }
    sql.exec("INSERT INTO core_file_parts (file, at, data) VALUES (?, ?, ?)", file, at, data);
    sql.exec("UPDATE core_files SET got = ? WHERE id = ?", at + bytes.length, file);
    return at + bytes.length;
  }

  /** The message that has them is sent to `parent`, so from now on they are as old as that. */
  claim(ids: readonly string[] = [], parent: string): CoreFile[] {
    return [...new Set(ids)].map((id) => {
      const row = this.row(id);
      if (!row || row.got < row.size) throw new CoreError("not_found", `${row?.name ?? "A file"} didn't arrive whole. Send it again.`);
      if (row.claimed) throw new CoreError("refused", `${row.name} was sent already. Add it again to send it once more.`);
      this.store.sql.exec("UPDATE core_files SET claimed = 1 WHERE id = ?", id);
      return this.store.add("file", { id, parent, name: row.name, type: row.type, size: row.size, text: row.text || undefined });
    });
  }

  /** What to call a message that has only files. */
  name(ids: readonly string[] = []): string | undefined {
    return ids.length ? this.row(ids[0])?.name : undefined;
  }

  /** Why the agent of a run at `runner` can't be given `files`. */
  unfit(runner: string | undefined, files: readonly CoreFile[]): string | undefined {
    if (!files.length) return undefined;
    if (runner === BRAIN_RUNNER) {
      const no = files.find((file) => !this.reads(file));
      return no && `Remy can't open ${no.name} by itself. It reads pictures and text up to ${sized(MAX_READ_TEXT)}. An agent on a computer can take any file.`;
    }
    const where = runner ? this.store.get("runner", runner) : undefined;
    return where?.files ? undefined : `${where?.name ?? "That computer"} can't take files yet. Update Remy there first.`;
  }

  private reads({ type, size, text }: CoreFile): boolean {
    return isPicture(type) || (Boolean(text) && size <= MAX_READ_TEXT);
  }

  /** Those sent to `parent`, in the order he added them. */
  sentTo(parent: string): CoreFile[] {
    return this.store.all("file", { parent }).sort((a, b) => a.created_at - b.created_at);
  }

  /** Those of `ids` that weren't removed. */
  all(ids: readonly string[] = []): CoreFile[] {
    return ids.flatMap((id) => this.store.get("file", id) ?? []);
  }

  /** Everything he sent that is work for `run`. */
  of(run: Run): FileRef[] {
    return this.refs(this.sentFor(run));
  }

  /** `text`, which is all he wrote for `run`. A run is named after a file that came without words, and that name is never a request. */
  words(run: Run, text: string): string {
    if (text || !this.sentFor(run).length || this.of(run).length) return text;
    // The work he starts on an issue still has the issue.
    const begins = run.issue && this.store.all("run", { thread: run.thread }).every(({ created_at }) => created_at >= run.created_at);
    return begins ? "Work on this issue." : TAKEN_BACK;
  }

  /** What `run` was asked, as he is shown it with a question. That stays, so it doesn't have a file's name. */
  asked(run: Run): string {
    return this.store.body(run.id) || (this.of(run).length ? "Only the files he sent" : run.title);
  }

  /** The same as `of`, with those he removed. */
  private sentFor({ id, thread }: Run): string[] {
    const rows = this.store.sql.exec("SELECT body FROM core_events WHERE log = ? AND taker = ? AND json_extract(body, '$.files') IS NOT NULL ORDER BY seq", thread, id).toArray();
    return rows.flatMap(({ body }) => JSON.parse(String(body)).files as string[]);
  }

  refs(ids?: readonly string[]): FileRef[] {
    return this.all(ids).map(({ id, name, type, size }) => ({ id, name, type, size }));
  }

  /** The part from byte `offset`. */
  read(id: string, offset = 0): { data: string; next?: number } {
    const { size, name } = this.store.need("file", id);
    const data = this.store.sql.exec("SELECT data FROM core_file_parts WHERE file = ? AND at = ?", id, offset).toArray()[0]?.data;
    if (data === undefined) throw new CoreError("not_found", `That part of ${name} doesn't exist.`);
    return { data: String(data), ...(offset + PART < size ? { next: offset + PART } : {}) };
  }

  /** The same for a computer, which gets only what was sent to work that is going there. */
  readFor(runner: string, name: string, id: string, offset: number): { data: string; next?: number } {
    const run = this.store.get("run", name);
    if (!run || run.runner !== runner || !isActive(run) || !this.of(run).some((file) => file.id === id)) throw new CoreError("not_found", "That file isn't here any more.");
    this.store.sql.exec("INSERT INTO core_file_readers (file, runner) VALUES (?, ?) ON CONFLICT DO NOTHING", id, runner);
    return this.read(id, offset);
  }

  /** He removes one. Its thread stays, and keeps nothing that was named after it. */
  remove(id: string): void {
    const { store } = this;
    const file = store.get("file", id), thread = file && store.get("thread", file.parent);
    this.drop(id);
    if (!thread) return;
    const [title, preview] = [80, 160].map((length) => firstLine(file.name, length));
    if (thread.title === title || thread.preview === preview) store.set("thread", thread, { ...(thread.title === title && { title: REMOVED }), ...(thread.preview === preview && { preview: REMOVED }) });
    for (const run of store.all("run", { thread: thread.id })) if (run.title === title) store.set("run", run, { title: REMOVED });
  }

  /** Drops one for good, here and on every computer that read it. */
  drop(id: string): void {
    const { store } = this;
    for (const { runner } of store.sql.exec("SELECT runner FROM core_file_readers WHERE file = ?", id).toArray()) {
      if (store.get("runner", String(runner))) store.order(String(runner), { command: crypto.randomUUID(), run: id, op: "forget", files: [id] });
    }
    for (const [table, key] of [["core_file_readers", "file"], ["core_file_parts", "file"], ["core_files", "id"]]) store.sql.exec(`DELETE FROM ${table} WHERE ${key} = ?`, id);
    if (store.get("file", id)) store.remove("file", id);
  }

  /** The thread or plan `parent` was deleted. */
  dropAll(parent: string): void {
    for (const { id } of this.store.all("file", { parent })) this.drop(id);
  }

  /** Drops the uploads no message came for. */
  sweep(): void {
    for (const { id } of this.store.sql.exec("SELECT id FROM core_files WHERE claimed = 0 AND at <= ?", this.store.now - WAIT_MS).toArray()) this.drop(String(id));
  }

  /** When `sweep` has something to do. */
  due(): number {
    const at = this.store.sql.exec("SELECT min(at) AS at FROM core_files WHERE claimed = 0").toArray()[0]?.at;
    return at === null || at === undefined ? Infinity : Number(at) + WAIT_MS;
  }

  /**
   * `items` for a model of the Brain's: each that has `files` gets what is in them. They are never kept with the run, so one that was
   * removed is gone from the next call on. `room` is how much text fits.
   */
  shown(items: readonly unknown[], room: number): unknown[] {
    let left = MAX_CALL, text = room;
    return [...items].reverse().map((item) => {
      const { files, ...message } = item as { files?: string[]; content?: unknown };
      if (!files) return item;
      const parts = files.flatMap((id) => {
        const file = this.store.get("file", id);
        if (!file) return [{ type: "input_text", text: "(A file he sent here was removed.)" }];
        const name = untrusted("file name", file.name);
        if (!this.reads(file)) return [{ type: "input_text", text: `He sent a file you can't open (${file.type.replace(/[^\w/.+-]/g, "")}, ${sized(file.size)}). It is called:\n${name}` }];
        if (isPicture(file.type) ? (left -= file.size) < 0 : (text -= file.size) < 0) return [{ type: "input_text", text: `(A file he sent, left out because the conversation is too long for it. It is called:\n${name})` }];
        const data = this.whole(file);
        return isPicture(file.type)
          ? [{ type: "input_text", text: `A picture he sent, called:\n${name}` }, { type: "input_image", image_url: `data:${file.type};base64,${data}`, detail: "auto" }]
          : [{ type: "input_text", text: `A file he sent, called:\n${name}\nWhat is in it:\n${untrusted("file", new TextDecoder().decode(decode(data)))}` }];
      });
      return { ...message, content: [...(message.content ? [{ type: "input_text", text: message.content }] : []), ...parts] };
    }).reverse();
  }

  private whole({ id }: CoreFile): string {
    return this.store.sql.exec("SELECT data FROM core_file_parts WHERE file = ? ORDER BY at", id).toArray().map(({ data }) => String(data)).join("");
  }
}

