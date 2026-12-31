import { type AgentInputItem, assistant, system, user } from "@openai/agents";
import { REMY_MAC } from "../agent.ts";
import { jcs } from "../approval-keys.ts";
import { isCleanup } from "../cleanup.ts";
import * as rows from "../did.ts";
import { MAC_UNCONFIRMED, UNCONFIRMED } from "../done.ts";
import { passportInput } from "../mail-research.ts";
import { itemText, mentionsForgotten } from "../memory.ts";
import { TASK_STEPS } from "../plans.ts";
import { confirmPush, replyPush } from "../push.ts";
import { cloudLabel, pays, remoteSendEffect, remoteYesHome, type RemoteStep } from "../remote-approval.ts";
import { isReceiptRun } from "../request-receipts.ts";
import { turnRow } from "../requests.ts";
import {
  changedMailHold, composingRoles, draftAddressees, followingSend, groupConversation, intendedGroup, nextSendAction,
  steeringTask, stopAction, stopRecipient,
} from "../runs.ts";
import { masked } from "../tools/phone.ts";
import { brainTiming } from "../turn-timing.ts";
import { untrusted } from "../untrusted.ts";
import type { AnswerArgs, AnswerHost, AnswerOutcome, PrecheckState } from "./answer-precheck.ts";
import type { ExecutionResult, PreparedRun } from "./answer-exec.ts";
import { CLOUD_TARGET, CONFIRM_TTL_MS, PRIVATE_CONFIRM } from "./constants.ts";
import {
  attached, distinctMessage, leftReply, macSendIdentity, mailAddress, mailEnvelope, mailPreview, mailRecipients,
  messageAddress, remoteText, replyMarks,
} from "./helpers.ts";
import type { PendingConfirm, SavedCleanup } from "./types.ts";

interface ConfirmResult {
  reply: string;
  state: "done" | "confirm" | "error";
  failure: string | undefined;
  stopped: boolean;
  unconfirmed: boolean;
  confirm: PendingConfirm;
  keepConfirm: PendingConfirm | undefined;
  presentedClarification: boolean;
  learning: boolean;
  requestedRecipient: (args?: Record<string, unknown>, request?: string) => string[];
}

function buildStopActionForConfirm(
  host: AnswerHost,
  pre: PrecheckState,
  prep: PreparedRun,
  confirm: PendingConfirm,
  renewingMac: { tool: string; args: Record<string, unknown> } | undefined,
  sameSend: boolean,
  renewingMail: boolean,
  sameDraft: boolean,
  priorRecipients: ReturnType<typeof mailRecipients>,
  currentRecipients: ReturnType<typeof mailRecipients>,
  renewedMail: PendingConfirm | undefined,
  requestedRecipient: (a?: Record<string, unknown>, r?: string) => string[],
): void {
  const { admittedPrompt } = pre;
  const { run, turn, approval, replay, continuation } = prep;
  confirm.continued = !!(turn.releasedMac || replay?.continued || (pre.admittedCard && !replay && turn.consequential));
  const action = turn.consentAction;
  if (!confirm.continued) confirm.editSpan = run.editOf?.editSpan;
  if (!confirm.continued && host.messageSend(action, turn.consentTier, turn.consent)) confirm.group = intendedGroup(steeringTask(run));
  const envelope = action?.tool === REMY_MAC && action.arguments.tool === "mail_send" ? mailEnvelope(turn.consent) : undefined;
  if (renewingMail) {
    const prior = renewedMail?.stopAction;
    const original = sameDraft ? replay?.stopAction : undefined;
    const addresses = currentRecipients?.possible ?? new Set(currentRecipients?.addresses.map(({ address }) => address));
    const mailHold = prior ? prior.mailHold : original && changedMailHold(original, addresses, priorRecipients?.possible, currentRecipients?.ambiguous);
    const needsName = prior?.mailRequest?.needsName || mailHold?.needsName;
    const current = stopAction({
      tool: "mail_send", sending: true, ...prior?.mailRequest, needsName,
      requestSubject: prior?.mailRequest?.requestSubject ?? (original?.subjects.has("draft") ? ["draft"] : undefined),
      possibleRecipients: prior?.possibleRecipients, ...(envelope ?? mailAddress(turn.consent ?? "")),
    });
    const unresolved = needsName ? current.unresolvedContinuation : prior?.unresolvedContinuation;
    confirm.stopAction = { ...current, mailHold, continued: prior?.continued, unresolvedContinuation: envelope?.unresolvedEnvelope || mailHold?.ambiguous || unresolved };
  } else if (sameSend && replay?.stopAction && renewingMac) {
    const { tool, args: macArgs } = renewingMac;
    const message = tool === "messages_send" ? messageAddress(turn.consent ?? "", macArgs) : undefined;
    if (message?.group) confirm.stopAction = groupConversation(replay.stopAction, message.group, macArgs.chat);
    else if (message && turn.consent !== admittedPrompt) {
      const request = replay.continued ? "" : replay.mac?.request ?? "";
      confirm.stopAction = macSendIdentity({ ...run, request }, tool, macArgs, turn.consent);
    } else confirm.stopAction = replay.stopAction;
    confirm.following = replay.following;
  } else if (action?.tool === REMY_MAC && run.proposing && host.messageSend(action, turn.consentTier, turn.consent)) {
    confirm.stopAction = run.proposing.identity;
  } else if (envelope) {
    const body = turn.consentMailBody;
    const possibleRecipients = draftAddressees(confirm.continued ? approval?.following : steeringTask(run), body, envelope.mailbox);
    confirm.stopAction = confirm.continued && approval ? nextSendAction(approval, undefined, "mail_send", "", undefined, { ...envelope, possibleRecipients }, body)
      : stopAction({ tool: "mail_send", sending: true, ...envelope, editSpan: confirm.editSpan, possibleRecipients, recipient: requestedRecipient({ recipient_email: envelope.mailbox, body }) });
  } else if (confirm.continued && action) confirm.stopAction = continuation(action, turn.consent, turn.consentTier);
  if (approval && (approval.completed || renewingMac) && action && host.messageSend(action, turn.consentTier, turn.consent)) {
    approval.preparing = host.stopIdentity({ ...confirm }, action);
  }
}

function buildMacConfirm(
  args: AnswerArgs,
  pre: PrecheckState,
  prep: PreparedRun,
  confirm: PendingConfirm,
  reply: string,
  unconfirmed: boolean,
  renewingMail: boolean,
  renewedMail: PendingConfirm | undefined,
  requestedRecipient: (a?: Record<string, unknown>, r?: string) => string[],
): string {
  const { text, apps, mailScope } = args;
  const { origin, resuming, heldMac, admittedToken, admittedPrompt, recipient, chosenRecipient } = pre;
  const { run, turn, approval, replay, attachment } = prep;
  const { tool: name, args: toolArgs } = turn.consentAction!.arguments as { tool: string; args: Record<string, unknown> };
  const request = replay?.mac?.request ?? (chosenRecipient && recipient ? recipient.request : text);
  let reminder = "That action is ready. Tap Approve on the Mac to continue.";
  if (turn.consentTier === "tap") {
    const what = reply.replace(/\?.*$/s, "");
    const verb = /^(Delete|Cancel|Pay|Quit|Restart|Run|Remove)\b/i.exec(what)?.[1].toLowerCase();
    reminder = `${what}. Tap Approve on the Mac to ${verb ? `${verb} it` : "continue"}.`;
  }
  if (name === "messages_send") {
    const { who, chat, text: body } = messageAddress(reply, toolArgs);
    confirm.recipient = stopRecipient(confirm.continued ? "" : request, { chat, text: body }, apps);
    confirm.following ??= followingSend(confirm.continued ? approval?.following ?? [] : { request, turn, editOf: run.editOf }, { text: body });
    if (typeof body === "string") reminder = `Text to ${who ?? "the open chat"}: “${body}”. Tap Approve on the Mac to send it.`;
  }
  if (name === "mail_send") {
    confirm.requestedTo = turn.consentRecipient ?? renewedMail?.requestedTo;
    Object.assign(confirm, mailAddress(reply));
    const body = turn.consentMailBody;
    const preview = body === undefined ? mailPreview(reply) : undefined;
    const clipped = !!preview && [...preview].length >= 160 && reply.endsWith("…”?");
    confirm.following = confirm.stopAction?.unresolvedContinuation ? "unresolved" : renewingMail ? renewedMail?.following ?? "unresolved"
      : followingSend(confirm.continued ? approval?.following ?? [] : { request, turn, editOf: run.editOf }, { body }, clipped, preview);
    if (!confirm.continued && !confirm.stopAction) {
      confirm.possibleRecipients = draftAddressees({ request, turn }, body, confirm.mailbox, turn.consentRecipient);
      confirm.recipient = requestedRecipient({ body }, request);
    }
  }
  confirm.mac = {
    request, reminder: turn.private ? masked(reminder) : reminder,
    reminded: (!!replay && !turn.releasedMac) || turn.consentTier === "tap", tier: turn.consentTier, consentTiers: attachment.consentTiers, mailScope,
    ...(turn.outlookSource ? { outlookSource: turn.outlookSource.fingerprint } : {}),
  };
  const released = turn.releasedMac?.result;
  const nextMessage = resuming && replay && !replay.continued && !replay.withdrawn && approval?.dispatched
    && released?.ok === true && !released.unsure && !unconfirmed
    && name === "messages_send" && heldMac && distinctMessage(heldMac, toolArgs) && turn.consent !== admittedPrompt
    && admittedToken && turn.consentToken && turn.consentToken !== admittedToken;
  const newQuestion = origin.appOnly && !unconfirmed && turn.consentToken !== undefined && turn.consentToken !== admittedToken;
  if (!nextMessage && !newQuestion) confirm.answers = replay?.answers;
  return confirm.mac.reminded ? confirm.mac.reminder : reply;
}

export async function finishAnswer(
  host: AnswerHost,
  args: AnswerArgs,
  pre: PrecheckState,
  prep: PreparedRun,
  exec: ExecutionResult,
): Promise<AnswerOutcome> {
  const { id, text, apps } = args;
  const { ws, requester, started, voiceQuestions, install, admittedAction, heldMac, admittedToken, admittedPrompt, admittedTier, recipient, chosenRecipient, liveApproval } = pre;
  const { link, run, turn, asked, approval, approvalFor, replay, cardWaits, attachment, remoteCloud, getCents } = prep;
  let { reply, state, failure, stopped } = exec;
  const unconfirmed = turn.uncertain;
  if (replay?.withdrawn) ws.send(JSON.stringify({ type: "confirm.cleared", id: replay.id, outcome: unconfirmed ? "expired" : turn.releasedMac ? "yes" : "no" }));
  if (unconfirmed && !host.wiped && install && !isReceiptRun(id)) host.requestReceipts.markLegacyUnknown(install, id);
  const sameConsent = state === "confirm" && replay && turn.consentAction === admittedAction && turn.consent === admittedPrompt
    && turn.consentToken === admittedToken && turn.consentTier === admittedTier;
  const keepConfirm = sameConsent && !unconfirmed && host.pendingConfirm === replay ? replay : undefined;
  const renewingMac = state === "confirm" && replay && !turn.releasedMac && heldMac
    && turn.consentAction?.tool === REMY_MAC && turn.consentAction.arguments.tool === heldMac.tool ? heldMac : undefined;
  const sameSend = Boolean(renewingMac && replay?.stopAction?.sending && !unconfirmed && !replay.withdrawn && !replay.send?.withdrawn
    && liveApproval() && asked === admittedAction && host.messageSend(turn.consentAction, turn.consentTier, turn.consent)
    && renewingMac.args && turn.consentAction?.arguments.args && jcs(turn.consentAction.arguments.args) === jcs(renewingMac.args));
  const renewingMail = renewingMac?.tool === "mail_send";
  const sameDraft = renewingMail && sameSend;
  const priorRecipients = sameDraft ? mailRecipients(admittedPrompt) : undefined;
  const currentRecipients = sameDraft ? mailRecipients(turn.consent) : undefined;
  const renewedMail = priorRecipients?.key && priorRecipients.key === currentRecipients?.key ? replay : undefined;
  const confirm: PendingConfirm = keepConfirm ?? { id: crypto.randomUUID(), at: Date.now() };
  const requestedRecipient = (a?: Record<string, unknown>, request = text) => request === text
    ? stopRecipient(steeringTask(run).request, a, apps, run.editOf) : stopRecipient(request, a, apps);
  if (state === "confirm" && !keepConfirm) {
    buildStopActionForConfirm(host, pre, prep, confirm, renewingMac, sameSend, renewingMail, sameDraft, priorRecipients, currentRecipients, renewedMail, requestedRecipient);
  }
  if (!run.replaced && !unconfirmed && state === "confirm" && host.receiptOpen(id) && remoteCloud && turn.consentAction && turn.consentAction.tool !== REMY_MAC) {
    const { node, home, keyed } = attachment;
    const { tool, arguments: toolArgs } = turn.consentAction;
    const enabled = remoteYesHome(host.homeEnv.REMOTE_YES_HOMES, home);
    const step = enabled && node && home && keyed === true ? {
      confirm: confirm.id, requester: node, target: CLOUD_TARGET, home, tool, args: toolArgs,
      prompt: remoteText(reply, 301), expires: confirm.at + CONFIRM_TTL_MS, said: cloudLabel(tool), overLimit: host.remoteUsage.atLimit(node),
    } satisfies RemoteStep : undefined;
    const fields = step?.prompt && [...step.prompt].length <= 300 ? await host.directory().prepareRemote(step).catch(() => null) : null;
    if (step && fields && (!pays(step) || fields.approval) && !run.replaced) {
      confirm.cloud = { step: { ...step, ...fields }, requester, run: id };
      reply = step.prompt;
    } else {
      state = "error";
      failure = !enabled ? "remote_approval_disabled" : keyed === true ? "approval_key_required" : "device_key_required";
      reply = !enabled ? "Remote approval isn’t enabled for this home. I didn’t run it."
        : keyed === true ? "That action needs an approval key. I didn't run it." : "Approve that action on a verified device.";
    }
  }
  const learning = prep.learning && (await host.homeCtx.storage.get<boolean>("learning")) !== false;
  if (state === "confirm") while (run.checks?.size || run.approval?.checks.size) await Promise.all([...(run.checks ?? []), ...(run.approval?.checks ?? [])]);
  clearTimeout(run.alone);
  if (run.replaced) {
    const changed = host.openChats.changed(id);
    host.openChats.end(id);
    if (replay && host.pendingConfirm === replay) { replay.busy = false; cardWaits(changed); }
    host.recordTurn(attachment.home, turnRow(id, started, turn.steps, "stopped", "replaced", getCents()));
    return;
  }
  if (isReceiptRun(id) && (!host.receiptOpen(id) || (state !== "confirm" && turn.abort.signal.aborted))) {
    host.cancelReceipt(id);
    state = "done";
    stopped = true;
    reply = "Okay, I stopped. Check any steps already sent before trying again.";
  }
  if (state === "confirm" && (run.stopped || run.approval?.withdrawn
      || (confirm.cloud && (requester.readyState >= 2 || !host.homeCtx.getWebSockets().includes(requester))))) {
    state = "done";
    stopped = true;
    reply = run.stopped || run.approval?.withdrawn ? "Okay, I stopped." : leftReply(attachment.kind);
  }
  if (run.left && stopped) reply = leftReply(attachment.kind);
  if (approval?.partial && !unconfirmed) reply = approval.partial;
  else if (unconfirmed && (!stopped || approvalFor || run.approval?.withdrawn)) {
    state = "error";
    failure ??= "unconfirmed";
    const question = turn.asksForget || turn.asksForgetAll ? turn.finalText
      : turn.reminderResults?.replyOwner === "followup" && reply.trimEnd().endsWith("?") ? reply : undefined;
    reply = turn.unconfirmed ?? "I didn't confirm whether a step went through. Check what already happened before trying again.";
    if (turn.reminderResults?.unknown && question && !stopped) reply += ` ${question}`;
  } else if (stopped && run.afterSend) reply = run.afterSend;
  else if (stopped && run.approval?.withdrawn && run.approval.confirmed) reply = run.approval.confirmed;
  else if (stopped && (approvalFor || run.approval?.withdrawn) && asked) {
    const sent = remoteSendEffect(asked.tool) && turn.steps.some((step) => step.tool === asked.tool && step.ok);
    const macSent = turn.releasedMac?.result.ok && !turn.releasedMac.result.unsure && ["mail_send", "messages_send"].includes(String(asked.arguments.tool));
    if (sent || macSent) reply = "Sent.";
  }
  if (reply === MAC_UNCONFIRMED || reply === UNCONFIRMED) { state = "error"; failure = "unconfirmed"; }
  if (replay && host.pendingConfirm === replay) {
    replay.busy = false;
    if (keepConfirm?.mac && state === "confirm") {
      reply = keepConfirm.mac.reminded ? "It's still waiting for your approval." : keepConfirm.mac.reminder;
      keepConfirm.mac.reminded = true;
      host.approvedCards.delete(keepConfirm.id);
    } else {
      host.clearConfirm(true);
      if (!exec.legacyRearmed) ws.send(JSON.stringify({ type: "confirm.cleared", id: replay.id, outcome: "yes" }));
    }
  } else if (replay && !turn.releasedMac && state === "confirm") {
    state = "done";
    reply = "That action is no longer waiting for approval.";
  }
  if (host.runs.get(id) === run) host.runs.delete(id);
  host.wakeQueued();
  let presentedClarification = false;
  if (turn.recipient && state === "done" && !turn.abort.signal.aborted) {
    const waitingRecipient = { ...turn.recipient, at: Date.now(), node: install, request: chosenRecipient ? recipient!.request : text };
    reply = turn.recipient.question;
    host.pendingRecipient = waitingRecipient;
    if (voiceQuestions) presentedClarification = host.presentClarification(requester, id, reply, waitingRecipient);
  }
  if (state === "confirm" && !keepConfirm && turn.consentAction?.tool === REMY_MAC && link.kind === "mac") {
    reply = buildMacConfirm(args, pre, prep, confirm, reply, unconfirmed, renewingMail, renewedMail, requestedRecipient);
  }
  if (turn.reminderResults?.hadFailure && state === "done" && !stopped && !approval?.partial) {
    const results = turn.reminderResults;
    const failed = results.failed > 0 || !!results.otherFailure;
    if (failed) {
      state = "error";
      failure = "tool_failed";
    }
    if (!turn.recipient && !turn.asksForget && !turn.asksForgetAll) {
      const followup = results.replyOwner === "followup";
      const needsSummary = failed ? !followup || !reply.trimEnd().endsWith("?") : !followup && !results.otherActions.size;
      if (failed && results.replyOwner === "otherReminder") reply += ` ${results.failureReply()}`;
      else if (results.replyOwner === "complete" || (turn.finalText === undefined && needsSummary)) reply = results.failureReply();
    }
  }
  return finalizeAnswer(host, args, pre, prep, exec, {
    reply, state, failure, stopped, unconfirmed, confirm, keepConfirm, presentedClarification, learning, requestedRecipient,
  });
}

function publishConfirmCard(
  host: AnswerHost,
  args: AnswerArgs,
  pre: PrecheckState,
  prep: PreparedRun,
  conf: ConfirmResult,
  changed: boolean,
): void {
  const { id } = args;
  const { ws, origin } = pre;
  const { tag, run, turn, progress, approval, cardWaits, attachment } = prep;
  const { reply, confirm, requestedRecipient } = conf;
  host.noteQuestion(attached(ws).node, confirm);
  const contested = host.waiting(ws);
  if (contested && origin.appOnly) ws.send(JSON.stringify({ type: "confirm.cleared", id: host.pendingConfirm!.id, outcome: "expired" }));
  host.clearConfirm();
  host.pendingContested = contested;
  host.pending = turn.consent;
  host.pendingNode = attached(ws).node;
  host.pendingToken = turn.consentToken;
  host.pendingAction = turn.consentAction;
  const runTag = host.pendingRun = { ...tag, id, budget: progress };
  host.pendingConfirm = confirm;
  cardWaits(changed);
  host.stayAwake();
  const tool = host.pendingAction?.tool ?? "";
  const nodeTool = tool === REMY_MAC ? String(host.pendingAction?.arguments.tool ?? "").toUpperCase() : tool;
  if (!confirm.cloud && attachment.registered === "ios") {
    host.homeCtx.waitUntil(host.notify({ ...attachment, node: host.pendingNode }, confirmPush(host.pendingConfirm.id, turn.private ? PRIVATE_CONFIRM : reply, host.pendingConfirm.at + CONFIRM_TTL_MS)));
  }
  host.pendingConfirm.sent = {
    type: "confirm", id: host.pendingConfirm.id, prompt: confirm.mac ? turn.consent : reply, ...(isReceiptRun(id) ? { run: id } : {}),
    ...(origin.appOnly && confirm.mac && turn.consentToken ? { question: turn.consentToken } : {}),
    ...(host.pendingAction ? { app: turn.consentApp ?? reply.split(":")[0] } : {}),
    kind: /_(SEND|REPLY|POST|FORWARD|INVITE|SHARE)(_|$)/.test(nodeTool) ? "send"
      : /(^|_)(DELETE|TRASH|REMOVE|CANCEL|FORGET)(_|$)/.test(nodeTool) ? "delete" : /(^|_)PAY(_|$)/.test(nodeTool) ? "pay" : "other",
    expires_at: host.pendingConfirm.at + CONFIRM_TTL_MS,
    ...(isCleanup(host.pendingAction) && host.pendingAction.arguments.gmailCleanup.breakdown ? { breakdown: host.pendingAction.arguments.gmailCleanup.breakdown } : {}),
    ...(confirm.cloud ? {
      kind: "other", remote: true, device: "cloud", target: CLOUD_TARGET,
      tier: pays(confirm.cloud.step) ? "payment" : "ordinary", action: confirm.cloud.step.action,
      ...(confirm.cloud.step.approval ? { approval: confirm.cloud.step.approval } : {}),
    } : {}),
  };
  if (!confirm.mac && !confirm.continued && host.messageSend(host.pendingAction)) {
    confirm.recipient = requestedRecipient(host.pendingAction?.arguments);
    host.stopIdentity(confirm, host.pendingAction, composingRoles(steeringTask(run)));
  }
  if (!confirm.continued && host.pendingAction?.tool === "GMAIL_CREATE_EMAIL_DRAFT") {
    confirm.draftRecipient = requestedRecipient(host.pendingAction.arguments);
    confirm.following = followingSend(steeringTask(run), host.pendingAction.arguments);
  } else if (host.messageSend(host.pendingAction, confirm.mac?.tier, turn.consent)) {
    confirm.following ??= confirm.stopAction?.following ?? followingSend(confirm.continued ? approval?.following ?? [] : steeringTask(run), host.pendingAction?.arguments);
  }
  if (!host.wiped && !confirm.cloud && host.pendingNode && isCleanup(host.pendingAction)) {
    const saved: SavedCleanup = {
      node: host.pendingNode, prompt: reply, action: host.pendingAction, run: runTag,
      confirm: { id: confirm.id, at: confirm.at, sent: host.pendingConfirm.sent }, contested: host.pendingContested,
    };
    host.homeCtx.storage.sql.exec("INSERT OR REPLACE INTO cleanup_confirm (slot, expires, plan) VALUES (1, ?, ?)", confirm.at + CONFIRM_TTL_MS, JSON.stringify(saved));
    host.savedCleanup = true;
  }
  (confirm.cloud?.requester ?? ws).send(JSON.stringify(host.pendingConfirm.sent));
}

async function finalizeAnswer(
  host: AnswerHost,
  args: AnswerArgs,
  pre: PrecheckState,
  prep: PreparedRun,
  exec: ExecutionResult,
  conf: ConfirmResult,
): Promise<AnswerOutcome> {
  const { id, text, mailScope, desktopOpen } = args;
  const { ws, started, from, passportPrivate, chosenRecipient } = pre;
  const { link, run, turn, said, deletions, othersCount, background, asked, changes, gone, by, getSteps, cardWaits, attachment, timeZone, view, lane, memory, plan, model, getCents, contextReady, memoryMs, simple } = prep;
  const { reply, state, failure, stopped, unconfirmed, confirm, keepConfirm, presentedClarification, learning } = conf;
  const { rich, unsure } = exec;
  if (state !== "confirm" && !unsure && !turn.uncertain) host.receiptDone(id, stopped ? "stopped" : state);
  if (state !== "confirm" && (getSteps() >= TASK_STEPS || (background && turn.actions.length))) {
    host.did(rows.ranFor(id, stopped ? "stopped" : unsure || turn.uncertain || failure === "unconfirmed" ? "unconfirmed" : state === "error" ? "failed" : "done"), { gone, turn: by().turn });
  }
  if (turn.resume && state === "done" && !stopped && !turn.private && from && attachment.kind === "mac" && host.transcript.get(said.id)) {
    await host.armResume({ slug: turn.resume, request: text, conn: from, turn: said.id, at: Date.now() }, attachment.home);
  }
  const items: AgentInputItem[] = [user(text)];
  if (turn.actions.length) items.push(system(`What Remy did on the ${link.device}, with what its tools reported: ${untrusted(link.device, turn.actions.join("; "))}`));
  const kept = turn.private ? masked(reply) : reply;
  const told = state === "done" && turn.finalText !== undefined ? `I read out what the ${link.device}'s tool reported: ${untrusted(link.device, kept)}` : kept;
  const passportExchange = passportPrivate || passportInput(told);
  const isolatedOpen = turn.openItem && (turn.openItem.app || !turn.openItem.verified);
  items.push(assistant(told));
  const deleted = host.deletions !== deletions;
  const changed = host.openChats.changed(id);
  host.openChats.end(id);
  let sentTurn: { id: string } | undefined;
  if (host.transcript.get(said.id)) {
    const answered = host.transcript.add(turn.location
      ? { who: "remy", text: "Local answer not saved." }
      : { who: "remy", text: kept, ...(rich?.said === kept && rich.markdown !== kept && !turn.private ? { markdown: rich.markdown } : {}), actions: turn.actions, ranOn: turn.ranOn, ...(state === "done" && !turn.private ? { sources: turn.sources } : {}) });
    sentTurn = turn.location ? { ...answered, text: kept, ...(state === "done" && !turn.private && turn.sources.length ? { sources: turn.sources } : {}) } : answered;
    ws.send(JSON.stringify({ type: "turn", turn: sentTurn }));
    if (state === "done" && !turn.abort.signal.aborted && learning && !view && !chosenRecipient && !turn.recipient && !mailScope && !passportExchange && !isolatedOpen
      && !turn.location && !turn.private && !deleted && !turn.forgotAll && !turn.forgotten.length) {
      const exchange = memory.learn(`user: ${text}\nassistant: ${told}`, timeZone, turn.remembered);
      if (exchange) host.transcript.learned([said.id, answered.id], exchange);
    }
  }
  const forgotten = turn.forgotAll ? host.transcript.clear() : host.transcript.removeMentioning(turn.forgotten);
  if (turn.forgotAll) host.quick.clear();
  if (forgotten.turns.length) {
    host.recorded((record) => record.forgetTurns(forgotten.turns.map((g) => g.id)));
    host.quick.drop(forgotten.turns.filter((g) => g.who === "you").map((g) => g.text));
    if (forgotten.exchanges.length) memory.unlearn(forgotten.exchanges);
    ws.send(JSON.stringify({ type: "history.deleted", turns: forgotten.turns.map((g) => g.id) }));
  }
  if (keepConfirm && host.pendingConfirm === keepConfirm) cardWaits(changed);
  if (state === "confirm" && !keepConfirm) publishConfirmCard(host, args, pre, prep, conf, changed);
  if (turn.asksForgetAll) await host.homeCtx.storage.put("forgetAllAskedAt", Date.now());
  else if (turn.forgetAllAsked) await host.homeCtx.storage.delete("forgetAllAskedAt");
  if (turn.asksForget) await host.homeCtx.storage.put("forgetAsked", { ...turn.asksForget, at: Date.now() });
  else if (turn.forgetAsked) await host.homeCtx.storage.delete("forgetAsked");
  if (turn.forgotAll || deleted) await host.homeCtx.storage.put({ history: [], historyAt: Date.now() });
  else if ((!turn.location && !passportExchange && !isolatedOpen) || turn.forgotten.length) {
    await host.appendHistory(turn.location || passportExchange || isolatedOpen ? [] : items, (item) => !mentionsForgotten(itemText(item), turn.forgotten));
  }
  await host.schedule();
  const ms = Date.now() - started;
  console.log(JSON.stringify({
    event: "answered", request: id, ms, state, steps: turn.actions.length, agent: turn.agent, running: othersCount, ...(lane ? { lane, handed_off: !simple } : {}),
    memory_ms: memoryMs, model_calls: model.calls, model_ms: model.ms, tiered_calls: model.tiered, tool_ms: turn.toolMs, model_usage: model.usage,
  }));
  const marks = replyMarks(started, { context_ms: contextReady, first_model_ms: model.first, first_call_ms: run.dispatched });
  host.recordTurn(attachment.home, state === "error" ? turnRow(id, started, turn.steps, "failed", failure, getCents())
    : stopped ? turnRow(id, started, turn.steps, "stopped", "user_stopped", getCents()) : turnRow(id, started, turn.steps, "ok", undefined, getCents()),
    brainTiming({ state, failure, stopped, lane, openItem: turn.openItem }, marks, ms, memoryMs, model, turn.steps, turn.toolMs));
  if (attachment.registered === "ios" && state !== "confirm" && !run.quiet && !turn.private && !turn.abort.signal.aborted) {
    host.homeCtx.waitUntil(host.notify(attachment, replyPush(id, reply)));
  }
  if (changes.length) link.finish(changes);
  if (isReceiptRun(id) && state === "confirm" && host.pendingConfirm !== confirm) return;
  if (!host.wiped && !deleted && !stopped && !unconfirmed && !turn.consent && turn.openItem?.inspected && !turn.openItem.verified && !turn.openItem.write
    && (state === "done" || failure === "open_item_unconfirmed")) desktopOpen?.keep?.(said.id);
  host.replyKept(ws, id, {
    text: reply, state, ms, actions: turn.actions, model: model.usage, marks,
    ...(state === "done" && !turn.private && turn.sources.length ? { sources: turn.sources } : {}),
    ...(run.quiet || presentedClarification ? { quiet: true } : {}),
    ...(turn.private ? { private: true } : {}),
    ...(turn.location ? { location_context: true } : {}),
  }, said.id, sentTurn);
  if (plan) await host.planned(attachment.home!, state !== "error" && !turn.abort.signal.aborted && (background || turn.actions.length >= TASK_STEPS), attachment.install);
  await host.approved(ws, attachment.home, timeZone, turn.actions, asked);
  if (turn.remembered.length || turn.forgotten.length || turn.forgotAll) ws.send(JSON.stringify({ type: "memory", ...(await host.memoryNow(attachment.home)) }));
  return passportExchange ? undefined : { state, deleted };
}
