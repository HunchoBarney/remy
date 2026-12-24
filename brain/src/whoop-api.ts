/**
 * What Remy asks WHOOP for (docs/whoop.md): the addresses, one request with a deadline, and last night's sleep and today's
 * recovery read out of WHOOP's answers. No error here carries anything WHOOP said, so nothing of his can reach a log.
 */

import { sha256 } from "./homes.ts";

export const WHOOP_HOST = "https://api.prod.whoop.com";
export const WHOOP_AUTHORIZE = `${WHOOP_HOST}/oauth/oauth2/auth`;
export const WHOOP_TOKEN = `${WHOOP_HOST}/oauth/oauth2/token`;
export const WHOOP_DATA = `${WHOOP_HOST}/developer/v2`;
/** What he allows, and `offline`, which lets Remy renew the sign-in without asking for more data. */
export const WHOOP_READS = ["read:sleep", "read:recovery"];
export const WHOOP_SCOPE = [...WHOOP_READS, "offline"].join(" ");
/** A request WHOOP hasn't answered by now is given up on. */
export const WHOOP_TIMEOUT_MS = 15_000;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** How far back his sleep is looked for. */
const LOOK_MS = 48 * HOUR;

/** WHOOP is out of reach or limiting requests. `lost`: it may have acted on the request. */
export class WhoopError extends Error {
  override name = "WhoopError";
  constructor(readonly status: number, readonly lost: boolean, readonly retryAfter?: number) {
    super(`WHOOP answered ${status}`);
  }
}

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;
interface SleepRow { id?: unknown; cycle_id?: unknown; start?: unknown; end?: unknown; timezone_offset?: unknown; nap?: unknown; score_state?: unknown; score?: { stage_summary?: Record<string, unknown>; sleep_performance_percentage?: unknown } }
/** The parts of WHOOP's answers Remy reads. None of them is sure to be there or to be what it should. */
export interface WhoopSaid {
  error?: unknown; access_token?: unknown; refresh_token?: unknown; expires_in?: unknown; scope?: unknown;
  records?: unknown; score_state?: unknown; sleep_id?: unknown; score?: Record<string, unknown>;
}
export interface WhoopReply { status: number; data?: WhoopSaid | null }

/** One request to WHOOP. A refusal is returned for the caller to read; no answer, a server failure or a rate limit throws. */
export async function whoopCall(send: Fetch, timeout: number, method: string, url: string, { token, form }: { token?: string; form?: Record<string, string> } = {}): Promise<WhoopReply> {
  let reply: Response;
  let text: string;
  try {
    reply = await send(url, {
      method, redirect: "manual", signal: AbortSignal.timeout(timeout),
      headers: { accept: "application/json", "user-agent": "Remy", "cache-control": "no-store", ...(token ? { authorization: `Bearer ${token}` } : {}), ...(form ? { "content-type": "application/x-www-form-urlencoded" } : {}) },
      ...(form ? { body: new URLSearchParams(form).toString() } : {}),
    });
    text = await reply.text();
  } catch {
    throw new WhoopError(408, true);
  }
  if (reply.status === 429) {
    const wait = Number(reply.headers.get("retry-after") ?? reply.headers.get("x-ratelimit-reset"));
    throw new WhoopError(429, false, wait > 0 ? Math.min(Math.ceil(wait), 86_400) : 60);
  }
  if (reply.status >= 500) throw new WhoopError(reply.status, true);
  let data: WhoopSaid | null | undefined;
  try {
    data = text ? JSON.parse(text) : undefined;
  } catch {
    if (reply.ok) throw new WhoopError(408, true);
  }
  return { status: reply.status, data };
}

export const hashed = (value: string) => sha256(`remy-whoop:${value}`);

/** `pending`: WHOOP is still working it out. `unscorable`: it can't. */
type Scored = "scored" | "pending" | "unscorable";
/** Minutes, and times in milliseconds. `offset` is how far his clock was from UTC where he slept, in minutes. */
export interface WhoopSleep { state: Scored; start: number; end: number; offset: number; asleep?: number; light?: number; deep?: number; rem?: number; awake?: number; performance?: number }
export interface WhoopRecovery { state: Scored | "none" | "unavailable"; score?: number; hrv?: number; resting?: number; calibrating?: true }

const SCORED: Record<string, Scored> = { SCORED: "scored", PENDING_SCORE: "pending", UNSCORABLE: "unscorable" };
const amount = (value: unknown): number | undefined => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
const percent = (value: unknown): number | undefined => { const said = amount(value); return said === undefined || said > 100 ? undefined : Math.round(said); };
const minutes = (value: unknown): number | undefined => { const said = amount(value); return said === undefined ? undefined : Math.round(said / MINUTE); };
const known = <T extends object>(values: T): T => Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined)) as T;

/** WHOOP's "+hh:mm", "-hh:mm" or "Z", in minutes. */
export function offsetOf(value: unknown): number {
  const said = /^([+-])(\d{2}):?(\d{2})$/.exec(typeof value === "string" ? value : "");
  return said ? (said[1] === "-" ? -1 : 1) * (Number(said[2]) * 60 + Number(said[3])) : 0;
}

const dateIn = (timeZone: string, at: number) => new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(at);

export const sleepsPath = (now: number) => `/activity/sleep?${new URLSearchParams({ start: new Date(now - LOOK_MS).toISOString(), limit: "25" })}`;

/**
 * Last night's sleep: the latest one that isn't a nap and that he woke from today. Today is the date where he is now, and
 * he woke on it by the clock here or by the clock where he slept, so a flight between the two doesn't lose the night.
 */
export function lastNight(data: WhoopReply["data"], now: number, timeZone: string): { sleep: WhoopSleep; id: string; cycle: number } | undefined {
  if (!Array.isArray(data?.records)) throw new WhoopError(408, false);
  const today = dateIn(timeZone, now);
  const nights = (data.records as (SleepRow | null)[]).flatMap((row) => {
    const start = Date.parse(String(row?.start)), end = Date.parse(String(row?.end)), state = SCORED[String(row?.score_state)];
    if (row?.nap !== false || !state || !(end > start) || end > now + 5 * MINUTE || typeof row.id !== "string" || typeof row.cycle_id !== "number" || !Number.isSafeInteger(row.cycle_id)) return [];
    const offset = offsetOf(row.timezone_offset);
    return dateIn(timeZone, end) === today || new Date(end + offset * MINUTE).toISOString().slice(0, 10) === today ? [{ row, id: row.id, cycle: row.cycle_id, start, end, state, offset }] : [];
  }).sort((a, b) => b.end - a.end);
  const night = nights[0];
  if (!night) return undefined;
  const { row, id, cycle, start, end, state, offset } = night;
  const stages = state === "scored" ? row.score?.stage_summary : undefined;
  const parts = [stages?.total_light_sleep_time_milli, stages?.total_slow_wave_sleep_time_milli, stages?.total_rem_sleep_time_milli].map(amount);
  const asleep = parts.every((part) => part !== undefined) ? minutes(parts.reduce((sum, part) => sum! + part!, 0)) : undefined;
  return {
    id, cycle,
    sleep: known({
      state: state === "scored" && asleep === undefined ? "unscorable" : state, start, end, offset,
      asleep, light: minutes(parts[0]), deep: minutes(parts[1]), rem: minutes(parts[2]), awake: minutes(stages?.total_awake_time_milli),
      performance: state === "scored" ? percent(row.score?.sleep_performance_percentage) : undefined,
    }),
  };
}

/** The recovery WHOOP gave for that sleep, or none when it's about another. */
export function recoveryFor(sleep: string, { status, data }: WhoopReply): WhoopRecovery {
  if (status === 404) return { state: "none" };
  const state = SCORED[String(data?.score_state)];
  if (status !== 200 || !data || !state) return { state: "unavailable" };
  if (data.sleep_id !== sleep) return { state: "none" };
  const score = state === "scored" ? percent(data.score?.recovery_score) : undefined;
  if (score === undefined) return { state: state === "scored" ? "unscorable" : state };
  const whole = (value: unknown) => { const said = amount(value); return said === undefined ? undefined : Math.round(said); };
  return known({ state, score, hrv: whole(data.score?.hrv_rmssd_milli), resting: whole(data.score?.resting_heart_rate), calibrating: data.score?.user_calibrating === true ? true as const : undefined });
}
