import { affirmative, REMY_MAC } from "../agent.ts";
import { TAP_TO_APPROVE } from "../app-voice.ts";
import { archiveReply, isCleanup } from "../cleanup.ts";
import { withoutDevice } from "../devices.ts";
import { screenWrite } from "../done.ts";
import { isReceiptRun } from "../request-receipts.ts";
import { freeSlot, listed, runLabel, runLimit, startsAnswer } from "../runs.ts";
import { finishAnswer } from "./answer-confirm.ts";
import { executeAgentTurn, prepareRunContext, type PreparedRun } from "./answer-exec.ts";
import { type AnswerArgs, type AnswerHost, type AnswerOutcome, type PrecheckState, runAnswerPrechecks } from "./answer-precheck.ts";
import { CONFIRM_TTL_MS } from "./constants.ts";
import { attached, named, sameClarificationScope } from "./helpers.ts";
import type { Attachment } from "./types.ts";

async function admitRunSlot(host: AnswerHost, args: AnswerArgs, pre: PrecheckState): Promise<PreparedRun | null> {
  const { id, text, apps, via, confirmId, work, fresh, ingress, clarification } = args;
  const { ws, requester, started, clarificationScope, separate, tapOnly, concurrent, from, install, offered, resuming, tappedMac, legacyRepeat, archive, approveArchive, approving, admittedCard, admittedAction, heldMac, pendingRecipient, recipient, chosenRecipient } = pre;
  const limit = concurrent ? runLimit(await host.tier(((ws.deserializeAttachment() ?? {}) as Partial<Attachment>).home), host.homeEnv.RUN_LIMITS) : 1;
  const carried = pre.carried ??= admittedCard ? host.pendingRun : undefined;
  const approvedFor = admittedCard ? host.pendingRun?.asked : undefined;
  const tag = { label: carried?.label ?? runLabel(withoutDevice(text) || text, apps), slot: 0 };
  const link = await host.link(ws, id, started, concurrent ? tag : undefined);
  if (ingress?.admission?.live() === false) { link.close(); pre.stoppedBeforeRun(); return null; }
  if (pre.staleSocket() || (clarificationScope && !sameClarificationScope(clarificationScope, host.clarificationScope(requester))) || !host.receiptOpen(id) || work?.abort.signal.aborted || (resuming && (host.pendingConfirm !== offered || !host.cleanupLive() || !host.receiptSocket(requester)))) {
    link.close();
    return null;
  }
  if (approving && (admittedCard ? !pre.liveApproval() : host.waiting(ws))) { link.close(); await pre.confirmationChanged(); return null; }
  if (admittedCard?.answers?.has(id)) { link.close(); await host.say(ws, id, text, via, "It's still waiting for your approval."); return null; }
  if (approveArchive && (host.pendingConfirm !== archive || !host.cleanupLive())) { link.close(); await pre.archiveGone(); return null; }
  if (tappedMac && (host.pendingConfirm !== tappedMac || !host.waiting(ws) || (tappedMac.busy && !resuming))) { link.close(); return null; }
  const stillOnMac = pre.macReply();
  if (stillOnMac) { link.close(); await host.say(ws, id, text, via, stillOnMac); return null; }
  if (pre.cardOnly()) { link.close(); await host.say(ws, id, text, via, tapOnly || pre.otherCard() ? TAP_TO_APPROVE : "Use the confirmation card to approve that action."); return null; }
  if (fresh && (!host.transcript.get(fresh.turn) || Date.now() > fresh.until || host.socketOf(from) !== requester || requester.readyState !== WebSocket.OPEN)) {
    link.close();
    console.log(JSON.stringify({ event: "apps_resume_dropped", reason: "gone" }));
    return null;
  }
  if (fresh && ([...host.runs.values()].some((run) => run.from === from)
    || (host.pendingNode === attached(ws).node && (host.pending !== undefined || host.pendingAction !== undefined || host.pendingConfirm !== undefined)))) {
    link.close();
    await host.say(ws, id, text, via, "Something else is waiting on you now, so I didn't start that. Ask me again when you're ready.");
    return null;
  }
  pre.mine = !separate && fresh === undefined && host.pendingNode === attached(ws).node && !(tapOnly && host.waiting(ws));
  const cleanupPending = pre.mine && isCleanup(host.pendingAction) ? host.pendingConfirm : undefined;
  if (cleanupPending && cleanupPending !== archive && archiveReply(text, Array.isArray(host.pendingAction?.arguments.ids) ? host.pendingAction.arguments.ids.length : undefined) === "yes") {
    link.close();
    await pre.archiveGone();
    return null;
  }
  if (!concurrent) for (const run of [...host.runs.values()]) if (run.from === from) host.replace(run, ws);
  const others = [...host.runs.values()];
  const specialists = host.bots.slots;
  const working = host.working();
  const full = working.length + specialists.length >= limit;
  const settles = Boolean(clarification || fresh || confirmId || resuming || approving || approveArchive || tappedMac || chosenRecipient
    || (pre.mine && host.waiting(ws) && (affirmative(text) || startsAnswer(text))));
  const queued = concurrent && !settles && (full || (!carried && others.some((run) => run.queued && !run.turn.abort.signal.aborted)));
  if (full && !queued && !(settles && working.filter((run) => !run.waited).length + specialists.length < limit)) {
    link.close();
    await host.say(ws, id, text, via, specialists.length ? "All agents are busy. Stop one in Bots to start this." : `You've got ${working.length} agents working: ${listed(working.map(named))}. Stop one and I'll start this.`);
    return null;
  }
  if (!clarification && recipient && host.pendingRecipient !== recipient && chosenRecipient) {
    link.close();
    await host.say(ws, id, text, via, "That recipient question is no longer current. I didn't send anything.");
    return null;
  }
  if (!queued && pendingRecipient?.node === install && host.pendingRecipient === pendingRecipient) host.pendingRecipient = undefined;
  if (queued) pre.mine = false;
  const taken = [...working.map((run) => run.slot), ...specialists];
  tag.slot = queued ? -1 : carried && carried.slot >= 0 && carried.slot < limit && !taken.includes(carried.slot) ? carried.slot : freeSlot(taken, limit) ?? 0;
  const unkeyed = pre.mine && host.pendingAction !== undefined && host.pendingAction.tool !== REMY_MAC && !host.mayApprove(ws);
  const approvedCleanup = approveArchive && !unkeyed && cleanupPending === archive ? host.pendingAction : undefined;
  if (approveArchive && unkeyed) {
    host.clearConfirm();
    link.close();
    console.warn(JSON.stringify({ event: "yes_refused", reason: "unkeyed", kind: attached(ws).kind ?? "mac" }));
    ws.send(JSON.stringify({ type: "confirm.cleared", id: archive!.id, outcome: "refused" }));
    await host.say(ws, id, text, via, "Approve that action on a verified device.");
    return null;
  }
  const matched = !tapOnly && pre.liveApproval() && admittedCard?.mac ? admittedCard : undefined;
  const freshScreen = matched && legacyRepeat && heldMac && screenWrite(heldMac.tool, heldMac.args);
  const replay = matched && !freshScreen && (affirmative(text) || legacyRepeat) ? matched : undefined;
  if (replay) { replay.busy = true; host.approvedCards.add(replay.id); }
  args.mailScope ??= replay?.mac?.mailScope;
  let approvedBudget = replay ? host.pendingRun?.budget : undefined;
  const original = host.pendingRun && !isReceiptRun(host.pendingRun.id) ? host.pendingRun.id : undefined;
  let approvalFor = replay ? original : undefined;
  let approval = replay ? host.pendingSend(requester) : undefined;
  if (pre.mine && host.pendingConfirm && !replay) {
    const expired = started - host.pendingConfirm.at > CONFIRM_TTL_MS;
    const outcome = expired || freshScreen ? "expired" : cleanupPending ? approvedCleanup ? "yes" : "no" : !affirmative(text) ? "no" : unkeyed ? "refused" : "yes";
    const answered = host.pendingConfirm.id;
    if (outcome === "yes") {
      host.approvedCards.add(answered);
      approvedBudget = host.pendingRun?.budget;
      if (host.pendingAction) approvalFor = original;
      if (host.pendingConfirm === admittedCard && admittedAction === host.pendingAction) approval = host.pendingSend(requester);
    }
    if (host.pendingRun && isReceiptRun(host.pendingRun.id) && !(resuming && outcome === "yes")) host.clearConfirm();
    else if (cleanupPending) host.clearConfirm(resuming);
    else if (outcome === "expired" || host.pendingConfirm.cloud) host.pending = host.pendingToken = host.pendingAction = undefined;
    host.pendingConfirm = undefined;
    if (host.pendingRun) host.openChats.endCard(host.pendingRun.id);
    host.stayAwake();
    ws.send(JSON.stringify({ type: "confirm.cleared", id: answered, outcome }));
  }
  return prepareRunContext(host, args, pre, {
    limit, tag, link, others, queued, approvedFor, approvedCleanup, replay, approvedBudget, approvalFor, approval, unkeyed, settles,
  });
}

export async function runAnswer(host: AnswerHost, args: AnswerArgs): Promise<AnswerOutcome> {
  const pre = await runAnswerPrechecks(host, args);
  if (!pre) return undefined;
  const prep = await admitRunSlot(host, args, pre);
  if (!prep) return undefined;
  const exec = await executeAgentTurn(host, args, pre, prep);
  return finishAnswer(host, args, pre, prep, exec);
}
