import { type AgentInputItem, assistant, system } from "@openai/agents";
import { type NodeResult, REMY_MAC } from "../agent.ts";
import { type ActivityItem, type App, type AppAction, ComposioApps, receipt, repliesByMail, settle } from "../apps.ts";
import type { BotFollowups, Followup } from "../bot-followups.ts";
import type { Bot } from "../bot-contract.ts";
import type { Bots, BotUsage } from "../bots.ts";
import { builtUndo, isBulk, REMY_BULK_UNDO } from "../bulk.ts";
import {
  type Ask, type Calendar, CALENDAR_APPS, type GoogleCalendarRoute, localDay, nextDay, Refusal, REMY_DELETE_EVENT,
  REMY_DELETE_GOOGLE_EVENT, startOfDay, type Undos,
} from "../calendar.ts";
import { type Catchup, catchup } from "../catchup.ts";
import { archiveResult, isCleanup, REMY_UNSUBSCRIBE } from "../cleanup.ts";
import type { Core } from "../core/core.ts";
import { copied } from "../core/old-bots.ts";
import * as rows from "../did.ts";
import { actionFailed } from "../failure.ts";
import type { Execute, Feed } from "../feed.ts";
import { type Budget, keysClient } from "../keys.ts";
import { RANK, type Rank } from "../line.ts";
import { type MailActions, mailActionRequest, MAIL_RULE, type MailScope } from "../mail-actions.ts";
import type { Raw } from "../mail-read.ts";
import type { MailSource } from "../mail-source.ts";
import type { OpenChats } from "../open-chat.ts";
import type { Plan } from "../plans.ts";
import { pays, remoteSpoken, remoteYesHome, tapEffect, type RemoteFields, type RemoteStep } from "../remote-approval.ts";
import type { RemoteUsage } from "../remote-usage.ts";
import { isReceiptRun, type ReceiptOutcome } from "../request-receipts.ts";
import { runLimit, type Tier } from "../runs.ts";
import type { Suggestion, Suggestions } from "../suggest.ts";
import { REMY_DELETE_TASK, TASK_APPS, type Tasks } from "../tasks.ts";
import type { Transcript } from "../transcript.ts";
import { untrusted } from "../untrusted.ts";
import { CARD_GONE, CARD_ID, CATCHUP_ITEMS, CATCHUP_KEEP_MS, CONFIRM_TTL_MS, HISTORY_ITEMS } from "./constants.ts";
import type { Directory } from "./directory.ts";
import { attached, remoteYesSource, trustedSpeech } from "./helpers.ts";
import type { Env } from "./env.ts";
import type {
  Attachment, CloudHold, ConfirmAnswer, Local, PendingConfirm, ReceiptWork, RemoteHold, Run, SavedCleanup,
  SendApproval,
} from "./types.ts";
import type { WindowContext, WindowInputMessage } from "./window-shared.ts";

type CoreWindowMessage = Extract<
  WindowInputMessage,
  { type: "bots.get" | "bots.change" | "confirm.answer" | "activity.undo" | "run.review" | "suggestions.get" | "suggestion.act" | "suggestion.feedback" | "suggestions.settings" | "catchup.get" }
>;

interface WindowCoreHost {
  readonly homeCtx: DurableObjectState;
  readonly homeEnv: Env;
  readonly bots: Bots;
  readonly followups: BotFollowups;
  readonly feed: Feed;
  readonly calendar: Calendar;
  readonly tasks: Tasks;
  readonly undos: Undos;
  readonly suggestions: Suggestions;
  readonly mail: MailActions;
  readonly transcript: Transcript;
  readonly openChats: OpenChats;
  readonly remoteUsage: RemoteUsage;
  readonly approvedCards: Set<string>;
  readonly lostCards: Set<string>;
  readonly tappedSends: Set<SendApproval>;
  readonly receiptWork: Map<string, ReceiptWork>;
  remoteHolds: Map<string, RemoteHold>;
  remoteWrites: Map<CloudHold, AbortController>;
  runs: Map<string, Run>;
  catchups: Map<string, { at: number; value: Catchup }>;
  pending?: string;
  pendingNode?: string;
  pendingRun?: SavedCleanup["run"];
  pendingAction?: AppAction;
  pendingConfirm?: PendingConfirm;
  pendingContested: boolean;
  passportAsked?: { node?: string; at: number };
  wiped: boolean;
  releaseBots(): void;
  tier(home: string | undefined): Promise<Tier>;
  admitted(ws: WebSocket, fresh?: boolean): Promise<boolean>;
  cloudReads(home: string | undefined, checkCalendar?: boolean): Promise<{ apps: string[]; run?: Execute; google?: GoogleCalendarRoute; gmail: MailSource[]; outlook?: MailSource[] }>;
  working(): Run[];
  botAnswerer(home: string, install: string | undefined, timeZone: string, rank: Rank): (bot: Bot, request: string, signal: AbortSignal, usage: BotUsage) => Promise<string>;
  botsChanged(home: string, revision: number, asked?: WebSocket): void;
  hasCore(): boolean;
  core(): Core;
  takeOldBots(): void;
  schedule(): Promise<void>;
  remoteCurrent(hold: RemoteHold, ws: WebSocket): boolean;
  remoteAnswer(ws: WebSocket, message: ConfirmAnswer, hold: RemoteHold): Promise<void>;
  waiting(ws: WebSocket): boolean;
  cleanupLive(): boolean;
  receiptAdmission(ws: WebSocket, attachment?: Partial<Attachment>): Promise<{ install: string; generation: number } | null>;
  receiptOpen(run: string): boolean;
  receiptSocket(ws: WebSocket, attachment?: Partial<Attachment>): { install: string; generation: number } | null;
  receiptDispatch(run: string): boolean;
  receiptDone(run: string, outcome: ReceiptOutcome): void;
  finishReceiptWork(run: string, work: ReceiptWork): void;
  retireQuestion(ws: WebSocket, card: PendingConfirm): boolean;
  stopRun(run: Run): void;
  runStopped(run: string): void;
  clearConfirm(continueReceipt?: boolean): void;
  directory(): DurableObjectStub<Directory>;
  approvalTier(action: AppAction | undefined, tier?: NodeResult["consent_tier"], question?: string, consentTiers?: boolean): "tap" | "trusted" | "spoken";
  mayApprove(ws: WebSocket): boolean;
  trackLocal(node?: string, run?: string, conn?: string): { live(): boolean; finish(): void } | undefined;
  pendingSend(ws: WebSocket, selected?: boolean): SendApproval | undefined;
  gone(): ReadonlySet<string>;
  outlives(ws: WebSocket): boolean;
  outliving(ws: WebSocket): WebSocket;
  remoteActivity(step: RemoteStep & RemoteFields, run: string, where: string, now: number): void;
  apps(home: string | undefined, metered?: boolean, canDispatch?: (read?: boolean) => boolean, send?: SendApproval): Promise<ComposioApps | undefined>;
  heldReply(apps: ComposioApps, action: AppAction, signal?: AbortSignal): Promise<{ text: string; question: string; app: string; newer: Raw[] } | undefined>;
  local(action: AppAction, context?: Local): Promise<{ ok: boolean; text: string; unsure?: boolean }> | undefined;
  activity(ws: WebSocket, item: ActivityItem): void;
  did(entry: rows.Row | undefined, by: rows.By): void;
  history(): Promise<AgentInputItem[]>;
  ask(ws: WebSocket, ask: Omit<Ask, "kind" | "receipt"> & { kind?: "send" | "other"; receipt?: Ask["receipt"] }, before?: PendingConfirm, run?: SavedCleanup["run"]): void;
  receipted(action: AppAction): boolean;
  didAct(id: string, action: AppAction, app: App | undefined, result: { ok: boolean; text: string; data?: unknown; unsure?: boolean }, by: rows.By): Promise<void>;
  plan(home: string | undefined): Promise<Plan | null>;
  planned(home: string, task: boolean, install: string | undefined): Promise<void>;
  approved(ws: WebSocket, home: string | undefined, timeZone: string, actions: string[], asked?: AppAction): Promise<void>;
  recorded(write: (record: rows.DidLog) => void, wiping?: boolean): void;
  changed(ws: WebSocket, home: string | undefined, timeZone: string, item: ActivityItem | undefined, what: ("calendar" | "tasks")[]): Promise<void>;
  refreshMail(home: string | undefined, timeZone: string, ws: WebSocket, afterSignIn?: boolean, localOnly?: boolean): Promise<void>;
  connectScanCapable(node: Partial<Attachment>): boolean;
  openSuggestions(ws?: WebSocket, order?: "inbox" | "briefing"): Suggestion[];
  visibleSuggestion(rule: string, mailActions: boolean): boolean;
  say(ws: WebSocket, id: string, text: string, via: "voice" | "typed" | undefined, reply: string, modelHistory?: boolean): Promise<void>;
  budget(home: string | undefined): Budget | undefined;
  inLine(install: string | undefined, rank: Rank | (() => Rank)): Parameters<typeof keysClient>[6];
  answer(
    ws: WebSocket, id: string, text: string, apps: string[], via?: "voice" | "typed",
    lookingAt?: unknown, aside?: string, speechTrusted?: boolean, devicePlace?: { place: unknown; timeZone: unknown },
    confirmId?: string, work?: ReceiptWork, speechFinal?: boolean, task?: string, fresh?: { turn: string; until: number },
    mailScope?: MailScope,
  ): Promise<unknown>;
}

async function executeApprovedAction(
  host: WindowCoreHost,
  ctx: WindowContext,
  message: ConfirmAnswer,
  pending: PendingConfirm,
  action: AppAction,
  cloud: CloudHold | undefined,
  receiptRun: string | undefined,
): Promise<void> {
  let { ws } = ctx;
  const { home, install, timeZone } = ctx;
  const stop = cloud || receiptRun ? new AbortController() : undefined;
  const { conn, node } = attached(ws);
  const work = receiptRun && stop ? { abort: stop, conn, node } : undefined;
  if (receiptRun && work) host.receiptWork.set(receiptRun, work);
  const localWrite = cloud ? undefined : host.trackLocal(node, host.pendingRun?.id, conn);
  const approval = host.pendingSend(ws);
  const asker = host.pendingRun?.id;
  const by = { why: rows.YES, gone: host.gone() };
  if (host.outlives(ws)) ws = host.outliving(ws);
  const send = (reply: Record<string, unknown>) => ws.send(JSON.stringify(reply));
  if (approval) host.tappedSends.add(approval);
  const approved = host.pendingRun;
  host.approvedCards.add(message.id);
  host.clearConfirm(true);
  const remoteAllowed = () => !cloud || remoteYesHome(host.homeEnv.REMOTE_YES_HOMES, cloud.step.home);
  const allowed = cloud || receiptRun
    ? () => !stop?.signal.aborted && remoteAllowed() && (!receiptRun || host.receiptDispatch(receiptRun)) : localWrite?.live;
  if (approved?.asked && node) {
    const viaApps = !action.tool.startsWith("REMY_") || isBulk(action) || action.tool === REMY_UNSUBSCRIBE;
    const changed = approved.asked.changed || !viaApps || !allowed;
    host.openChats.put({ run: approved.id, node, ...approved.asked, changed, state: "working", at: Date.now(), card: message.id });
  }
  const review = host.calendar.reviews.get(action);
  const canDispatch = (allowed || review) && ((read = false) => {
    if (allowed?.() === false || (review && !review.current())) return false;
    if (!read && approved?.asked) host.openChats.changing(approved.id);
    return true;
  });
  if (cloud && stop) {
    host.remoteWrites.set(cloud, stop);
    host.remoteActivity(cloud.step, cloud.run, "in a connected app", Date.now());
  }
  const outcome = await (async () => {
    send({ type: "confirm.cleared", id: message.id, outcome: "yes" });
    const apps = await host.apps(home, true, canDispatch, approval);
    const held = apps && repliesByMail(action) && await host.heldReply(apps, action, stop?.signal);
    const expired = !remoteAllowed();
    const stopped = stop?.signal.aborted || localWrite?.live() === false || approval?.withdrawn;
    if (held && !expired && !stopped && !cloud && !host.waiting(ws)) return held;
    const ran = expired || stopped || held ? undefined
      : host.local(action, {
        home, apps: canDispatch ? apps : undefined, signal: stop?.signal, canDispatch, approval, updated: (item) => host.activity(ws, item), window: ws,
        receipt: (item) => {
          if (asker) host.undos.noted(asker, item);
          host.activity(ws, asker && item.undoable ? { ...item, run: asker } : item);
        },
        did: (entry) => host.did(entry, by),
      }) ?? apps?.run(action, stop?.signal);
    const result: { ok: boolean; text: string; data?: unknown; unsure?: boolean } = isCleanup(action) && ran ? await archiveResult(ran) : ran ? await settle(ran)
      : { ok: false, text: expired ? "Remote approval expired before the step was sent." : stopped ? "Stopped before the step was sent." : held ? held.text : "Cloud apps aren't available." };
    const kept = held && !expired && !stopped ? `${held.text}.` : undefined;
    if (held && kept) host.feed.readInChat(held.newer);
    if (receiptRun && !result.unsure) host.receiptDone(receiptRun, result.ok ? "done" : "error");
    return { apps, result, kept };
  })().finally(() => {
    if (approval) host.tappedSends.delete(approval);
    localWrite?.finish();
    if (cloud) host.remoteWrites.delete(cloud);
    if (receiptRun && work) host.finishReceiptWork(receiptRun, work);
  });
  if ("question" in outcome) {
    host.feed.readInChat(outcome.newer);
    const history = await host.history();
    history.push(system("The person approved this in the Home window, but he was asked again instead."), assistant(outcome.text));
    await host.homeCtx.storage.put({ history: history.slice(-HISTORY_ITEMS), historyAt: Date.now() });
    host.ask(ws, { prompt: outcome.question, app: outcome.app, kind: "send", action }, pending, approved);
    send({ type: "turn", turn: host.transcript.add({ who: "remy", text: outcome.question }) });
    return host.schedule();
  }
  const { apps, result, kept } = outcome;
  const app = apps && !host.receipted(action) ? await apps.appOf(action.tool).catch(() => undefined) : undefined;
  if (app) host.activity(ws, { id: message.id, at: Date.now(), ...receipt(action, app, result) });
  if (!host.receipted(action)) await host.didAct(message.id, action, app, result, by);
  const unsure = result.unsure === true;
  const name = app?.name ?? "The app";
  const detail = kept ?? (unsure ? approval?.unconfirmed : approval?.partial ?? (approval?.withdrawn && !approval.dispatched ? "Stopped before the step was sent." : undefined));
  const actions = [`${action.tool}: ${detail ?? (unsure ? "unconfirmed" : result.ok ? "done" : "failed")}`];
  const confirmed = approval?.withdrawn && !unsure ? approval.confirmed : undefined;
  const turn = host.transcript.add({
    who: "remy",
    text: detail ?? confirmed ?? (isCleanup(action) ? result.text : unsure ? `${name} didn't say whether it went through. Check ${name} before trying again.` : result.ok ? "Done." : actionFailed(app?.name, result.text)),
    actions,
  });
  if (approved) host.openChats.end(approved.id);
  const history = await host.history();
  const recorded = detail ? untrusted(name, actions[0]) : `${action.tool}: ${unsure ? "unconfirmed: it may have gone through, so don't run it again until the person has checked" : result.ok ? "done" : `failed (${untrusted(app?.name ?? "app", result.text.slice(0, 160))})`}`;
  history.push(system(`The person approved this in the Home window. ${recorded}`), assistant(turn.text));
  await host.homeCtx.storage.put({ history: history.slice(-HISTORY_ITEMS), historyAt: Date.now() });
  await host.schedule();
  send({ type: "turn", turn });
  if (await host.plan(home)) await host.planned(home!, false, install);
  return host.approved(ws, home, timeZone, actions, action);
}

async function handleConfirmAnswer(host: WindowCoreHost, ctx: WindowContext, message: ConfirmAnswer): Promise<void> {
  const { ws, send, withdrawal } = ctx;
  const hold = host.remoteHolds.get(message.id);
  const captured = withdrawal?.remotes?.[0];
  if (captured && captured !== hold) {
    if (host.remoteCurrent(captured, ws) && !tapEffect(captured.step.tool, captured.step.args)) captured.job.turn.abort.abort();
    return;
  }
  if (hold) return host.remoteAnswer(ws, message, hold);
  const decline = withdrawal?.send;
  const expired = () => {
    if (host.waiting(ws) && host.pendingConfirm?.id !== message.id) return send({ type: "error", id: message.id, error: "confirmation_changed" });
    const elsewhere = host.pendingConfirm?.id === message.id && host.cleanupLive();
    if (message.yes === true && !host.wiped && CARD_ID.test(message.id) && !elsewhere && !host.approvedCards.has(message.id) && !host.lostCards.has(message.id)) {
      send({ type: "turn", turn: host.transcript.add({ who: "remy", text: CARD_GONE }) });
    }
    send({ type: "confirm.cleared", id: message.id, outcome: "expired" });
  };
  if (decline) {
    const admitted = decline.receipt ? await host.receiptAdmission(ws) : await host.admitted(ws, true);
    if (!admitted || host.wiped || attached(ws).node !== decline.node || ws.readyState >= 2 || !host.homeCtx.getWebSockets().includes(ws)) return;
    const run = [...host.runs.values()].find((job) => job.approval === decline);
    if (decline.receipt && !host.receiptOpen(decline.receipt) && !run) return;
    if (host.pendingConfirm?.send === decline && host.pendingAction === decline.action && host.waiting(ws)) {
      decline.withdrawn = true;
      host.retireQuestion(ws, host.pendingConfirm);
      return;
    }
    if (!run && !host.tappedSends.has(decline)) return expired();
    decline.withdrawn = true;
    if (run && (!decline.dispatched || decline.completed)) host.stopRun(run);
    else if (run && decline.action.tool === REMY_MAC) host.runStopped(run.id);
    return;
  }
  const archive = host.pendingConfirm;
  const receiptRun = host.pendingRun && isReceiptRun(host.pendingRun.id) ? host.pendingRun.id : undefined;
  if (receiptRun && archive?.id === message.id) {
    if (!(await host.receiptAdmission(ws)) || !host.receiptSocket(ws)) return;
    if (host.pendingConfirm !== archive || host.pendingRun?.id !== receiptRun || !host.receiptOpen(receiptRun)) return expired();
  }
  if (!receiptRun && archive?.id === message.id && !archive.cloud && host.pendingNode === attached(ws).node && isCleanup(host.pendingAction) && message.yes === true) {
    if (message.source === "spoken") return send({ type: "error", id: message.id, error: "tap_required" });
    const request = typeof message.request === "string" && !isReceiptRun(message.request) && /^[\w-]{1,80}$/.test(message.request) ? message.request : crypto.randomUUID();
    await host.answer(ws, request, "yes", [], "typed", undefined, "", false, undefined, archive.id);
    return;
  }
  if (!receiptRun && !(await host.admitted(ws, true))) return;
  if (ws.readyState >= 2) return;
  const pending = host.pendingConfirm;
  const cloud = pending?.cloud;
  if (!pending || pending.id !== message.id || host.pendingNode !== attached(ws).node || Date.now() - pending.at > CONFIRM_TTL_MS
    || (host.pendingAction && Date.now() >= (host.calendar.reviews.get(host.pendingAction)?.until ?? Infinity)) || (cloud && cloud.requester !== ws)) {
    return expired();
  }
  if (message.yes !== true) {
    host.clearConfirm();
    return send({ type: "confirm.cleared", id: message.id, outcome: "no" });
  }
  const action = host.pendingAction;
  if (pending.send && !pending.send.sending && action?.tool !== REMY_MAC) {
    while (pending.send.checks.size) await Promise.all(pending.send.checks);
    if (host.pendingConfirm !== pending || host.pendingAction !== action || !host.waiting(ws)) return expired();
  }
  if (cloud) {
    const { step } = cloud;
    if (pending.busy) return;
    if (!remoteYesSource(message, host.homeEnv.REMOTE_YES_SPOKEN) || (message.source === "spoken" && !remoteSpoken(step))) {
      return send({ type: "error", id: message.id, error: "tap_required" });
    }
    pending.busy = true;
    const verdict = action?.tool === step.tool && action.arguments === step.args && attached(ws).keyed === true && message.action === step.action
      ? await host.directory().verifyRemote(step, message.signature).catch(() => "refused" as const) : "refused";
    while (pending.send?.checks.size) await Promise.all(pending.send.checks);
    if (host.pendingConfirm !== pending || (receiptRun && (!host.receiptOpen(receiptRun) || !host.receiptSocket(ws)))) return;
    const now = Date.now();
    const outcome = verdict !== "ok" ? verdict : step.expires <= now || !remoteYesHome(host.homeEnv.REMOTE_YES_HOMES, step.home, now)
      || attached(ws).home !== step.home || attached(ws).keyed !== true || ws.readyState >= 2 || !host.homeCtx.getWebSockets().includes(ws) ? "expired"
      : host.remoteUsage.record(step.requester, pays(step), now) ? "yes" : "approval_key_required";
    if (outcome !== "yes") {
      host.clearConfirm();
      return send({ type: "confirm.cleared", id: message.id, outcome });
    }
  }
  if (!cloud && message.source === "spoken") {
    const peer = attached(ws);
    const tier = host.approvalTier(action, pending.mac?.tier, host.pending, peer.kind !== "mac" || peer.consentTiers || pending.mac?.consentTiers);
    if (isCleanup(action) || tier === "tap" || message.final !== true || (tier === "trusted" && !trustedSpeech(message))) {
      return send({ type: "error", id: message.id, error: "tap_required" });
    }
  }
  if (action && action.tool !== REMY_MAC && !host.mayApprove(ws)) {
    console.warn(JSON.stringify({ event: "yes_refused", reason: "unkeyed", kind: attached(ws).kind ?? "mac" }));
    host.clearConfirm();
    return send({ type: "confirm.cleared", id: message.id, outcome: "refused" });
  }
  if (receiptRun && (!action || action.tool === REMY_MAC || (isCleanup(action) && !cloud))) {
    if (pending.busy) return;
    pending.busy = true;
    const { conn, node } = attached(ws);
    const work = { abort: new AbortController(), conn, node };
    host.receiptWork.set(receiptRun, work);
    try {
      await host.answer(ws, receiptRun, "yes", [], "typed", undefined, "", false, undefined, pending.id, work);
    } finally {
      host.finishReceiptWork(receiptRun, work);
      if (host.pendingConfirm === pending) pending.busy = false;
    }
    return;
  }
  if (!action || action.tool === REMY_MAC) {
    const request = typeof message.request === "string" && !isReceiptRun(message.request) && /^[\w-]{1,80}$/.test(message.request) ? message.request : crypto.randomUUID();
    host.pendingContested = false;
    await host.answer(ws, request, "yes", [], message.source === "spoken" ? "voice" : "typed", undefined, "", false, undefined, pending.mac ? pending.id : undefined, undefined, message.final === true);
    return;
  }
  return executeApprovedAction(host, ctx, message, pending, action, cloud, receiptRun);
}

async function handleRunReview(host: WindowCoreHost, ctx: WindowContext, message: Extract<CoreWindowMessage, { type: "run.review" }>): Promise<void> {
  const { ws, send, home, timeZone } = ctx;
  if (message.keep !== false) return send({ type: "ok", id: message.id });
  const changes = host.undos.changes(String(message.run ?? "")).filter((change) => message.activity === undefined || change.activity === message.activity);
  const apps = await host.apps(home);
  const what = new Set<"calendar" | "tasks">();
  const undone: string[] = [];
  let failed = 0;
  for (const change of changes) {
    const action = host.undos.take(change.activity);
    if (!action) continue;
    const googleUndo = action.tool === REMY_DELETE_GOOGLE_EVENT;
    if (action.tool === "GOOGLECALENDAR_DELETE_EVENT" || (googleUndo && action.account?.app !== "googlecalendar")) {
      failed++;
      continue;
    }
    const result = action.tool === REMY_DELETE_EVENT ? { ok: host.calendar.deleteOwn(String(action.arguments.id)), unsure: false }
      : action.tool === REMY_DELETE_TASK ? { ok: host.tasks.deleteOwn(String(action.arguments.id)), unsure: false }
      : action.tool === REMY_BULK_UNDO ? await settle(host.local(action, { home })!)
      : apps ? await settle(apps.run(googleUndo ? { ...action, tool: "GOOGLECALENDAR_DELETE_EVENT" } : action)).then((ran) => (ran.data as { successful?: unknown } | undefined)?.successful === false ? { ...ran, ok: false } : ran)
      : { ok: false, unsure: false };
    console.log(JSON.stringify({ event: "run_undo", app: change.app, ok: result.ok, ...(result.unsure ? { unsure: true } : {}) }));
    if (!result.ok) {
      failed++;
      if (result.unsure) host.recorded((record) => record.undoUnconfirmed(change.activity));
      if (builtUndo(action) || (!result.unsure && action.tool !== REMY_BULK_UNDO)) host.undos.keep(change.activity, action);
      continue;
    }
    undone.push(change.activity);
    host.undos.undone(String(message.run), change.activity);
    host.recorded((record) => record.undone(change.activity));
    if (action.tool !== REMY_BULK_UNDO) what.add(action.tool === REMY_DELETE_TASK || TASK_APPS[change.app] ? "tasks" : "calendar");
    if (CALENDAR_APPS[change.app]) host.calendar.invalidate(change.app);
    host.activity(ws, { id: change.activity, at: Date.now(), app: change.app, text: change.text, undoable: false, undone: true });
  }
  const run = String(message.run ?? "");
  if (message.receipt === true) {
    const remaining = host.undos.changes(run).map((change) => change.activity);
    send({ type: "run.reviewed", id: message.id, run, undone, remaining, retryable: remaining.some((id) => host.undos.peek(id) !== undefined) });
  }
  if (what.size) await host.changed(ws, home, timeZone, undefined, [...what]);
  if (message.receipt === true) return;
  if (undone.length && undone.length === changes.length) return send({ type: "ok", id: message.id });
  const rest = failed ? "the rest didn't go through, so try again in a moment." : "Remy can't undo the rest yet.";
  return send({ type: "error", id: message.id, error: undone.length || failed ? "Undid " + undone.length + " of " + changes.length + " changes; " + rest : "Remy can't undo that yet." });
}

async function handleSuggestionAct(host: WindowCoreHost, ctx: WindowContext, message: Extract<CoreWindowMessage, { type: "suggestion.act" }>): Promise<void> {
  const { ws, send, home, node } = ctx;
  const suggestion = message.suggestion === undefined ? undefined : host.suggestions.get(String(message.suggestion));
  if (suggestion && !host.visibleSuggestion(suggestion.rule.id, attached(ws).mailActions === true)) throw new Refusal("That email action is no longer available.");
  if (message.action === "never") {
    host.suggestions.mute(String(message.rule ?? suggestion?.rule.id ?? ""));
    return send({ type: "suggestions", id: message.id, suggestions: host.openSuggestions(ws) });
  }
  if (!suggestion) return send({ type: "error", id: message.id, error: "That suggestion has gone." });
  if (message.action === "snooze") {
    const until = Number(message.until);
    if (!Number.isFinite(until) || until <= Date.now()) throw new Refusal("Choose when it should come back.");
    host.suggestions.act(suggestion.id, "snooze", until);
  } else if (message.action === "accept" || message.action === "dismiss") {
    if (message.action === "accept" && suggestion.mail_actions) {
      const { gmail, outlook = [] } = await host.cloudReads(home, false);
      const item = host.feed.newMail([...gmail, ...outlook]).find((one) => suggestion.id === `${MAIL_RULE.id}:${one.id}`);
      const offered = host.openSuggestions(ws).find((one) => one.id === suggestion.id)?.mail_actions;
      if (item && offered && typeof message.mail_action === "string" && host.mail.done(suggestion.id).has(message.mail_action)) throw new Refusal("That's already done.");
      const request = item && offered ? mailActionRequest(item, message.mail_action, offered, host.mail.research(item.id, item.at)?.checkInAt) : undefined;
      if (!request) throw new Refusal("That email action is no longer available.");
      if (host.waiting(ws)) throw new Refusal("Answer the open confirmation first.");
      if (request.scope.kind === "travel_profile") {
        const already = host.passportAsked?.node === node && host.passportAsked && Date.now() - host.passportAsked.at < 10 * 60_000;
        if (!already) host.passportAsked = { node, at: Date.now() };
        await host.say(ws, message.id, request.scope.label, "typed", already ? "I'm waiting for your passport country in Chat."
          : "Which country issued the passport you'll use? To save the country for future trips, say “Canada, remember it” (or your country). Say “not now” if you'd rather not save it. I don't need the number.", false);
      } else await host.answer(ws, message.id, request.text, [], "typed", undefined, "", false, undefined, undefined, undefined, false, undefined, undefined, request.scope);
      return send({ type: "suggestions", id: message.id, suggestions: host.openSuggestions(ws) });
    }
    if (message.action === "accept" && message.mail_action !== undefined) throw new Refusal("That email action is no longer available.");
    if (message.action === "accept" && suggestion.rule.id === "gmail.reply" && suggestion.offer) throw new Refusal("Open the email in Inbox and use its reply box.");
    host.suggestions.act(suggestion.id, message.action);
    if (message.action === "accept" && suggestion.offer) await host.answer(ws, message.id, suggestion.offer.request, [], "typed");
  } else return send({ type: "error", id: message.id, error: "Unknown action." });
  return send({ type: "suggestions", id: message.id, suggestions: host.openSuggestions(ws) });
}

export async function handleCoreWindow(host: WindowCoreHost, ctx: WindowContext, message: CoreWindowMessage): Promise<void> {
  const { ws, send, home, install, node, timeZone, botLive } = ctx;
  switch (message.type) {
    case "bots.get":
    case "bots.change": {
      if (!home || !node || !botLive?.()) throw new Refusal("Reconnect this Mac to use bots.");
      host.releaseBots();
      let waitingOn: Followup[] | undefined;
      if (message.type === "bots.change") {
        const op = (message.command as { op?: unknown } | null)?.op;
        const limit = op === "stop" ? 0 : runLimit(await host.tier(home), host.homeEnv.RUN_LIMITS);
        if (!botLive() || (op !== "stop" && !(await host.admitted(ws, true))) || !botLive()) throw new Refusal("Reconnect this Mac to use bots.");
        const sources: MailSource[] = [];
        if (host.bots.snapshot().tracking && (op === "resolve" || op === "track")) {
          const { gmail, outlook = [] } = await host.cloudReads(home, false);
          sources.push(...gmail, ...outlook);
        }
        if (!botLive()) throw new Refusal("Reconnect this Mac to use bots.");
        const { revision } = host.bots.snapshot();
        host.bots.change(message.command, {
          node, conn: attached(ws).conn, limit, zone: timeZone, taken: host.working().map((r) => r.slot),
          wait: (work) => host.homeCtx.waitUntil(work),
          answer: host.botAnswerer(home, install, timeZone, op === "run" || op === "approve" ? RANK.first : RANK.asked),
          resolve: (id) => {
            if (!host.followups.resolve(id, sources)) throw new Refusal("That thread changed. Refresh and check it again.");
            waitingOn = host.followups.list(sources);
          },
          track: (id) => {
            const item = host.feed.item(id, true);
            if (!item || !host.followups.track(item, sources)) throw new Refusal("That email is no longer available.");
            waitingOn = host.followups.list(sources);
          },
        });
        const changed = host.bots.snapshot().revision;
        if (changed !== revision) host.botsChanged(home, changed, ws);
        if ((op === "save" || op === "pause") && host.hasCore() && copied(host.core().store.sql)) host.takeOldBots();
        if (op === "save" || op === "pause" || op === "approve" || op === "stop") await host.schedule();
      }
      const snapshot = host.bots.snapshot(node);
      return send({ type: "bots", id: message.id, ...snapshot, waitingOn: snapshot.tracking ? waitingOn : [] });
    }
    case "confirm.answer":
      return handleConfirmAnswer(host, ctx, message);
    case "activity.undo": {
      const ids = Array.isArray(message.activities) ? message.activities.map(String).slice(0, 20) : [];
      const what = new Set<"calendar" | "tasks">();
      const undone: string[] = [];
      const failed: string[] = [];
      for (const activity of ids) {
        const kept = host.undos.takeCard(activity);
        const action = kept?.action;
        const task = action?.tool === REMY_DELETE_TASK;
        const fresh = Boolean(action) && (task ? host.tasks.unchanged(String(action!.arguments.id), kept!.made) : host.calendar.unchanged(action!, kept!.made));
        const ok = fresh && (task ? host.tasks.deleteOwn(String(action!.arguments.id)) : host.calendar.deleteOwn(String(action!.arguments.id)));
        console.log(JSON.stringify({ event: "activity_undo", ok, ...(action && !fresh ? { changed: true } : {}) }));
        if (!ok) { failed.push(activity); continue; }
        undone.push(activity);
        host.recorded((record) => record.undone(activity));
        what.add(task ? "tasks" : "calendar");
      }
      if (what.size) await host.changed(ws, home, timeZone, undefined, [...what]);
      return send({ type: "undone", id: message.id, undone, failed });
    }
    case "run.review":
      return handleRunReview(host, ctx, message);
    case "suggestions.get":
      if (message.shape === 2) {
        ws.serializeAttachment({ ...(ws.deserializeAttachment() as Partial<Attachment> | null), suggestions: true });
        host.homeCtx.waitUntil(host.refreshMail(home, timeZone, ws, false, host.connectScanCapable(attached(ws))));
      }
      return send({ type: "suggestions", id: message.id, suggestions: host.openSuggestions(ws) });
    case "suggestion.act":
      return handleSuggestionAct(host, ctx, message);
    case "suggestion.feedback":
      host.suggestions.feedback(String(message.suggestion ?? ""), message.less ?? null);
      return send({ type: "suggestions", id: message.id, suggestions: host.openSuggestions(ws) });
    case "suggestions.settings": {
      const settings = host.suggestions.configure(message);
      await host.schedule();
      return send({ type: "suggestions.settings", id: message.id, ...settings });
    }
    case "catchup.get": {
      const unchangedFeed = host.feed.current();
      const suggestion = host.suggestions.get(String(message.suggestion ?? ""));
      if (!suggestion?.catchup) return send({ type: "error", id: message.id, error: "That suggestion has gone." });
      for (const [id, { at }] of host.catchups) if (Date.now() - at >= CATCHUP_KEEP_MS) host.catchups.delete(id);
      const kept = host.catchups.get(suggestion.id);
      if (kept) return send({ type: "catchup", id: message.id, suggestion: suggestion.id, ...kept.value });
      const { apps, run, google } = await host.cloudReads(home);
      if (!run) return send({ type: "error", id: message.id, error: "Cloud apps aren't available." });
      const now = Date.now();
      const pings = (await host.feed.get(apps.filter((app) => app === "slack"), run, undefined, timeZone)).items
        .filter((item) => item.app === "slack" && item.kind === "mention").slice(0, CATCHUP_ITEMS);
      const { calendars, events } = await host.calendar.get(apps, run, now, startOfDay(nextDay(localDay(now, timeZone), 15), timeZone), timeZone, false, google);
      const { install: connInstall } = (ws.deserializeAttachment() ?? {}) as Partial<Attachment>;
      const value = await catchup(keysClient(host.homeEnv, connInstall, undefined, undefined, host.budget(home), undefined, { ...host.inLine(connInstall, RANK.first), dispatch: () => { if (!unchangedFeed()) throw new Error("That suggestion has gone"); } }), host.homeEnv.MODEL, pings, events, now, timeZone,
        new Set(calendars.filter((calendar) => calendar.writable).map((calendar) => calendar.id)));
      if (!unchangedFeed()) throw new Refusal("That suggestion has gone.");
      host.catchups.set(suggestion.id, { at: now, value });
      return send({ type: "catchup", id: message.id, suggestion: suggestion.id, ...value });
    }
  }
}
