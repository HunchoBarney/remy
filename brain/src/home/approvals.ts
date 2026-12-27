import { type NodeResult, REMY_MAC } from "../agent.ts";
import type { AppAction } from "../apps.ts";
import { type Ask, type Calendar, Refusal } from "../calendar.ts";
import { remoteSendEffect, tapEffect } from "../remote-approval.ts";
import { REMY_CORE } from "../tools/work.ts";
import { isReceiptRun } from "../request-receipts.ts";
import {
  control, declines, draftAddressees, intendedGroup, namesCurrentChat, pendingReply, sendRoles, steeringTask,
  type StopAction, stopAction, stopRecipient, stopTargets,
} from "../runs.ts";
import { type Bulk, type BulkStep, builtUndo, bulkArguments, REMY_BULK, REMY_UNDO } from "../bulk.ts";
import { isCleanup, REMY_UNSUBSCRIBE } from "../cleanup.ts";
import {
  CONFIRM_TTL_MS, LEGACY_COPIED_ADDRESS, LEGACY_PROTECTED_WORDING, LEGACY_TAP_LEAD, LEGACY_TAP_TOOLS,
} from "./constants.ts";
import { attached, connectorTool, isUndo, mailEnvelope, pauseDispatch, unsubscribeMail } from "./helpers.ts";
import type { PendingConfirm, ProposalCheck, RemoteHold, RequestContext, Run, SavedCleanup, SendApproval } from "./types.ts";
import type { AnswerHost } from "./answer-precheck.ts";

interface ApprovalHost extends Pick<AnswerHost,
  | "activeSends" | "clearConfirm" | "homeCtx" | "messageSend" | "noteQuestion" | "openChats" | "pending"
  | "pendingAction" | "pendingConfirm" | "pendingContested" | "pendingNode" | "pendingRecipient" | "pendingRun"
  | "pendingSend" | "pendingToken" | "reaches" | "receipted" | "receiptOpen" | "runs" | "runStopped"
  | "sendDestinations" | "stayAwake" | "steeringRuns" | "stopIdentity" | "undos" | "waiting" | "wiped"
> {
  readonly calendar: Calendar;
  readonly receipts: WeakMap<AppAction, Ask["receipt"]>;
  remoteHolds: Map<string, RemoteHold>;
  remoteLive(hold: RemoteHold): boolean;
}

export function stopIdentity(host: ApprovalHost, card: PendingConfirm, action = host.pendingAction, requestSubject?: string[]): StopAction {
  if (card.stopAction) return card.stopAction;
  const mac = action?.tool === REMY_MAC ? action.arguments as { tool: string; args: Record<string, unknown> } : undefined;
  const request = card.continued ? undefined : card.mac?.request;
  const unsubscribe = unsubscribeMail(action).length > 0;
  return card.stopAction = stopAction({
    tool: mac?.tool ?? (action && connectorTool(action)), sending: host.messageSend(action, card.mac?.tier, card.sent?.prompt) || unsubscribe,
    request, requestSubject, label: card.continued ? undefined : host.pendingRun?.label,
    contact: mac?.tool === "messages_send" && mac.args?.group !== true ? mac.args?.chat : card.requestedTo,
    recipient: card.recipient, display: card.display, group: card.group, possibleRecipients: card.possibleRecipients, editSpan: card.editSpan,
    ...(card.mailbox ? { mailbox: card.mailbox } : host.sendDestinations(action)),
  });
}

export function pendingSend(host: ApprovalHost, ws: WebSocket, selected = false): SendApproval | undefined {
  const card = host.pendingConfirm, action = host.pendingAction, node = host.pendingNode;
  if (!node || !card || !action || (card.cloud && card.cloud.requester !== ws)) return;
  if (!selected && !card.send?.checks.size && host.receipted(action) && action.tool !== REMY_UNSUBSCRIBE
      && (action.tool !== REMY_BULK || isCleanup(action))) return;
  if (card.send && (card.send.action !== action || card.send.node !== node || card.send.id !== card.id)) return;
  const receipt = host.pendingRun && isReceiptRun(host.pendingRun.id) ? host.pendingRun.id : undefined;
  return card.send ??= { id: card.id, node, action, receipt, ...host.stopIdentity(card), following: card.following, checks: new Set(),
    requester: card.cloud?.requester, batches: action.tool === REMY_BULK ? bulkArguments(action.arguments as unknown as Bulk) : undefined };
}

export function retireQuestion(host: ApprovalHost, ws: WebSocket, card: PendingConfirm): boolean {
  const replay = card.busy && [...host.runs.values()].find((run) => card.answers?.has(run.id)
    && run.turn.pendingAction === host.pendingAction && run.dispatched !== undefined && !run.turn.consent);
  if (replay) {
    card.withdrawn = true;
    host.runStopped(replay.id);
  }
  if (host.pendingRecipient && host.pendingRecipient.node === host.pendingNode && host.pendingRecipient.at < card.at) host.pendingRecipient = undefined;
  host.clearConfirm(!!replay);
  if (!replay) ws.send(JSON.stringify({ type: "confirm.cleared", id: card.id, outcome: "no" }));
  return !!replay;
}

export function withdrawal(host: ApprovalHost, ws: WebSocket, text: string, ingress: RequestContext): RequestContext["withdrawal"] {
  const { node, runs } = attached(ws);
  if (!node || host.wiped || ws.readyState >= 2 || !host.homeCtx.getWebSockets().includes(ws)) return;
  const running = host.steeringRuns();
  const holds = [...host.remoteHolds.values()];
  const held = holds.filter((item) => item.requester === ws && host.remoteLive(item));
  const active = host.activeSends(node, ws, running).filter((send) => !send.withdrawn);
  const captured = active.find((send) => send.id === ingress.voiceConfirmation);
  const bound = held.find((item) => item.step.confirm === ingress.voiceConfirmation);
  const choosing = !captured && !held.length && !!ingress.confirmation && host.pendingRecipient?.node === node && !!host.pendingConfirm
    && host.pendingRecipient.at >= host.pendingConfirm.at && Date.now() - host.pendingRecipient.at <= CONFIRM_TTL_MS && !host.pendingConfirm.busy;
  const waiting = !captured && !bound && ingress.confirmation ? host.pendingSend(ws) : undefined;
  const other = !captured && !bound && !waiting && ingress.confirmation && host.pendingConfirm ? host.stopIdentity(host.pendingConfirm) : undefined;
  if (ingress.voiceConfirmation != null && !bound && !captured && ingress.voiceConfirmation !== ingress.confirmation) return;
  const actions = bound ? [] : captured ? [captured] : waiting ? [...new Set([...active, waiting])] : active;
  const send = captured ?? waiting ?? actions[0];
  const choices = (bound ? [bound] : captured ? [] : held).map((hold) => ({ hold, action: hold.identity }));
  if (send && (send.node !== node || send.withdrawn)) return;
  const others = runs ? running.filter((run) => !run.approval && !holds.some((hold) => hold.job === run)
    && (!run.asking || run.from === attached(ws).conn)
    && !actions.some((action) => run.turn.pendingAction === action.action)) : [];
  const local = captured ?? waiting ?? other;
  const pinned = ingress.voiceConfirmation != null;
  const remoteFocus = choices.length === 1 ? choices[0].action : undefined;
  const localFocus = local?.sending || !active.length ? local : !local && active.length === 1 ? active[0] : undefined;
  const focus = pinned ? bound ? remoteFocus : local
    : !choices.length ? localFocus : remoteFocus?.sending || !actions.some((action) => action.sending) ? remoteFocus : undefined;
  const proposals: ProposalCheck[] = [];
  const answeringSend = waiting?.sending && declines(text, [], true);
  const current = (action: SendApproval) => !pinned && action.preparing ? action.preparing : action;
  const options: StopAction[] = actions.map(current);
  if (other) options.push(other);
  options.push(...choices.map(({ action }) => action));
  const prepared = new Map<Run, StopAction>();
  for (const job of others) {
    if (!pinned && !answeringSend && job.node === node && job.proposing
        && (!job.chat || (!waiting && others.length === 1) || namesCurrentChat(text, job.proposing.identity, true))) {
      prepared.set(job, job.proposing.identity);
      options.push(job.proposing.identity);
      continue;
    }
    const { consent, consentAction, consentTier } = job.turn;
    const action = consent ? consentAction : answeringSend ? undefined : job.proposed;
    if (job.node !== node || !action || (!host.messageSend(action, consentTier, consent) && !unsubscribeMail(action).length)) continue;
    const mac = action.tool === REMY_MAC ? action.arguments as { tool: string; args: Record<string, unknown> } : undefined;
    const task = steeringTask(job);
    const request = task.request;
    const envelope = mac?.tool === "mail_send" ? mailEnvelope(consent) : undefined;
    const step = stopAction({ tool: mac?.tool ?? connectorTool(action), sending: true, request,
      requestSubject: job.editOf?.subject, group: intendedGroup(task), editSpan: job.editOf?.editSpan,
      possibleRecipients: envelope && draftAddressees(task, job.turn.consentMailBody, envelope.mailbox),
      contact: mac?.tool === "messages_send" && mac.args.group !== true ? mac.args.chat : job.turn.consentRecipient,
      recipient: stopRecipient(request, envelope ? { recipient_email: envelope.mailbox, body: job.turn.consentMailBody } : mac?.args ?? action.arguments, job.turn.openApps, job.editOf),
      ...(envelope ?? host.sendDestinations(action)) });
    prepared.set(job, step);
    if (!pinned) options.push(step);
  }
  const continuations = running.filter((run) => run.approval?.completed && active.includes(run.approval));
  const selected = send || prepared.size || choices.some(({ action }) => action.sending)
    ? stopTargets(text, pinned ? others : others.filter((run) => !prepared.has(run)), options, focus === send && send ? current(send) : focus,
      { bound: pinned, choosing, waiting: !!waiting && !active.includes(waiting), continuations }) : undefined;
  if (!selected) {
    if (pinned || !others.length || (ingress.confirmation && (!other || other.sending || pendingReply(text, others, other)))) return;
    const ordinary = control(text, others, !!other);
    if (ordinary?.kind !== "stop" && ordinary?.kind !== "clarify") return;
    const jobs = ordinary.kind === "stop" ? others.filter((run) => ordinary.runs.includes(run.id)) : others;
    if (!jobs.some((run) => run.node === node && (host.messageSend(run.turn.consentAction) || sendRoles(run).length))) return;
    if (ordinary.kind === "clarify") return { jobs: [], targets: [] };
    return { jobs, targets: [], clarifyExclusion: ordinary.clarifyExclusion, clarifyRecipient: ordinary.clarifyRecipient, release: pauseDispatch(jobs) };
  }
  const jobs = others.filter((run) => selected.stopped.has(run.id) || (prepared.has(run) && selected.declines.has(prepared.get(run)!)));
  const all = "all" in selected && selected.all;
  const targets = all ? [...new Set([...actions, ...active])] : actions.filter((action) => selected.declines.has(current(action)));
  const remotes = all ? held : choices.filter(({ action }) => selected.declines.has(action)).map(({ hold }) => hold);
  if ((all && ingress.confirmation) || (other && selected.declines.has(other))) {
    if (!all && !targets.length && !remotes.length && !jobs.length) return;
    const pending = host.pendingSend(ws, true);
    if (pending && !targets.includes(pending)) targets.push(pending);
  }
  for (const hold of remotes) jobs.push(hold.job);
  const recipients = "recipients" in selected ? selected.recipients : undefined;
  const wholeSend = !selected.stopped.size && selected.declines.size === 1 && [...selected.declines].some((step) => step.opaqueGroup);
  if (!all && !pinned) for (const job of running) {
    const proposal = job.proposing;
    if (!proposal || !selected.declines.has(proposal.identity)) continue;
    const known = job.chat && (declines(text, [], true) || namesCurrentChat(text, proposal.identity));
    proposals.push({ target: job.approval ?? job, proposal, wait: known ? undefined : proposal.resolved });
  }
  const recheck = "resolve" in selected && selected.resolve;
  const originals = new Map<Run | SendApproval, StopAction>();
  if (recheck) {
    for (const target of targets) originals.set(target, current(target));
    for (const [job, step] of prepared) if (selected.declines.has(step)) originals.set(job, step);
    for (const remote of remotes) originals.set(remote.job, remote.identity);
  }
  const resolve = recheck ? (results: Map<StopAction, StopAction | undefined>) => {
    const decisions = recheck(results);
    return new Map([...originals].map(([target, step]) => [target, decisions.get(step)]));
  } : undefined;
  const unresolvedChat = !resolve && [...selected.declines].some((step) => step.unresolvedChat);
  const unresolvedContinuation = !resolve && [...selected.declines].some((step) => step.unresolvedContinuation);
  return { send, remotes, jobs, targets, recipients, wholeSend, unresolvedChat, unresolvedContinuation, resolve, proposals,
    clarifyExclusion: "clarifyExclusion" in selected ? selected.clarifyExclusion : undefined,
    clarifyRecipient: "clarifyRecipient" in selected && selected.clarifyRecipient,
    release: targets.length || jobs.length ? pauseDispatch([...remotes, ...targets, ...jobs]) : undefined };
}

export function restoreCleanup(host: ApprovalHost): boolean {
  const sql = host.homeCtx.storage.sql;
  sql.exec("CREATE TABLE IF NOT EXISTS cleanup_confirm (slot INTEGER PRIMARY KEY, expires INTEGER NOT NULL, plan TEXT NOT NULL)");
  sql.exec("CREATE TABLE IF NOT EXISTS questions (node TEXT PRIMARY KEY, id TEXT NOT NULL, at INTEGER NOT NULL, previous INTEGER)");
  const row = sql.exec("SELECT expires, plan FROM cleanup_confirm WHERE slot = 1").toArray()[0];
  if (!row) return false;
  if (Number(row.expires) <= Date.now()) {
    sql.exec("DELETE FROM cleanup_confirm WHERE slot = 1");
    return false;
  }
  const saved = JSON.parse(String(row.plan)) as SavedCleanup;
  if (!host.receiptOpen(saved.run.id)) {
    sql.exec("DELETE FROM cleanup_confirm WHERE slot = 1");
    return false;
  }
  host.pending = saved.prompt;
  host.pendingNode = saved.node;
  host.pendingAction = saved.action;
  host.pendingRun = saved.run;
  host.pendingConfirm = saved.confirm;
  host.pendingContested = saved.contested;
  return true;
}

export function approvalTier(host: ApprovalHost, action: AppAction | undefined, tier?: NodeResult["consent_tier"], question = "", consentTiers = false): "tap" | "trusted" | "spoken" {
  if (!action) return "spoken";
  if (action.tool === REMY_MAC) {
    if (tier === "tap" || tier === "spoken") return tier;
    if (consentTiers || tier !== undefined || typeof question !== "string" || !question.trim()) return "tap";
    const { tool, args } = action.arguments as { tool: string; args: Record<string, unknown> };
    if (tool === "messages_send" || tool === "mail_send") return "trusted";
    return LEGACY_TAP_TOOLS.has(tool) || LEGACY_PROTECTED_WORDING.test(question) || /[$€£]\s*\d/u.test(question)
      || LEGACY_TAP_LEAD.test(question) || (tool === "open_url" && LEGACY_COPIED_ADDRESS.test(question))
      || (tool === "phone_tap" && args.long === true) || (tool === "phone_type" && args.submit !== true) ? "tap" : "trusted";
  }
  if (isCleanup(action)) return "trusted";
  if (action.tool === REMY_CORE) return "tap";
  let steps: BulkStep[];
  if (isUndo(action)) {
    const undo = action.tool === REMY_UNDO ? host.undos.peek(String(action.arguments.receipt ?? "")) : action;
    if (!undo || !builtUndo(undo) || !Array.isArray(undo.arguments.steps)) return "tap";
    steps = undo.arguments.steps as BulkStep[];
  } else if (action.tool === REMY_BULK) {
    steps = [action.arguments as unknown as Bulk];
  } else {
    return tapEffect(action.tool, action.arguments) ? "tap" : remoteSendEffect(action.tool) ? "spoken" : "trusted";
  }
  let hasEffect = false;
  let onlySends = true;
  for (const step of steps) {
    const namedSend = remoteSendEffect(step.tool);
    for (const args of bulkArguments(step)) {
      if (tapEffect(step.tool, args)) return "tap";
      hasEffect = true;
      if (!namedSend) onlySends = false;
    }
  }
  return hasEffect && onlySends ? "spoken" : "trusted";
}

export function ask(host: ApprovalHost, ws: WebSocket, ask: Omit<Ask, "kind" | "receipt"> & { kind?: "send" | "other"; receipt?: Ask["receipt"] }, before?: PendingConfirm, run?: SavedCleanup["run"]): void {
  const review = host.calendar.reviews.get(ask.action);
  if (review && !review.current()) throw new Refusal("Refresh the calendar first.");
  ask.action.from ??= host.reaches(ask.action);
  const { recipient, continued, following, group, stopAction, editSpan } = before ?? {};
  const confirm: NonNullable<typeof host.pendingConfirm> = { id: crypto.randomUUID(), at: Date.now(), recipient, continued, following, group, stopAction, editSpan };
  host.noteQuestion(attached(ws).node, confirm);
  const contested = host.waiting(ws);
  host.clearConfirm();
  host.pendingContested = contested;
  host.pending = ask.prompt;
  host.pendingNode = attached(ws).node;
  host.pendingToken = undefined;
  host.pendingAction = ask.action;
  host.pendingRun = run;
  if (ask.receipt) host.receipts.set(ask.action, ask.receipt);
  host.pendingConfirm = confirm;
  if (run?.asked && host.pendingNode) host.openChats.put({ run: run.id, node: host.pendingNode, ...run.asked, state: "card", at: confirm.at, card: confirm.id });
  host.stayAwake();
  host.pendingConfirm.sent = { type: "confirm", id: host.pendingConfirm.id, prompt: ask.prompt, ...(run && isReceiptRun(run.id) ? { run: run.id } : {}), app: ask.app, kind: ask.kind ?? "delete", expires_at: Math.min(host.pendingConfirm.at + CONFIRM_TTL_MS, review?.until ?? Infinity) };
  ws.send(JSON.stringify(host.pendingConfirm.sent));
}
