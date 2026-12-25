import type { AgentInputItem } from "@openai/agents";
import { affirmative, type NodeResult, REMY_MAC, Turn } from "../agent.ts";
import { TAP_TO_APPROVE } from "../app-voice.ts";
import type { ActivityItem, App, AppAction, ComposioApps } from "../apps.ts";
import type { Bots } from "../bots.ts";
import type { Calendar, GoogleCalendarRoute, Undos } from "../calendar.ts";
import { archiveReply, type InboxScope, isCleanup, REMY_UNSUBSCRIBE, type Scan } from "../cleanup.ts";
import type { Core } from "../core/core.ts";
import { type Device, KIND, withoutDevice } from "../devices.ts";
import { needsDeleteTarget } from "../destructive-request.ts";
import type * as rows from "../did.ts";
import { CONTESTED_YES } from "../done.ts";
import type { Execute, Feed } from "../feed.ts";
import { homeBriefing, homeBriefingRequest, spokenItems } from "../home-briefing.ts";
import type { Budget, keysClient } from "../keys.ts";
import type { Rank } from "../line.ts";
import type { MailActions, MailScope } from "../mail-actions.ts";
import type { MailConnectScan } from "../mail-connect-scan.ts";
import type { Raw } from "../mail-read.ts";
import { passportConsent, passportFromFact, passportInput, passportNote, passportNumberInput } from "../mail-research.ts";
import type { Memory, SqlMemory } from "../memory.ts";
import type { OpenChats } from "../open-chat.ts";
import type { OpenRequest } from "../open-item.ts";
import type { CallStop, CallStops } from "../phone/store.ts";
import type { Plan } from "../plans.ts";
import type { PromptCache } from "../prompt-cache.ts";
import type { Notification } from "../push.ts";
import type { Quick } from "../quick.ts";
import type { RemoteUsage } from "../remote-usage.ts";
import { isReceiptRun, type ReceiptOutcome, type RequestReceipts } from "../request-receipts.ts";
import type { TurnRow } from "../requests.ts";
import { type Control, callStop, speaksOfCalls, control, pendingReply, type StopAction, stopTargets, stopsEverything, type Tier } from "../runs.ts";
import type { ScreenOps, Session } from "../screens.ts";
import type { Suggestion } from "../suggest.ts";
import type { Tasks } from "../tasks.ts";
import type { UndoOffer } from "../tools/inbox.ts";
import type { Asker } from "../tools/work.ts";
import type { Transcript } from "../transcript.ts";
import type { BrainTiming } from "../turn-timing.ts";
import type { Weather } from "../weather.ts";
import { CONFIRM_TTL_MS, HALF_HEARD, PASSPORT_WITHHELD, RECEIPTS_REQUIRED_REFUSAL } from "./constants.ts";
import type { Directory } from "./directory.ts";
import { attached, leftReply, pauseDispatch, sameClarificationScope } from "./helpers.ts";
import type { ActiveNodeLink } from "./node-link.ts";
import type { Env } from "./env.ts";
import type {
  Attachment, ClarificationPrompt, ClarificationScope, Local, PendingConfirm, ReceiptWork, RecipientQuestion,
  RemoteHold, RequestContext, Resume, Run, RunBudget, SavedCleanup, SendApproval,
} from "./types.ts";

export interface AnswerArgs {
  ws: WebSocket;
  id: string;
  text: string;
  apps: string[];
  via?: "voice" | "typed";
  lookingAt?: unknown;
  aside?: string;
  speechTrusted?: boolean;
  devicePlace?: { place: unknown; timeZone: unknown };
  confirmId?: string;
  work?: ReceiptWork;
  speechFinal?: boolean;
  task?: string;
  fresh?: { turn: string; until: number };
  mailScope?: MailScope;
  desktopOpen?: { request?: OpenRequest; appOnly?: boolean; item?: { label: string; app: string }; keep?: (turn: string) => void };
  ingress?: RequestContext;
  clarification?: ClarificationPrompt;
}

export type AnswerOutcome = { state: "done" | "confirm" | "error"; deleted: boolean } | undefined;

export interface AnswerHost {
  readonly homeCtx: DurableObjectState;
  readonly homeEnv: Env;
  readonly receiptWork: Map<string, ReceiptWork>;
  readonly clarifications: WeakMap<WebSocket, ClarificationPrompt>;
  readonly mailConnectScan: MailConnectScan;
  readonly facts: SqlMemory;
  readonly bots: Bots;
  readonly transcript: Transcript;
  readonly openChats: OpenChats;
  readonly undos: Undos;
  readonly mail: MailActions;
  readonly feed: Feed;
  readonly calendar: Calendar;
  readonly tasks: Tasks;
  readonly quick: Quick;
  readonly weather: Weather;
  readonly promptCache: PromptCache;
  readonly remoteUsage: RemoteUsage;
  readonly requestReceipts: RequestReceipts;
  readonly approvedCards: Set<string>;
  readonly screenSessions: Map<string, Session>;
  runs: Map<string, Run>;
  pending?: string;
  pendingNode?: string;
  pendingToken?: string;
  pendingRun?: SavedCleanup["run"];
  pendingAction?: AppAction;
  pendingConfirm?: PendingConfirm;
  pendingRecipient?: RecipientQuestion;
  pendingContested: boolean;
  passportAsked?: { node?: string; at: number };
  deletions: number;
  savedCleanup: boolean;
  wiped: boolean;
  receiptOpen(run: string): boolean;
  receiptDispatch(run: string): boolean;
  receiptSocket(ws: WebSocket, attachment?: Partial<Attachment>): { install: string; generation: number } | null;
  receiptDone(run: string, outcome: ReceiptOutcome): void;
  cancelReceipt(run: string): void;
  clarificationScope(ws: WebSocket): ClarificationScope | null;
  presentClarification(ws: WebSocket, run: string, question: string, recipient?: RecipientQuestion): boolean;
  outlives(ws: WebSocket): boolean;
  outliving(ws: WebSocket): WebSocket;
  reach(ws: WebSocket): WebSocket | undefined;
  stopsRest(ws: WebSocket): Promise<string>;
  say(ws: WebSocket, id: string, text: string, via: "voice" | "typed" | undefined, reply: string, modelHistory?: boolean, quiet?: boolean, local?: Record<string, unknown>): Promise<void>;
  stopRun(run: Run): void;
  runStopped(run: string): void;
  remoteCurrent(hold: RemoteHold, ws: WebSocket): boolean;
  steeringRuns(): Run[];
  activeSends(node: string, ws: WebSocket, running?: Run[]): SendApproval[];
  waiting(ws: WebSocket): boolean;
  retireQuestion(ws: WebSocket, card: PendingConfirm): boolean;
  steer(ws: WebSocket, id: string, text: string, via: "voice" | "typed" | undefined, steer: Exclude<Control, { kind: "redirect" }>, prefix?: string, stopped?: string): Promise<void>;
  connectScanCapable(node: Partial<Attachment>): boolean;
  openSuggestions(ws?: WebSocket, order?: "inbox" | "briefing"): Suggestion[];
  refreshMail(home: string | undefined, timeZone: string, ws: WebSocket, afterSignIn?: boolean, localOnly?: boolean): Promise<void>;
  clearConfirm(continueReceipt?: boolean): void;
  approvalTier(action: AppAction | undefined, tier?: NodeResult["consent_tier"], question?: string, consentTiers?: boolean): "tap" | "trusted" | "spoken";
  stopIdentity(card: PendingConfirm, action?: AppAction, requestSubject?: string[]): StopAction;
  messageSend(action?: AppAction, tier?: NodeResult["consent_tier"], prompt?: unknown): boolean;
  cleanupLive(): boolean;
  admitted(ws: WebSocket, fresh?: boolean): Promise<boolean>;
  hasPhone(ws: WebSocket): boolean;
  mayApprove(ws: WebSocket): boolean;
  yetToCall(which: CallStop): string[];
  hangUp(ws: WebSocket, which: CallStops): Promise<string>;
  replace(run: Run, ws: WebSocket, text?: string): Pick<Run, "label" | "slot" | "sendHints" | "editOf">;
  usesCore(ws: WebSocket): boolean;
  hasCore(): boolean;
  core(): Core;
  tier(home: string | undefined): Promise<Tier>;
  link(ws: WebSocket, id: string, started: number, run?: { label: string; slot: number }, requester?: WebSocket): Promise<ActiveNodeLink>;
  socketOf(conn: string | undefined): WebSocket | undefined;
  working(): Run[];
  pendingSend(ws: WebSocket, selected?: boolean): SendApproval | undefined;
  stayAwake(): void;
  remy(): Asker;
  gone(): ReadonlySet<string>;
  reaches(action: AppAction): string[];
  did(entry: rows.Row | undefined, by: rows.By): void;
  didAct(id: string, action: AppAction, app: App | undefined, result: { ok: boolean; text: string; data?: unknown; unsure?: boolean }, by: rows.By): Promise<void>;
  hasSocket(node?: string): boolean;
  countAlone(run: Run): void;
  takeSeat(ws: WebSocket): Promise<void>;
  place(run: Run, limit: number, waiting: (ahead: number) => void): Promise<void>;
  devices(): Device[];
  memoryFor(home: string | undefined): Memory;
  activity(ws: WebSocket, item: ActivityItem): void;
  screensMode(): string;
  screenOps(ws: WebSocket, me: Device, text: string, turn: Turn, receiptRun: boolean): ScreenOps;
  history(): Promise<AgentInputItem[]>;
  tell(call: (directory: ReturnType<Env["DIRECTORY"]["get"]>) => Promise<unknown>): void;
  apps(home: string | undefined, metered?: boolean, canDispatch?: (read?: boolean) => boolean, send?: SendApproval): Promise<ComposioApps | undefined>;
  sendDestinations(action?: AppAction): { labels?: (string | undefined)[]; mailbox: unknown };
  receipted(action: AppAction): boolean;
  phoneLine(): ReturnType<NonNullable<Env["PHONE_LINE"]>["get"]> | undefined;
  local(action: AppAction, context?: Local): Promise<{ ok: boolean; text: string; unsure?: boolean }> | undefined;
  heldReply(apps: ComposioApps, action: AppAction, signal?: AbortSignal): Promise<{ text: string; question: string; app: string; newer: Raw[] } | undefined>;
  readInbox(home: string | undefined, progress: (step: string) => void, signal: AbortSignal, scope: InboxScope, recorded?: ComposioApps, old?: boolean): Promise<Scan | undefined>;
  undoOffer(home: string | undefined, app?: string): Promise<UndoOffer>;
  cloudReads(home: string | undefined, checkCalendar?: boolean, canDispatch?: () => boolean, signal?: AbortSignal): Promise<{ apps: string[]; run?: Execute; google?: GoogleCalendarRoute }>;
  cloud(home: string | undefined, canDispatch?: () => boolean, signal?: AbortSignal): Promise<{ apps: string[]; run?: Execute }>;
  changed(ws: WebSocket, home: string | undefined, timeZone: string, item: ActivityItem | undefined, what: ("calendar" | "tasks")[]): Promise<void>;
  plan(home: string | undefined): Promise<Plan | null>;
  budget(home: string | undefined, run?: { waited: () => boolean; progress: RunBudget }): Budget | undefined;
  inLine(install: string | undefined, rank: Rank | (() => Rank)): Parameters<typeof keysClient>[6];
  outlookMessageFor(home: string | undefined, scope: MailScope, signal?: AbortSignal, canDispatch?: () => boolean): Promise<Turn["outlookSource"]>;
  directory(): DurableObjectStub<Directory>;
  recordTurn(home: string | undefined, row: TurnRow, timing?: BrainTiming): void;
  wakeQueued(): void;
  armResume(resume: Resume, home: string | undefined): Promise<void>;
  recorded(write: (record: rows.DidLog) => void, wiping?: boolean): void;
  noteQuestion(node: string | undefined, card: { id: string; at: number }): void;
  notify(attachment: Partial<Attachment>, note: Notification): Promise<void>;
  appendHistory(items: AgentInputItem[], keep?: (item: AgentInputItem) => boolean): Promise<void>;
  schedule(): Promise<void>;
  replyKept(ws: WebSocket, id: string, reply: Record<string, unknown>, question?: string, answer?: { id: string }): void;
  planned(home: string, task: boolean, install: string | undefined): Promise<void>;
  approved(ws: WebSocket, home: string | undefined, timeZone: string, actions: string[], asked?: AppAction): Promise<void>;
  memoryNow(home: string | undefined, query?: string, limit?: number): Promise<{ facts: unknown[]; learning: boolean }>;
}

export interface PrecheckState {
  started: number;
  ws: WebSocket;
  requester: WebSocket;
  origin: Partial<Attachment>;
  clarificationScope: ClarificationScope | undefined;
  stopsAll: boolean;
  voiceQuestions: boolean;
  separate: boolean;
  isolatedFromQuestions: boolean;
  tapOnly: boolean;
  typedCard: boolean;
  concurrent: boolean;
  from: string | undefined;
  install: string | undefined;
  consentTiers: boolean | undefined;
  passportPrivate: boolean;
  mine: boolean;
  offered: PendingConfirm | undefined;
  resuming: boolean;
  tappedMac: PendingConfirm | undefined;
  legacyMac: boolean;
  legacyRepeat: boolean;
  archive: PendingConfirm | undefined;
  approveArchive: boolean;
  approving: boolean;
  admittedCard: PendingConfirm | undefined;
  admittedAction: AppAction | undefined;
  heldMac: { tool: string; args: Record<string, unknown> } | undefined;
  admittedToken: string | undefined;
  admittedPrompt: string | undefined;
  admittedTier: NodeResult["consent_tier"] | undefined;
  pendingRecipient: RecipientQuestion | undefined;
  recipient: RecipientQuestion | undefined;
  chosenRecipient: string | undefined;
  carried: Pick<Run, "label" | "slot" | "sendHints" | "editOf"> | undefined;
  staleSocket(): boolean;
  stoppedBeforeRun(): undefined;
  confirmationChanged(): Promise<void>;
  waiting(): boolean;
  macReply(): string | undefined;
  liveApproval(): boolean;
  archiveGone(): Promise<void>;
  otherCard(): boolean;
  cardOnly(): boolean;
}

async function handleWithdrawal(
  host: AnswerHost,
  args: AnswerArgs,
  withdrawal: NonNullable<RequestContext["withdrawal"]>,
  stopsAll: boolean,
  stoppedBeforeRun: () => undefined,
  confirmationChanged: () => Promise<void>,
): Promise<void> {
  const { ws, id, text, via, work, ingress } = args;
  const { send, remotes = [], jobs, targets, proposals = [] } = withdrawal;
  const node = attached(ws).node;
  const stale = () => host.wiped || ws.readyState >= 2 || !host.homeCtx.getWebSockets().includes(ws)
    || attached(ws).node !== node || (send && node !== send.node);
  if (!node || stale()) return;
  const direct = !withdrawal.resolve && !targets.length && !remotes.length && proposals.some(({ target, proposal, wait }) =>
    !wait && !proposal.retired && "turn" in target && target.chat && target.node === node
    && host.runs.get(target.id) === target && !target.stopped && target.proposing === proposal);
  const withdrawn = (actual: StopAction) => stopTargets(text, [], [actual], actual, { bound: false })?.declines.has(actual);
  const excluded = new Set<Run | SendApproval>();
  const results = new Map<StopAction, StopAction | undefined>();
  for (const { target, proposal, wait } of proposals) {
    if (proposal.retired) {
      excluded.add(target);
      results.set(proposal.identity, undefined);
      continue;
    }
    if (!wait) continue;
    if (direct && proposal.identity.resolvingChat && !proposal.busy && "turn" in target && target.proposing === proposal) {
      excluded.add(target);
      const release = pauseDispatch([target]);
      host.homeCtx.waitUntil(wait.then((actual) => {
        if (!actual || host.wiped || target.node !== node || host.runs.get(target.id) !== target || target.stopped) return;
        if (withdrawn(actual)) host.stopRun(target);
      }).finally(release));
      continue;
    }
    const actual = await wait;
    if (withdrawal.resolve) results.set(proposal.identity, actual);
    else if (actual && withdrawn(actual)) {
      if (actual.unresolvedChat) withdrawal.unresolvedChat = true;
      if (actual.unresolvedContinuation) withdrawal.unresolvedContinuation = true;
      if (actual.opaqueGroup) withdrawal.wholeSend = true;
    } else excluded.add(target);
  }
  if (withdrawal.resolve) {
    for (const [target, actual] of withdrawal.resolve(results)) {
      if (!actual) excluded.add(target);
      else if (actual.unresolvedChat) withdrawal.unresolvedChat = true;
      else if (actual.unresolvedContinuation) withdrawal.unresolvedContinuation = true;
      else if (actual.opaqueGroup) withdrawal.wholeSend = true;
    }
  }
  if (ingress?.admission?.live() === false || work?.abort.signal.aborted) return stoppedBeforeRun();
  if (stale()) return;
  const held = remotes.filter((remote) => !excluded.has(remote.job) && host.remoteCurrent(remote, ws));
  const running = host.steeringRuns();
  const live = host.activeSends(node, ws, running);
  const waiting = (target: SendApproval) => target === host.pendingConfirm?.send && target.action === host.pendingAction && host.waiting(ws);
  const selected = targets.filter((target) => !excluded.has(target) && (live.includes(target) || waiting(target)));
  const stopped = new Set(jobs.filter((job) => !excluded.has(job) && running.includes(job)
    && !remotes.some((remote) => remote.job === job && !held.includes(remote))));
  if (!stopped.size && !held.length && !selected.length && !excluded.size && (targets.length || remotes.length || (send && !live.includes(send) && !waiting(send)))) {
    return void await confirmationChanged();
  }
  let dispatched = false, declined = false;
  for (const target of selected) {
    const recipients = withdrawal.recipients?.get(target);
    if (recipients && (target.batches || target.action.tool === REMY_UNSUBSCRIBE) && live.includes(target) && !target.completed) {
      const blocked = target.blockedRecipients ??= new Set<number>();
      for (const recipient of recipients) blocked.add(recipient);
      if (target.dispatched) dispatched = true;
      continue;
    }
    target.withdrawn = true;
    if (waiting(target)) {
      declined = true;
      dispatched = host.retireQuestion(ws, host.pendingConfirm!) || dispatched;
    } else {
      if (target.dispatched && !target.preparing) dispatched = true;
      const approving = running.find((run) => run.approval === target);
      if (approving && (!target.dispatched || target.completed)) stopped.add(approving);
      else if (approving && target.action.tool === REMY_MAC) host.runStopped(approving.id);
    }
  }
  const warning = "That step has already started and may still finish.";
  const retry = withdrawal.proposals?.some(({ target, proposal }) => proposal.busy === "press"
    && (selected.some((item) => item === target) || [...stopped].some((item) => item === target)));
  const fresh = "Please name the recipient in a new request.";
  const withheld = retry ? "I didn’t retry the action. I couldn’t confirm what it would do." + (withdrawal.unresolvedContinuation ? ` ${fresh}` : "")
    : withdrawal.clarifyRecipient && !withdrawal.clarifyExclusion && !dispatched ? `I held back the remaining steps because I couldn’t verify the destination. ${fresh}`
    : withdrawal.unresolvedContinuation && !dispatched ? `I held back the next send because I couldn’t verify the recipient. ${fresh}`
    : withdrawal.unresolvedChat && !dispatched ? "I held back the message because I couldn’t verify the group. Please name the chat in a new request."
    : withdrawal.wholeSend && !dispatched ? "I stopped the whole send before it went out." : undefined;
  if (stopped.size) {
    const prefix = dispatched ? warning + " " : declined ? "I declined the pending action. " : "";
    return void await host.steer(ws, id, text, via, { kind: "stop", runs: [...stopped].map((run) => run.id), clarifyExclusion: withdrawal.clarifyExclusion }, prefix, withheld);
  }
  if (!selected.length) return void await host.steer(ws, id, text, via, { kind: "clarify" });
  return void await host.say(ws, id, text, via, [dispatched ? warning : withheld ?? "Okay, I won't do that.", stopsAll ? await host.stopsRest(ws) : ""].filter(Boolean).join(" "));
}

async function handlePassportOrBriefing(
  host: AnswerHost,
  args: AnswerArgs,
  ws: WebSocket,
  requester: WebSocket,
  origin: Partial<Attachment>,
  started: number,
  install: string | undefined,
  stoppedBeforeRun: () => undefined,
): Promise<{ handled: boolean; passportPrivate: boolean }> {
  const { id, text, via, speechTrusted = false, confirmId, work, task, fresh, mailScope, ingress, clarification } = args;
  const unheard = () => ws === requester && ws.readyState >= 2;
  if (!clarification && !host.wiped && origin.install && origin.home && !fresh && !mailScope && !confirmId && task === undefined
    && (via === "typed" || via === "voice") && typeof text === "string" && homeBriefingRequest(text)) {
    const status = await host.mailConnectScan.status();
    if (ingress?.admission?.live() === false) { stoppedBeforeRun(); return { handled: true, passportPrivate: false }; }
    if (host.wiped || work?.abort.signal.aborted || !host.receiptDispatch(id) || unheard()) return { handled: true, passportPrivate: false };
    const local = via === "voice" && speechTrusted && origin.localSpeech === true && (origin.itemSpeech === true || host.connectScanCapable(origin));
    const ranked = host.openSuggestions(ws, "briefing");
    const briefing = homeBriefing(ranked, status?.state === "done", local);
    const items = local && origin.itemSpeech === true ? spokenItems(ranked, status?.state === "done", Date.now()) : undefined;
    await host.say(ws, id, text, via, briefing.text, false, false, items && { speak: items });
    return { handled: true, passportPrivate: false };
  }
  const passportPending = !clarification && fresh === undefined && host.passportAsked?.node === install && host.passportAsked !== undefined && started - host.passportAsked.at < 10 * 60_000;
  const passportPrivate = passportPending || passportInput(text);
  if (!mailScope && passportNumberInput(text)) {
    await host.say(ws, id, "Passport details withheld", via, PASSPORT_WITHHELD, false);
    return { handled: true, passportPrivate };
  }
  if (!clarification && !fresh && !mailScope && (via === "typed" || (via === "voice" && speechTrusted))) {
    const asked = passportPending && !host.waiting(ws);
    const country = passportConsent(text, asked);
    if (country) {
      if (country === "declined") {
        host.passportAsked = undefined;
        await host.say(ws, id, "Passport country", via, "Okay. I didn't save a passport country.", false);
        return { handled: true, passportPrivate };
      }
      const { home, timeZone } = attached(ws);
      const old = (await host.facts.recall("passport country for travel", 40)).filter((fact) => passportFromFact(fact.text)).map((fact) => fact.id);
      if (ingress?.admission?.live() === false) { stoppedBeforeRun(); return { handled: true, passportPrivate }; }
      if (work?.abort.signal.aborted || !host.receiptDispatch(id)) return { handled: true, passportPrivate };
      host.passportAsked = undefined;
      await host.facts.remember(passportNote(country), "person", old);
      host.homeCtx.waitUntil(host.refreshMail(home, timeZone ?? "America/Los_Angeles", requester));
      await host.say(ws, id, "Remember passport country", via, `I'll remember ${passportFromFact(passportNote(country))} as your passport country for travel.`, false);
      return { handled: true, passportPrivate };
    }
    if (asked && (passportInput(text) || passportConsent("Remember my passport country is " + text.trim(), false))) {
      await host.say(ws, id, "Passport country", via, "I haven't saved a passport country. I only save it when you say “Canada, remember it” (with your country).", false);
      return { handled: true, passportPrivate };
    }
  }
  return { handled: false, passportPrivate };
}

async function handlePendingAndSteering(
  host: AnswerHost,
  args: AnswerArgs,
  state: PrecheckState,
  owned: Run[],
  archiveAnswer: "yes" | "no" | "clarify" | undefined,
): Promise<boolean> {
  const { id, text, via, confirmId, speechFinal = false, fresh, ingress, clarification } = args;
  const { ws, requester, started, stopsAll, separate, tapOnly, concurrent, install, mine, resuming, tappedMac,
    archive, approveArchive, approving, admittedAction, recipient } = state;
  const held = owned.filter((run) => run.asking);
  if (held.length && !confirmId && (affirmative(text) || archiveAnswer === "yes" || /^\s*(?:no|nope|don't|do not|cancel|never mind)[\s.!]*$/i.test(text))) {
    const where = KIND[attached(ws).kind ?? "mac"].label;
    if (affirmative(text) || archiveAnswer === "yes") { await host.say(ws, id, text, undefined, `Answer the question on the ${where} itself.`); return true; }
    for (const run of held) {
      host.cancelReceipt(run.id);
      run.quiet = true;
      run.turn.abort.abort();
    }
    await host.say(ws, id, text, undefined, `Okay, I cancelled it on the ${where}.`);
    return true;
  }
  const identity = mine && host.pendingConfirm ? host.stopIdentity(host.pendingConfirm) : undefined;
  const steerable = () => host.steeringRuns().filter((run) => {
    if (run.asking && !owned.includes(run)) return false;
    const approvingSend = run.approval || (run.turn.pendingAction === admittedAction && host.messageSend(admittedAction));
    return !approvingSend || (run.node === install && !!install && !separate && (via === "typed" || (via === "voice" && speechFinal)));
  });
  const response = install && ingress && (!recipient || (host.pendingConfirm && recipient.at < host.pendingConfirm.at))
    && !held.length && !separate && !clarification && fresh === undefined && !approving && !archive && !host.pendingConfirm?.cloud
    && (via === "typed" || (via === "voice" && speechFinal)) && (ingress.confirmation || state.waiting())
    ? pendingReply(text, concurrent ? steerable().filter((run) => !admittedAction || run.turn.pendingAction !== admittedAction) : [], identity) : undefined;
  if (response && ingress) {
    if (requester.readyState >= 2 || !host.homeCtx.getWebSockets().includes(requester)) return true;
    const card = host.pendingConfirm;
    if (!card || card.id !== ingress.confirmation || !state.waiting()) {
      if (stopsAll && "runs" in response && response.runs?.length) await host.steer(ws, id, text, via, { kind: "stop", runs: response.runs });
      else await state.confirmationChanged();
      return true;
    }
    if (response.kind !== "decline") { await host.steer(ws, id, text, via, response); return true; }
    const dispatched = host.retireQuestion(ws, card);
    const warning = "That step has already started and may still finish.";
    if (response.runs?.length) await host.steer(ws, id, text, via, { kind: "stop", runs: response.runs }, dispatched ? warning + " " : "I declined the pending action. ");
    else await host.say(ws, id, text, via, [dispatched ? warning : "Okay, I won't do that.", stopsAll ? await host.stopsRest(ws) : ""].filter(Boolean).join(" "));
    return true;
  }
  const waitingOnMac = state.macReply();
  if (waitingOnMac) { await host.say(ws, id, text, via, waitingOnMac); return true; }
  if (state.cardOnly()) { await host.say(ws, id, text, via, tapOnly || state.otherCard() ? TAP_TO_APPROVE : "Use the confirmation card to approve that action."); return true; }
  if (confirmId && !resuming && !tappedMac && (!approveArchive || archive?.id !== confirmId)) { await state.archiveGone(); return true; }
  if (!archive && archiveAnswer === "yes") { await host.say(ws, id, text, via, "I'm already running that Gmail cleanup."); return true; }
  if (archive && stopsAll) {
    const runs = steerable().map((run) => run.id);
    const his = archive.id === ingress?.confirmation;
    if (!his && !runs.length) { await state.confirmationChanged(); return true; }
    if (his) { host.clearConfirm(); ws.send(JSON.stringify({ type: "confirm.cleared", id: archive.id, outcome: "no" })); }
    const kept = his ? "Okay, I didn't archive anything. " : "";
    if (runs.length) await host.steer(ws, id, text, via, { kind: "stop", runs }, kept);
    else await host.say(ws, id, text, via, (kept + await host.stopsRest(ws)).trim());
    return true;
  }
  if (archive && archiveAnswer) {
    if (!host.cleanupLive()) {
      host.clearConfirm();
      ws.send(JSON.stringify({ type: "confirm.cleared", id: archive.id, outcome: "expired" }));
      await state.archiveGone();
      return true;
    }
    if (archiveAnswer === "no") {
      host.clearConfirm();
      ws.send(JSON.stringify({ type: "confirm.cleared", id: archive.id, outcome: "no" }));
      await host.say(ws, id, text, via, "Okay, I didn't archive anything.");
      return true;
    }
    if (archiveAnswer === "clarify") { await host.say(ws, id, text, via, "Should I use the Gmail cleanup plan as shown, or change what it includes?"); return true; }
    if (!confirmId && host.pendingContested) { await host.say(ws, id, text, via, "More than one question was waiting. Use the Gmail confirmation card to approve that plan."); return true; }
    if (!install || !(await host.admitted(requester, true))) {
      if (!(ws.readyState >= 2)) await host.say(ws, id, text, via, "I couldn't verify this device right now, so I didn't archive anything.");
      return true;
    }
    if (host.pendingConfirm !== archive || !host.cleanupLive()) { await state.archiveGone(); return true; }
  }
  if (!resuming && !approveArchive && mine && host.pendingContested && host.waiting(ws) && affirmative(text)) {
    ws.send(JSON.stringify({ type: "confirm.cleared", id: host.pendingConfirm!.id, outcome: "expired" }));
    host.clearConfirm();
    await host.say(ws, id, text, undefined, CONTESTED_YES);
    return true;
  }
  if ((clarification || recipient?.request.trim() === text.trim() || state.chosenRecipient === undefined && /^(?:the )?(first|second|third|fourth|\d+(?:st|nd|rd|th)?)(?: (?:one|option))?$/.test(text.trim().replace(/[.!?]+$/, "").toLowerCase())) && recipient && !state.chosenRecipient) {
    const presented = clarification !== undefined && host.presentClarification(requester, id, recipient.question, recipient);
    await host.say(ws, id, text, via, recipient.question, !clarification, presented);
    return true;
  }
  const answering = mine && host.pendingConfirm !== undefined && started - host.pendingConfirm.at <= CONFIRM_TTL_MS;
  const calls = callStop(text, !answering && !steerable().length);
  const ofCalls = !stopsEverything(text) && host.hasPhone(ws) && speaksOfCalls(text);
  if (!clarification && fresh === undefined && calls && !stopsEverything(text)) {
    const never = ofCalls && host.mayApprove(ws) ? host.yetToCall(calls) : [];
    const said = await host.hangUp(ws, { ...calls, never });
    if (said) { await host.say(ws, id, text, via, said); return true; }
  }
  if (!clarification && concurrent && fresh === undefined) {
    const steer = resuming || approveArchive || ofCalls ? undefined : control(text, steerable(), answering, held.length > 0);
    if (steer?.kind === "redirect") state.carried = host.replace(host.runs.get(steer.run)!, ws, text);
    else if (steer) { await host.steer(ws, id, text, via, steer); return true; }
    else if (!answering && stopsEverything(text) && host.usesCore(ws) && host.hasCore() && host.core().work.activeRuns().length) {
      await host.steer(ws, id, text, via, { kind: "stop", runs: [] });
      return true;
    }
  }
  if (!clarification && fresh === undefined && stopsAll) {
    const said = await host.hangUp(ws, {});
    if (said) { await host.say(ws, id, text, via, said); return true; }
  }
  return false;
}

function buildApprovalCheck(
  host: AnswerHost,
  args: AnswerArgs,
  ctx: { ws: WebSocket; separate: boolean; mine: boolean; owned: Run[]; offered: PendingConfirm | undefined; tapOnly: boolean; typedCard: boolean; otherCard: () => boolean; consentTiers: boolean | undefined },
) {
  const { id, text, via, speechTrusted = false, confirmId, speechFinal = false, fresh } = args;
  const { ws, separate, mine, owned, offered, tapOnly, typedCard, otherCard, consentTiers } = ctx;
  const tappedMac = confirmId && mine && host.pendingConfirm?.mac && host.pendingConfirm.id === confirmId ? host.pendingConfirm : undefined;
  const waiting = () => !separate && fresh === undefined && host.waiting(ws);
  const legacyMac = waiting() && !consentTiers && !host.pendingConfirm?.mac?.consentTiers
    && host.pendingConfirm?.mac?.tier === undefined && host.pendingToken !== undefined && host.pendingAction?.tool === REMY_MAC;
  const legacyRepeat = !confirmId && legacyMac && host.pendingConfirm?.mac?.request.trim() === text.trim();
  const macReply = () => {
    const pending = waiting() ? host.pendingConfirm : undefined;
    const mac = pending?.mac;
    if (!mac || confirmId) return;
    if (mac.request.trim() === text.trim()) return !legacyRepeat || pending.busy ? mac.reminder : undefined;
    if (host.pendingContested || !affirmative(text)) return;
    if (pending.busy || (mac.reminded && !speechFinal)) return "It's still waiting for your approval.";
    const tier = host.approvalTier(host.pendingAction, mac.tier, host.pending, mac.consentTiers || consentTiers);
    if (tier === "tap") return mac.reminded ? "It's still waiting for your approval." : mac.reminder;
    if (via !== "typed" && (via !== "voice" || !speechFinal || (tier === "trusted" && !speechTrusted))) return mac.reminder;
  };
  const archive = mine && isCleanup(host.pendingAction) ? host.pendingConfirm : undefined;
  const planned = isCleanup(host.pendingAction) && Array.isArray(host.pendingAction.arguments.ids) ? host.pendingAction.arguments.ids.length : undefined;
  const archiveAnswer = !separate && (archive || owned.some((run) => run.archive)) ? archiveReply(text, planned) ?? (archive && affirmative(text) ? "clarify" : undefined) : undefined;
  const approveArchive = Boolean(archive && !archive.cloud && archiveAnswer === "yes");
  const approving = !separate && (confirmId !== undefined || affirmative(text) || archiveAnswer === "yes" || legacyRepeat);
  const admittedCard = approving && waiting() ? host.pendingConfirm : undefined;
  const admittedAction = host.pendingAction;
  const heldMac = admittedAction?.tool === REMY_MAC ? admittedAction.arguments as { tool: string; args: Record<string, unknown> } : undefined;
  const admittedToken = host.pendingToken;
  const admittedPrompt = host.pending;
  const admittedTier = admittedCard?.mac?.tier;
  const liveApproval = () => admittedCard !== undefined && host.pendingConfirm === admittedCard && waiting()
    && admittedAction === host.pendingAction && admittedToken === host.pendingToken && admittedPrompt === host.pending
    && admittedTier === admittedCard.mac?.tier;
  const archiveGone = () => host.say(ws, id, text, via, "That Gmail cleanup plan is no longer waiting for approval.");
  const cardOnly = () => {
    if (typedCard && (affirmative(text) || archiveAnswer === "yes") && waiting()) {
      if (otherCard()) return true;
      host.pendingContested = false;
    }
    if (!(affirmative(text) || (archiveAnswer === "yes" && !confirmId)) || !waiting() || (host.pendingContested && !tapOnly)) return false;
    if (tapOnly || (!confirmId && offered !== undefined && offered === host.pendingConfirm) || host.pendingConfirm?.cloud) return true;
    const action = host.pendingAction;
    if (action?.tool === REMY_MAC) return false;
    if (!action) return via === "voice";
    const tier = host.approvalTier(action);
    return tier === "tap" || (via !== "typed" && (via !== "voice" || !speechFinal || (tier === "trusted" && !speechTrusted)));
  };
  return { tappedMac, waiting, legacyMac, legacyRepeat, macReply, archive, archiveAnswer, approveArchive, approving, admittedCard, admittedAction, heldMac, admittedToken, admittedPrompt, admittedTier, liveApproval, archiveGone, cardOnly };
}

export async function runAnswerPrechecks(host: AnswerHost, args: AnswerArgs): Promise<PrecheckState | null> {
  const started = Date.now();
  const { id, text, via, confirmId, work, speechFinal = false, fresh, mailScope, ingress, clarification } = args;
  let { ws } = args;
  const clarificationScope = ingress?.clarificationScope ?? undefined;
  if (isReceiptRun(id) && (!work || host.receiptWork.get(id) !== work || attached(ws).node !== work.node || !host.receiptOpen(id) || work.abort.signal.aborted)) return null;
  if (!isReceiptRun(id) && attached(ws).receiptsRequired) {
    if (ws.readyState < 2) ws.send(JSON.stringify({ type: "reply", id, text: RECEIPTS_REQUIRED_REFUSAL, state: "error", ms: 0, actions: [], history: false }));
    return null;
  }
  if (clarificationScope && !sameClarificationScope(clarificationScope, host.clarificationScope(ws))) return null;
  const stoppedBeforeRun = (): undefined => {
    const to = host.outlives(ws) ? host.reach(ws) : ws;
    const left = ingress?.admission?.left() === true;
    if (to && !(to.readyState >= 2)) to.send(JSON.stringify({ type: "reply", id, text: left ? leftReply(attached(ws).kind) : "Okay, I stopped.", state: left ? "error" : "done", ms: 0, actions: [], history: false }));
  };
  if (ingress?.admission?.live() === false) { stoppedBeforeRun(); return null; }
  const requester = ws;
  const captured = ingress?.voiceConfirmation;
  const staleSocket = () => captured != null && (requester.readyState >= 2 || !host.homeCtx.getWebSockets().includes(requester));
  const stopsAll = stopsEverything(text) && (via !== "voice" || speechFinal);
  const confirmationChanged = async () => {
    const reply = ["That confirmation changed. Answer the current question.", stopsAll ? await host.stopsRest(ws) : ""].filter(Boolean).join(" ");
    if (captured === undefined) return host.say(ws, id, text, via, reply);
    host.receiptDone(id, "error");
    if (!(ws.readyState >= 2)) ws.send(JSON.stringify({ type: "reply", id, text: reply, state: "error", ms: 0, actions: [], history: false }));
  };
  if (staleSocket()) return null;
  if (ingress?.withdrawal) { await handleWithdrawal(host, args, ingress.withdrawal, stopsAll, stoppedBeforeRun, confirmationChanged); return null; }
  if (captured != null && !stopsAll && (captured !== ingress?.confirmation || captured !== host.pendingConfirm?.id || !host.waiting(ws))) {
    await confirmationChanged();
    return null;
  }
  if (ingress?.halfHeard) { await host.say(ws, id, text, via, HALF_HEARD); return null; }
  if (clarification && !clarification.recipient) {
    await host.say(ws, id, text, via, "I won't delete anything from this reply. To continue, say delete and the exact item name as a new request.", false);
    return null;
  }
  const voiceQuestions = clarificationScope !== undefined && !confirmId && via === "voice";
  const liveQuestion = host.clarifications.get(ws);
  const separate = voiceQuestions && (clarification !== undefined || (liveQuestion !== undefined
    && sameClarificationScope(clarificationScope, liveQuestion.scope) && started - liveQuestion.at <= CONFIRM_TTL_MS));
  const isolatedFromQuestions = separate && (clarification !== undefined || host.clarifications.has(ws) ||
    (host.pendingNode === attached(ws).node && host.waiting(ws)) || host.pendingRecipient?.node === attached(ws).node);
  const origin = attached(ws);
  if (host.outlives(ws)) ws = host.outliving(ws);
  const unheard = () => ws === requester && ws.readyState >= 2;
  const { node: install, consentTiers } = attached(ws);
  const quick = await handlePassportOrBriefing(host, args, ws, requester, origin, started, install, stoppedBeforeRun);
  if (quick.handled) return null;
  const tapOnly = via === "voice" && origin.appOnly === true && !confirmId;
  const typedCard = via === "typed" && origin.appOnly === true && !confirmId && ingress?.card !== undefined;
  const otherCard = () => typedCard && ingress?.card !== host.pendingConfirm?.id;
  const concurrent = ((ws.deserializeAttachment() ?? {}) as Partial<Attachment>).runs === true;
  const from = attached(ws).conn;
  const mine = !separate && fresh === undefined && host.pendingNode === install;
  const owned = host.steeringRuns().filter((run) => run.from === from || (install !== undefined && run.node === install));
  const offered = mine && host.pendingRun && isReceiptRun(host.pendingRun.id) ? host.pendingConfirm : undefined;
  const resuming = offered?.id === confirmId && offered !== undefined && host.pendingRun?.id === id;
  if (isReceiptRun(id) && confirmId && !resuming) return null;
  if (!mailScope && !confirmId && typeof text === "string" && (attached(ws).kind ?? "mac") === "mac" && needsDeleteTarget(withoutDevice(text))) {
    if (unheard()) return null;
    const prior = mine && !tapOnly && host.pendingConfirm;
    const current = prior && install && host.homeCtx.getWebSockets().filter((socket) =>
      socket.readyState === WebSocket.OPEN && attached(socket).node === install);
    if (prior && !prior.busy && current && current.length === 1 && current[0] === requester) {
      host.clearConfirm();
      ws.send(JSON.stringify({ type: "confirm.cleared", id: prior.id, outcome: "no" }));
    }
    const question = "Which item should I delete?";
    const presented = !clarification && voiceQuestions && host.presentClarification(requester, id, question);
    await host.say(ws, id, text, via, presented ? question : question + " Say “delete” followed by its exact name.", false, presented);
    return null;
  }
  const approval = buildApprovalCheck(host, args, { ws, separate, mine, owned, offered, tapOnly, typedCard, otherCard, consentTiers });
  if (approval.approving && ingress && (captured === null || ingress.confirmation !== approval.admittedCard?.id)) { await confirmationChanged(); return null; }
  const { tappedMac, waiting, legacyMac, legacyRepeat, macReply, archive, archiveAnswer, approveArchive, approving, admittedCard, admittedAction, heldMac, admittedToken, admittedPrompt, admittedTier, liveApproval, archiveGone, cardOnly } = approval;
  const pendingRecipient = clarification?.recipient ?? (!separate && fresh === undefined ? host.pendingRecipient : undefined);
  const recipient = pendingRecipient && pendingRecipient.node === install && started - pendingRecipient.at <= CONFIRM_TTL_MS ? pendingRecipient : undefined;
  const options = recipient?.question.slice("Which one: ".length, -1).split(/,\s*(?:or\s+)?|\s+or\s+/i) ?? [];
  const pickedName = text.trim().replace(/[.!?]+$/, "").toLowerCase();
  const ordinal = /^(?:the )?(first|second|third|fourth|\d+(?:st|nd|rd|th)?)(?: (?:one|option))?$/.exec(pickedName)?.[1];
  const choices = ["first", "second", "third", "fourth"];
  const chosenRecipient = options.find((name) => name.toLowerCase() === pickedName)
    ?? (ordinal ? options[choices.includes(ordinal) ? choices.indexOf(ordinal) : Number.parseInt(ordinal, 10) - 1] : undefined);
  const state: PrecheckState = {
    started, ws, requester, origin, clarificationScope, stopsAll, voiceQuestions, separate, isolatedFromQuestions,
    tapOnly, typedCard, concurrent, from, install, consentTiers, passportPrivate: quick.passportPrivate,
    mine, offered, resuming, tappedMac, legacyMac, legacyRepeat, archive, approveArchive, approving,
    admittedCard, admittedAction, heldMac, admittedToken, admittedPrompt, admittedTier,
    pendingRecipient, recipient, chosenRecipient, carried: undefined,
    staleSocket, stoppedBeforeRun, confirmationChanged, waiting, macReply, liveApproval, archiveGone, otherCard, cardOnly,
  };
  if (await handlePendingAndSteering(host, args, state, owned, archiveAnswer)) return null;
  return state;
}
