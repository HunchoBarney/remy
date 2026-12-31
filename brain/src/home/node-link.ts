import { gated, type NodeLink, type NodeResult, type NodeTool, REMY_MAC, type RunStatus, type Status } from "../agent.ts";
import type { ActivityItem } from "../apps.ts";
import { KIND, nodeRead } from "../devices.ts";
import { OWNER } from "../homes.ts";
import type { OpenChats } from "../open-chat.ts";
import { pays, remoteYesHome, tapEffect, type RemoteStep } from "../remote-approval.ts";
import type { RemoteUsage } from "../remote-usage.ts";
import { REMY_SHOW_VIEW, REMY_VIEW_FALLBACK } from "../remy-views.ts";
import { isReceiptRun, type RequestReceipts } from "../request-receipts.ts";
import { appOf } from "../requests.ts";
import { followingSend, intendedGroup, nextSendAction, sendRoles, steeringTask, stopAction, type StopAction } from "../runs.ts";
import { tvAllowed } from "../tools/tv.ts";
import {
  APP_POLL_MS, APP_WAIT_MS, ASKING_MS, CALL_TIMEOUT_MS, SEND_HINTS, STUCK_MS, TYPING_COPIES, TYPING_READBACK,
  TYPING_UNCONFIRMED, WHERE_IT_IS,
} from "./constants.ts";
import type { Directory } from "./directory.ts";
import {
  attached, finishApproval, legacyCuaUnknown, macSendIdentity, remoteText, resolvingSend, retireAttempt,
  retireBusyProposal, sendPress, sendWork, toolsKey, trySend,
} from "./helpers.ts";
import type { Env } from "./env.ts";
import type { Attachment, CallEntry, MacProposal, PendingConfirm, RemoteHold, RemoteOutcome, Run, SendApproval } from "./types.ts";

interface LinkHost {
  readonly homeCtx: DurableObjectState;
  readonly homeEnv: Env;
  calls: Map<string, CallEntry>;
  remoteHolds: Map<string, RemoteHold>;
  readonly remoteUsage: RemoteUsage;
  runs: Map<string, Run>;
  waits: Map<string, string>;
  pendingConfirm?: PendingConfirm;
  readonly approvedCards: Set<string>;
  readonly requestReceipts: RequestReceipts;
  readonly openChats: OpenChats;
  wiped: boolean;
  receiptDispatch(run: string): boolean;
  directory(): DurableObjectStub<Directory>;
  activity(ws: WebSocket, item: ActivityItem): void;
  appTools(connection: Partial<Attachment>): string[];
  reach(ws: WebSocket): WebSocket | undefined;
  remoteLive(hold: RemoteHold): boolean;
  waitsFor(from: string, to: string): boolean;
}

export type ActiveNodeLink = NodeLink & {
  close(): void;
  finish(changes: { app: string; text: string; activity: string }[]): void;
};

interface LinkSession {
  home: LinkHost;
  ws: WebSocket;
  id: string;
  started: number;
  run?: { label: string; slot: number };
  requester?: WebSocket;
  attachment: Partial<Attachment>;
  label: string;
  from?: string;
  origin?: WebSocket;
  source: Partial<Attachment>;
  remote(): boolean;
  getLast(): Status;
  setLast(next: Status): void;
  touchFinished(): void;
  sendStatus(): void;
  getPrefix(): string | undefined;
}

function makeUnanswered(
  session: LinkSession,
  tool: string,
  args: Record<string, unknown>,
  read: boolean,
  verifiesTyping: boolean,
  going: Run | undefined,
): (error: string, code?: string) => NodeResult {
  const { home, id, label } = session;
  return (error: string, code?: string): NodeResult => {
    if (read) return { ok: false, error };
    const typing = verifiesTyping ? (code && Object.hasOwn(TYPING_READBACK, code) ? TYPING_READBACK[code] : TYPING_UNCONFIRMED) : undefined;
    const app = tool.startsWith("messages_") ? "Messages" : tool.startsWith("mail_") ? "Mail" : appOf(tool, args, going?.turn.openApps);
    const where = app ?? `the ${label}`;
    if (going) {
      going.turn.uncertain = true;
      going.turn.unconfirmed ??= typing
        ?? `I couldn't confirm whether the step ${app ? "in " + app : "on " + where} went through. Check ${where} before trying again.`;
      if (!home.wiped && going.node && !isReceiptRun(id)) home.requestReceipts.markLegacyUnknown(going.node, id);
    }
    return {
      ok: false,
      unsure: true,
      error: typing ? `${typing} Don't run it again.`
        : `${error.replace(/\.$/, "")}, so whether it went through is unknown. Don't run it again; tell the person to check ${where} before asking again.`,
    };
  };
}

function settleProposal(
  home: LinkHost,
  id: string,
  going: Run,
  proposal: MacProposal,
  resolveProposal: ((identity?: StopAction) => void) | undefined,
  tool: string,
  args: Record<string, unknown>,
  role: string[] | undefined,
  result: NodeResult,
): void {
  const sending = tool === "messages_send" || tool === "mail_send" || sendPress(tool, args, result.consent_tier, result.consent);
  const actual = result.busy && tool === "messages_send" && args.group === true && !proposal.identity.opaqueGroup ? proposal.identity
    : sending && (result.consent || result.busy) ? macSendIdentity(going, tool, args, result.consent) : undefined;
  const current = home.runs.get(id) === going && going.proposing === proposal && !going.stopped
    && !going.replaced && !going.turn.abort.signal.aborted && !going.approval?.withdrawn;
  proposal.retired = !current || (!actual && !result.ok && !result.unsure);
  if (result.busy) proposal.busy = tool === "messages_send" || tool === "mail_send" ? "send" : "press";
  resolveProposal?.(current ? actual : undefined);
  if (current) {
    going.retiredSend = proposal.retired && !result.consent && (!!role || sendRoles(going).includes("send"));
    going.proposing = actual && proposal.busy ? {
      identity: resolvingSend(actual, tool),
      resolved: Promise.resolve(actual), busy: proposal.busy,
    } : actual ? { identity: actual } : undefined;
    if (going.approval?.preparing === proposal.identity) {
      going.approval.preparing = going.proposing?.identity ?? (result.consent ? stopAction({ tool, sending: false }) : undefined);
    }
  }
}

interface RemoteAskingContext {
  session: LinkSession;
  call: string;
  tool: string;
  args: Record<string, unknown>;
  going: Run | undefined;
  abort: AbortSignal | undefined;
  getConfirm(): string | undefined;
  setConfirm(id: string): void;
  setReleased(approval: SendApproval): void;
  clear(outcome: RemoteOutcome): void;
  settle(result: NodeResult): void;
  unanswered(error: string, code?: string): NodeResult;
  resetTimer(fn: () => void, ms: number): void;
  timedOut(): void;
}

function handleRemoteAsking(ctx: RemoteAskingContext, message: { prompt?: unknown; kind?: unknown; app?: unknown; host?: unknown }): void {
  const { session, call, tool, args, going, abort, getConfirm, setReleased, clear, settle, unanswered, resetTimer, timedOut } = ctx;
  const { home, ws, id, attachment, label, from, origin, source, remote } = session;
  const finish = (outcome: RemoteOutcome) => {
    if (!home.calls.has(call)) return;
    if (outcome === "yes" && (abort?.aborted || going?.turn.uncertain || !home.receiptDispatch(id))) outcome = "no";
    if (going && outcome !== "no") going.afterSend = undefined;
    const confirm = getConfirm();
    const hold = confirm && home.remoteHolds.get(confirm);
    if (outcome === "yes" && going && hold && hold.step.said === "send") {
      setReleased(going.approval = {
        ...hold.identity,
        id: hold.step.confirm, node: hold.step.requester, requester: hold.requester, action: { tool, arguments: args },
        receipt: isReceiptRun(id) ? id : undefined, checks: hold.checks, dispatched: true,
      });
    }
    clear(outcome);
    try { ws.send(JSON.stringify({ type: "approval", id: call, yes: outcome === "yes" })); }
    catch {
      return settle(outcome === "yes" ? unanswered("The remote target disconnected") : { ok: false, error: "remote target disconnected" });
    }
    if (outcome === "yes") {
      if (going) going.asking = false;
      resetTimer(timedOut, CALL_TIMEOUT_MS);
      return;
    }
    settle({ ok: false, error: outcome === "approval_key_required" ? outcome : "remote step was not approved" });
    if (outcome === "no" && hold && hold.step.said === "send" && !tapEffect(tool, args)) going?.turn.abort.abort();
  };
  const prompt = remoteText(message.prompt, 301);
  if (!remote()) {
    console.warn(JSON.stringify({ event: "remote_step_refused", device: attachment.device ?? "mac" }));
    try { ws.send(JSON.stringify({ type: "approval", id: call, yes: false })); }
    finally {
      settle({ ok: false, error: `That step needs his yes, and a yes for the ${label} can't be given from the ${from} yet, so it didn't go ahead. Tell him to do it on the ${label} itself.` });
    }
    return;
  }
  if (!origin || !going || !prompt) return finish("refused");
  const shown = (attachment.name ?? label) + ": " + prompt;
  if ([...shown].length > 300) return finish("refused");
  const step: RemoteStep = {
    confirm: crypto.randomUUID(), requester: source.node!, target: attachment.node!, home: source.home!,
    tool, args, prompt: shown, expires: Date.now() + ASKING_MS,
    said: remoteText(message.kind, 24), app: remoteText(message.app, 160), host: remoteText(message.host, 253),
    overLimit: home.remoteUsage.atLimit(source.node!),
  };
  const payment = pays(step);
  if (payment && home.homeEnv.APPROVAL_KEYS !== "on") return finish("approval_key_required");
  resetTimer(() => finish("expired"), ASKING_MS);
  going.asking = true;
  home.homeCtx.waitUntil(prepareRemoteHold(ctx, step, prompt, payment, going, origin, finish).catch(() => finish("refused")));
}

async function prepareRemoteHold(
  ctx: RemoteAskingContext,
  step: RemoteStep,
  prompt: string,
  payment: boolean,
  going: Run,
  origin: WebSocket,
  finish: (outcome: RemoteOutcome) => void,
): Promise<void> {
  const { session, call, tool, args, setConfirm } = ctx;
  const { home, ws, id, attachment } = session;
  while (going.checks?.size || going.approval?.checks.size) {
    await Promise.all([...(going.checks ?? []), ...(going.approval?.checks ?? [])]);
  }
  if (!home.calls.has(call)) return;
  if (going.approval?.withdrawn) return finish("no");
  const sending = step.said === "send";
  const previous = going.approval?.completed ? going.approval : undefined;
  const identity = previous && sending ? nextSendAction(previous, going.request, tool, prompt)
    : stopAction({ request: going.request, tool, sending, group: sending && going.request ? intendedGroup(steeringTask(going)) : undefined });
  if (sending && going.request) identity.following = followingSend(previous ? previous.following ?? [] : steeringTask(going), args);
  if (previous?.confirmed === "Sent." && sending) going.afterSend = "The earlier send went through. I stopped before the next one.";
  if (previous && sending) {
    going.approval = { ...identity, id: step.confirm, node: step.requester, requester: origin, action: { tool, arguments: args }, checks: new Set() };
  }
  const fields = await home.directory().prepareRemote(step).catch(() => undefined);
  while (going.checks?.size || going.approval?.checks.size) {
    await Promise.all([...(going.checks ?? []), ...(going.approval?.checks ?? [])]);
  }
  if (!home.calls.has(call)) return;
  if (going.approval?.withdrawn) return finish("no");
  if (previous) going.approval = undefined;
  if (!fields || (payment && !fields.approval)) return finish(payment ? "approval_key_required" : "refused");
  const hold: RemoteHold = { step: { ...step, ...fields }, identity, run: id, job: going, requester: origin, target: ws, busy: false, checks: new Set(), finish };
  setConfirm(step.confirm);
  home.remoteHolds.set(step.confirm, hold);
  if (!home.remoteLive(hold)) return finish("expired");
  origin.send(JSON.stringify({
    type: "confirm", id: step.confirm, kind: "other", remote: true, prompt: step.prompt,
    ...(isReceiptRun(id) ? { run: id } : {}),
    device: session.getPrefix() ?? attachment.device, target: step.target, tier: payment ? "payment" : "ordinary",
    expires_at: step.expires, ...fields,
  }));
}

function precheckCall(
  session: LinkSession,
  tool: string,
  args: Record<string, unknown>,
  read: boolean,
  going: Run | undefined,
): { ok: true; now?: WebSocket } | { ok: false; result: NodeResult } {
  const { home, ws, id, requester, attachment, label, source, remote } = session;
  const now = !requester && home.appTools(attached(ws)).includes(tool) ? home.reach(ws) : undefined;
  const chatOnly = now !== undefined && home.appTools(attached(now)).includes(tool);
  if (!chatOnly && !requester && home.appTools(attached(ws)).includes(tool)) {
    return { ok: false, result: { ok: false, error: `The ${label} isn't connected to Remy right now, so that wasn't done.` } };
  }
  if (!chatOnly && (attached(ws).appOnly || (requester && attached(requester).appOnly))) {
    return { ok: false, result: { ok: false, error: "Device control is unavailable in app-only mode." } };
  }
  if (tool === REMY_SHOW_VIEW) {
    const current = attached(ws);
    if (requester || current.kind !== "mac" || current.remyViews !== true) return { ok: false, result: { ok: false, error: REMY_VIEW_FALLBACK } };
  }
  if (requester && (!source.home || source.home !== attachment.home)) return { ok: false, result: { ok: false, error: "remote step was not approved" } };
  const gatedRemote = requester && gated(tool, args);
  if (requester && (source.remote !== true || gatedRemote) && !remote()) return { ok: false, result: { ok: false, error: "remote step was not approved" } };
  if (gatedRemote && home.homeEnv.APPROVAL_KEYS !== "on" && pays({ tool, args, prompt: "", said: "other" }, true)) {
    return { ok: false, result: { ok: false, error: "approval_key_required" } };
  }
  if (going?.turn.abort.signal.aborted || !home.receiptDispatch(id)) return { ok: false, result: { ok: false, error: "stopped" } };
  if (!read && going?.turn.uncertain) {
    return {
      ok: false,
      result: {
        ok: false,
        unsure: true,
        error: going.turn.unconfirmed && TYPING_COPIES.has(going.turn.unconfirmed)
          ? `${going.turn.unconfirmed} Don't run any more changes.`
          : "A previous change's outcome is unknown. Don't run any more changes; tell the person to check before trying again.",
      },
    };
  }
  return { ok: true, now };
}

function startMacProposal(
  going: Run | undefined,
  requester: WebSocket | undefined,
  attachment: Partial<Attachment>,
  tool: string,
  args: Record<string, unknown>,
): { proposal?: MacProposal; resolveProposal?: (identity?: StopAction) => void } {
  if (!going?.request || requester || (attachment.kind ?? "mac") !== "mac" || args.approved || args.approval) return {};
  if (going.approval && !going.approval.completed) return {};
  if (tool !== "messages_send" && tool !== "mail_send" && !sendPress(tool, args)) return {};
  let resolveProposal: ((identity?: StopAction) => void) | undefined;
  const identity = macSendIdentity(going, tool, args);
  going.retiredSend = false;
  const proposal: MacProposal = {
    identity: resolvingSend(identity, tool),
    resolved: new Promise<StopAction | undefined>((res) => { resolveProposal = res; }),
  };
  going.proposing = proposal;
  if (going.approval) going.approval.preparing = proposal.identity;
  return { proposal, resolveProposal };
}

function resolveNodeResult(
  session: LinkSession,
  tool: string,
  args: Record<string, unknown>,
  read: boolean,
  going: Run | undefined,
  relayStarted: boolean,
  confirm: string | undefined,
  unchanged: (() => void) | undefined,
  unanswered: (error: string, code?: string) => NodeResult,
  settle: (result: NodeResult) => void,
  result: NodeResult,
): void {
  session.touchFinished();
  if (relayStarted && (!confirm || session.home.remoteHolds.has(confirm))) {
    return settle({ ok: false, error: "remote approval did not finish" });
  }
  const legacyUnknown = tool === "messages_send" && /^(Messages didn't say whether|I pressed Return but can't see)/.test(result.error ?? "")
    || tool === "mail_send" && result.error === "Mail didn't send it; the draft is still open."
    || !read && legacyCuaUnknown(tool, args, result.error ?? "");
  const receiptSend = going?.approval?.receipt === session.id && !going.approval.completed && (tool === "mail_send" || tool === "messages_send");
  const unknownEffect = receiptSend && result.effect !== undefined && result.effect !== "confirmed";
  const uncertain = (!result.ok || tool === REMY_SHOW_VIEW || tool === "complete_reminder" || receiptSend) && (result.unsure === true || legacyUnknown);
  if (!result.consent && (unknownEffect || uncertain)) {
    return settle(unanswered(`${tool} didn't confirm its outcome`, result.result_code));
  }
  const { unsure: _ignored, ...answered } = result;
  if (result.consent) unchanged?.();
  settle(answered);
}

function finishGoingCall(
  going: Run | undefined,
  tool: string,
  args: Record<string, unknown>,
  role: string[] | undefined,
  search: Run["interrupted"],
  result: NodeResult,
): void {
  if (!going) return;
  going.asking = false;
  if (tool === "messages_send" && going.chat === args.chat) going.chat = undefined;
  if (role && !result.consent && !result.busy && !result.unsure && (!result.ok || !role.includes("send"))) {
    const to = tool === "mail_draft" && typeof args.to === "string" ? args.to.trim() : "";
    const missing = !result.ok && to && !to.includes("@") && result.error === `I can't find an email address for ${to} in Contacts. What's their address?`;
    retireAttempt(going, role, missing ? to : undefined);
  }
  if (search && going.interrupted === search && result.ok && result.text) {
    search.messages = new Set(Array.from(result.text.matchAll(/(?:^|; )id (\d+): from /g), (match) => Number(match[1])));
  }
}

function dispatchNodeCall(session: LinkSession, tool: string, args: Record<string, unknown>): Promise<NodeResult> {
  const { home, ws, id, run, requester, attachment, label, from, origin } = session;
  return new Promise<NodeResult>((resolve) => {
    const going = home.runs.get(id);
    const read = nodeRead(tool, args);
    const checked = precheckCall(session, tool, args, read, going);
    if (!checked.ok) return resolve(checked.result);
    const call = crypto.randomUUID();
    const role = sendWork(tool) ? [...SEND_HINTS] : (tool === "mail_draft" || tool === "mail_reply") && going?.sendHints ? [...going.sendHints] : undefined;
    const search = tool === "mail_search" && going?.interrupted && going.sendHints === going.interrupted.hints ? going.interrupted : undefined;
    const abort = attachment.cancels || requester || isReceiptRun(id) ? going?.turn.abort.signal : undefined;
    const unchanged = read ? undefined : home.openChats.changing(id);
    const verifiesTyping = attachment.typingVerify === true && tool === "type_focused";
    const unanswered = makeUnanswered(session, tool, args, read, verifiesTyping, going);
    const timedOut = () => cancel(unanswered(read ? `${tool} took too long` : `${tool} didn't answer within ${CALL_TIMEOUT_MS / 1000} s`));
    const cutOff = () => {
      if (read || !going || going.asking) return;
      const app = tool.startsWith("messages_") ? "Messages" : tool.startsWith("mail_") ? "Mail" : appOf(tool, args, going.turn.openApps)
        ?? (going.status.state === "acting" ? going.status.app : undefined);
      going.turn.midStep ??= app ? `in ${app}` : `on the ${label}`;
    };
    going?.turn.abort.signal.addEventListener("abort", cutOff, { once: true });
    let confirm: string | undefined;
    let released: SendApproval | undefined;
    let closing: Set<Promise<void>> | undefined;
    let relayStarted = false;
    const { proposal, resolveProposal } = startMacProposal(going, requester, attachment, tool, args);
    const clear = (outcome: RemoteOutcome) => {
      const held = confirm && home.remoteHolds.get(confirm);
      if (!held) return;
      home.remoteHolds.delete(held.step.confirm);
      if (outcome === "yes") home.approvedCards.add(held.step.confirm);
      if (outcome !== "yes" && held.checks.size) closing = held.checks;
      trySend(origin, { type: "confirm.cleared", id: confirm, outcome });
    };
    const settle = (result: NodeResult) => {
      if (going && proposal) settleProposal(home, id, going, proposal, resolveProposal, tool, args, role, result);
      clear("expired");
      clearTimeout(timer);
      abort?.removeEventListener("abort", stopped);
      going?.turn.abort.signal.removeEventListener("abort", cutOff);
      finishGoingCall(going, tool, args, role, search, result);
      home.calls.delete(call);
      if (released && going) {
        if (result.ok && !result.unsure && result.effect === "confirmed") released.confirmed = "Sent.";
        return resolve(finishApproval(released, going.turn).then(() => result));
      }
      if (closing) return resolve(Promise.all(closing).then(() => result));
      resolve(result);
    };
    const cancel = (result: NodeResult) => {
      if (!home.calls.has(call)) return;
      if (attachment.cancels) trySend(ws, { type: "cancel", id: call });
      settle(result);
    };
    const stopped = () => {
      if (!(requester && going?.asking)) unanswered(`${tool} was stopped before it answered`);
      cancel({ ok: false, error: "stopped" });
    };
    let timer = setTimeout(timedOut, CALL_TIMEOUT_MS);
    const resetTimer = (fn: () => void, ms: number) => { clearTimeout(timer); timer = setTimeout(fn, ms); };
    abort?.addEventListener("abort", stopped, { once: true });
    home.calls.set(call, {
      conn: checked.now ? attached(checked.now).conn : attachment.conn,
      node: attachment.node,
      ...(requester ? { remote: true as const } : {}),
      lost: (error) => going ? unanswered(error) : { ok: false, error },
      resolve: (result) => resolveNodeResult(session, tool, args, read, going, relayStarted, confirm, unchanged, unanswered, settle, result),
      asking: (message) => {
        if (requester) {
          if (relayStarted) return;
          relayStarted = true;
          return handleRemoteAsking({
            session, call, tool, args, going, abort,
            getConfirm: () => confirm, setConfirm: (next) => { confirm = next; }, setReleased: (approval) => { released = approval; },
            clear, settle, unanswered, resetTimer, timedOut,
          }, message);
        }
        if (going?.asking) return;
        resetTimer(() => cancel({ ok: false, error: `Nobody answered the question for the ${label}, so it didn't go ahead.` }), ASKING_MS);
        if (going) going.asking = true;
        session.touchFinished();
        const waitingStatus: Status = { state: "acting", device: attachment.device ?? "mac", step: `Waiting for your yes on the ${label}` };
        session.setLast(waitingStatus);
        if (going) going.status = waitingStatus;
        session.sendStatus();
      },
    });
    try {
      ws.send(JSON.stringify({ type: "call", id: call, tool, args, ...(run ? { run: id, label: run.label, slot: run.slot } : {}), ...(from ? { from } : {}) }));
      if (going) {
        going.dispatched ??= Date.now();
        if (going.approval?.action.tool === REMY_MAC) going.approval.dispatched = true;
        if (role) going.sendHints = role;
        if (tool === "messages_send" && args.group !== true && typeof args.chat === "string") going.chat = args.chat;
      }
    } catch {
      if (going && isReceiptRun(id)) {
        going.turn.uncertain = true;
        if (verifiesTyping) going.turn.unconfirmed ??= TYPING_UNCONFIRMED;
      }
      settle(tool === "complete_reminder" ? unanswered("Reminders disconnected") : { ok: false, error: "node disconnected" });
    }
  });
}

async function runCallWithBusyWait(
  session: LinkSession,
  node: ActiveNodeLink,
  recent: string[],
  tool: string,
  args: Record<string, unknown>,
): Promise<NodeResult> {
  const { home, id, attachment } = session;
  recent.push(`${tool} ${JSON.stringify(args)}`);
  if (recent.length > 3) recent.shift();
  const approval = home.pendingConfirm?.answers?.has(id) ? home.pendingConfirm : undefined;
  const job = home.runs.get(id);
  const sendApproval = job?.approval ?? approval?.send;
  const stale = () => home.runs.get(id) !== job || sendApproval?.withdrawn || (approval && home.pendingConfirm !== approval);
  while (job?.checks?.size || sendApproval?.checks.size) {
    await Promise.all([...(job?.checks ?? []), ...(sendApproval?.checks ?? [])]);
  }
  if (stale()) return { ok: false, error: "That approval is no longer current." };
  let result = await dispatchNodeCall(session, tool, args);
  const busy = result.busy;
  const abort = job?.turn.abort.signal;
  if (!busy) return result;
  if (tool === REMY_SHOW_VIEW || !abort || home.waitsFor(busy.run, id) || (tool === "click" && job?.turn.singleUsePress)) {
    retireBusyProposal(job);
    return result;
  }
  const was = session.getLast();
  node.status({ state: "acting", device: attachment.device ?? "mac", app: busy.app, step: `Waiting for the other agent in ${busy.app}` });
  const until = Date.now() + APP_WAIT_MS;
  try {
    while (result.busy && !abort.aborted && Date.now() < until && !home.waitsFor(result.busy.run, id)) {
      home.waits.set(id, result.busy.run);
      await new Promise((resolve) => setTimeout(resolve, APP_POLL_MS));
      session.touchFinished();
      while (job?.checks?.size || sendApproval?.checks.size) {
        await Promise.all([...(job?.checks ?? []), ...(sendApproval?.checks ?? [])]);
      }
      if (stale()) return { ok: false, error: "That approval is no longer current." };
      if (abort.aborted || home.runs.has(result.busy.run)) continue;
      if (tool === "run_steps" || (WHERE_IT_IS.has(tool) && typeof args.element_token !== "string")) {
        node.status(was);
        return { ok: false, error: `${result.busy.app} is free now, but the other agent may have changed it while you waited: look at it again, then act.` };
      }
      result = await dispatchNodeCall(session, tool, args);
    }
  } finally {
    home.waits.delete(id);
    if (result.busy) retireBusyProposal(job);
  }
  if (abort.aborted) return result;
  if (result.busy && Date.now() >= until) return { ...result, error: `${result.error ?? ""} I waited ${APP_WAIT_MS / 60_000} minutes and it's still busy.`.trim() };
  node.status(was);
  return result;
}

export async function createNodeLink(
  home: LinkHost,
  ws: WebSocket,
  id: string,
  started: number,
  run?: { label: string; slot: number },
  requester?: WebSocket,
): Promise<ActiveNodeLink> {
  const attachment = (ws.deserializeAttachment() ?? {}) as Partial<Attachment>;
  const label = KIND[attachment.kind ?? "mac"].label;
  let last: Status = { state: "thinking" };
  let finished = started;
  let stuck: string | undefined;
  const recent: string[] = [];
  const send = () => {
    const status: RunStatus = { ...last, ...(last.state === "acting" && attachment.node ? { device_id: attachment.node } : {}), id, started_at: started, ...(run ? { label: run.label, ...(run.slot < 0 ? {} : { slot: run.slot }) } : {}), ...(stuck ? { stuck } : {}) };
    ws.send(JSON.stringify({ type: "status", ...status }));
    requester?.send(JSON.stringify({ type: "status", ...status }));
  };
  const what = () => (last.state === "acting" ? last.step.charAt(0).toLowerCase() + last.step.slice(1) : "");
  let watch: ReturnType<typeof setInterval> | undefined;
  let closed = false;
  const watching = () => {
    if (watch || closed) return;
    watch = setInterval(() => {
      if (stuck || last.state === "queued" || home.runs.get(id)?.asking || Date.now() - finished < STUCK_MS) return;
      const minutes = Math.max(1, Math.round((Date.now() - finished) / 60_000));
      stuck = what() ? `No progress on ${what()} for ${minutes} min, trying another way` : `No progress for ${minutes} min, trying another way`;
      send();
    }, 15_000);
  };
  const from = requester ? KIND[attached(requester).kind ?? "mac"].label : undefined;
  const requesterConn = requester && attached(requester).conn;
  const origin = requesterConn ? home.homeCtx.getWebSockets().find((socket) => attached(socket).conn === requesterConn) : undefined;
  const source = origin ? attached(origin) : {};
  const remote = () => remoteYesHome(home.homeEnv.REMOTE_YES_HOMES, source.home)
    && source.keyed === true && attachment.keyed === true && (source.remote === true || source.remoteRequester === true)
    && attachment.remote === true && Boolean(source.node && attachment.node && source.home === attachment.home);
  const status = (next: Status) => {
    last = next;
    finished = Date.now();
    const looping = recent.length === 3 && recent.every((key) => key === recent[0]);
    stuck = looping && what() ? `Repeating ${what()} without getting anywhere, trying another way` : undefined;
    send();
    watching();
  };
  let nodeRef: ActiveNodeLink | undefined;
  const session: LinkSession = {
    home, ws, id, started, run, requester, attachment, label, from, origin, source, remote,
    getLast: () => last,
    setLast: (next) => { last = next; },
    touchFinished: () => { finished = Date.now(); },
    sendStatus: send,
    getPrefix: () => nodeRef?.prefix,
  };
  const node: ActiveNodeLink = {
    device: attachment.device ?? "mac",
    ...(attachment.node ? { id: attachment.node } : {}),
    ...(remote() ? { remoteYes: true } : {}),
    kind: attachment.kind ?? "mac",
    label,
    stuck: () => stuck,
    appOnly: attachment.appOnly,
    appTools: home.appTools(attachment),
    tools: attachment.appOnly ? [] : (await home.homeCtx.storage.get<NodeTool[]>(toolsKey(attachment.node))) ?? [],
    screen: attachment.screen ?? true,
    windowLayout: attachment.windowLayout === true,
    remyViews: attachment.remyViews === true,
    phone: attachment.phone === true && attachment.home === OWNER,
    tv: attachment.tv === true && tvAllowed(attachment.home === OWNER, home.homeEnv.TV),
    tvPaired: attachment.tvPaired,
    call: (tool, args) => runCallWithBusyWait(session, node, recent, tool, args),
    status,
    activity: (item) => {
      home.activity(ws, item);
      if (requester) home.activity(requester, item);
    },
    finish: (changes) => ws.send(JSON.stringify({ type: "status", ...last, id, started_at: started, ...(run ? { label: run.label, slot: run.slot } : {}), ...(stuck ? { stuck } : {}), changes })),
    close: () => {
      closed = true;
      clearInterval(watch);
    },
  };
  nodeRef = node;
  return node;
}
