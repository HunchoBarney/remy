import type { Bot } from "../bot-contract.ts";
import { botAnswer, botInput, type BotUsage } from "../bots.ts";
import { Refusal } from "../calendar.ts";
import { RANK, type Rank } from "../line.ts";
import { keysClient } from "../keys.ts";
import { timeZoneOf } from "../location.ts";
import type { TurnLog } from "../requests.ts";
import { isReceiptRun } from "../request-receipts.ts";
import type { GitHubApp } from "../github.ts";
import type { Whoop } from "../whoop.ts";
import { nextCheck } from "../suggest.ts";
import { runLimit } from "../runs.ts";
import { REVOKE_RETRY_MS } from "../screens.ts";
import {
  BOT_RETRY_MS, CHECK_TIMEOUT_MS, CHECKS_IDLE_MS, CONFIRM_TTL_MS, HISTORY_TTL_MS, RESUME_MS, SCREEN_TURN,
} from "./constants.ts";
import { attached } from "./helpers.ts";
import type { ScreenRecord, Seat } from "./types.ts";
import type { AnswerHost } from "./answer-precheck.ts";
import type { CallSummaries } from "./call-ops.ts";
import type { MailServices } from "./mail-services.ts";

interface AlarmHost extends Pick<AnswerHost,
  | "admitted" | "bots" | "budget" | "calendar" | "cleanupLive" | "clearConfirm" | "core" | "hasCore" | "homeCtx"
  | "homeEnv" | "inLine" | "mayApprove" | "pendingRun" | "pendingConfirm" | "recorded" | "refreshMail"
  | "requestReceipts" | "savedCleanup" | "schedule" | "screenSessions" | "tasks" | "tier" | "wiped" | "working"
>, Pick<MailServices, "homeMailDesk" | "mailEnabled" | "prunedPushSockets" | "resumes" | "revokedScanSockets" | "suggestions" | "sweepResumes"> {
  readonly callSummaries: CallSummaries;
  readonly botSessions: WeakMap<WebSocket, object>;
  botAnswerer(home: string, install: string | undefined, timeZone: string, rank: Rank): ReturnType<typeof botAnswerer>;
  botsChanged(home: string, revision: number, asked?: WebSocket): void;
  suggest(): Promise<void>;
}

interface SweepLinks {
  gitHubKept(home: string | undefined): GitHubApp | undefined;
  whoopKept(home: string | undefined): Whoop | undefined;
}

export async function alarm(host: AlarmHost, links: SweepLinks, screenSweep: () => Promise<boolean>, coreSeat: () => Promise<Seat>): Promise<void> {
  const nextSummary = host.callSummaries.prune();
  if (Number.isFinite(nextSummary)) {
    const set = await host.homeCtx.storage.getAlarm();
    if (set === null || set > nextSummary) await host.homeCtx.storage.setAlarm(nextSummary);
  }
  if (!host.wiped) host.calendar.cache.expireCalendarEvents();
  host.recorded((record) => record.prune());
  host.sweepResumes();
  if (host.savedCleanup && !host.cleanupLive()) host.clearConfirm();
  await screenSweep();
  const at = (await host.homeCtx.storage.get<number>("historyAt")) ?? 0;
  if (Date.now() - at >= HISTORY_TTL_MS) await host.homeCtx.storage.delete(["history", "historyAt"]);
  const check = await host.homeCtx.storage.get<number>("checkAt");
  if (check !== undefined && check <= Date.now()) {
    for (const ws of host.homeCtx.getWebSockets()) await host.admitted(ws);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error("check timed out"), { name: "TimeoutError" })), CHECK_TIMEOUT_MS); });
    await Promise.race([host.suggest(), late])
      .catch((error) => console.error(JSON.stringify({ event: "suggest_failed", error: error instanceof Error ? error.name : "error" })))
      .finally(() => clearTimeout(timer));
  }
  const mailAt = await host.homeCtx.storage.get<number>("mailCheckAt");
  if (mailAt !== undefined && mailAt <= Date.now()) {
    await host.homeCtx.storage.delete("mailCheckAt");
    const socket = host.homeCtx.getWebSockets().find((ws) => {
      const link = attached(ws);
      return link.home && link.install && link.mailActions && !host.prunedPushSockets.has(ws) && !(ws.readyState >= 2);
    });
    if (socket) {
      const link = attached(socket);
      await host.refreshMail(link.home, timeZoneOf(link.timeZone) ?? "America/Los_Angeles", socket, false, true);
    }
  }
  if (host.pendingRun && isReceiptRun(host.pendingRun.id) && !host.cleanupLive()) host.clearConfirm();
  await scheduledBots(host);
  const outbox = (await host.homeMailDesk())?.outbox;
  if (outbox) host.homeCtx.waitUntil(outbox.run().finally(() => host.schedule()));
  if (host.hasCore()) {
    await coreSeat().catch(() => undefined);
    host.core().agents!.tick();
  }
  await links.gitHubKept(await host.homeCtx.storage.get<string>("homeName"))?.sweep();
  await links.whoopKept(await host.homeCtx.storage.get<string>("homeName"))?.sweep();
  await host.schedule();
}

/** Whether `ws`, a Mac that negotiated bots, may still start and approve this home's bots: same connection, session and proof as when asked. */
export function botLive(host: AlarmHost, ws: WebSocket): () => boolean {
  const session = host.botSessions.get(ws) ?? {};
  host.botSessions.set(ws, session);
  const { conn, node, home, install } = attached(ws);
  return () => {
    const current = attached(ws);
    return !!conn && !!node && !!home && current.conn === conn && current.node === node && current.home === home
      && current.install === install && current.bots === true && host.mayApprove(ws)
      && host.botSessions.get(ws) === session && !host.wiped && !(ws.readyState >= 2)
      && !host.revokedScanSockets.has(ws) && !host.prunedPushSockets.has(ws) && host.homeCtx.getWebSockets().includes(ws);
  };
}

/** One bot run's model call: its granted reads, then one tool-free answer billed to the Mac's install and the home's allowance. */
export function botAnswerer(host: AlarmHost, home: string, install: string | undefined, timeZone: string, rank: Rank) {
  return async (bot: Bot, request: string, signal: AbortSignal, usage: BotUsage) => {
    const input = await botInput(bot, request, host.tasks, host.calendar, timeZone, Date.now(), () => !signal.aborted);
    signal.throwIfAborted();
    const budget = host.budget(home, { waited: () => false, progress: { handoff: true, steps: 0 } });
    return botAnswer(keysClient(host.homeEnv, install, undefined, undefined, budget, undefined, { ...host.inLine(install, rank), retry: false, ...usage }), host.homeEnv.MODEL, input, signal);
  };
}

/** The connected Mac that runs this home's daily bots while Home is closed, if one is online and negotiated bots. */
function scheduledMac(host: AlarmHost): WebSocket | undefined {
  if (host.homeEnv.BOT_SCHEDULES !== "on") return undefined;
  return host.homeCtx.getWebSockets().find((ws) => {
    const link = attached(ws);
    return link.kind === "mac" && link.bots === true && !!link.home && !!link.node && !!link.conn && host.mayApprove(ws)
      && !(ws.readyState >= 2) && !host.revokedScanSockets.has(ws) && !host.prunedPushSockets.has(ws);
  });
}

/**
 * The alarm's daily bots: each one whose local time has come starts on the connected Mac, as a first visit to Bots
 * would. One that asks first only waits there for approval; a paused one, or one that would need a full slot, doesn't run.
 */
async function scheduledBots(host: AlarmHost): Promise<void> {
  const ws = scheduledMac(host);
  if (!ws) return;
  const { home, install, node, conn, timeZone } = attached(ws);
  const zone = timeZoneOf(timeZone) ?? "America/Los_Angeles";
  if (!home || !node || !host.bots.due(Date.now(), zone, true).length) return;
  const live = botLive(host, ws);
  const refuse = () => { throw new Refusal("Reconnect this Mac to use bots."); };
  try {
    const limit = runLimit(await host.tier(home), host.homeEnv.RUN_LIMITS);
    if (!live() || !(await host.admitted(ws, true)) || !live()) return;
    const before = host.bots.snapshot().revision;
    try {
      host.bots.scheduled({
        node, conn, limit, zone, taken: host.working().map((r) => r.slot),
        wait: (work) => host.homeCtx.waitUntil(work), answer: host.botAnswerer(home, install, zone, RANK.later), resolve: refuse, track: refuse,
      });
    } finally {
      const { revision } = host.bots.snapshot();
      if (revision !== before) host.botsChanged(home, revision);
    }
  } catch (error) {
    console.warn(JSON.stringify({ event: "bot_schedule_failed", error: error instanceof Error ? error.name : "error" }));
  }
}

/** One alarm serves the chat's expiry, the next proactive check and the request log's 30 days, whichever comes first. */
export async function schedule(host: AlarmHost, links: SweepLinks, turns: TurnLog, wake: (at: number) => void): Promise<void> {
  const historyAt = await host.homeCtx.storage.get<number>("historyAt");
  const timeZone = await host.homeCtx.storage.get<string>("timeZone");
  const seenAt = await host.homeCtx.storage.get<number>("seenAt");
  const now = Date.now();
  const active = host.homeCtx.getWebSockets().length > 0 || (seenAt !== undefined && now - seenAt < CHECKS_IDLE_MS);
  let check: number | undefined;
  try {
    check = timeZone && active ? nextCheck(now, timeZone, host.suggestions.settings()) : undefined;
  } catch {
    check = undefined;
  }
  await host.homeCtx.storage.put("checkAt", check ?? Number.MAX_SAFE_INTEGER);
  const expires = turns.prune(now);
  const held = (await host.homeCtx.storage.get<Record<string, ScreenRecord>>(SCREEN_TURN)) ?? {};
  const revoke = Object.keys(held).some((session) => !host.screenSessions.has(session)) ? now + REVOKE_RETRY_MS : Infinity;
  const cleanup = (host.savedCleanup || (host.pendingRun && isReceiptRun(host.pendingRun.id))) && host.pendingConfirm ? host.pendingConfirm.at + CONFIRM_TTL_MS : Infinity;
  const resumes = Math.min(...[...host.resumes.values()].map((resume) => resume.at + RESUME_MS));
  const mailAt = host.mailEnabled() ? await host.homeCtx.storage.get<number>("mailCheckAt") : undefined;
  const botMac = scheduledMac(host);
  const botDue = botMac ? host.bots.nextDue(now, timeZoneOf(attached(botMac).timeZone) ?? "America/Los_Angeles") : undefined;
  const bots = botDue === undefined ? Infinity : Math.max(botDue, now + (botDue > now ? 0 : BOT_RETRY_MS));
  const next = Math.min(historyAt === undefined ? Infinity : historyAt + HISTORY_TTL_MS, check ?? Infinity, mailAt ?? Infinity,
    expires ?? Infinity, revoke, cleanup, resumes, host.requestReceipts.prune(now) ?? Infinity, bots, (await host.homeMailDesk())?.outbox.next() ?? Infinity, host.hasCore() ? host.core().agents!.next() : Infinity,
    links.gitHubKept(await host.homeCtx.storage.get<string>("homeName"))?.nextSweep() ?? Infinity, links.whoopKept(await host.homeCtx.storage.get<string>("homeName"))?.nextSweep() ?? Infinity);
  // What the core needs may have come sooner while this looked at the rest.
  const at = Math.min(next, host.callSummaries.prune(), host.hasCore() ? host.core().agents!.next() : Infinity);
  if (!Number.isFinite(at)) return;
  wake(at);
  await host.homeCtx.storage.setAlarm(at);
}
