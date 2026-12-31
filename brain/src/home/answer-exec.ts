import { type Agent, type AgentInputItem, Runner, system, user } from "@openai/agents";
import {
  affirmative, buildAgent, clock, type ForgetTarget, type NodeResult, REMY_MAC, screenlessNote, screenTrouble,
  steering, Turn, windowHint,
} from "../agent.ts";
import { VOICE_NOTE } from "../app-voice.ts";
import { type ActivityItem, type AppAction, appRead, type ComposioApps, ComposioError } from "../apps.ts";
import { REMY_BULK } from "../bulk.ts";
import { archiveResult, unsubscribeTargets } from "../cleanup.ts";
import { type Device, deviceNote, type Kind, named as namedDevice, namedKind, nodeRead, target } from "../devices.ts";
import * as rows from "../did.ts";
import { checkedRun, goal, MAC_UNCONFIRMED, macWriteReply, windowCheck } from "../done.ts";
import { gazeNote } from "../gaze.ts";
import { OWNER } from "../homes.ts";
import { type Budget, failedReply, keysClient, limitReply, type ModelStats, transient } from "../keys.ts";
import { RANK } from "../line.ts";
import { asksLocal, checkedPlace, locationNote, requestLocation, timeZoneOf } from "../location.ts";
import type { Memory } from "../memory.ts";
import { openItemNote } from "../open-item.ts";
import type { Plan } from "../plans.ts";
import type { CacheFamily } from "../prompt-cache.ts";
import { type RemyView, REMY_SHOW_VIEW, REMY_VIEW_FALLBACK, remyViewRequest, remyViewTitle } from "../remy-views.ts";
import { isReceiptRun } from "../request-receipts.ts";
import { errorClass, isRequestId, recording } from "../requests.ts";
import {
  isHandoff, midStep, nextSendAction, sendBody, sendMailboxes, sendRoles, stopAction, type StopAction,
  trackRecipientLookup,
} from "../runs.ts";
import { adjustsScreen, asksScreen, screensTool } from "../screens.ts";
import { simpleAnswer, simpleLane } from "../simple.ts";
import { forecastSource, sourcesOf } from "../sources.ts";
import { asksForResult, calledAs } from "../tools/calls.ts";
import { forgetIn, REMY_FORGET } from "../tools/memory.ts";
import { messagingNote } from "../tools/messages.ts";
import { markdown, spoken, unfinished, written } from "../tools/web-search.ts";
import { windowNote } from "../tools/window.ts";
import { remindTools, workTools } from "../tools/work.ts";
import { untrusted } from "../untrusted.ts";
import { type Place, WEATHER, weatherNote } from "../weather.ts";
import type { Cleanup } from "../tools/inbox.ts";
import type { AnswerArgs, AnswerHost, PrecheckState } from "./answer-precheck.ts";
import { BACKGROUND_TIER, CONFIRM_TTL_MS, PARTIAL_MS, SEND_HINTS } from "./constants.ts";
import {
  asideNote, attached, connectorTool, finishApproval, forgetTarget, retireAttempt, sameClarificationScope, sendPress,
  sendWork,
} from "./helpers.ts";
import type { ActiveNodeLink } from "./node-link.ts";
import type { Attachment, Local, PendingConfirm, Run, RunBudget, SendApproval } from "./types.ts";

export interface PreparedRun {
  tag: { label: string; slot: number };
  link: ActiveNodeLink;
  away: ActiveNodeLink[];
  run: Run;
  turn: Turn;
  said: { id: string };
  deletions: number;
  othersCount: number;
  background: boolean;
  progress: RunBudget;
  asked: AppAction | undefined;
  approval: SendApproval | undefined;
  approvalFor: string | undefined;
  approvedCleanup: AppAction | undefined;
  replay: PendingConfirm | undefined;
  changes: { app: string; text: string; activity: string }[];
  gone: ReadonlySet<string>;
  by: () => { gone: ReadonlySet<string>; turn?: string; why: string };
  getSteps: () => number;
  cardWaits: (changed: boolean) => void;
  attachment: Partial<Attachment>;
  timeZone: string;
  remoteCloud: boolean;
  view: RemyView | undefined;
  lane: ReturnType<typeof simpleLane>;
  memory: Memory;
  plan: Plan | null;
  model: ModelStats;
  getCents: () => number;
  contextReady: number;
  memoryMs: number;
  learning: boolean;
  simple: string | undefined;
  weather: Awaited<ReturnType<AnswerHost["weather"]["get"]>>["forecast"] | undefined;
  weatherZone: string;
  forecast: Promise<Awaited<ReturnType<AnswerHost["weather"]["get"]>>["forecast"]> | undefined;
  facts: string;
  messaging: string | undefined;
  hint: Promise<string> | string;
  listing: Promise<NodeResult> | undefined;
  me: Device;
  elsewhere: Device[];
  history: AgentInputItem[];
  canDispatch: (read?: boolean) => boolean;
  continuation: (action: AppAction, prompt?: string, tier?: NodeResult["consent_tier"]) => StopAction | undefined;
  clientFor: (family: CacheFamily) => ReturnType<typeof keysClient>;
  cloud: ComposioApps | undefined;
  plans: Parameters<typeof buildAgent>[7];
  cleanup: Cleanup | undefined;
  own: ReturnType<typeof workTools>;
  partial: { text: string; at: number; timer: ReturnType<typeof setTimeout> | undefined };
}

export interface ExecutionResult {
  reply: string;
  rich: { said: string; markdown: string } | undefined;
  state: "done" | "confirm" | "error";
  failure: string | undefined;
  stopped: boolean;
  unsure: boolean;
  legacyRearmed: boolean;
}

interface SlotResult {
  limit: number;
  tag: { label: string; slot: number };
  link: ActiveNodeLink;
  others: Run[];
  queued: boolean;
  approvedFor: NonNullable<AnswerHost["pendingRun"]>["asked"];
  approvedCleanup: AppAction | undefined;
  replay: PendingConfirm | undefined;
  approvedBudget: RunBudget | undefined;
  approvalFor: string | undefined;
  approval: SendApproval | undefined;
  unkeyed: boolean;
  settles: boolean;
}

async function setupAwayLinks(
  host: AnswerHost,
  args: AnswerArgs,
  pre: PrecheckState,
  tag: { label: string; slot: number },
  run: Run,
  turn: Turn,
  me: Device,
  picked: Device | undefined,
  view: unknown,
): Promise<ActiveNodeLink[]> {
  const { id } = args;
  const { ws, requester, started } = pre;
  return Promise.all((picked && !view ? [picked] : []).map(async (device) => {
    const socket = host.homeCtx.getWebSockets().find((other) => attached(other).conn === device.conn)!;
    const other = await host.link(socket, id, started, attached(socket).runs ? tag : undefined, ws);
    other.prefix = device.prefix;
    const shown = other.status;
    other.status = (now) => { run.status = now; shown(now); };
    const call = other.call;
    other.call = async (tool, callArgs) => {
      if (!(await host.admitted(requester, true))) {
        turn.abort.abort();
        return { ok: false, error: `Your ${me.label} isn't signed in to Remy any more.` };
      }
      if (!(await host.admitted(socket, true))) return { ok: false, error: `The ${device.label} isn't signed in to Remy any more.` };
      if (!run.on.has(device.conn)) {
        run.on.add(device.conn);
        const item: ActivityItem = { id: `remote:${id}`, at: Date.now(), app: "remy", text: `Remy is working on your ${device.label} from your ${me.label}.`, undoable: false, stop: id } as ActivityItem;
        for (const watcher of host.homeCtx.getWebSockets()) if (attached(watcher).kind && attached(watcher).conn !== device.conn) host.activity(watcher, item);
      }
      return call(tool, callArgs);
    };
    return other;
  }));
}

function wireRunCallbacks(
  host: AnswerHost,
  args: AnswerArgs,
  pre: PrecheckState,
  slot: SlotResult,
  turn: Turn,
  run: Run,
  messaging: string | undefined,
  by: () => { gone: ReadonlySet<string>; turn?: string; why: string },
  onStep: () => void,
): (read?: boolean) => boolean {
  const { id, apps, work, mailScope, clarification } = args;
  const { requester, tapOnly, typedCard, passportPrivate, admittedCard } = pre;
  const { approval, asked } = { approval: slot.approval, asked: slot.approvedCleanup ?? turn.pendingAction };
  turn.reaches = (action) => host.reaches(action);
  turn.acted = (action, app, result, did = crypto.randomUUID()) => host.homeCtx.waitUntil(host.didAct(did, action, app, result, by()));
  turn.stepped = (tool, stepArgs, result) => {
    if (rows.ownRow(tool)) host.did(rows.onDevice(id, tool, tool === "mail_send" ? { to: admittedCard?.display ?? admittedCard?.mailbox } : stepArgs, result, stepArgs), by());
    else if ((result.ok || result.unsure) && tool !== REMY_SHOW_VIEW && !nodeRead(tool, stepArgs)) onStep();
  };
  const spent = mailScope?.offer;
  if (spent) turn.onMailWrite = () => host.mail.wrote(spent, mailScope.kind);
  const review = asked && host.calendar.reviews.get(asked);
  const canDispatch = (read = false) => {
    if (review && !review.current()) return false;
    const may = !turn.abort.signal.aborted && !turn.uncertain && !run.checks?.size && !run.approval?.withdrawn && !run.approval?.checks.size
      && (!clarification || sameClarificationScope(clarification.scope, host.clarificationScope(requester))) && host.receiptDispatch(id);
    if (may && !read) host.openChats.changing(id);
    return may;
  };
  turn.abort.signal.addEventListener("abort", () => { if (!turn.consent && !host.openChats.changed(id)) host.openChats.end(id); }, { once: true });
  turn.canDispatch = canDispatch;
  if (work) work.close = slot.link.close;
  turn.passportPrivate = passportPrivate;
  turn.tapOnly = tapOnly;
  turn.forgetByCard = tapOnly || typedCard;
  turn.openApps = apps;
  turn.resumable = args.task === undefined;
  if (asked && !approval && !host.messageSend(asked)) run.nonSendApproval = true;
  if (slot.approvalFor) run.sendHints = [];
  else if (messaging || pre.carried?.sendHints) run.sendHints = sendRoles(run, messagingNote);
  turn.onTool = (tool, final, draftForSend, lookup) => {
    const hints = draftForSend || sendWork(tool) ? [...SEND_HINTS]
      : tool === "mail_draft" || tool === "mail_reply" || tool === "GMAIL_CREATE_EMAIL_DRAFT" ? ["message"] : undefined;
    if (hints) {
      run.interrupted = undefined;
      run.retiredSend = false;
      run.sendHints = hints;
      return {
        finished: () => {
          if (run.sendHints !== hints) return;
          run.proposed = undefined;
          if (approval?.completed) approval.preparing = undefined;
          retireAttempt(run, hints);
        },
      };
    }
    if (final || tool === "add_reminder" || tool === "add_event" || tool === "add_task" || tool === "set_timer") {
      run.interrupted = undefined;
      run.sendHints = [];
    } else if (run.interrupted && (tool === "find" || nodeRead(tool, {}) || appRead(tool))) {
      const draft = run.interrupted;
      const supporting = trackRecipientLookup(draft, tool, lookup);
      run.sendHints = supporting ? draft.hints : [];
      if (typeof supporting === "object") return { matches: supporting };
    }
  };
  return canDispatch;
}

export async function prepareRunContext(host: AnswerHost, args: AnswerArgs, pre: PrecheckState, slot: SlotResult): Promise<PreparedRun> {
  const { id, text, via, lookingAt, aside = "", devicePlace, confirmId, work, speechFinal = false, task, fresh, mailScope, desktopOpen } = args;
  const { ws, requester, started, isolatedFromQuestions, from, install, passportPrivate, mine, chosenRecipient, carried } = pre;
  const { limit, tag, link, others, queued, approvedFor, approvedCleanup, replay, approvedBudget, approvalFor, approval, unkeyed, settles } = slot;
  const deletions = host.deletions;
  const said = host.transcript.add({ who: "you", via, text: mailScope?.label ?? text });
  const question = approvedFor ?? { turn: said.id, repeats: !settles && !mailScope && !fresh && !aside && !gazeNote(text, lookingAt) && !desktopOpen?.item && task === undefined, changed: false };
  if (replay && host.pendingRun) host.openChats.end(host.pendingRun.id);
  if (install) host.openChats.put({ run: id, node: install, ...question, state: "working", at: Date.now() });
  const cardWaits = (changed: boolean) => {
    if (!install || !host.pendingRun || !host.pendingConfirm) return;
    host.pendingRun.asked = { ...question, changed };
    host.openChats.put({ run: host.pendingRun.id, node: install, ...host.pendingRun.asked, state: "card", at: host.pendingConfirm.at, card: host.pendingConfirm.id });
  };
  ws.send(JSON.stringify({ type: "turn", turn: said }));
  const changes: { app: string; text: string; activity: string }[] = [];
  const noted = (item: ActivityItem) => { changes.push({ app: item.app, text: item.text, activity: item.id }); host.undos.noted(id, item); };
  const pushed = link.activity;
  link.activity = (item) => { noted(item); pushed?.(item.undoable ? { ...item, run: id } : item); };
  const turn = new Turn(link, text, work?.abort, mailScope);
  const own = host.usesCore(ws) ? workTools(host.core(), host.remy(),
    ({ title, details, action }) => turn.ask(`${title}${details.length ? ` (${details.map(({ label, value }) => `${label}: ${value}`).join("; ")})` : ""}. Should I go ahead?`, action!, "Remy"), () => host.openChats.changing(id)) : [];
  const goalText = replay?.mac?.request ?? text;
  const quietly = () => !!mailScope || passportPrivate || turn.private || !host.transcript.get(said.id);
  const gone = host.gone();
  const by = () => ({ gone, turn: quietly() ? undefined : said.id, why: affirmative(goalText) ? rows.YES : rows.ASKED });
  let steps = 0;
  const progress: RunBudget = { handoff: isHandoff(text), steps: 0, work: crypto.randomUUID(), ...approvedBudget };
  const background = BACKGROUND_TIER.test(text);
  turn.agent = background || others.length > 0;
  for (const other of others) other.turn.agent = true;
  if (unkeyed && affirmative(text)) console.warn(JSON.stringify({ event: "yes_refused", reason: "unkeyed", kind: attached(ws).kind ?? "mac" }));
  turn.pending = mine && !unkeyed ? host.pending : undefined;
  turn.pendingToken = mine && !unkeyed ? host.pendingToken : undefined;
  turn.pendingAction = pre.approving && mine && !unkeyed ? host.pendingAction : undefined;
  const asked = approvedCleanup ?? turn.pendingAction;
  if (mine && !replay) { host.pending = host.pendingToken = undefined; host.pendingAction = undefined; host.pendingRun = undefined; }
  const messaging = link.appOnly ? "" : messagingNote(text);
  const run: Run = { id, request: text, ...tag, queued, started, turn, status: { state: "thinking" }, from, node: attached(ws).node, outlives: host.outlives(requester), on: new Set(), approvalFor, approval, sendHints: carried?.sendHints, editOf: carried?.editOf, ...(approvedCleanup ? { archive: true } : {}) };
  const canDispatch = wireRunCallbacks(host, args, pre, slot, turn, run, messaging, by, () => { steps++; });
  host.runs.set(id, run);
  if (run.outlives && !host.hasSocket(run.node)) host.countAlone(run);
  const status = link.status;
  link.status = (now) => { run.status = now; status(now); };
  if (own.length) await host.takeSeat(ws);
  if (queued) {
    await host.place(run, limit, (ahead) => link.status({ state: "queued", step: ahead ? `Waiting to start, ${ahead} ahead` : "Waiting to start" }));
    tag.slot = run.slot;
    if (!turn.abort.signal.aborted) link.status({ state: "thinking" });
  }
  const devices = host.devices();
  const sender = devices.find((device) => device.conn === from);
  const me = sender ?? { conn: from ?? "", kind: "mac" as Kind, name: "Mac", prefix: "mac", label: "Mac", remote: false };
  const elsewhere = devices.filter((device) => device !== me && device.kind !== "line");
  const picked = target(text, me, elsewhere);
  const mentioned = namedDevice(text, [me, ...elsewhere]);
  const mentionedKind = namedKind(text);
  const onCall = attached(ws).line === true;
  const remoteCloud = !onCall && (attached(ws).kind !== "mac" || (mentioned ? mentioned !== me : mentionedKind !== undefined && mentionedKind !== me.kind));
  const remyView = !link.appOnly && !onCall && !confirmId && !replay && !approvedCleanup && !chosenRecipient && !mailScope && !passportPrivate && task === undefined && fresh === undefined ? remyViewRequest(text) : undefined;
  const view = remyView && (!remoteCloud || remyView.explicitRemy) ? remyView.view : undefined;
  if (desktopOpen && !view && !remoteCloud && !picked && !replay && !approvedCleanup && !chosenRecipient && !turn.pending && !passportPrivate
    && (link.screen || link.tools.some((tool) => tool.name === "get_window_state"))) {
    turn.opening = desktopOpen.request;
    turn.openItem = desktopOpen.item ?? (turn.opening && !turn.opening.launch ? { label: turn.opening.label, appFallback: turn.opening.appFallback } : undefined);
  }
  const lane = !view && !mailScope && !approvedCleanup && !chosenRecipient && !turn.pending && !background && host.homeEnv.SIMPLE_MODEL ? simpleLane(text) : undefined;
  const memory = host.memoryFor(attached(ws).home);
  const recalled = Date.now();
  const remembers = !(view || turn.openItem?.app || mailScope || passportPrivate || approvedCleanup || replay || chosenRecipient);
  const recalling = remembers && !lane ? memory.context(text).then((facts) => ({ facts, ms: Date.now() - recalled })) : undefined;
  recalling?.catch(() => {});
  const listing = turn.openItem && !turn.openItem.app && !lane && !mailScope && link.tools.some((tool) => tool.name === "list_windows")
    ? turn.call("list_windows", {}, "Looking for the requested item") : undefined;
  listing?.catch(() => {});
  const hint = !turn.openItem && !view && !lane && !mailScope && !remoteCloud && !picked && !replay && !approvedCleanup
    && !chosenRecipient && !turn.pending && !passportPrivate && !windowNote(text) ? windowHint(turn).catch(() => "") : "";
  const away = await setupAwayLinks(host, args, pre, tag, run, turn, me, picked, view);
  if (work) work.close = () => { link.close(); for (const other of away) other.close(); };
  turn.others = away;
  if (host.screensMode() !== "off" && attached(ws).share && (asksScreen(text) || (adjustsScreen(text) && host.screenSessions.size > 0))) {
    turn.screens = screensTool(host.screenOps(ws, me, text, turn, isReceiptRun(id)));
  }
  const history = isolatedFromQuestions || view || turn.openItem?.app ? [] : await host.history();
  const attachment = (ws.deserializeAttachment() ?? {}) as Partial<Attachment>;
  if (attachment.home && isRequestId(id)) host.tell((directory) => directory.runStarted(attachment.home!, id));
  let workingIn: string | undefined;
  turn.working = (app) => {
    if (app === workingIn || !attachment.home) return;
    workingIn = app;
    host.tell((directory) => directory.runWorking(attachment.home!, id, app));
  };
  return finishRunSetup(host, args, pre, {
    tag, link, away, run, turn, said, deletions, othersCount: others.length, background, progress, asked, approval, approvalFor,
    approvedCleanup, replay, changes, gone, by, getSteps: () => steps, cardWaits, attachment, remoteCloud, view, lane, memory,
    remembers, recalling, listing, hint, me, elsewhere, history, canDispatch, noted, own, onCall, speechFinal, devicePlace, messaging,
  });
}

function wireTurnIntegrations(
  host: AnswerHost,
  args: AnswerArgs,
  pre: PrecheckState,
  ctx: {
    link: ActiveNodeLink; run: Run; turn: Turn; approval: SendApproval | undefined; attachment: Partial<Attachment>;
    cloud: ComposioApps | undefined; memory: Memory; canDispatch: (read?: boolean) => boolean;
    by: () => { gone: ReadonlySet<string>; turn?: string; why: string }; onCall: boolean; speechFinal: boolean;
  },
) {
  const { id, text, via } = args;
  const { ws, started, admittedCard } = pre;
  const { link, run, turn, approval, attachment, cloud, memory, canDispatch, by, onCall, speechFinal } = ctx;
  let createdDraft: string | undefined;
  const continuation = (action: AppAction, prompt = "", tier?: NodeResult["consent_tier"]) => {
    if (!approval) return;
    if (createdDraft && action.tool === "GMAIL_SEND_DRAFT" && action.arguments.draft_id === createdDraft && action.account?.id === approval.action.account?.id) {
      const draft = sendMailboxes(approval.action.arguments), send = sendMailboxes(action.arguments);
      const mailboxes = [...new Set([...draft, ...send])].filter((address) => address || (!draft[0] && !send[0]));
      const draftSend = stopAction({ tool: action.tool, sending: true, recipient: admittedCard?.draftRecipient, editSpan: admittedCard?.editSpan, mailbox: mailboxes.length === 1 ? mailboxes[0] : mailboxes });
      draftSend.following = approval.following;
      return draftSend;
    }
    if (!approval.sending || !host.messageSend(action, tier, prompt)) return;
    const mac = action.tool === REMY_MAC ? action.arguments as { tool: string; args: Record<string, unknown> } : undefined;
    if (mac?.tool === "messages_send" && mac.args.group === true) {
      const next = nextSendAction(approval, undefined, mac.tool, "", undefined, {}, sendBody(mac.args));
      if (next.opaqueGroup) return next;
    }
    if (mac && !sendPress(mac.tool, mac.args, tier, prompt)) return;
    return nextSendAction(approval, undefined, mac?.tool ?? connectorTool(action), action.tool === REMY_BULK ? "" : prompt,
      undefined, host.sendDestinations(action), sendBody(action.arguments));
  };
  turn.preparingConnector = (action) => {
    if (!host.messageSend(action)) return;
    if (!approval) run.proposed = action;
    else if (approval.completed) approval.preparing = continuation(action) ?? stopAction({ tool: connectorTool(action), sending: true, ...host.sendDestinations(action) });
  };
  if (approval) turn.finishApproval = (confirmed, data) => {
    if (confirmed && approval.action.tool === "GMAIL_CREATE_EMAIL_DRAFT") {
      const result = data as { id?: unknown; data?: { id?: unknown } } | undefined;
      const draft = result?.data?.id ?? result?.id;
      if (typeof draft === "string" && draft.trim()) createdDraft = draft;
    }
    if (confirmed && !approval.sending && !host.receipted(approval.action)) approval.confirmed = "Done.";
    return finishApproval(approval, turn);
  };
  const here: Local = {
    home: attachment.home, apps: cloud, signal: turn.abort.signal, canDispatch, approval,
    receipt: (item) => link.activity?.(item), did: (entry) => host.did(entry, by()), updated: (item) => host.activity(ws, item),
    status: (step) => link.status({ state: "acting", device: "cloud", step }),
  };
  const line = attachment.home === OWNER && host.mayApprove(ws) && (via === "typed" || (via === "voice" && speechFinal)) ? host.phoneLine() : undefined;
  const mayCall = async () => host.mayApprove(ws) && await host.admitted(ws, true);
  if (line) turn.calls = {
    propose: async (errand) => await mayCall() ? line.propose({ ...errand, request: id, called: calledAs([text], errand.called), began: started, wants: asksForResult(text) ? started : undefined, spoken: onCall }) : { refused: "This device may not make calls. He can ask on one that's signed in to Remy." },
    callHim: async (brief, at) => await mayCall() ? line.callHim(brief, at, id) : { refused: "This device may not make calls. He can ask on one that's signed in to Remy." },
    stop: async () => { await line.stopCalls({ request: id }); },
  };
  turn.local = (action) => action.tool === REMY_FORGET ? forgetIn(turn, memory, forgetTarget(action)).then(() => ({ ok: true, text: "Forgotten." })) : host.local(action, here);
  turn.receipted = (action) => host.receipted(action);
  turn.readMail = (raws) => host.feed.readInChat(raws.filter((raw): raw is Record<string, unknown> => Boolean(raw) && typeof raw === "object"));
  if (cloud) turn.heldReply = async (action) => {
    const held = await host.heldReply(cloud, action, turn.abort.signal);
    return held && { ...held, busy: host.waiting(ws) && host.pendingAction !== action };
  };
  return continuation;
}

async function finishRunSetup(
  host: AnswerHost,
  args: AnswerArgs,
  pre: PrecheckState,
  base: {
    tag: { label: string; slot: number }; link: ActiveNodeLink; away: ActiveNodeLink[]; run: Run; turn: Turn;
    said: { id: string }; deletions: number; othersCount: number; background: boolean; progress: RunBudget;
    asked: AppAction | undefined; approval: SendApproval | undefined; approvalFor: string | undefined;
    approvedCleanup: AppAction | undefined; replay: PendingConfirm | undefined;
    changes: { app: string; text: string; activity: string }[]; gone: ReadonlySet<string>;
    by: () => { gone: ReadonlySet<string>; turn?: string; why: string };
    getSteps: () => number; cardWaits: (changed: boolean) => void; attachment: Partial<Attachment>;
    remoteCloud: boolean; view: PreparedRun["view"]; lane: ReturnType<typeof simpleLane>; memory: Memory;
    remembers: boolean; recalling: Promise<{ facts: string; ms: number }> | undefined; messaging: string | undefined;
    listing: Promise<NodeResult> | undefined; hint: Promise<string> | string; me: Device; elsewhere: Device[];
    history: AgentInputItem[]; canDispatch: (read?: boolean) => boolean; noted: (item: ActivityItem) => void;
    own: ReturnType<typeof workTools>; onCall: boolean; speechFinal: boolean;
    devicePlace?: { place: unknown; timeZone: unknown };
  },
): Promise<PreparedRun> {
  const { id, text, via, work, mailScope } = args;
  const { ws, passportPrivate } = pre;
  const { link, run, turn, approval, attachment, remoteCloud, view, lane, memory, remembers, recalling, canDispatch, noted, own, onCall, speechFinal, devicePlace, background, progress, by } = base;
  const deviceZone = timeZoneOf(devicePlace?.timeZone) ?? attachment.locationTimeZone;
  const macPlace = devicePlace ? checkedPlace(devicePlace.place, "mac") : attachment.macPlace;
  const timeZone = deviceZone ?? attachment.ipPlace?.tz ?? "America/Los_Angeles";
  if (own.length) own.unshift(...remindTools(host.core(), host.remy(), timeZone, () => host.openChats.changing(id)));
  if (!view && (devicePlace || asksLocal(text))) {
    const pinned = macPlace || attachment.ipPlace ? undefined : await host.homeCtx.storage.get<Place>("placeSet");
    turn.location = requestLocation(macPlace, attachment.ipPlace, pinned, deviceZone);
  }
  const connected = view ? undefined : await host.apps(attachment.home, true, canDispatch, approval);
  const cloud = connected && recording(connected, (step) => { turn.steps.push(step); if (step.app) turn.working?.(step.app); });
  const continuation = wireTurnIntegrations(host, args, pre, { link, run, turn, approval, attachment, cloud, memory, canDispatch, by, onCall, speechFinal });
  const cleanup: Cleanup | undefined = cloud
    ? { scan: (progressFn, signal, scope, old) => host.readInbox(attachment.home, progressFn, signal, scope, cloud, old),
      compactConsent: remoteCloud || onCall, undo: (app) => host.undoOffer(attachment.home, app || "gmail"),
      targets: (scan) => unsubscribeTargets((tool, tArgs) => cloud.execute(tool, tArgs), scan) } : undefined;
  const model: ModelStats = { calls: 0, ms: 0, tiered: 0, usage: [] };
  const plans = {
    calendar: host.calendar, tasks: host.tasks, timeZone, cloud: async (calendar?: boolean) => {
      while (run.checks?.size || run.approval?.checks.size) await Promise.all([...(run.checks ?? []), ...(run.approval?.checks ?? [])]);
      turn.abort.signal.throwIfAborted();
      return calendar ? host.cloudReads(attachment.home, true, canDispatch, work?.abort.signal) : host.cloud(attachment.home, canDispatch, work?.abort.signal);
    },
    changed: (item: ActivityItem, what: "calendar" | "tasks", thing: rows.Planned) => {
      noted(item);
      host.did(rows.planned(what, item, host.undos.peek(item.id), thing), by());
      host.homeCtx.waitUntil(host.changed(ws, attachment.home, timeZone, item, [what]));
    },
    failed: (...failure: Parameters<typeof rows.notPlanned>) => host.did(rows.notPlanned(...failure), by()),
  };
  const plan = view ? null : await host.plan(attachment.home);
  const waited = () => !background && host.working().filter((other) => !BACKGROUND_TIER.test(other.request)).at(-1) === run;
  let cents = 0;
  const budget = host.budget(attachment.home, { waited, progress });
  const callBudget: Budget | undefined = budget && { ...budget, charge: (spent, hold, checkedAt, premium) => { cents += spent; void budget.charge(spent, hold, checkedAt, premium); } };
  const partial = { text: "", at: 0, timer: undefined as ReturnType<typeof setTimeout> | undefined };
  const shown = () => !turn.abort.signal.aborted && !turn.private && !turn.location && !turn.unverified && !turn.macProof.write && !turn.uncertain && !turn.reminderResults?.hadFailure && !turn.openItem && turn.finalText === undefined && ws.readyState < 2;
  const words = via !== "typed" || !attached(ws).partials || mailScope || passportPrivate ? undefined : (chunk: string) => {
    partial.text = unfinished(chunk);
    partial.timer ??= setTimeout(() => {
      partial.timer = undefined;
      partial.at = Date.now();
      if (partial.text && shown()) ws.send(JSON.stringify({ type: "reply.partial", id, text: partial.text }));
    }, Math.max(0, partial.at + PARTIAL_MS - Date.now()));
  };
  const tellWaiting = (on: boolean) => { if (!turn.abort.signal.aborted) link.status(on ? { state: "acting", device: "cloud", step: "Waiting for its turn" } : { state: "thinking" }); };
  const clientFor = (family: CacheFamily) => keysClient(host.homeEnv, attachment.install, model, undefined, callBudget,
    host.promptCache.for(attachment.install ? attachment.node : undefined, family), { ...host.inLine(attachment.install, background ? RANK.asked : RANK.first), waiting: tellWaiting, family, work: progress.work, ...(family === "agent" ? { words } : {}) });
  const weatherPlace = turn.location && "lat" in turn.location ? turn.location : undefined;
  const weatherZone = weatherPlace?.tz ?? timeZone;
  const forecast = weatherPlace && WEATHER.test(text) ? host.weather.get(weatherPlace, weatherZone).then(({ forecast: f }) => f) : undefined;
  let simple: string | undefined;
  if (lane === "weather") {
    const weather = await forecast;
    link.status({ state: "thinking" });
    simple = weather && await simpleAnswer(clientFor("simple"), host.homeEnv.SIMPLE_MODEL!, host.homeEnv.SIMPLE_EFFORT ?? "none", lane, weatherNote(weather, weatherZone, false), text, turn.abort.signal)
      .catch((error) => {
        if (!turn.abort.signal.aborted) console.error(JSON.stringify({ event: "simple_failed", lane, error: error instanceof Error ? error.name : "error" }));
        return undefined;
      });
  }
  const lateRecall = Date.now();
  const recall = turn.abort.signal.aborted ? undefined : recalling ? await recalling
    : remembers && !simple ? await memory.context(text).then((f) => ({ facts: f, ms: Date.now() - lateRecall })) : undefined;
  const weather = simple ? undefined : await forecast;
  const learning = (await host.homeCtx.storage.get<boolean>("learning")) !== false;
  turn.learning = learning;
  if (!turn.forgetByCard) {
    turn.forgetAllAsked = Date.now() - ((await host.homeCtx.storage.get<number>("forgetAllAskedAt")) ?? 0) <= CONFIRM_TTL_MS;
    const forgetAsked = await host.homeCtx.storage.get<ForgetTarget & { at: number }>("forgetAsked");
    if (forgetAsked && Date.now() - forgetAsked.at <= CONFIRM_TTL_MS) turn.forgetAsked = forgetAsked;
  }
  return {
    ...base, timeZone, plan, model, getCents: () => cents, contextReady: Date.now(), memoryMs: recall?.ms ?? 0,
    learning, simple, weather, weatherZone, forecast, facts: recall?.facts ?? "",
    continuation, clientFor, cloud, plans, cleanup, partial,
  };
}

async function executeReplayMac(
  host: AnswerHost,
  args: AnswerArgs,
  pre: PrecheckState,
  prep: PreparedRun,
  notes: string,
  context: AgentInputItem[],
  runAgent: (input: AgentInputItem[], request: string) => Promise<string>,
): Promise<{ reply: string; state: "done" | "error"; legacyRearmed: boolean }> {
  const { id, text, mailScope } = args;
  const { ws, legacyMac, legacyRepeat, admittedToken, liveApproval } = pre;
  const { link, run, turn, asked, approval, replay, clientFor } = prep;
  let legacyRearmed = false;
  while (replay!.send?.checks.size) await Promise.all(replay!.send.checks);
  if (!liveApproval()) {
    if (host.pendingConfirm === replay) {
      host.clearConfirm(true);
      ws.send(JSON.stringify({ type: "confirm.cleared", id: replay!.id, outcome: "expired" }));
    }
    return { state: "error", reply: "That confirmation is no longer current. Nothing was sent.", legacyRearmed };
  }
  (replay!.answers ??= new Set()).add(id);
  const nodeCall = link.call;
  const rearm = (tool: string, callArgs: Record<string, unknown>) => {
    legacyRearmed = true;
    ws.send(JSON.stringify({ type: "confirm.cleared", id: replay!.id, outcome: "expired" }));
    return nodeCall(tool, callArgs);
  };
  if (legacyMac && !legacyRepeat) link.call = async (tool, callArgs) => {
    const first = await nodeCall(tool, callArgs);
    while (replay!.send?.checks.size) await Promise.all(replay!.send.checks);
    if (!first.consent || first.consent_tier !== undefined || first.consent_token === admittedToken || !liveApproval()) return first;
    const { approved: _approved, approval: _approval, ...unapproved } = callArgs;
    return rearm(tool, unapproved);
  };
  let result: NodeResult;
  try {
    if (legacyRepeat) {
      link.call = rearm;
      const { tool, args: toolArgs, step, final } = asked!.arguments as { tool: string; args: Record<string, unknown>; step: string; final?: boolean };
      result = await turn.call(tool, toolArgs, step, link, final);
    } else {
      result = await turn.replayMac(asked!, turn.pending!, turn.pendingToken);
    }
  } finally {
    link.call = nodeCall;
  }
  if (approval) approval.completed = true;
  while (replay!.send?.checks.size) await Promise.all(replay!.send.checks);
  let reply = result.ok ? spoken(result.text ?? "Done.") : result.error ?? "That action didn't go through.";
  const state: "done" | "error" = result.ok ? "done" : "error";
  let continued = false;
  if (result.ok && !legacyRepeat && replay!.mac) {
    turn.releasedMac = { action: asked!, result };
    turn.pending = turn.pendingToken = turn.pendingAction = undefined;
    run.sendHints = [];
    if (host.pendingConfirm === replay) {
      host.clearConfirm(true);
      ws.send(JSON.stringify({ type: "confirm.cleared", id: replay!.id, outcome: "yes" }));
    }
    if (asked!.arguments.final !== true && !mailScope && !replay!.withdrawn && !approval?.withdrawn) {
      continued = true;
      const unresolved = turn.macProof.write?.outcome;
      const next = `The approved ${String(asked!.arguments.tool)} step ${unresolved ? "already ran; its outcome is unverified" : "already completed"}: ${untrusted(link.device, reply)}\nDo not repeat that step or ask for this approval again. Continue only other unfinished steps from the original request; if none remain, report the result.`;
      reply = await runAgent([...context, system(notes), user(replay!.mac.request), user(text), system(next)], replay!.mac.request);
    }
  }
  if (!continued && result.ok && turn.macProof.write?.outcome && !turn.uncertain) {
    reply = await macWriteReply(turn, reply, windowCheck(clientFor("judge"), host.homeEnv.MODEL, turn, goal(context, replay!.mac?.request ?? text)));
  }
  return { reply, state, legacyRearmed };
}

function createAgentRunner(
  host: AnswerHost,
  prep: PreparedRun,
  runner: Runner,
  context: AgentInputItem[],
  fitted: (answer: string) => string,
) {
  const { turn, timeZone, memory, clientFor, cloud, plans, cleanup, own } = prep;
  return async (input: AgentInputItem[], request: string) => {
    const client = clientFor("agent");
    const agent = buildAgent(client, host.homeEnv.MODEL, turn, host.homeEnv, timeZone, memory, cloud, plans, cleanup, own);
    turn.abort.signal.throwIfAborted();
    const check = windowCheck(clientFor("judge"), host.homeEnv.MODEL, turn, goal(context, request));
    const attempt = (a: Agent, askedItems: AgentInputItem[]) => checkedRun(turn, async (inp) => {
      const result = await runner.run(a, inp, { signal: turn.abort.signal, maxTurns: 40 });
      const history = result.history.slice(askedItems.length);
      turn.sources = sourcesOf(history, Date.now());
      const lastTool = history.filter((item) => item.type === "function_call").at(-1);
      if (turn.reminderResults && lastTool?.type === "function_call" && turn.finalText === undefined) {
        turn.reminderResults.replyOwner = lastTool.name === "reminders" ? undefined : "followup";
      }
      return result;
    }, askedItems, check);
    let answer: string | undefined;
    for (let retried = false; answer === undefined && !turn.screenFailed; retried = true) {
      try { answer = await attempt(agent, input); }
      catch (error) {
        if (turn.macProof.write && !turn.consent && !turn.abort.signal.aborted && !turn.uncertain) return MAC_UNCONFIRMED;
        if (turn.consent || turn.abort.signal.aborted || (!turn.screenFailed && (retried || turn.actions.length || !transient(error)))) throw error;
      }
    }
    if (turn.screenFailed && turn.finalText === undefined && !turn.uncertain && !turn.macProof.write) {
      turn.screenless = true;
      answer = await attempt(buildAgent(client, host.homeEnv.MODEL, turn, host.homeEnv, timeZone, memory, cloud, plans, cleanup, own),
        [...input, system(screenlessNote(turn, turn.screenFailed))]);
    }
    if (answer === undefined && turn.macProof.write && !turn.uncertain) return MAC_UNCONFIRMED;
    return fitted(answer ?? "") || "Done.";
  };
}

export async function executeAgentTurn(host: AnswerHost, args: AnswerArgs, pre: PrecheckState, prep: PreparedRun): Promise<ExecutionResult> {
  const { id, text, apps, via, lookingAt, aside = "", task, mailScope, desktopOpen } = args;
  const { ws, tapOnly, recipient, chosenRecipient } = pre;
  const { link, away, run, turn, asked, approvedCleanup, replay, attachment, timeZone, remoteCloud, view,
    simple, weather, weatherZone, forecast, facts, messaging, hint, listing, me, elsewhere, history, canDispatch, partial } = prep;
  const runner = new Runner({ tracingDisabled: true, callModelInputFilter: steering(() => link.stuck?.()) });
  link.status({ state: "thinking" });
  let reply: string;
  let rich: { said: string; markdown: string } | undefined;
  const fitted = (answer: string) => { const said = (via === "typed" ? written : spoken)(answer); rich = { said, markdown: markdown(answer) }; return said; };
  let state: "done" | "confirm" | "error" = "done";
  let failure: string | undefined;
  let stopped = false;
  let unsure = false;
  let legacyRearmed = false;
  const context = mailScope ? [] : history;
  const runAgent = createAgentRunner(host, prep, runner, context, fitted);
  try {
    if (mailScope?.app === "outlook") turn.outlookSource = await host.outlookMessageFor(attachment.home, mailScope, turn.abort.signal, canDispatch);
    const notes = [
      facts ? untrusted("memory", facts) : "", turn.location ? locationNote(turn.location) : "", weather ? weatherNote(weather, weatherZone) : "",
      ...(link.appOnly ? [] : [apps.length ? `Open apps on the Mac: ${apps.join(", ")}.` : "", messaging, windowNote(text), await hint, gazeNote(text, lookingAt), deviceNote(text, me, elsewhere, away.some((node) => node.remoteYes === true)), aside ? asideNote(aside) : ""]),
      tapOnly ? VOICE_NOTE : "", task ?? "",
      prep.learning ? "" : "The person turned memory learning off: call remember only when they ask you to remember something.",
      clock(new Date(), timeZone),
    ].filter(Boolean).join("\n\n");
    if (mailScope?.app === "outlook" && (!turn.outlookSource?.stillLinked() || (replay && replay.mac?.outlookSource !== turn.outlookSource.fingerprint))) {
      if (replay && host.pendingConfirm === replay) { host.clearConfirm(true); ws.send(JSON.stringify({ type: "confirm.cleared", id: replay.id, outcome: "refused" })); }
      state = "error";
      failure = "outlook_source_unavailable";
      reply = "That Outlook connection or message changed. Nothing was changed. Refresh Home and open the offer again.";
    } else if (chosenRecipient && recipient) {
      const result = await turn.call("messages_send", { ...recipient.args, chat: chosenRecipient }, `Messaging ${chosenRecipient}`, link, recipient.final);
      reply = result.ok ? result.text ?? "Sent." : result.error ?? "Messages didn't send it.";
      if (!result.ok && !turn.recipient) state = "error";
    } else if (replay && asked?.tool === REMY_MAC && turn.pending) {
      ({ reply, state, legacyRearmed } = await executeReplayMac(host, args, pre, prep, notes, context, runAgent));
    } else if (approvedCleanup) {
      const result = await archiveResult(turn.local!(approvedCleanup));
      reply = result.text;
      unsure = result.unsure === true;
      turn.actions.push(`${approvedCleanup.tool}: ${result.unsure ? "unconfirmed" : result.ok ? "done" : "failed"}`);
      stopped = turn.abort.signal.aborted;
      if (!result.ok && !stopped) { state = "error"; failure = "app_error"; }
    } else if (view) {
      const title = `Remy ${remyViewTitle(view)}`;
      if (remoteCloud || !link.remyViews) {
        reply = `${remoteCloud ? "I can only open Remy views from the Mac you're using." : "This version of Remy can't open its own views by request."} ${REMY_VIEW_FALLBACK}`;
        state = "error";
        failure = "remy_views_unavailable";
      } else {
        const result = await turn.call(REMY_SHOW_VIEW, { view }, `Opening ${title}`);
        unsure = result.unsure === true;
        if (result.ok === true && !unsure) reply = `Opened ${title}.`;
        else {
          state = "error"; failure = unsure ? "unconfirmed" : "tool_failed";
          reply = `I couldn't confirm ${title} opened. ${REMY_VIEW_FALLBACK}`;
          if (turn.uncertain) turn.unconfirmed = reply;
        }
      }
    } else if (simple) {
      reply = fitted(simple);
      turn.sources = [forecastSource((await forecast)!)];
    } else {
      const input = [...context, system(notes)];
      if (turn.openItem) {
        input.push(system(openItemNote(turn.openItem)));
        if (!turn.openItem.app) {
          if (listing) await listing;
          else if (link.tools.some((tool) => tool.name === "list_windows")) await turn.call("list_windows", {}, "Looking for the requested item");
          if (turn.openItem.windows) input.push(system(untrusted(link.device, turn.openItem.windows)));
          else if (link.screen) {
            const looked = await turn.call("computer", { action: { type: "screenshot" } }, "Looking for the requested item");
            if (looked.ok && looked.image) input.push(user([{ type: "input_image", image: "data:image/png;base64," + looked.image }]));
          }
        }
      } else if (desktopOpen?.appOnly) {
        input.push(system("Don't resume any earlier task to open an on-screen item unless given as the outstanding goal. For other requests, use the conversation as usual."));
      }
      reply = await runAgent([...input, user(text)], text);
      if (turn.openItem && !turn.openItem.verified && !reply.endsWith("?")) { state = "error"; failure = "open_item_unconfirmed"; }
      if (!turn.sources.length && weather && /MET Norway/.test(reply)) turn.sources = [forecastSource(weather)];
    }
  } catch (error) {
    if (turn.consent) { reply = turn.consent; state = "confirm"; }
    else if (turn.abort.signal.aborted) { stopped = true; reply = `Okay, I stopped.${turn.midStep ? ` ${midStep([{ name: "", place: turn.midStep }], true)}` : ""}`; }
    else {
      const status = (error as { status?: unknown } | null | undefined)?.status;
      console.error(JSON.stringify({
        event: "run_failed", request: id,
        error: error instanceof ComposioError ? error.logged : error instanceof Error ? error.name : "error",
        ...(typeof status === "number" ? { status } : {}),
      }));
      const code = (error as { code?: unknown } | null | undefined)?.code;
      failure = typeof code === "string" && limitReply(error) ? code : error instanceof ComposioError ? "app_error" : errorClass(error, "run_failed");
      reply = limitReply(error) ?? (turn.screenless && turn.screenFailed ? screenTrouble(turn.screenFailed) : failedReply(error, turn.actions.length > 0));
      state = "error";
    }
  } finally {
    clearTimeout(partial.timer);
    link.close();
    for (const other of away) other.close();
    if (!run.replaced) for (const other of host.homeCtx.getWebSockets()) if (run.on.has(attached(other).conn ?? "")) other.send(JSON.stringify({ type: "ended", id }));
  }
  return { reply, rich, state, failure, stopped, unsure, legacyRearmed };
}
