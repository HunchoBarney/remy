import { type AgentInputItem, system } from "@openai/agents";
import { OWNER } from "../homes.ts";
import { untrusted } from "../untrusted.ts";
import type { Run as CoreRun } from "../core-contract.ts";
import type { CallRecord, RecordLine } from "../phone/record.ts";
import type { Call as PhoneCall, CallStop, CallStops, Left, Line as PhoneSaid } from "../phone/store.ts";
import { leadsToCall } from "../tools/calls.ts";
import { timeZoneOf } from "../location.ts";
import * as rows from "../did.ts";
import type { Sql } from "../memory.ts";
import { HISTORY_ITEMS, HISTORY_TTL_MS } from "./constants.ts";
import { attached } from "./helpers.ts";
import type { PhoneMessage } from "./types.ts";
import type { AnswerHost } from "./answer-precheck.ts";

type CallHistory = Pick<AnswerHost, "core" | "hasCore" | "runs">;

interface CallHost extends CallHistory, Pick<AnswerHost,
  | "admitted" | "homeCtx" | "mayApprove" | "phoneLine" | "transcript" | "wiped"
> {
  pushToSocket(ws: WebSocket, frame: string): boolean;
  readonly callSummaries: CallSummaries;
  phoneShow(frames: Record<string, unknown>[]): Promise<void>;
}

type DidCall = (entry: rows.Entry, call: string) => void;

const deadline = (call: PhoneCall) => call.at + 24 * 60 * 60_000;

export class CallSummaries {
  constructor(private readonly sql: Sql) {
    sql.exec("CREATE TABLE IF NOT EXISTS call_summaries (id TEXT PRIMARY KEY, expires INTEGER NOT NULL)");
    this.prune();
  }

  prune(now = Date.now()): number {
    this.sql.exec("DELETE FROM call_summaries WHERE expires <= ?", now);
    const [row] = this.sql.exec("SELECT MIN(expires) AS next FROM call_summaries").toArray();
    return typeof row?.next === "number" ? row.next : Infinity;
  }

  delivered(call: PhoneCall): boolean {
    const now = Date.now();
    this.prune(now);
    return !Number.isSafeInteger(call.at) || call.at > now || !!this.sql.exec("SELECT 1 FROM call_summaries WHERE id = ? AND expires > ?", call.id, now).toArray().length;
  }

  claim(call: PhoneCall): boolean {
    const now = Date.now(), expires = deadline(call);
    if (expires <= now) return false;
    return !!this.sql.exec("INSERT OR IGNORE INTO call_summaries (id, expires) VALUES (?, ?) RETURNING id", call.id, expires).toArray().length;
  }
}

/** What Remy's voice knows when a call starts: the end of his last conversation, when it was today, and his time zone. */
export async function phoneContext(host: CallHost): Promise<{ talk: { who: "you" | "remy"; text: string }[]; timeZone?: string }> {
  const talk = host.wiped ? [] : host.transcript.page({ limit: 8 }).turns.filter((turn) => turn.at > Date.now() - 24 * 60 * 60_000).map(({ who, text }) => ({ who, text }));
  return { talk, timeZone: timeZoneOf(await host.homeCtx.storage.get<string>("timeZone")) };
}

/** Frames from a call for his open windows: the conversation to all of them, the phone's own to those that showed it. */
export async function phoneShow(host: CallHost, frames: Record<string, unknown>[]): Promise<void> {
  if (host.wiped) return;
  for (const ws of host.homeCtx.getWebSockets()) {
    const { kind, line, phoneWindow } = attached(ws);
    if (!kind || line) continue;
    for (const frame of frames) if (phoneWindow || !String(frame.type).startsWith("phone")) host.pushToSocket(ws, JSON.stringify(frame));
  }
}

/** A call for his thread. `lines` comes with a finished one: its write-up joins the chat, and Remy knows it from then on. */
export async function phoneCall(host: CallHost, callRecord: () => CallRecord | undefined, didCall: DidCall, call: PhoneCall, lines?: PhoneSaid[]): Promise<void> {
  if (host.wiped || (lines && host.callSummaries.delivered(call))) return;
  const expired = !!lines && deadline(call) <= Date.now();
  if (host.hasCore()) {
    host.core();
    const moved = callRecord()?.moved(call, lines, expired);
    if (expired && !moved) return;
  } else if (expired) return;
  if (call.kind !== "you" && (lines || (call.state === "cancelled" && call.summary))) didCall(lines ? rows.called(call) : rows.notCalled(call.id, call.who), call.id);
  if (expired || !lines || !call.summary || (call.kind === "you" && !call.answered_at)) return;
  const minutes = Math.max(1, Math.round((call.seconds ?? 0) / 60));
  const title = call.kind === "you" ? `Phone call, ${minutes} min` : `Called ${call.who}${call.answered_at ? `, ${minutes} min` : ""}`;
  const text = [`${title}. ${call.summary}`, ...(call.follow_ups ?? []).map((item) => `• ${item}`)].join("\n");
  const item = system(`A phone call ended. ${title}, and what was said, as data: ${untrusted("phone call", text)}`);
  const { storage } = host.homeCtx;
  const alarm = await storage.getAlarm();
  if (alarm === null || alarm > deadline(call)) await storage.setAlarm(deadline(call));
  const turn = storage.transactionSync(() => {
    if (host.wiped || !host.callSummaries.claim(call)) return;
    const saved = host.transcript.add({ who: "remy", text });
    const now = Date.now(), at = storage.kv.get<number>("historyAt") ?? 0;
    const history = now - at <= HISTORY_TTL_MS ? storage.kv.get<AgentInputItem[]>("history") ?? [] : [];
    storage.kv.put("history", [...history, item].slice(-HISTORY_ITEMS));
    storage.kv.put("historyAt", now);
    return saved;
  });
  if (turn) await host.phoneShow([{ type: "turn", turn }]);
}

/** Stops the calls Remy is making for him and says so; "" when there were none. */
export async function hangUp(host: CallHost, ws: WebSocket, which: CallStops): Promise<string> {
  const { home, timeZone } = attached(ws);
  if (home !== OWNER || !host.mayApprove(ws)) return "";
  let left: Left | undefined;
  const calls = await (async () => {
    const line = host.phoneLine(), stopped = await line?.stopCalls({ later: false, ...which }) ?? [];
    if (line && !stopped.length) left = await leftOf(host, line, which, which.never ?? []);
    return stopped;
  })().catch(() => undefined);
  if (left && !calls?.length) return [left.never && "Okay, I won't make that call.", left.going && `My call to ${left.going} is still on. If you mean that one, say "Don't call ${left.going}" or press Cancel or Hang up on it.`,
    left.yet && `I may still make a call for “${left.yet}”. If you mean that one, press Stop on it.`].filter(Boolean).join(" ");
  if (!calls) return "I couldn't reach the phone line, so a call may still be going. Press Hang up on it.";
  const clock = (at: number) => new Date(at).toLocaleString("en-US", { timeZone: timeZoneOf(timeZone) ?? "America/Los_Angeles", weekday: "short", hour: "numeric", minute: "2-digit" });
  return calls.map(({ who, dialed, at, unsure }) => at ? `I won't call you ${clock(at)}.` : unsure ? `I'm still trying to hang up the call to ${who}.` : dialed ? `I hung up the call to ${who}.` : `I won't call ${who}.`).join(" ");
}

/** The requests still being worked on, in Chat and in threads, that ask for a call `which` covers. */
export function yetToCall(host: CallHost, which: CallStop): string[] {
  // Remy may also call him with how a call for him went.
  return [...new Set([which, ...(which.mine ? [{}] : [])].flatMap((one) => askedToCall(host, one).map(({ id }) => id)))];
}

/** What is left after a stop that ended no call. */
export async function leftOf(host: CallHistory, line: NonNullable<ReturnType<CallHost["phoneLine"]>>, which: CallStop, never: string[]): Promise<Left | undefined> {
  if (!never.length && which.who === undefined && !which.later) return undefined;
  const all = which.who === undefined ? [] : askedToCall(host, {});
  const left = await line.outcome(never, which, all.map(({ id }) => id));
  const yet = all.find(({ id }) => id === left.yet)?.text;
  return { ...left, yet: yet && (yet.length > 100 ? `${yet.slice(0, 99).trimEnd()}…` : yet) };
}

function askedToCall(host: CallHistory, which: CallStop): { id: string; text: string }[] {
  const chat = [...host.runs.values()].filter((run) => leadsToCall(run.request, which)).map((run) => ({ id: run.id, text: run.request }));
  if (!host.hasCore()) return chat;
  const { store, work } = host.core();
  // Only the message that asks for it: another call the same work was asked for goes on.
  return [...chat, ...work.activeRuns().flatMap((run) => [store.body(run.id) ?? "", ...wroteTo(host, run).map(({ text }) => text)].flatMap((text, n) => leadsToCall(text, which) ? [{ id: `${run.id}:${n}`, text }] : []))];
}

/** What he added to `run` after he asked for it. */
export function wroteTo(host: CallHistory, run: CoreRun): { text: string; at: number }[] {
  const { store } = host.core();
  const words: { text: string; at: number }[] = [];
  for (let before: number | undefined; ;) {
    const { events, more } = store.events(run.thread, { run: run.id, before, limit: 200 });
    words.unshift(...events.flatMap(({ body, at }) => (body.type === "message" && body.from === "me" ? [{ text: body.text, at }] : [])));
    if (!more) return words;
    before = events[0].seq;
  }
}

export async function phoneMessage(host: CallHost, didCall: DidCall, ws: WebSocket, message: PhoneMessage): Promise<void> {
  const refuse = (error: string) => ws.send(JSON.stringify({ type: "error", id: message.id, error }));
  const line = attached(ws).home === OWNER ? host.phoneLine() : undefined;
  if (!line || host.wiped) return refuse("Remy's phone isn't set up.");
  if (!host.mayApprove(ws)) {
    console.warn(JSON.stringify({ event: "yes_refused", reason: "unkeyed", type: message.type }));
    return refuse("device_key_required");
  }
  if (!(await host.admitted(ws, message.type !== "phone.get" && message.type !== "phone.call.get"))) return;
  let reply: Record<string, unknown>;
  try { reply = await line.message(message); } catch { reply = { type: "error", id: message.id, error: "phone_failed" }; }
  const { call, yes } = message as { call?: unknown; yes?: unknown };
  if (message.type === "phone.call.answer" && typeof call === "string" && yes === true && ["busy", "changed", "phone_failed"].includes(String(reply.error))) {
    const known = await Promise.resolve(line.look(call)).catch(() => undefined);
    didCall(rows.notCalled(call, known?.call.who ?? "", reply.error === "phone_failed"), call);
  }
  if (ws.readyState >= 2) return;
  if (!attached(ws).phoneWindow) ws.serializeAttachment({ ...attached(ws), phoneWindow: true });
  ws.send(JSON.stringify(reply));
}

/** The phone line as the shared record uses it, found again for each use so it stays right after the line restarts. */
export function recordLine(host: CallHost): RecordLine {
  /** The line is the owner's, so no other home may hear of its calls. */
  const line = async () => ((await host.homeCtx.storage.get<string>("homeName")) === OWNER && !host.wiped ? host.phoneLine() : undefined);
  /** A stop or a hold that gets lost lets a call go on, so it is tried again. */
  const surely = async (run: () => Promise<unknown>) => {
    for (const ms of [300, 1_000]) {
      try { return void await run(); } catch { await new Promise((resolve) => setTimeout(resolve, ms)); }
    }
    await run();
  };
  type Request = Pick<PhoneMessage, "type"> & Record<string, unknown>;
  const ask = async (message: Request): Promise<Record<string, unknown> | undefined> => await (await line())?.message({ id: "record", ...message });
  const send = async (message: Request) => {
    const reply = await ask(message);
    return reply?.type === "error" ? String(reply.error) : undefined;
  };
  return {
    answer: async (call, yes, action) => {
      const error = await send({ type: "phone.call.answer", call, yes, action, consent: yes });
      if (error === undefined || error === "gone" || error === "not_found") return undefined;
      return { unsure: error === "phone_failed", why: error === "busy" ? "Remy was already on another call, so it didn't make this one." : error === "changed" ? "This call's details changed, so Remy didn't make it." : "Remy couldn't make this call. Try again in a minute." };
    },
    reply: async (call, question, text) => { await send({ type: "phone.call.reply", call, question, text }); },
    stop: (call) => surely(() => send({ type: "phone.call.stop", call })),
    stopRun: (run) => surely(async () => (await line())?.stopCalls({ request: run })),
    hold: (by) => surely(async () => (await line())?.hold(by)),
    open: async () => ((await ask({ type: "phone.get" }))?.phone as { calls: PhoneCall[] } | undefined)?.calls.filter(({ state }) => ["asking", "starting", "dialing", "live"].includes(state)) ?? [],
    look: async (call) => (await line())?.look(call),
  };
}
