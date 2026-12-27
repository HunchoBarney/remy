import { Refusal } from "../calendar.ts";
import type { CoreChange, CoreErrorCode, CoreEvent, CoreKind, CoreObjects, EventBody, RunnerCommand } from "../core-contract.ts";
import type { Sql } from "../memory.ts";

export type StoredOrder = RunnerCommand | { op: "receipt"; run: string; command: string; instruction?: string };

/** A refused change, in the sentence the person reads; `current` is the newer copy a conflict lost to. */
export class CoreError extends Refusal {
  constructor(readonly code: CoreErrorCode, message: string, readonly current?: CoreChange) { super(message); }
}

export const UNKNOWN_TAKER = "unknown";

function upgradeMessages(sql: Sql) {
  for (const { thread } of sql.exec("SELECT DISTINCT thread FROM core_objects WHERE kind = 'run' AND thread IS NOT NULL").toArray()) {
    const log = String(thread);
    const rows = sql.exec(`SELECT e.seq, e.at, e.run, r.at AS created, json_extract(e.body, '$.state') AS state,
        json_extract(e.body, '$.from') AS sender, json_extract(e.body, '$.text') AS text
      FROM core_events e
      LEFT JOIN core_objects r ON r.kind = 'run' AND r.id = e.run AND r.thread = e.log
      WHERE e.log = ? AND e.seq NOT IN (SELECT seq FROM core_imported WHERE log = ?)
        AND (json_extract(e.body, '$.type') = 'run' OR (json_extract(e.body, '$.type') = 'message'
          AND json_extract(e.body, '$.instruction') IS NULL AND (json_extract(e.body, '$.from') = 'me'
            OR (json_extract(e.body, '$.from') = 'agent' AND r.id IS NULL))))
      ORDER BY e.seq`, log, log).toArray();
    const open = new Map<string, { seq: number; text: string }[]>();
    const assign = (seq: number, taker: string, command?: string) =>
      sql.exec("UPDATE core_events SET taker = ?, command = ? WHERE log = ? AND seq = ? AND taker IS NOT ?", taker, command ?? null, log, seq, UNKNOWN_TAKER);
    const forward = (run: string, text: string, taker: string, command?: string) => {
      const matches = open.get(run)?.filter((said) => text.includes(said.text)) ?? [];
      for (const said of matches) {
        if (matches.length === 1 && text === said.text) assign(said.seq, taker, command);
        else assign(said.seq, UNKNOWN_TAKER);
      }
    };
    const saved = (run: string) => String(sql.exec("SELECT body FROM core_bodies WHERE id = ?", run).toArray()[0]?.body ?? "");
    let linked: string | undefined;
    for (const [i, row] of rows.entries()) {
      const run = String(row.run), next = rows[i + 1];
      const queued = next?.state === "queued" && next.at === row.at ? String(next.run) : undefined;
      if (row.state === "queued") {
        if (linked !== run && open.size) {
          const text = saved(run);
          for (const active of open.keys()) forward(active, text, UNKNOWN_TAKER);
        }
        open.set(run, []);
      } else if (row.sender) {
        const seq = Number(row.seq);
        if (queued && next.seq === seq + 1 && !(row.sender === "me" && row.run) && !(row.sender === "agent" && open.size)) {
          linked = queued;
          assign(seq, queued);
          continue;
        }
        const taker = row.sender === "me" && row.run ? run : open.size === 1 ? [...open.keys()][0] : UNKNOWN_TAKER;
        assign(seq, taker);
        open.get(taker)?.push({ seq, text: String(row.text) });
      } else if (row.state === "done" || row.state === "failed" || row.state === "stopped") {
        if (queued && row.state === "stopped" && row.created === next.created) {
          sql.exec("UPDATE core_events SET taker = ? WHERE log = ? AND taker = ?", queued, log, run);
          linked = queued;
        } else if (queued && row.state !== "stopped") {
          forward(run, saved(queued), queued);
          linked = queued;
        }
        open.delete(run);
      }
    }
    for (const run of open.keys()) {
      for (const { data } of sql.exec("SELECT data FROM core_commands WHERE run = ? AND op = 'message'", run).toArray()) {
        const command = JSON.parse(String(data));
        if (!command.instruction) forward(run, command.text, run, command.command);
      }
    }
  }
}

/** Each step runs once, in order. Only add to the end: a home may be at any of them. */
const MIGRATIONS: (string | ((sql: Sql) => void))[][] = [[
  `CREATE TABLE core_objects (
    kind TEXT NOT NULL, id TEXT NOT NULL, revision INTEGER NOT NULL, at INTEGER NOT NULL, title TEXT, state TEXT,
    project TEXT, agent TEXT, thread TEXT, parent TEXT, issue TEXT, data TEXT, PRIMARY KEY (kind, id)
  ) WITHOUT ROWID`,
  "CREATE INDEX core_objects_revision ON core_objects (revision)",
  "CREATE INDEX core_objects_recent ON core_objects (kind, at)",
  "CREATE INDEX core_objects_state ON core_objects (kind, state) WHERE state IS NOT NULL",
  "CREATE INDEX core_objects_thread ON core_objects (thread, kind) WHERE thread IS NOT NULL",
  "CREATE INDEX core_objects_parent ON core_objects (parent, kind) WHERE parent IS NOT NULL",
  "CREATE TABLE core_events (log TEXT NOT NULL, seq INTEGER NOT NULL, at INTEGER NOT NULL, run TEXT, body TEXT NOT NULL, PRIMARY KEY (log, seq)) WITHOUT ROWID",
  "CREATE TABLE core_bodies (id TEXT PRIMARY KEY, body TEXT NOT NULL) WITHOUT ROWID",
  "CREATE TABLE core_blocks (blocker TEXT NOT NULL, issue TEXT NOT NULL, PRIMARY KEY (blocker, issue)) WITHOUT ROWID",
  "CREATE TABLE core_keys (key TEXT PRIMARY KEY, at INTEGER NOT NULL, op TEXT NOT NULL, answer TEXT NOT NULL) WITHOUT ROWID",
], [
  "CREATE TABLE core_commands (n INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, runner TEXT NOT NULL, run TEXT NOT NULL, op TEXT NOT NULL, data TEXT NOT NULL)",
  "CREATE INDEX core_commands_run ON core_commands (run)",
  "CREATE TABLE core_reports (run TEXT PRIMARY KEY, seq INTEGER NOT NULL) WITHOUT ROWID",
], [
  "CREATE TABLE core_agent_runs (run TEXT PRIMARY KEY, data TEXT NOT NULL) WITHOUT ROWID",
  "CREATE TABLE core_agent_items (run TEXT NOT NULL, n INTEGER NOT NULL, item TEXT NOT NULL, PRIMARY KEY (run, n)) WITHOUT ROWID",
  "CREATE TABLE core_agent_calls (run TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (run, id))",
], [
  "CREATE INDEX core_objects_source ON core_objects (json_extract(data, '$.source.id'), json_extract(data, '$.source.app')) WHERE json_extract(data, '$.source.id') IS NOT NULL",
], [
  "CREATE TABLE core_old_bots (bot TEXT PRIMARY KEY, agent TEXT NOT NULL, name TEXT NOT NULL, visit TEXT NOT NULL, data TEXT NOT NULL) WITHOUT ROWID",
], [
  "CREATE TABLE core_folders (runner TEXT NOT NULL, folder TEXT NOT NULL, PRIMARY KEY (runner, folder)) WITHOUT ROWID",
], [
  "CREATE TABLE core_imported (log TEXT NOT NULL, message TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY (log, message)) WITHOUT ROWID",
], [
  "ALTER TABLE core_events ADD COLUMN taker TEXT",
  "ALTER TABLE core_events ADD COLUMN command TEXT",
  upgradeMessages,
], [
  "CREATE TABLE core_files (id TEXT PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL, size INTEGER NOT NULL, got INTEGER NOT NULL, text INTEGER NOT NULL, claimed INTEGER NOT NULL, at INTEGER NOT NULL) WITHOUT ROWID",
  "CREATE TABLE core_file_parts (file TEXT NOT NULL, at INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (file, at))",
  "CREATE TABLE core_file_readers (file TEXT NOT NULL, runner TEXT NOT NULL, PRIMARY KEY (file, runner)) WITHOUT ROWID",
]];

const DAY_MS = 24 * 60 * 60 * 1000;
const KEY_TTL_MS = 7 * DAY_MS;
/** What Home may press again from words it kept, which it does for 90 days: pressed again, it's still made once. */
const MADE = "'issue.create', 'issue.comment', 'agent.create', 'project.create', 'plan.create', 'thread.create', 'thread.send', 'run.tell', 'contact.create'";
const MADE_TTL_MS = 100 * DAY_MS;
/** Past this many changes, opening again is cheaper than catching up. */
const SYNC_LIMIT = 500;
export const PAGE = 50;
export const MAX_PAGE = 200;

export interface Filter {
  state?: readonly string[]; project?: string; agent?: string; thread?: string; parent?: string; issue?: string;
  ready?: boolean; remind?: true; pinned?: true; archived?: boolean; about?: string; text?: string; cursor?: string; limit?: number;
}
/** `ordered`: a device has a new command to hear. */
export interface Changed { revision: number; changes: CoreChange[]; events: CoreEvent[]; ordered: boolean; forgotten?: boolean }
type New<K extends CoreKind> = Omit<CoreObjects[K], "revision" | "created_at" | "updated_at">;

interface IndexedRow {
  created_at: number;
  updated_at: number;
  last_at?: number;
  assignee?: CoreObjects["issue"]["assignee"];
  title?: string;
  name?: string;
  state?: string;
  project?: string;
  agent?: string;
  thread?: string;
  parent?: string;
  issue?: string;
}

/** The columns a row is found by, taken from its object. */
function columns(kind: CoreKind, object: IndexedRow): (string | number | null)[] {
  const at = kind === "thread" ? object.last_at! : kind === "issue" ? object.updated_at : object.created_at;
  const assigned = object.assignee === "me" ? undefined : object.assignee?.agent;
  const agent = kind === "issue" ? assigned : kind === "agent" ? undefined : object.agent;
  return [at, object.title ?? object.name ?? null, object.state ?? null, object.project ?? null, agent ?? null,
    object.thread ?? null, object.parent ?? null, object.issue ?? null];
}

/**
 * The home's shared objects and logs in its SQLite. Every change is one transaction with one new revision, so a client
 * that catches up from a revision never sees half of one. A deleted object leaves its id behind to be synced.
 */
export class CoreStore {
  revision: number;
  private added = 0;
  private batch?: { revision: number; now: number; touched: Map<string, CoreChange>; events: CoreEvent[]; ordered: boolean; forgotten: boolean };

  constructor(readonly sql: Sql, private readonly transaction: <T>(work: () => T) => T, readonly clock: () => number = Date.now) {
    transaction(() => {
      sql.exec("CREATE TABLE IF NOT EXISTS core_meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL)");
      const from = this.meta("schema") ?? 0;
      for (const step of MIGRATIONS.slice(from)) for (const statement of step) {
        if (typeof statement === "string") sql.exec(statement);
        else statement(sql);
      }
      if (from < MIGRATIONS.length) this.setMeta("schema", MIGRATIONS.length);
    });
    this.revision = Number(sql.exec("SELECT max(revision) AS top FROM core_objects").toArray()[0]?.top ?? 0);
  }

  private meta(key: string): number | undefined {
    const [row] = this.sql.exec("SELECT value FROM core_meta WHERE key = ?", key).toArray();
    return row && Number(row.value);
  }

  private setMeta(key: string, value: number): void {
    this.sql.exec("INSERT INTO core_meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", key, value);
  }

  get now(): number { return this.batch?.now ?? this.clock(); }

  /** Runs `work` as one change. If it throws, nothing it wrote is kept. */
  change<T>(work: () => T): Changed & { value: T } {
    if (this.batch) throw new Error("A core change can't start inside another.");
    const batch = this.batch = { revision: this.revision + 1, now: this.clock(), touched: new Map<string, CoreChange>(), events: [] as CoreEvent[], ordered: false, forgotten: false };
    try {
      const value = this.transaction(work);
      if (batch.touched.size) this.revision = batch.revision;
      return { value, revision: this.revision, changes: [...batch.touched.values()], events: batch.events, ordered: batch.ordered, forgotten: batch.forgotten };
    } finally {
      this.batch = undefined;
    }
  }

  private get open() {
    if (!this.batch) throw new Error("Core writes need a change.");
    return this.batch;
  }

  get<K extends CoreKind>(kind: K, id: string): CoreObjects[K] | undefined {
    const [row] = this.sql.exec("SELECT data FROM core_objects WHERE kind = ? AND id = ? AND data IS NOT NULL", kind, id).toArray();
    return row && JSON.parse(String(row.data));
  }

  need<K extends CoreKind>(kind: K, id: string): CoreObjects[K] {
    const found = this.get(kind, id);
    if (!found) throw new CoreError("not_found", `That ${kind} is gone.`);
    return found;
  }

  /** Whether it was here and he deleted it. */
  removed(kind: CoreKind, id: string): boolean {
    return this.sql.exec("SELECT 1 FROM core_objects WHERE kind = ? AND id = ? AND data IS NULL", kind, id).toArray().length > 0;
  }

  /** The issue or thread imported from `app`'s `source`, unless it was deleted here. */
  importedFrom<K extends "issue" | "thread">(kind: K, app: string, source: string): CoreObjects[K] | undefined {
    const [row] = this.sql.exec("SELECT data FROM core_objects WHERE json_extract(data, '$.source.id') = ? AND json_extract(data, '$.source.app') = ? AND kind = ?", source, app, kind).toArray();
    return row && JSON.parse(String(row.data));
  }

  /** Whether `log` has the other app's `message`. */
  hasImported(log: string, message: string): boolean {
    return this.sql.exec("SELECT 1 FROM core_imported WHERE log = ? AND message = ?", log, message).toArray().length > 0;
  }

  /** Notes that `log` now ends with the other app's `message`. */
  setImported(log: string, message: string): void {
    void this.open;
    this.sql.exec("INSERT INTO core_imported (log, message, seq) VALUES (?, ?, ?)", log, message, this.head(log));
  }

  /** Whether anything came into `log` after what was imported. */
  wentOn(log: string): boolean {
    return this.head(log) > Number(this.sql.exec("SELECT max(seq) AS top FROM core_imported WHERE log = ?", log).toArray()[0]?.top ?? 0);
  }

  /** Gives an imported object the times it has where it came from. */
  dated<K extends CoreKind>(kind: K, object: CoreObjects[K], times: Partial<Pick<CoreObjects[K], "created_at" | "updated_at">>): CoreObjects[K] {
    return this.write(kind, { ...object, ...times });
  }

  /** No two get the same `created_at`, so what was asked for first is always first in line. */
  add<K extends CoreKind>(kind: K, object: New<K>): CoreObjects[K] {
    this.added = Math.max(this.now, this.added + 1);
    return this.write(kind, { ...object, revision: 0, created_at: this.added, updated_at: this.added } as CoreObjects[K]);
  }

  /** Saves `object` changed by `set`; a field set to undefined is cleared. */
  set<K extends CoreKind>(kind: K, object: CoreObjects[K], set: Partial<CoreObjects[K]>): CoreObjects[K] {
    return this.write(kind, { ...object, ...set, updated_at: this.now });
  }

  private write<K extends CoreKind>(kind: K, object: CoreObjects[K]): CoreObjects[K] {
    const { revision, touched } = this.open;
    if (kind === "issue") {
      const issue = object as CoreObjects["issue"];
      if (issue.source && !issue.discussion) object = { ...object, discussion: issue.revision || revision };
    }
    const data = JSON.stringify({ ...object, revision });
    this.sql.exec(`INSERT INTO core_objects (kind, id, revision, at, title, state, project, agent, thread, parent, issue, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (kind, id) DO UPDATE SET revision = excluded.revision, at = excluded.at, title = excluded.title, state = excluded.state, project = excluded.project,
      agent = excluded.agent, thread = excluded.thread, parent = excluded.parent, issue = excluded.issue, data = excluded.data`,
      kind, object.id, revision, ...columns(kind, object), data);
    const saved = JSON.parse(data) as CoreObjects[K];
    touched.set(`${kind}:${object.id}`, { kind, object: saved } as unknown as CoreChange);
    return saved;
  }

  remove(kind: CoreKind, id: string): void {
    const { revision, touched } = this.open;
    this.sql.exec(`UPDATE core_objects SET revision = ?, title = NULL, state = NULL, project = NULL, agent = NULL, thread = NULL, parent = NULL, issue = NULL, data = NULL
      WHERE kind = ? AND id = ?`, revision, kind, id);
    touched.set(`${kind}:${id}`, { kind, gone: id, revision });
  }

  list<K extends CoreKind>(kind: K, filter: Filter = {}): { objects: CoreObjects[K][]; cursor?: string } {
    const where = ["kind = ?", "data IS NOT NULL"];
    const bound: (string | number | null)[] = [kind];
    if (filter.state) {
      where.push(`state IN (${filter.state.map(() => "?").join(",") || "NULL"})`);
      bound.push(...filter.state);
    }
    for (const key of ["project", "agent", "thread", "parent", "issue"] as const) {
      const value = filter[key];
      if (value === undefined) continue;
      where.push(value === "" ? `${key} IS NULL` : `${key} = ?`);
      if (value !== "") bound.push(value);
    }
    if (filter.about !== undefined) {
      where.push("json_extract(data, '$.about.id') = ?");
      bound.push(filter.about);
    }
    if (filter.ready) where.push("json_extract(data, '$.ready') = 1");
    if (filter.remind) where.push("json_extract(data, '$.remind_at') IS NOT NULL");
    if (filter.pinned) where.push("json_extract(data, '$.pinned') = 1");
    if (filter.archived !== undefined) where.push(`json_extract(data, '$.archived') IS ${filter.archived ? "NOT " : ""}NULL`);
    if (filter.text) {
      where.push("(instr(lower(title), lower(?)) > 0 OR id = ? COLLATE NOCASE)");
      bound.push(filter.text, filter.text);
    }
    const from = filter.cursor === undefined ? undefined : /^(\d+):(.+)$/s.exec(filter.cursor);
    if (from === null) throw new CoreError("invalid", "That page is no longer available.");
    if (from) {
      where.push("(at, id) < (?, ?)");
      bound.push(Number(from[1]), from[2]);
    }
    const limit = Math.min(Math.max(1, filter.limit ?? PAGE), MAX_PAGE);
    const rows = this.sql.exec(`SELECT id, at, data FROM core_objects WHERE ${where.join(" AND ")} ORDER BY at DESC, id DESC LIMIT ?`, ...bound, limit + 1).toArray();
    const last = rows.length > limit ? rows[limit - 1] : undefined;
    return { objects: rows.slice(0, limit).map((row) => JSON.parse(String(row.data))), ...(last ? { cursor: `${last.at}:${last.id}` } : {}) };
  }

  /** Every match, for the home's own bookkeeping. */
  all<K extends CoreKind>(kind: K, filter: Omit<Filter, "cursor" | "limit"> = {}): CoreObjects[K][] {
    const found: CoreObjects[K][] = [];
    for (let cursor: string | undefined; ;) {
      const page = this.list(kind, { ...filter, cursor, limit: MAX_PAGE });
      found.push(...page.objects);
      if (!(cursor = page.cursor)) return found;
    }
  }

  /** What changed after `revision`, or undefined when the client should open again. */
  since(revision: number): CoreChange[] | undefined {
    if (revision > this.revision) return undefined;
    const rows = this.sql.exec("SELECT kind, id, revision, data FROM core_objects WHERE revision > ? ORDER BY revision LIMIT ?", revision, SYNC_LIMIT + 1).toArray();
    if (rows.length > SYNC_LIMIT) return undefined;
    return rows.map((row) => (row.data === null ? { kind: row.kind, gone: row.id, revision: row.revision } : { kind: row.kind, object: JSON.parse(String(row.data)) }) as CoreChange);
  }

  head(log: string): number {
    return Number(this.sql.exec("SELECT max(seq) AS top FROM core_events WHERE log = ?", log).toArray()[0]?.top ?? 0);
  }

  append(log: string, body: EventBody, run?: string, now = this.now): CoreEvent {
    const { events } = this.open;
    const event: CoreEvent = { log, seq: this.head(log) + 1, at: now, ...(run ? { run } : {}), body };
    this.sql.exec("INSERT INTO core_events (log, seq, at, run, body) VALUES (?, ?, ?, ?, ?)", log, event.seq, now, run ?? null, JSON.stringify(body));
    events.push(event);
    return event;
  }

  replaceComment(event: CoreEvent, next: EventBody): void {
    const { log, seq } = event;
    const body = { ...next, edited: this.open.revision };
    this.sql.exec("UPDATE core_events SET body = ? WHERE log = ? AND seq = ?", JSON.stringify(body), log, seq);
    this.open.events.push({ ...event, body });
  }

  events(log: string, { run, before, after, limit = PAGE }: { run?: string; before?: number; after?: number; limit?: number } = {}): { events: CoreEvent[]; more: boolean } {
    const size = Math.min(Math.max(1, limit), MAX_PAGE);
    const forward = after !== undefined;
    const rows = this.sql.exec(`SELECT seq, at, run, body FROM core_events WHERE log = ? AND seq > ? AND seq < ?${run ? " AND run = ?" : ""} ORDER BY seq ${forward ? "ASC" : "DESC"} LIMIT ?`,
      log, after ?? 0, before ?? Number.MAX_SAFE_INTEGER, ...(run ? [run] : []), size + 1).toArray();
    const page = rows.slice(0, size).map((row): CoreEvent => ({ log, seq: Number(row.seq), at: Number(row.at), ...(row.run ? { run: String(row.run) } : {}), body: JSON.parse(String(row.body)) }));
    return { events: forward ? page : page.reverse(), more: rows.length > size };
  }

  /** The message `seq` is work for `run`, which gets it with `command` if it was already handed over. */
  takes(log: string, seq: number, run: string, command?: string): void {
    void this.open;
    this.sql.exec("UPDATE core_events SET taker = ?, command = ? WHERE log = ? AND seq = ?", run, command ?? null, log, seq);
  }

  typedStart(log: string, run: string): boolean {
    const [row] = this.sql.exec("SELECT body FROM core_events WHERE log = ? AND taker = ? AND run IS NULL AND command IS NULL ORDER BY seq DESC LIMIT 1", log, run).toArray();
    if (!row) return false;
    const body = JSON.parse(String(row.body)) as EventBody;
    return body.type === "message" && body.from === "me" && body.typed === true && !body.instruction;
  }

  /** The agent that wrote the message `command` hands over. None when he did, or Chat for him. */
  sender(log: string, command: string): string | undefined {
    const row = this.sql.exec("SELECT body FROM core_events WHERE log = ? AND command = ?", log, command).toArray()[0];
    return row && JSON.parse(String(row.body)).agent;
  }

  /** `run` does what `from`, a run or a command, was to do. */
  passOn(log: string, from: string, run: string): void {
    void this.open;
    this.sql.exec("UPDATE core_events SET taker = ?, command = NULL WHERE log = ? AND (taker = ? OR command = ?)", run, log, from, from);
  }

  /** The run each message in one page of a log is work for, by its number. What was only said has none. */
  takers(page: readonly CoreEvent[]): Map<number, string> {
    if (!page.length) return new Map();
    return new Map(this.sql.exec("SELECT seq, taker FROM core_events WHERE log = ? AND seq BETWEEN ? AND ? AND taker IS NOT NULL", page[0].log, page[0].seq, page.at(-1)!.seq)
      .toArray().map((row) => [Number(row.seq), String(row.taker)]));
  }

  dropLog(log: string): void {
    void this.open;
    this.sql.exec("DELETE FROM core_events WHERE log = ?", log);
    this.sql.exec("DELETE FROM core_imported WHERE log = ?", log);
  }

  body(id: string): string {
    return String(this.sql.exec("SELECT body FROM core_bodies WHERE id = ?", id).toArray()[0]?.body ?? "");
  }

  setBody(id: string, body: string): void {
    void this.open;
    if (body) this.sql.exec("INSERT INTO core_bodies (id, body) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET body = excluded.body", id, body);
    else this.sql.exec("DELETE FROM core_bodies WHERE id = ?", id);
  }

  /** The issues `blocker` holds up. */
  blocks(blocker: string): string[] {
    return this.sql.exec("SELECT issue FROM core_blocks WHERE blocker = ?", blocker).toArray().map((row) => String(row.issue));
  }

  setBlockers(issue: string, blockers: readonly string[], before: readonly string[]): void {
    void this.open;
    for (const id of before) if (!blockers.includes(id)) this.sql.exec("DELETE FROM core_blocks WHERE blocker = ? AND issue = ?", id, issue);
    for (const id of blockers) if (!before.includes(id)) this.sql.exec("INSERT OR IGNORE INTO core_blocks (blocker, issue) VALUES (?, ?)", id, issue);
  }

  /** The next number for issues that start with `prefix`; an imported key moves it past its own number. */
  nextNumber(prefix: string, used?: number): number {
    void this.open;
    const next = used ?? (this.meta(`issue:${prefix}`) ?? 0) + 1;
    if (next > (this.meta(`issue:${prefix}`) ?? 0)) this.setMeta(`issue:${prefix}`, next);
    return next;
  }

  /** When `agent`'s schedule last came due and was dealt with. */
  fired(agent: string, since: number): number {
    return this.meta(`fired:${agent}`) ?? since;
  }

  setFired(agent: string, at: number): void {
    void this.open;
    this.setMeta(`fired:${agent}`, at);
  }

  /** Whether `runner` lists `folder` for the first time. */
  firstSeen(runner: string, folder: string): boolean {
    void this.open;
    return this.sql.exec("INSERT INTO core_folders (runner, folder) VALUES (?, ?) ON CONFLICT DO NOTHING RETURNING 1", runner, folder).toArray().length > 0;
  }

  forgetFolders(runner: string): void {
    void this.open;
    this.sql.exec("DELETE FROM core_folders WHERE runner = ?", runner);
  }

  /** The answer a press already got. */
  answered<T = unknown>(key: string): { op: string; answer: T } | undefined {
    const [row] = this.sql.exec("SELECT op, answer FROM core_keys WHERE key = ?", key).toArray();
    return row && { op: String(row.op), answer: JSON.parse(String(row.answer)) };
  }

  keep(key: string, op: string, answer: unknown): void {
    void this.open;
    this.sql.exec("INSERT INTO core_keys (key, at, op, answer) VALUES (?, ?, ?, ?)", key, this.now, op, JSON.stringify(answer));
  }

  /** Keeps a command for `runner` until it accepts it. */
  order(runner: string, command: StoredOrder): void {
    this.open.ordered = true;
    this.sql.exec("INSERT INTO core_commands (id, runner, run, op, data) VALUES (?, ?, ?, ?, ?)", command.command, runner, command.run, command.op, JSON.stringify(command));
  }

  /** The commands `runner` hasn't accepted, oldest first, after the `n`th. */
  orders(runner: string, after = 0): { n: number; command: StoredOrder }[] {
    return this.sql.exec("SELECT n, data FROM core_commands WHERE runner = ? AND n > ? ORDER BY n", runner, after).toArray()
      .map((row) => ({ n: Number(row.n), command: JSON.parse(String(row.data)) }));
  }

  ordersFor(run: string): StoredOrder[] {
    return this.sql.exec("SELECT data FROM core_commands WHERE run = ? ORDER BY n", run).toArray().map((row) => JSON.parse(String(row.data)));
  }

  receiptOnly({ run, command, instruction }: Extract<RunnerCommand, { op: "message" }>): void {
    void this.open;
    const receipt: StoredOrder = { op: "receipt", run, command, ...(instruction && { instruction }) };
    this.sql.exec("UPDATE core_commands SET op = 'receipt', data = ? WHERE id = ? AND op = 'message'", JSON.stringify(receipt), command);
  }

  /** Drops `runner`'s command and returns it, or undefined when it was already dropped. */
  accepted(runner: string, command: string, keepForget = false): StoredOrder | undefined {
    const batch = this.open;
    const [row] = this.sql.exec("DELETE FROM core_commands WHERE id = ? AND runner = ? AND (? = 0 OR op != 'forget') RETURNING data", command, runner, Number(keepForget)).toArray();
    const taken: StoredOrder | undefined = row && JSON.parse(String(row.data));
    if (taken?.op === "forget") batch.forgotten = true;
    return taken;
  }

  dropOrders(run: string): void {
    void this.open;
    this.sql.exec("DELETE FROM core_commands WHERE run = ?", run);
  }

  /** Every command for a runner that won't be back. */
  dropOrdersTo(runner: string): void {
    void this.open;
    this.sql.exec("DELETE FROM core_file_readers WHERE runner = ?", runner);
    this.sql.exec("DELETE FROM core_commands WHERE runner = ?", runner);
  }

  /** The last report kept of `run`. */
  reported(run: string): number {
    return Number(this.sql.exec("SELECT seq FROM core_reports WHERE run = ?", run).toArray()[0]?.seq ?? 0);
  }

  setReported(run: string, seq: number): void {
    void this.open;
    this.sql.exec("INSERT INTO core_reports (run, seq) VALUES (?, ?) ON CONFLICT (run) DO UPDATE SET seq = excluded.seq", run, seq);
  }

  prune(): void {
    this.sql.exec(`DELETE FROM core_keys WHERE at < ? AND (at < ? OR op NOT IN (${MADE}))`, this.clock() - KEY_TTL_MS, this.clock() - MADE_TTL_MS);
  }
}
