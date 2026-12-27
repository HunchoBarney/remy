import { type AppAction, appRead, ComposioApps, repliesByMail, settle } from "../apps.ts";
import { activity, CALENDAR_APPS, Refusal, REMY_DELETE_EVENT } from "../calendar.ts";
import { googleEventId } from "../feed.ts";
import { sha256 } from "../homes.ts";
import type { CoreCommand } from "../core-contract.ts";
import type { Raw } from "../mail-read.ts";
import type { Memory } from "../memory.ts";
import { TASK_APPS } from "../tasks.ts";
import { REMY_FORGET } from "../tools/memory.ts";
import { actOnCore, REMY_CORE } from "../tools/work.ts";
import { sendMailboxes } from "../runs.ts";
import { builtUndo, type Prepare, type ScanRead, fmt, HeldReply, isBulk, REMY_BULK, REMY_BULK_UNDO, REMY_UNDO, runBulk, undoBulk } from "../bulk.ts";
import * as rows from "../did.ts";
import { recheck, type InboxScope, KINDS, REMY_UNSUBSCRIBE, runUnsubscribe, type Scan, scanInbox, type Unsubscribe } from "../cleanup.ts";
import type { UndoOffer } from "../tools/inbox.ts";
import { draftedInChat, hisDrafts } from "./app-ops.ts";
import { SCAN_FRESH_MS } from "./constants.ts";
import { checkRecipients, forgetTarget } from "./helpers.ts";
import type { Local } from "./types.ts";
import type { MailServices } from "./mail-services.ts";

type LocalHost = Pick<MailServices,
  | "apps" | "bulk" | "calendar" | "changed" | "core" | "coreOn" | "deletions" | "did" | "feed" | "forgetAll"
  | "forgetInChat" | "forgetTurns" | "from" | "homeCtx" | "inboxScan" | "inviteAnswered"
  | "mailChanged" | "mailSentBy" | "memoryFor" | "memoryNow" | "receipts" | "recorded" | "remy" | "runs"
  | "tasks" | "transcript" | "undos" | "unseenInChat" | "writtenTo" | "writtenToFor" | "writtenToReads"
>;

/** Runs an approved action the home does itself rather than an app; undefined for an app's own action. */
export function local(host: LocalHost, action: AppAction, context: Local = {}): Promise<{ ok: boolean; text: string; unsure?: boolean }> | undefined {
  if (action.tool === REMY_BULK) return host.bulk(action, context);
  if (action.tool === REMY_CORE) return Promise.resolve(host.coreOn ? actOnCore(host.core(), host.remy(), action.arguments as unknown as CoreCommand) : { ok: false, text: "That isn't available." });
  if (action.tool === REMY_BULK_UNDO) return unbulk(host, action, context);
  if (action.tool === REMY_UNDO) return undoReceipt(host, String(action.arguments.receipt ?? ""), context);
  if (action.tool === REMY_UNSUBSCRIBE) return unsubscribe(host, action, context);
  if (action.tool === REMY_FORGET) return forgetApproved(host, action, context);
  const review = host.calendar.reviews.get(action);
  if (review?.invite) return host.calendar.answerOnce(review.invite, async () => {
    const apps = context.apps ?? await host.apps(context.home, true, context.canDispatch, context.approval);
    if (!review.current()) return { ok: false, text: "Refresh the calendar and check that invite again. Nothing was sent." };
    return await apps?.run(action, context.signal) ?? { ok: false, text: "Cloud apps aren't available." };
  });
  if (action.tool !== REMY_DELETE_EVENT) return undefined;
  if (context.canDispatch?.() === false) return Promise.resolve({ ok: false, text: "Stopped before deleting." });
  return Promise.resolve(host.calendar.deleteOwn(String(action.arguments.id)) ? { ok: true, text: "Deleted." } : { ok: false, text: "That event had already gone." });
}

/** Forgets what his tap on a card said yes to, from the chat too. */
async function forgetApproved(host: LocalHost, action: AppAction, { home, canDispatch, window }: Local): Promise<{ ok: boolean; text: string }> {
  if (canDispatch?.() === false) return { ok: false, text: "Stopped before forgetting that." };
  const target = forgetTarget(action);
  const memory = host.memoryFor(home);
  if (target === "all") {
    await host.forgetAll(memory, home, window);
  } else {
    const gone = await memory.forget(target.ids);
    const about = target.about ? [target.about, ...await memory.forgetAbout(target.about)] : [];
    await host.forgetInChat([...gone.map((fact) => fact.text), ...about], home, window);
  }
  window?.send(JSON.stringify({ type: "memory", ...(await host.memoryNow(home)) }));
  return { ok: true, text: "Forgotten." };
}

export async function forgetAll(host: LocalHost, memory: Memory, home: string | undefined, ws?: WebSocket): Promise<number> {
  const gone = await memory.forget("all");
  for (const run of host.runs.values()) run.turn.forgotAll = true;
  host.deletions++;
  await host.homeCtx.storage.delete(["history", "historyAt"]);
  await host.forgetTurns(host.transcript.clear(), home, ws);
  return gone.length;
}

/** Whether an approved action's receipt comes from the home rather than from the app's answer. */
export function receipted(host: LocalHost, action: AppAction): boolean {
  return host.receipts.has(action) || isBulk(action) || action.tool === REMY_CORE || action.tool === REMY_FORGET || action.tool === REMY_UNDO || action.tool === REMY_UNSUBSCRIBE;
}

/** Gmail inbox metadata, reusing a recent read of the same scope and account when available. */
export async function readInbox(host: LocalHost, home: string | undefined, progress: (step: string) => void, signal: AbortSignal, scope: InboxScope, recorded?: ComposioApps, old = false): Promise<Scan | undefined> {
  const current = host.feed.current();
  const started = Date.now();
  const apps = recorded ?? await host.apps(home);
  const account = await apps?.connectedAccount("gmail");
  signal.throwIfAborted();
  if (!apps || !account) return undefined;
  const key = await sha256(account);
  if (!current(`gmail:${key}:`)) return undefined;
  if (host.inboxScan?.scan.gmailAccount === account && host.inboxScan.scope === scope && host.inboxScan.old === old && Date.now() - host.inboxScan.at < SCAN_FRESH_MS) return host.inboxScan.scan;
  const setupMs = Date.now() - started;
  const read: ScanRead = (tool, args, pageSignal) => apps.execute(tool, args, pageSignal, account);
  const scan = await scanInbox(read, { signal, progress, scope, old, ...(scope === "full" ? { people: host.writtenToFor(key, read, 0) } : {}) });
  if (!current(`gmail:${key}:`)) return undefined;
  scan.gmailAccount = account;
  console.log(JSON.stringify({
    event: "inbox_scanned", scope, scanned: scan.scanned, ms: scan.ms, setup_ms: setupMs, inbox_pages: scan.inboxPages, inbox_ms: scan.inboxMs,
    sent_ms: scan.sentMs, classify_ms: scan.classifyMs, ...(scan.stopped ? { stopped: scan.stopped } : {}),
    ...(scan.phases ? { list_ms: scan.phases.listMs, senders_ms: scan.phases.sendersMs, old_ms: scan.phases.oldMs, gmail_calls: scan.phases.calls } : {}),
    ...(scan.keepIncomplete ? { keep_incomplete: true } : {}),
    ...(scan.peopleIncomplete ? { people_incomplete: true } : {}),
    ...Object.fromEntries(KINDS.map((kind) => [kind, scan.kinds[kind].ids.length])),
  }));
  if (!scan.sentIncomplete && !scan.keepIncomplete && !scan.peopleIncomplete && (!scan.stopped || scan.stopped === "preview")) host.inboxScan = { at: Date.now(), scope, old, scan };
  return scan;
}

/**
 * Who he writes to for the Gmail account hashed as `account` (cleanup.ts WrittenTo): one read at a time per account,
 * kept running after a scan stops waiting so the next one has it; `fresh` skips the top-up when it was read that recently.
 */
export function writtenToFor(host: LocalHost, account: string, run: ScanRead, fresh: number): Promise<string[] | undefined> {
  let pending = host.writtenToReads.get(account);
  if (!pending) {
    pending = host.writtenTo.addresses(account, run, { fresh }).catch((error) => {
      console.warn(JSON.stringify({ event: "written_to_failed", error: error instanceof Error ? error.name : "error" }));
      return undefined;
    }).finally(() => { if (host.writtenToReads.get(account) === pending) host.writtenToReads.delete(account); });
    host.writtenToReads.set(account, pending);
    host.homeCtx.waitUntil(pending);
  }
  return pending;
}

/** One yes to a bulk change (src/bulk.ts): it runs in batches, the home keeps its undo, and its receipt goes to the run, whose Undo takes it back. */
export async function bulk(host: LocalHost, action: AppAction, context: Local): Promise<{ ok: boolean; text: string; unsure?: boolean }> {
  const apps = context.apps ?? await host.apps(context.home, true, context.canDispatch);
  const bulk = action.arguments as unknown as Parameters<typeof runBulk>[1];
  const account = bulk.gmailCleanup?.account;
  if (bulk.gmailCleanup && (!account || !apps)) return { ok: false, text: "Gmail isn't connected, so I archived 0 emails." };
  if (!apps) return { ok: false, text: "Cloud apps aren't available." };
  if (account && await apps.connectedAccount("gmail").catch(() => undefined) !== account) {
    return { ok: false, text: "I couldn't verify the Gmail account in that cleanup plan, so I archived 0 emails. Ask me for a fresh plan." };
  }
  host.inboxScan = undefined;
  const held = new Map<string, string[]>(), newer: Raw[] = [];
  const unshown = async (tool: string, args: Record<string, unknown>) => {
    if (bulk.asked === undefined || !repliesByMail({ tool, arguments: args })) return;
    const thread = String(args.thread_id);
    const found = await host.unseenInChat((tool, args, signal) => apps.execute(tool, args, signal), thread, hisDrafts(host.feed, apps, thread), bulk.asked, undefined, context.signal);
    if (!found) return;
    const { why } = found;
    newer.push(...found.newer);
    held.set(why, [...held.get(why) ?? [], bulk.groups?.find((group) => group.ids.includes(thread))?.label ?? String(args.recipient_email ?? "someone")]);
    throw new HeldReply(why);
  };
  const run: ScanRead = async (tool, args, signal) => {
    const send = context.approval;
    if (!send?.batches || tool !== bulk.tool) {
      await unshown(tool, args);
      const data = await apps.execute(tool, args, signal ?? context.signal, account);
      draftedInChat(host.feed, { tool, arguments: args }, data);
      return data;
    }
    const batch = send.batches.next();
    const body = JSON.stringify(args);
    if (batch.done || JSON.stringify(batch.value) !== body) throw new Refusal("That batch is no longer approved.");
    const count = sendMailboxes(args).length;
    send.batch = { args: body, count, used: false };
    try {
      if (send.withdrawn) throw new Refusal("That approval is no longer available.");
      checkRecipients(send);
      await unshown(tool, args);
      const data = await apps.execute(tool, args, signal ?? context.signal, account);
      draftedInChat(host.feed, { tool, arguments: args }, data);
      return data;
    } finally {
      send.refresh = undefined;
      send.batch = undefined;
      if (send.nextRecipient !== undefined) send.nextRecipient += count;
    }
  };
  const prepare: Prepare | undefined = bulk.gmailCleanup ? async (batch) => {
    const fresh = await recheck(run, { ...bulk, ids: batch }, { signal: context.signal });
    console.log(JSON.stringify({ event: "cleanup_rechecked", ok: Boolean(fresh), ...(fresh ? { kept: fresh.bulk.ids.length, changed: fresh.changed } : {}) }));
    return fresh && { ids: fresh.bulk.ids, steps: (fresh.bulk.undo ?? []).map((step) => (Array.isArray(step.ids) ? step.ids : []) as string[]) };
  } : undefined;
  const done = await runBulk(run, bulk, {
    signal: context.signal, prepare, progress: (n, of) => context.status?.(`Working: ${n.toLocaleString("en-US")} of ${of.toLocaleString("en-US")} ${bulk.noun}`),
  });
  console.log(JSON.stringify({ event: "bulk_ran", app: bulk.app, tool: bulk.tool, done: done.done, ok: done.ok, ...(done.unsure ? { unsure: true } : {}), ...(done.skipped ? { skipped: done.skipped } : {}), ...(done.unchecked ? { unchecked: done.unchecked } : {}) }));
  const planned = Array.isArray(bulk.ids) ? bulk.ids.length : 0;
  if (context.approval?.blockedRecipients?.size) context.approval.withdrawn = true;
  if (context.approval && !done.unsure) {
    const noun = !context.approval.sending ? bulk.noun : /^(?:GMAIL|OUTLOOK)_/.test(bulk.tool) ? "emails" : "messages";
    if (done.ok && done.done === planned) context.approval.confirmed = context.approval.sending ? `Sent ${fmt(done.done)} ${noun}.` : done.text;
    else if (context.approval.withdrawn && done.done < planned) context.approval.partial = `I stopped after ${fmt(done.done)} of ${fmt(planned)} ${noun}.`;
  }
  if (!done.done && done.unchecked === planned) return { ok: false, text: "Gmail couldn't recheck your inbox right before archiving, so I archived 0 emails. Try again in a minute." };
  if (!done.done && done.skipped === planned) return { ok: false, text: "Those emails have all left your inbox, been starred or moved to Primary since the plan, so I archived 0 emails." };
  const unsent = [...held].map(([why, who]) => ` ${why}, so your ${who.length === 1 ? "reply" : "replies"} to ${new Intl.ListFormat("en-US").format(who)} ${who.length === 1 ? "wasn't" : "weren't"} sent.`).join("");
  const left = [...held.values()].flat().length;
  host.feed.readInChat(newer);
  if (left && context.approval) context.approval[done.unsure ? "unconfirmed" : "partial"] = done.done || done.unsure ? done.text + unsent : `Nothing was sent.${unsent}`;
  if (left && left === planned) return { ok: false, text: `Nothing was sent.${unsent}` };
  const item = activity({ app: String(bulk.app), text: done.receipt, undoable: Boolean(done.restore), afterYes: true, verified: false });
  if (done.restore) host.undos.keep(item.id, done.restore);
  context.receipt?.(item);
  context.did?.(rows.bulked(item.id, bulk, done));
  const changed = done.skipped ?? 0;
  const skipped = changed ? ` ${changed === 1 ? "1 email had" : `${fmt(changed)} emails had`} left your inbox, been starred or moved to Primary since the plan, so I left ${changed === 1 ? "it" : "them"}.` : "";
  return { ok: done.ok, text: done.text + skipped + unsent, ...(done.unsure ? { unsure: true } : {}) };
}

/** One yes to an unsubscribe: a one-click POST or an email to each sender's list address, with one receipt. */
async function unsubscribe(host: LocalHost, action: AppAction, context: Local): Promise<{ ok: boolean; text: string; unsure?: boolean }> {
  const apps = context.apps ?? await host.apps(context.home, true, context.canDispatch);
  if (!apps) return { ok: false, text: "Cloud apps aren't available." };
  const post = async (url: string) => {
    while (context.approval?.checks.size) await Promise.all(context.approval.checks);
    if (context.approval?.withdrawn || context.canDispatch?.() === false) return false;
    const deadline = AbortSignal.timeout(15_000);
    if (context.approval) context.approval.dispatched = true;
    const reply = await fetch(url, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "List-Unsubscribe=One-Click", redirect: "manual", signal: context.signal ? AbortSignal.any([context.signal, deadline]) : deadline });
    return reply.status < 400;
  };
  context.status?.("Unsubscribing");
  const targets = (action.arguments.targets ?? []) as Unsubscribe[];
  const done = await runUnsubscribe(async (tool, args) => {
    try {
      return await apps.execute(tool, args, context.signal);
    } finally {
      if (context.approval?.nextRecipient !== undefined) context.approval.nextRecipient++;
    }
  }, post,
    targets, context.signal, () => !!context.approval?.withdrawn);
  if (context.approval && done.unsure) {
    context.approval.unconfirmed = `Unsubscribed from ${fmt(done.done)} of ${fmt(targets.length)} ${targets.length === 1 ? "sender" : "senders"}; ${fmt(done.unconfirmed)} unconfirmed. Check before trying again.`;
  } else if (context.approval && done.ok) {
    if (done.done === targets.length) context.approval.confirmed = done.text;
    else if (context.approval.withdrawn || context.approval.blockedRecipients?.size) context.approval.partial = done.text;
  }
  const item = activity({ app: "gmail", text: done.text, undoable: false, afterYes: true, verified: false });
  context.receipt?.(item);
  context.did?.(rows.unsubscribed(item.id, targets.length, done));
  return done;
}

/** A bulk change taken back. */
async function unbulk(host: LocalHost, action: AppAction, context: Local): Promise<{ ok: boolean; text: string }> {
  const apps = context.apps ?? await host.apps(context.home, true, context.canDispatch);
  if (!apps) return { ok: false, text: "Cloud apps aren't available." };
  host.inboxScan = undefined;
  const account = typeof action.arguments.account === "string" ? action.arguments.account : undefined;
  return undoBulk((tool, args) => apps.execute(tool, args, context.signal, account), action.arguments, {
    progress: (n, of) => context.status?.(`Undoing: ${n.toLocaleString("en-US")} of ${of.toLocaleString("en-US")}`),
  });
}

/**
 * A spoken undo, put to him first (JARA-139-01): the newest bulk change from the last week (of `app`, when given) and a
 * question naming its receipt; his yes runs that receipt's kept undo, which code built from the change he approved.
 */
export async function undoOffer(host: LocalHost, home: string | undefined, app?: string): Promise<UndoOffer> {
  const id = host.undos.latest(REMY_BULK_UNDO, app);
  const action = id ? host.undos.peek(id) : undefined;
  if (!id || !action || !builtUndo(action)) return "There's nothing from the last week to undo.";
  const steps = (Array.isArray(action.arguments.steps) ? action.arguments.steps : []) as { tool?: string; ids?: unknown[] }[];
  const count = new Set(steps.flatMap((step) => (Array.isArray(step.ids) ? step.ids : []).map(String))).size;
  const slug = String(action.arguments.app ?? "");
  const known = steps[0]?.tool ? (await (await host.apps(home))?.appOf(steps[0].tool).catch(() => undefined))?.name : undefined;
  const name = known ?? (slug.charAt(0).toUpperCase() + slug.slice(1));
  return {
    question: `${name}: undo “${String(action.arguments.receipt ?? "the last change")}”, putting ${fmt(count)} ${String(action.arguments.noun ?? "items")} back as they were. Should I go ahead?`,
    action: { tool: REMY_UNDO, arguments: { receipt: id } },
    app: name,
  };
}

/** The undo kept for receipt `id`, once he said yes to it; that receipt then shows it was undone. */
async function undoReceipt(host: LocalHost, id: string, context: Local): Promise<{ ok: boolean; text: string; unsure?: boolean }> {
  const action = id ? host.undos.take(id) : undefined;
  if (!action || !builtUndo(action)) return { ok: false, text: "That change can't be undone any more." };
  const result = await settle(unbulk(host, action, context));
  console.log(JSON.stringify({ event: "bulk_undone", app: action.arguments.app, ok: result.ok, ...(result.unsure ? { unsure: true } : {}) }));
  if (!result.ok) {
    host.undos.keep(id, action);
    if (result.unsure) host.recorded((record) => record.undoUnconfirmed(id));
    return result.unsure ? { ok: false, unsure: true, text: "The app didn't say whether everything went back. Want me to look?" }
      : { ok: false, text: "The app didn't take it, so not everything went back. Ask me again in a moment." };
  }
  host.undos.undone(undefined, id);
  host.recorded((record) => record.undone(id));
  context.updated?.({ id, at: Date.now(), app: String(action.arguments.app ?? "remy"), text: String(action.arguments.receipt ?? "Changed"), undoable: false, undone: true });
  return { ok: true, text: result.text };
}

/** After actions ran: the receipt for the delete the window asked about, and a fresh calendar or task list for each app a write touched. */
export async function approved(host: LocalHost, ws: WebSocket, home: string | undefined, timeZone: string, actions: string[], asked?: AppAction): Promise<void> {
  const what = new Set<"calendar" | "tasks">();
  let mailed = false;
  for (const line of actions) {
    const tool = /\b([A-Z][A-Z0-9]*_[A-Z0-9_]+): done\b/.exec(line)?.[1];
    if (!tool || appRead(tool, asked?.tool === tool ? asked.arguments : undefined)) continue;
    const app = tool === REMY_BULK && asked?.tool === REMY_BULK ? String(asked.arguments.app ?? "") : tool.split("_")[0].toLowerCase();
    if (app === "gmail") mailed = true;
    if (CALENDAR_APPS[app] || tool === REMY_DELETE_EVENT) what.add("calendar");
    if (CALENDAR_APPS[app]) host.calendar.invalidate(app);
    if (TASK_APPS[app]) {
      host.tasks.invalidate(app);
      what.add("tasks");
    }
  }
  const approved = asked && actions.some((line) => line.endsWith(`${asked.tool}: done`)) ? asked : undefined;
  const kept = asked && host.receipts.get(asked);
  const item = kept && activity(kept);
  const ended = asked && actions.find((line) => line.startsWith(`${asked.tool}: `))?.slice(asked.tool.length + 2);
  const state = approved ? "done" as const : ended?.startsWith("failed") ? "failed" as const : ended?.startsWith("unconfirmed") ? "unconfirmed" as const : undefined;
  if (item && state) host.did({ ...rows.fromReceipt(item, "event", { state, from: undefined, why: rows.YES }), from: item.app === "remy" ? null : host.from(asked!) });
  const receipt = approved && kept;
  if (receipt && approved.account?.app === "googlecalendar" && approved.tool === "GOOGLECALENDAR_PATCH_EVENT") {
    void host.inviteAnswered(home, googleEventId(`googlecalendar:${await sha256(approved.account.id)}:`, String(approved.arguments.event_id)));
  }
  if (what.size || receipt) await host.changed(ws, home, timeZone, receipt && item, [...what]);
  if (approved) await host.mailSentBy(home, approved);
  if (mailed) host.mailChanged(home);
}
