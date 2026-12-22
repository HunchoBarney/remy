import type { Sql } from "../memory.ts";
import type { PinHash } from "./gate.ts";
import { localDay } from "./numbers.ts";

/** Remy's phone settings and calls, kept in the phone's own object so a call never waits on the home. */

export interface Settings {
  owner_number?: string;
  owner_name?: string;
  /** Read out at the end of a call for him: US rules ask for a number other than the one that placed the call. */
  callback_number?: string;
  pin?: PinHash;
  quiet: { from: string; to: string };
  call_me: boolean;
  other_phones: boolean;
  calls_for_you: boolean;
  day_minutes: number;
  time_zone: string;
}
export const DEFAULTS: Settings = {
  quiet: { from: "22:00", to: "08:00" }, call_me: false, other_phones: false, calls_for_you: false, day_minutes: 60, time_zone: "America/Los_Angeles",
};

export type CallState = "asking" | "starting" | "dialing" | "live" | "done" | "failed" | "cancelled";
export type Outcome = "answered" | "no_answer" | "busy" | "voicemail" | "dropped" | "refused" | "wrong_pin" | "limit" | "declined";
export interface Question { id: string; text: string; expires_at: number; answer?: string }
export interface Call {
  id: string;
  direction: "in" | "out";
  kind: "you" | "business" | "contact";
  who: string;
  number: string;
  purpose?: string;
  /** What Remy will find out, and what it may tell them about him. */
  find_out?: string;
  may_share?: string;
  source_url?: string;
  /** Changes with the number, the purpose or the warning, so a yes only ever covers what was shown. */
  action?: string;
  /** Why this call needs a tap; one with a warning never starts by itself. */
  warning?: string;
  consent?: "needed" | "given";
  state: CallState;
  /** When it dials by itself, once a window of his shows it. */
  starts_at?: number;
  at: number;
  answered_at?: number;
  ended_at?: number;
  seconds?: number;
  outcome?: Outcome;
  summary?: string;
  follow_ups?: string[];
  questions?: Question[];
  timing?: { answer_ms?: number; stop_ms?: number; reconnects?: number };
  /** The run in the shared record that asked for it, which hears how it went. */
  run?: string;
}
/** What only the phone needs to know about a call; the window never sees it. */
export interface Inner {
  sid?: string;
  /** The caller typed the right PIN on this call. */
  verified?: boolean;
  /** What he called them, when the call's own name says it otherwise. */
  called?: string;
  /** When the work that asked for this call began, and when he last asked there to be called with the result. */
  began?: number;
  wants?: number;
  /** Until when a window may say it shows this call, or Remy may have told him about it on the phone. */
  see_by?: number;
  /** He asked for it on a call with Remy, so Remy has to tell him about it there. */
  spoken?: boolean;
  /** Times Remy couldn't work out how the call ended. */
  unread?: number;
  /** He deleted it while Remy was still finding out how it ended, so it goes once that is known. */
  gone?: boolean;
  /** One use, for the next audio connection of this call. */
  ticket?: { value: string; expires: number };
  /** Times the audio was connected again after it dropped. */
  rejoins?: number;
  tries?: number;
  /** He heard the tone, typed nothing, and is asked for the PIN in words next. */
  prompt?: "next" | "said";
  /** He stopped the call, maybe before Twilio said which call it was. */
  stopped?: boolean;
  /** Remy has finished: what Twilio says before it hangs up, if anything. */
  ending?: { say?: string };
  /** What Remy tells him when it calls him, once he has typed his PIN. */
  brief?: string;
  /** Calls a day this number may get. */
  daily?: number;
  opened?: number;
  /** The call has been written up in the thread. */
  told?: boolean;
  /** His home couldn't be told how this call stands, so it is told again. */
  untold?: boolean;
}
export type Row = Call & { inner: Inner };
/** Which phone calls to stop: those for him, only the one with `who`, or with `later` also those to him that ring or are set for later; `mine`, only those to him. */
export interface CallStop { who?: string; later?: boolean; mine?: boolean }
/** `request`: only what it or any request under it made. `undialed`: only what hasn't dialed. `never`: requests that ask for such a call and may not have made it yet, so they can't any more. */
export interface CallStops extends CallStop { request?: string; undialed?: boolean; never?: string[] }
/** A call that was stopped. `at`: one to him that was set for then. `unsure`: the phone company hasn't confirmed it yet, and is told again. */
export interface Stopped { who: string; dialed: boolean; at?: number; unsure?: true }
/** What there is when a stop ended no call. `never`: a request it covers can't make a call any more. `going`: who a call that is still on is to. `yet`: a request that may still make one. */
export interface Left { never: boolean; going?: string; yet?: string }

export interface Line { who: "remy" | "you" | "them" | "note"; text: string; at: number }
export interface PhoneRequest { id: string; call: string; prompt: string; app?: string; kind: "send" | "delete" | "pay" | "other"; expires_at: number }

/** Calls Twilio has. */
export const OPEN: readonly CallState[] = ["dialing", "live"];
const KEEP = 200;
const DAY_MS = 24 * 60 * 60_000;
/** How long a request is known to have made its call, or to have been stopped. */
export const ASKED_MS = 30 * DAY_MS;

export class PhoneStore {
  private readonly sql: Sql;
  constructor(sql: Sql) {
    this.sql = sql;
    sql.exec("CREATE TABLE IF NOT EXISTS phone_settings (slot INTEGER PRIMARY KEY, json TEXT NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS phone_calls (id TEXT PRIMARY KEY, sid TEXT, state TEXT NOT NULL, at INTEGER NOT NULL, json TEXT NOT NULL)");
    sql.exec("CREATE INDEX IF NOT EXISTS phone_calls_sid ON phone_calls (sid)");
    sql.exec("CREATE TABLE IF NOT EXISTS phone_lines (seq INTEGER PRIMARY KEY AUTOINCREMENT, call TEXT NOT NULL, who TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS phone_rings (at INTEGER NOT NULL, brief TEXT NOT NULL, key TEXT)");
    sql.exec("CREATE TABLE IF NOT EXISTS phone_dialed (at INTEGER NOT NULL, number TEXT NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS phone_people (number TEXT PRIMARY KEY, blocked INTEGER, consent TEXT)");
    sql.exec("CREATE TABLE IF NOT EXISTS phone_rang (sid TEXT PRIMARY KEY, at INTEGER NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS phone_asked (key TEXT PRIMARY KEY, call TEXT NOT NULL, at INTEGER NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS phone_used (day TEXT PRIMARY KEY, seconds INTEGER NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS phone_hangups (sid TEXT PRIMARY KEY)");
    sql.exec("CREATE TABLE IF NOT EXISTS phone_switch (slot INTEGER PRIMARY KEY, value TEXT NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS phone_requests (id TEXT PRIMARY KEY, expires INTEGER NOT NULL, json TEXT NOT NULL)");
  }

  /** Whether the phone's switch changed since this was last asked. */
  switched(value: string): boolean {
    const before = this.sql.exec("SELECT value FROM phone_switch WHERE slot = 1").toArray()[0]?.value;
    if (before === value) return false;
    this.sql.exec("INSERT OR REPLACE INTO phone_switch (slot, value) VALUES (1, ?)", value);
    return true;
  }

  settings(): Settings {
    const row = this.sql.exec("SELECT json FROM phone_settings WHERE slot = 1").toArray()[0];
    return { ...DEFAULTS, ...(row ? JSON.parse(String(row.json)) as Partial<Settings> : {}) };
  }

  set(changes: Partial<Settings>): Settings {
    const next = { ...this.settings(), ...changes };
    this.sql.exec("INSERT OR REPLACE INTO phone_settings (slot, json) VALUES (1, ?)", JSON.stringify(next));
    return next;
  }

  save(row: Row): Row {
    this.sql.exec("INSERT OR REPLACE INTO phone_calls (id, sid, state, at, json) VALUES (?, ?, ?, ?, ?)", row.id, row.inner.sid ?? null, row.state, row.at, JSON.stringify(row));
    return row;
  }

  add(row: Row): Row {
    this.sql.exec("DELETE FROM phone_calls WHERE id IN (SELECT id FROM phone_calls WHERE state IN ('done', 'failed', 'cancelled') ORDER BY at DESC LIMIT -1 OFFSET ?)", KEEP);
    this.sql.exec("DELETE FROM phone_lines WHERE call NOT IN (SELECT id FROM phone_calls)");
    return this.save(row);
  }

  get(id: string): Row | undefined {
    const row = this.sql.exec("SELECT json FROM phone_calls WHERE id = ?", id).toArray()[0];
    return row && JSON.parse(String(row.json)) as Row;
  }

  bySid(sid: string): Row | undefined {
    const row = this.sql.exec("SELECT json FROM phone_calls WHERE sid = ?", sid).toArray()[0];
    return row && JSON.parse(String(row.json)) as Row;
  }

  /** Whether this is the first time this call rings. Twilio's signature has no date, so a copied request would otherwise open its call again. */
  rang(sid: string, now: number): boolean {
    if (this.sql.exec("SELECT sid FROM phone_rang WHERE sid = ?", sid).toArray().length) return false;
    this.sql.exec("INSERT INTO phone_rang (sid, at) VALUES (?, ?)", sid, now);
    return true;
  }

  /** The call `key` already made, "" when it, or the run it is under, was stopped before it made one, or undefined the first time. */
  asked(key: string): string | undefined {
    const row = this.sql.exec("SELECT call FROM phone_asked WHERE key IN (?, ?) ORDER BY length(key) DESC", key, key.slice(0, key.lastIndexOf(":"))).toArray()[0];
    return row && String(row.call);
  }
  /** The calls made for `key` and for every request under it. */
  made(key: string): string[] {
    return this.sql.exec("SELECT call FROM phone_asked WHERE key = ? OR substr(key, 1, ?) = ?", key, key.length + 1, `${key}:`).toArray().map((row) => String(row.call));
  }
  /** One request makes at most one call, however often it arrives. Kept for `ASKED_MS`, so an older request may not call him by itself. */
  askOnce(key: string, call: string, now: number): void {
    this.sql.exec("DELETE FROM phone_asked WHERE at <= ?", now - ASKED_MS);
    this.sql.exec("INSERT OR IGNORE INTO phone_asked (key, call, at) VALUES (?, ?, ?)", key, call, now);
  }

  /** The call a request had set for later is being made now. */
  bind(key: string, call: string): void {
    this.sql.exec("UPDATE phone_asked SET call = ? WHERE key = ?", call, key);
  }

  recent(limit = 30): Row[] {
    return this.sql.exec("SELECT json FROM phone_calls ORDER BY at DESC, rowid DESC").toArray().map((row) => JSON.parse(String(row.json)) as Row).filter((row) => !row.inner.gone).slice(0, limit);
  }

  open(): Row[] {
    return this.sql.exec("SELECT json FROM phone_calls WHERE state IN ('dialing', 'live')").toArray().map((row) => JSON.parse(String(row.json)) as Row);
  }

  /** Calls that ended without a write-up yet, so whether they asked not to be called isn't known, and deleted ones whose thread hasn't gone yet. */
  unsettled(): Row[] {
    return this.sql.exec("SELECT json FROM phone_calls WHERE state IN ('done', 'failed')").toArray().map((row) => JSON.parse(String(row.json)) as Row).filter((row) => row.inner.told && (!row.summary || row.inner.gone));
  }

  /** Calls of the last day his home doesn't know the state of. */
  untold(now: number): Row[] {
    return this.sql.exec("SELECT json FROM phone_calls WHERE at > ? AND json_extract(json, '$.inner.untold')", now - DAY_MS).toArray().map((row) => JSON.parse(String(row.json)) as Row);
  }

  /** Calls Twilio couldn't be told to end when everything else about them was wiped. */
  hangups(): string[] {
    return this.sql.exec("SELECT sid FROM phone_hangups").toArray().map((row) => String(row.sid));
  }
  owed(sid: string): void {
    this.sql.exec("INSERT OR IGNORE INTO phone_hangups (sid) VALUES (?)", sid);
  }
  hungUp(sid: string): void {
    this.sql.exec("DELETE FROM phone_hangups WHERE sid = ?", sid);
  }

  /** Calls shown to him that haven't been dialed. */
  waiting(): Row[] {
    return this.sql.exec("SELECT json FROM phone_calls WHERE state IN ('asking', 'starting')").toArray().map((row) => JSON.parse(String(row.json)) as Row);
  }

  addRing(at: number, brief: string, key?: string): void {
    this.sql.exec("INSERT INTO phone_rings (at, brief, key) VALUES (?, ?, ?)", at, brief, key ?? null);
  }
  /** Takes the calls to him that are due. One more than ten minutes late is dropped: the moment has passed. */
  rings(now: number): { brief: string; key?: string }[] {
    const due = this.sql.exec("SELECT at, brief, key FROM phone_rings WHERE at <= ? ORDER BY at", now).toArray();
    this.sql.exec("DELETE FROM phone_rings WHERE at <= ?", now);
    return due.filter((row) => Number(row.at) > now - 10 * 60_000).map((row) => ({ brief: String(row.brief), ...(row.key ? { key: String(row.key) } : {}) }));
  }
  /** Drops the calls to him that were set for later: all of them, or those of a request and of every one under it. */
  /** He said at `at` not to call him: that covers work that began by `until`. */
  hush(at: number, until: number): void {
    this.sql.exec("INSERT OR REPLACE INTO phone_switch (slot, value) VALUES (2, ?)", JSON.stringify({ at, until: Math.max(until, this.hushes()?.until ?? 0) }));
  }
  private hushes(): { at: number; until: number } | undefined {
    const row = this.sql.exec("SELECT value FROM phone_switch WHERE slot = 2").toArray()[0];
    return row && JSON.parse(String(row.value));
  }
  /** Whether he said not to call him about work like this, and hasn't asked for it there since. */
  hushed({ began = 0, wants = 0 }: Inner): boolean {
    const said = this.hushes();
    return said !== undefined && wants <= said.at && began <= said.until;
  }
  dropRings(key?: string): number[] {
    const [mine, values] = key ? ["key = ? OR substr(key, 1, ?) = ?", [key, key.length + 1, `${key}:`]] as const : ["1", []] as const;
    const at = this.sql.exec(`SELECT at FROM phone_rings WHERE ${mine} ORDER BY at`, ...values).toArray().map((row) => Number(row.at));
    this.sql.exec(`DELETE FROM phone_rings WHERE ${mine}`, ...values);
    return at;
  }
  nextRing(): number | undefined {
    const at = this.sql.exec("SELECT MIN(at) AS at FROM phone_rings").toArray()[0]?.at;
    return at ? Number(at) : undefined;
  }

  /** Everything but the numbers that asked not to be called. */
  wipe(): void {
    for (const table of ["phone_settings", "phone_calls", "phone_lines", "phone_requests", "phone_rings", "phone_asked", "phone_used"]) this.sql.exec(`DELETE FROM ${table}`);
    this.sql.exec("DELETE FROM phone_switch WHERE slot = 2");
    this.sql.exec("UPDATE phone_people SET consent = NULL");
  }

  /** Nothing that was going to dial does any more: the phone was switched off. */
  quiet(now: number): void {
    for (const row of this.waiting()) this.save({ ...row, state: "cancelled", starts_at: undefined, ended_at: now, summary: "The phone was switched off, so Remy didn't call." });
    this.dropRings();
  }

  remove(id: string): void {
    this.sql.exec("DELETE FROM phone_calls WHERE id = ?", id);
    this.sql.exec("DELETE FROM phone_lines WHERE call = ?", id);
  }

  say(call: string, line: Line): void {
    this.sql.exec("INSERT INTO phone_lines (call, who, text, at) VALUES (?, ?, ?, ?)", call, line.who, line.text.slice(0, 4_000), line.at);
  }

  unsay(call: string): void {
    this.sql.exec("DELETE FROM phone_lines WHERE call = ?", call);
  }

  lines(call: string): Line[] {
    return this.sql.exec("SELECT who, text, at FROM phone_lines WHERE call = ? ORDER BY at, seq", call).toArray()
      .map((row) => ({ who: row.who as Line["who"], text: String(row.text), at: Number(row.at) }));
  }

  /** Counts a finished call's seconds. Kept apart from the calls, so deleting one doesn't earn more minutes. */
  countUsed(seconds: number, at: number): void {
    this.sql.exec("INSERT INTO phone_used (day, seconds) VALUES (?, ?) ON CONFLICT(day) DO UPDATE SET seconds = seconds + excluded.seconds", localDay(at, this.settings().time_zone), Math.ceil(seconds));
  }

  /** Seconds used today, with calls still going counted to `now`. */
  usedSeconds(now: number): number {
    const used = Number(this.sql.exec("SELECT seconds FROM phone_used WHERE day = ?", localDay(now, this.settings().time_zone)).toArray()[0]?.seconds ?? 0);
    return this.open().reduce((total, row) => total + (row.state === "live" && row.answered_at ? (now - row.answered_at) / 1000 : 0), used);
  }

  /** When Remy dialed these kinds of call in the last 30 days, newest first. Kept apart from the calls, so deleting one doesn't earn another. */
  dialed(now: number, number?: string): number[] {
    this.sql.exec("DELETE FROM phone_dialed WHERE at <= ?", now - 30 * DAY_MS);
    return (number === undefined ? this.sql.exec("SELECT at FROM phone_dialed WHERE number != 'him' ORDER BY at DESC")
      : this.sql.exec("SELECT at FROM phone_dialed WHERE number = ? ORDER BY at DESC", number)).toArray().map((row) => Number(row.at));
  }

  countDialed(number: string, now: number): void {
    this.sql.exec("INSERT INTO phone_dialed (at, number) VALUES (?, ?)", now, number);
  }

  /** They asked not to be called, so Remy never calls this number again, whatever else is deleted. */
  block(number: string, now: number): void {
    this.sql.exec("INSERT INTO phone_people (number, blocked) VALUES (?, ?) ON CONFLICT(number) DO UPDATE SET blocked = excluded.blocked, consent = NULL", number, now);
  }
  blocked(number: string): boolean {
    return this.sql.exec("SELECT number FROM phone_people WHERE number = ? AND blocked IS NOT NULL", number).toArray().length > 0;
  }

  /** He said this person agreed to calls from his AI assistant: who, and when he said so. */
  consent(number: string, who: string, now: number): void {
    this.sql.exec("INSERT INTO phone_people (number, consent) VALUES (?, ?) ON CONFLICT(number) DO UPDATE SET consent = excluded.consent", number, JSON.stringify({ who, at: now }));
  }
  consented(number: string): boolean {
    return this.sql.exec("SELECT number FROM phone_people WHERE number = ? AND consent IS NOT NULL AND blocked IS NULL", number).toArray().length > 0;
  }

  ask(request: PhoneRequest): void {
    this.sql.exec("INSERT OR REPLACE INTO phone_requests (id, expires, json) VALUES (?, ?, ?)", request.id, request.expires_at, JSON.stringify(request));
  }

  settle(id: string): boolean {
    const had = this.sql.exec("SELECT id FROM phone_requests WHERE id = ?", id).toArray().length > 0;
    this.sql.exec("DELETE FROM phone_requests WHERE id = ?", id);
    return had;
  }

  requests(now: number): PhoneRequest[] {
    this.sql.exec("DELETE FROM phone_requests WHERE expires <= ?", now);
    return this.sql.exec("SELECT json FROM phone_requests ORDER BY expires").toArray().map((row) => JSON.parse(String(row.json)) as PhoneRequest);
  }
}

/** A call as the Home window sees it. */
export function shownCall({ inner: _inner, ...call }: Row): Call {
  return call;
}
