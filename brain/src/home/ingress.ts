import { REMY_MAC } from "../agent.ts";
import { APP_TOOLS_CAPABILITY, appTools } from "../app-tools.ts";
import { APP_VOICE_CAPABILITY, type SpokenLine, spokenLines } from "../app-voice.ts";
import { type AppAction, ComposioError, unknownOutcome } from "../apps.ts";
import { billingAccounts, billingSite } from "../billing.ts";
import type { Bots } from "../bots.ts";
import { type Calendar, Refusal } from "../calendar.ts";
import { CalendarReadFailure } from "../calendar-behind.ts";
import type { CoreInbound } from "../core-contract.ts";
import { type Core, CORE, CORE_ALERTS, CORE_CONTACTS, CORE_DELETE, CORE_REMINDERS } from "../core/core.ts";
import { CORE_FILES } from "../core/files.ts";
import { RUNNER } from "../core/runners.ts";
import { deviceOf, KIND } from "../devices.ts";
import * as rows from "../did.ts";
import type { ErrandLookup } from "../errand.ts";
import { eventWrite } from "../event-edit.ts";
import { failureCode, windowFailure } from "../failure.ts";
import { ReadFailure } from "../feed.ts";
import { gazeFeatures } from "../gaze.ts";
import type { GitHubApp } from "../github.ts";
import { LOCAL_ITEM_SPEECH_CAPABILITY, LOCAL_SPEECH_CAPABILITY } from "../home-briefing.ts";
import { OWNER } from "../homes.ts";
import { checkedPlace, timeZoneOf } from "../location.ts";
import type { MailScope } from "../mail-actions.ts";
import { MAIL_CAPABILITY, type MailRequest, ONE_DRAFT } from "../mail-contract.ts";
import type { MailDesk } from "../mail-desk.ts";
import { OUTLOOK_MAIL_CAPABILITY } from "../mail-source.ts";
import { OFFER_ALERTS_CAPABILITY } from "../offer-alerts.ts";
import type { OpenExchanges, OpenRequest } from "../open-item.ts";
import { type Registration, registration, sealKey } from "../push.ts";
import type { Quick } from "../quick.ts";
import { REMY_VIEWS_CAPABILITY } from "../remy-views.ts";
import {
  isReceiptRun, REQUEST_RECEIPTS_CAPABILITY, REQUEST_RECEIPTS_PIPELINE_CAPABILITY,
  REQUEST_RECEIPTS_REQUIRED_CAPABILITY, type RequestReceipts, type ReceiptView, validReceiptID,
} from "../request-receipts.ts";
import { isRequestId } from "../requests.ts";
import { control } from "../runs.ts";
import { tvAllowed } from "../tools/tv.ts";
import type { Place } from "../weather.ts";
import type { Whoop } from "../whoop.ts";
import {
  APP_ONLY, CLARIFICATION_CAPABILITY, CONFIRM_TTL_MS, CONNECT_SCAN_FEATURE, CONSENT_TIERS_CAPABILITY, FEATURES,
  MAIL_ACTIONS_CAPABILITY, PARTIALS, RATES, RECEIPTS_REQUIRED_REFUSAL, SCAN_PROGRESS_CAPABILITY, TOO_FAST,
  TYPING_VERIFY_CAPABILITY, VOICE_CONFIRMATION_CAPABILITY, WINDOW_LAYOUT_CAPABILITY,
} from "./constants.ts";
import { answerWrite, attached, pushKey, runnerOf, sameClarificationScope, selectsClarification, toolsKey, trustedSpeech } from "./helpers.ts";
import type { Env } from "./env.ts";
import type {
  Attachment, CallEntry, ClarificationPrompt, ClarificationScope, CloudHold, Hearing, Inbound, WindowMessage,
  PendingConfirm, PhoneMessage, ReceiptMessage, ReceiptWork, RecipientQuestion, RequestContext, Run, SavedCleanup,
  ScreenMessage,
} from "./types.ts";

interface IngressHost {
  readonly calendar: Calendar;
  readonly errandsLooking: Map<string, ErrandLookup>;
  readonly homeCtx: DurableObjectState;
  readonly homeEnv: Env;
  calls: Map<string, CallEntry>;
  remoteWrites: Map<CloudHold, AbortController>;
  readonly localWork: Set<{ node: string; run?: string; conn?: string; left?: true }>;
  runs: Map<string, Run>;
  pending?: string;
  pendingNode?: string;
  pendingRun?: SavedCleanup["run"];
  pendingAction?: AppAction;
  pendingConfirm?: PendingConfirm;
  pendingRecipient?: RecipientQuestion;
  readonly clarifications: WeakMap<WebSocket, ClarificationPrompt>;
  readonly openExchanges: OpenExchanges;
  readonly requestReceipts: RequestReceipts;
  readonly receiptWork: Map<string, ReceiptWork>;
  updateGeneration: number;
  updateRequestOrder: number;
  readonly botSessions: WeakMap<WebSocket, object>;
  readonly hearing: Map<string, Hearing>;
  readonly pressed: WeakMap<object, { gone: ReadonlySet<string>; ended?: true }>;
  readonly bots: Bots;
  readonly quick: Quick;
  screenQueue: Promise<void>;
  wiped: boolean;
  readonly newest: Map<string, string>;
  readonly coreOn: boolean;
  readonly runnerGate: ReturnType<NonNullable<Env["RUNNER_GATE"]>["get"]> | undefined;
  placeForWindow(ws?: WebSocket): Promise<Place | undefined>;
  forecast(ws: WebSocket, always: boolean): Promise<unknown>;
  gitHub(home: string | undefined): GitHubApp | undefined;
  hostedMac(ws: WebSocket): boolean;
  gitHubMac(ws: WebSocket): boolean;
  whoop(home: string | undefined): Whoop | undefined;
  whoopMac(ws: WebSocket): boolean;
  connectScanCapable(node: Partial<Attachment>): boolean;
  mailDeskFor(home: string | undefined): MailDesk | undefined;
  mailRequest(ws: WebSocket, message: MailRequest): Promise<void>;
  outlookMailEnabled(): boolean;
  finishResume(ws: WebSocket, id: string, offer: string, source: unknown): Promise<void>;
  phoneLine(): ReturnType<NonNullable<Env["PHONE_LINE"]>["get"]> | undefined;
  dropCalls(run?: string): void;
  phoneMessage(ws: WebSocket, message: PhoneMessage): Promise<void>;
  tell(call: (directory: ReturnType<Env["DIRECTORY"]["get"]>) => Promise<unknown>): void;
  allow(kind: keyof typeof RATES): Promise<boolean>;
  stops(text: unknown): boolean;
  did(entry: rows.Entry | undefined): void;
  did(entry: rows.Row | undefined, by: rows.By): void;
  gone(): ReadonlySet<string>;
  admitted(ws: WebSocket, fresh?: boolean): Promise<boolean>;
  releaseBots(): void;
  botsChanged(home: string, revision: number, asked?: WebSocket): void;
  schedule(): Promise<void>;
  localPair(ws: WebSocket): boolean;
  receiptSocket(ws: WebSocket, attachment?: Partial<Attachment>): { install: string; generation: number } | null;
  clarificationScope(ws: WebSocket): ClarificationScope | null;
  retireClarification(ws: WebSocket, prompt: ClarificationPrompt): void;
  receiptLive(run: string): boolean;
  receiptAdmission(ws: WebSocket, attachment?: Partial<Attachment>): Promise<{ install: string; generation: number } | null>;
  receiptOpen(run: string): boolean;
  finishReceiptWork(run: string, work: ReceiptWork): void;
  cancelReceipt(run: string): void;
  missed(ws: WebSocket, node: string, id: string): string[] | undefined;
  stopSaid(ws: WebSocket, node: string, request: string): void;
  saidReply(ws: WebSocket, node: string, request: string, id: string): Promise<string[] | undefined>;
  retell(ws: WebSocket, install: string, request: string, view: ReceiptView): Promise<boolean>;
  receiptMessage(ws: WebSocket, message: ReceiptMessage): Promise<void>;
  receiptsHandled(conn: string): Promise<void>;
  core(): Core;
  unhear(heard: Hearing): void;
  hears(ws: WebSocket, id: string, text: string, hearing: Hearing, start: Promise<unknown>, live: () => boolean): Promise<void>;
  speaks(ws: WebSocket): boolean;
  tellWaiting(to?: WebSocket): void;
  coreMessage(ws: WebSocket, message: CoreInbound): Promise<void>;
  window(
    ws: WebSocket,
    message: WindowMessage,
    context?: Pick<RequestContext, "withdrawal" | "admission" | "botLive">,
    inventoryRequest?: { order: number; generation: number },
  ): Promise<void>;
  pcJoinKey(ws: WebSocket): string | undefined;
  online(ws: WebSocket, node: string): Promise<void>;
  clearConfirm(continueReceipt?: boolean): void;
  loneQuestion(node: string | undefined): string | null;
  screensMode(): string;
  screen(ws: WebSocket, message: ScreenMessage): Promise<void>;
  screenStop(ws: WebSocket, message: ScreenMessage & { type: "screen.stop" }): void;
  shut(ws: WebSocket, code: number, reason: string): void;
  appTools(connection: Partial<Attachment>): string[];
  outlives(ws: WebSocket): boolean;
  mayApprove(ws: WebSocket): boolean;
  joined(ws: WebSocket, node: string, info: NonNullable<ReturnType<typeof deviceOf>>): Promise<void>;
  cancelCloudConfirm(outcome?: "no" | "expired"): void;
  say(ws: WebSocket, id: string, text: string, via: "voice" | "typed" | undefined, reply: string, modelHistory?: boolean, quiet?: boolean, local?: Record<string, unknown>): Promise<void>;
  keepSpoken(ws: WebSocket, lines: SpokenLine[]): Promise<void>;
  runStopped(run: string): void;
  steeringRuns(): Run[];
  admitOpen(install: string, id: string, text: string, apps: string[]): { request?: OpenRequest; appOnly?: boolean; item?: { label: string; app: string }; keep?: (turn: string) => void } | undefined;
  answer(
    ws: WebSocket,
    id: string,
    text: string,
    apps: string[],
    via?: "voice" | "typed",
    lookingAt?: unknown,
    aside?: string,
    speechTrusted?: boolean,
    devicePlace?: { place: unknown; timeZone: unknown },
    confirmId?: string,
    work?: ReceiptWork,
    speechFinal?: boolean,
    task?: string,
    fresh?: { turn: string; until: number },
    mailScope?: MailScope,
    desktopOpen?: { request?: OpenRequest; appOnly?: boolean; item?: { label: string; app: string }; keep?: (turn: string) => void },
    ingress?: RequestContext,
    clarification?: ClarificationPrompt,
  ): Promise<{ state: "done" | "confirm" | "error"; deleted: boolean } | undefined>;
}

type HelloMessage = Extract<Inbound, { type: "hello" }>;
type StopMessage = Extract<Inbound, { type: "stop" }>;
type RequestMessage = Extract<Inbound, { type: "request" }>;

function buildFeatureList(home: IngressHost, ws: WebSocket, device: NonNullable<ReturnType<typeof deviceOf>>, before: Partial<Attachment>): string[] {
  const env = home.homeEnv;
  const current = attached(ws);
  const owner = current.home === OWNER;
  const billing = env.KEYS_ADMIN && device.kind === "mac" && current.keyed && billingAccounts(env).includes(before.home ?? "");
  const appOnly = current.appOnly;
  const controls = appOnly
    ? ["app-only.v1", ...(current.appVoice ? [APP_VOICE_CAPABILITY] : []), ...(home.appTools(current).length ? [APP_TOOLS_CAPABILITY] : [])]
    : gazeFeatures(owner, env.GAZE);
  if (tvAllowed(owner, env.TV)) controls.push(appOnly ? "devices.pair" : "tv");
  if (current.github && home.gitHubMac(ws)) controls.push("github.app");
  if (home.whoopMac(ws)) controls.push("whoop");
  return [
    ...FEATURES,
    ...(current.bots ? ["bots.v1", ...(home.bots.billing ? ["bots.device-only"] : []), ...(env.BOT_SCHEDULES === "on" ? ["bots.schedule"] : [])] : []),
    ...(home.outlives(ws) ? ["request.resume.v1"] : []),
    ...(current.core ? [CORE, CORE_CONTACTS, CORE_DELETE, CORE_FILES, "issue.comment.update", "run.tell", "run.stop.picked", "plan.start", "plan.manual", "calendar.find", CORE_REMINDERS, "event.answer", "event.edit"] : []),
    ...(current.coreAlerts ? [CORE_ALERTS] : []),
    ...(current.runner ? [RUNNER] : []),
    ...(owner && home.phoneLine() ? ["phone.v1"] : []),
    ...(home.connectScanCapable(current) ? [CONNECT_SCAN_FEATURE] : []),
    ...(home.outlookMailEnabled() ? [OUTLOOK_MAIL_CAPABILITY] : []),
    ...(home.mailDeskFor(current.home) ? [MAIL_CAPABILITY, ONE_DRAFT] : []),
    ...(env.WEB_SEARCH_SOURCES === "on" ? ["task.errand", "task.errand.cancel"] : []),
    ...(home.receiptSocket(ws) ? [REQUEST_RECEIPTS_CAPABILITY, ...(current.receiptsRequired ? [REQUEST_RECEIPTS_REQUIRED_CAPABILITY] : []), ...(current.receiptsPipeline ? [REQUEST_RECEIPTS_PIPELINE_CAPABILITY] : [])] : []),
    ...(home.clarificationScope(ws) ? [CLARIFICATION_CAPABILITY] : []),
    ...(current.voiceConfirmations ? [VOICE_CONFIRMATION_CAPABILITY] : []),
    ...(home.pcJoinKey(ws) ? ["devices.pc_sign_in"] : []),
    ...(current.core && current.keyed ? ["device.nickname"] : []),
    ...(current.keyed ? [...(env.BRAIN_URL ? ["devices.link"] : []), ...(home.runnerGate ? ["runners"] : [])] : []),
    ...controls,
    ...(env.ACCOUNT_SIGN_OUT === "on" ? ["account.sign_out"] : []),
    ...(home.hostedMac(ws) ? ["hosted.settings"] : []),
    ...(billing ? ["billing.test", ...(billingSite(env) ? ["billing.site"] : [])] : []),
  ];
}

async function handleHello(home: IngressHost, ws: WebSocket, message: HelloMessage): Promise<void> {
  const env = home.homeEnv;
  const ctx = home.homeCtx;
  const device = deviceOf(message.device);
  if (!device) {
    ws.send(JSON.stringify({ type: "error", error: "unknown_device" }));
    ws.close(4400, "unknown device kind");
    return;
  }
  const before = attached(ws);
  if (before.install && before.node) {
    const node = before.node;
    const registered = await env.DIRECTORY.get(env.DIRECTORY.idFromName("directory")).kindOf(node, device.kind, device.name).catch(() => undefined);
    if (registered !== device.kind) {
      console.warn(JSON.stringify({ event: "wrong_device", install: node.slice(0, 12), said: device.kind, registered: registered ?? null }));
      ws.send(JSON.stringify({ type: "error", error: "wrong_device" }));
      ws.close(4400, "not the device this install was registered as");
      return;
    }
  }
  const locationTimeZone = timeZoneOf(message.time_zone);
  const timeZone = message.time_zone ?? "America/Los_Angeles";
  const capabilities = Array.isArray(message.capabilities) ? message.capabilities : [];
  const pair = home.localPair(ws);
  const receipts = env.REQUEST_RECEIPTS === "on" && before.keyed === true && Boolean(before.registeredKey)
    && before.receiptGeneration !== undefined && capabilities.includes(REQUEST_RECEIPTS_CAPABILITY);
  await ctx.storage.put(toolsKey(before.node), attached(ws).appOnly ? [] : message.tools ?? []);
  ws.serializeAttachment({
    ...before,
    device: KIND[device.kind].prefix, kind: device.kind, registered: before.install && before.node ? device.kind : undefined, name: device.name, cancels: typeof message.device === "object" && message.device !== null,
    remote: (message.device as { remote?: unknown } | null | undefined)?.remote === true,
    remoteRequester: message.remote_requester === true,
    pcJoinIssuer: message.pc_join_issuer === true,
    requestReceipts: attached(ws).requestReceipts === true || (!pair && receipts),
    receiptsRequired: before.receiptsRequired === true || capabilities.includes(REQUEST_RECEIPTS_REQUIRED_CAPABILITY),
    receiptsPipeline: capabilities.includes(REQUEST_RECEIPTS_PIPELINE_CAPABILITY),
    clarificationReplies: device.kind === "mac" && capabilities.includes(CLARIFICATION_CAPABILITY),
    voiceConfirmations: device.kind === "mac" && capabilities.includes(VOICE_CONFIRMATION_CAPABILITY),
    windowLayout: device.kind === "mac" && capabilities.includes(WINDOW_LAYOUT_CAPABILITY),
    remyViews: device.kind === "mac" && capabilities.includes(REMY_VIEWS_CAPABILITY),
    bots: device.kind === "mac" && capabilities.includes("bots.v1"),
    partials: capabilities.includes(PARTIALS),
    core: home.coreOn && Boolean(before.home && before.node) && capabilities.includes(CORE),
    coreAlerts: home.coreOn && Boolean(before.home && before.node) && capabilities.includes(CORE) && capabilities.includes(CORE_ALERTS),
    coreReminders: capabilities.includes(CORE_REMINDERS),
    runner: home.coreOn && before.home && before.node && (device.kind === "mac" || device.kind === "windows") && capabilities.includes(RUNNER) ? runnerOf(before.node) : undefined,
    github: device.kind === "mac" && capabilities.includes("github.v1"),
    mailActions: device.kind === "mac" && capabilities.includes(MAIL_ACTIONS_CAPABILITY),
    scanProgress: device.kind === "mac" && capabilities.includes(SCAN_PROGRESS_CAPABILITY),
    localSpeech: device.kind === "mac" && capabilities.includes(LOCAL_SPEECH_CAPABILITY),
    itemSpeech: device.kind === "mac" && capabilities.includes(LOCAL_SPEECH_CAPABILITY) && capabilities.includes(LOCAL_ITEM_SPEECH_CAPABILITY),
    offerAlerts: device.kind === "mac" && capabilities.includes(OFFER_ALERTS_CAPABILITY),
    consentTiers: device.kind === "mac" && (before.consentTiers === true || capabilities.includes(CONSENT_TIERS_CAPABILITY)),
    typingVerify: device.kind === "mac" && capabilities.includes(TYPING_VERIFY_CAPABILITY),
    timeZone, ...(locationTimeZone ? { locationTimeZone } : {}),
    screen: message.screen !== false, runs: message.runs === true, phone: message.phone === true, tv: message.tv === true, tvPaired: typeof message.tv_paired === "boolean" ? message.tv_paired : undefined,
    ...(typeof message.screens === "object" && message.screens !== null
      ? { share: { send: (message.screens as { send?: unknown }).send === true, view: (message.screens as { view?: unknown }).view === true } } : {}),
    ...(attached(ws).appOnly ? { ...APP_ONLY, appVoice: device.kind === "mac" && env.APP_VOICE !== "off" && capabilities.includes(APP_VOICE_CAPABILITY) } : {}),
    appTools: undefined,
  } satisfies Attachment);
  if (before.node) {
    await home.joined(ws, before.node, device);
    ctx.waitUntil(home.online(ws, before.node));
  }
  await ctx.storage.put({ timeZone, seenAt: Date.now() });
  await home.schedule();
  const homeName = (ws.deserializeAttachment() as Attachment).home;
  if (homeName) {
    home.tell((directory) => directory.milestone(homeName, "installed"));
    if (message.onboarded === true) home.tell((directory) => directory.milestone(homeName, "onboarded"));
  }
  if (pair) {
    const offered = attached(ws).requestReceipts === true || (receipts && capabilities.includes(REQUEST_RECEIPTS_REQUIRED_CAPABILITY));
    if (!offered || !(await home.receiptAdmission(ws, { ...attached(ws), requestReceipts: true }))) {
      home.shut(ws, 4401, "receipt admission refused");
      return;
    }
    ws.serializeAttachment({ ...attached(ws), requestReceipts: true });
  }
  ws.send(JSON.stringify({ type: "ready", reads_unsure: true }));
  if (attached(ws).appOnly && env.APP_TOOLS !== "off" && device.kind === "mac" && capabilities.includes(APP_TOOLS_CAPABILITY)) {
    ws.serializeAttachment({ ...attached(ws), appTools: appTools(message.tools) });
  }
  ws.send(JSON.stringify({ type: "features", types: buildFeatureList(home, ws, device, before) }));
  home.tellWaiting(ws);
  const place = await home.placeForWindow(ws);
  if (place) ws.send(JSON.stringify({ type: "place", ...place }));
  ws.send(JSON.stringify({ type: "quick", items: home.quick.items() }));
  if (attached(ws).appOnly && before.node) {
    if (home.pendingNode === before.node && home.pendingAction?.tool === REMY_MAC
        && !home.appTools(attached(ws)).includes(String(home.pendingAction.arguments?.tool))) home.clearConfirm();
    if (home.pendingRecipient?.node === before.node) home.pendingRecipient = undefined;
  }
  const waiting = home.pendingConfirm;
  if (waiting?.sent && (!home.pendingRun || !isReceiptRun(home.pendingRun.id) || (home.receiptSocket(ws) && home.receiptOpen(home.pendingRun.id))) && (!waiting.cloud || waiting.cloud.requester === ws) && before.node && home.pendingNode === before.node && Date.now() - waiting.at <= CONFIRM_TTL_MS) {
    const review = home.pendingAction && home.calendar.reviews.get(home.pendingAction);
    if (review && !review.current()) home.clearConfirm();
    else ws.send(JSON.stringify(waiting.sent));
  }
  if (place) ctx.waitUntil(home.forecast(ws, true));
}

async function handleStop(home: IngressHost, ws: WebSocket, message: StopMessage): Promise<void> {
  const ctx = home.homeCtx;
  const prompt = home.clarifications.get(ws);
  // The call a request placed goes on after its answer, so this doesn't look for a run.
  if (attached(ws).home === OWNER && !attached(ws).line && (message.run === undefined || typeof message.run === "string")) home.dropCalls(message.run);
  if (prompt && home.clarificationScope(ws) && (message.run === undefined || prompt.run === message.run)) home.retireClarification(ws, prompt);
  if (typeof message.run === "string" && isReceiptRun(message.run)) {
    if (attached(ws).home && await home.admitted(ws, true) && ws.readyState < 2 && ctx.getWebSockets().includes(ws)) home.cancelReceipt(message.run);
    return;
  }
  const { conn, node, receiptGeneration } = attached(ws);
  if (message.run === undefined && (receiptGeneration !== undefined || home.homeEnv.REQUEST_RECEIPTS === "on")
      && (home.wiped || ws.readyState >= 2 || !ctx.getWebSockets().includes(ws)
        || (receiptGeneration !== undefined && (!node || !home.requestReceipts.current(node, receiptGeneration))))) return;
  if (node && !home.wiped) home.openExchanges.stop(node, message.run);
  const current = node && !home.wiped && !(ws.readyState >= 2) && ctx.getWebSockets().includes(ws);
  /** Late from a connection a newer one replaced, Stop reaches only what that connection asked for. */
  const installWide = node !== undefined && (current || (home.newest.get(node) ?? conn) === conn);
  const pending = home.pendingConfirm;
  const cloud = pending?.cloud;
  if (cloud && (message.run === cloud.run || (message.run === undefined && cloud.requester === ws))) home.cancelCloudConfirm();
  if (message.run === undefined) {
    for (const [run, work] of home.receiptWork) {
      if (work.conn === conn || (installWide && work.node === node)) home.cancelReceipt(run);
    }
    if (pending && home.pendingNode === node && home.pendingRun) home.cancelReceipt(home.pendingRun.id);
  }
  const stops = (owner: string | undefined, run?: string) => node === owner && (message.run === undefined || message.run === run);
  for (const work of home.localWork) if ((installWide || (conn !== undefined && work.conn === conn)) && stops(work.node, work.run)) home.localWork.delete(work);
  if (current) {
    if (message.run === undefined) {
      home.botSessions.delete(ws);
      const { revision } = home.bots.snapshot();
      home.releaseBots();
      home.bots.stopNode(node, conn, true);
      const stopped = home.bots.snapshot().revision;
      const { home: homeName } = attached(ws);
      if (homeName && stopped !== revision) {
        home.botsChanged(homeName, stopped);
        ctx.waitUntil(home.schedule());
      }
    }
    if (pending && home.pendingConfirm === pending && !cloud && (!home.pendingRun || !isReceiptRun(home.pendingRun.id)) && stops(home.pendingNode, home.pendingRun?.id)) {
      home.clearConfirm();
      ws.send(JSON.stringify({ type: "confirm.cleared", id: pending.id, outcome: "no" }));
    }
  }
  for (const [write, stop] of home.remoteWrites) {
    if (message.run === write.run || (message.run === undefined && write.requester === ws)) stop.abort();
  }
  const run = typeof message.run === "string" ? home.runs.get(message.run)
    ?? (current ? [...home.runs.values()].find((going) => going.node === node && going.approvalFor === message.run) : undefined) : undefined;
  for (const heard of home.hearing.values()) {
    if ((message.run === undefined || message.run === heard.run || (typeof message.run === "string" && message.run.toLowerCase() === heard.said)) && (heard.conn === conn || (installWide && heard.node === node))) home.unhear(heard);
  }
  if (node && current && typeof message.run === "string") home.stopSaid(ws, node, message.run.toLowerCase());
  if (message.run !== undefined && !run) return;
  const asked = (going: Run) => going.from === conn || (installWide && going.node === node);
  for (const going of run ? [run] : [...home.runs.values()].filter((going) => asked(going) || (conn !== undefined && going.on.has(conn)))) {
    if (isReceiptRun(going.id)) home.cancelReceipt(going.id);
    going.stopped = true;
    going.turn.abort.abort();
    home.runStopped(going.id);
  }
}

async function acceptNegotiatedRequest(
  home: IngressHost,
  ws: WebSocket,
  message: RequestMessage,
  ingress: RequestContext,
  selected: boolean,
  pipelined: boolean,
  early: { install: string; generation: number } | undefined,
): Promise<{ id: string; work: ReceiptWork; chosenPrompt?: ClarificationPrompt } | null> {
  const { clarificationScope, prompt: atIngress } = ingress;
  const attachment = attached(ws);
  const source = early ?? await home.receiptAdmission(ws);
  if (!source || !home.receiptSocket(ws)) return null;
  const request = message.id.toLowerCase();
  if (clarificationScope && !sameClarificationScope(clarificationScope, home.clarificationScope(ws))) return null;
  let chosenPrompt: ClarificationPrompt | undefined;
  if (selected) {
    const status = home.requestReceipts.status(source.install, source.generation, request, (run) => home.receiptLive(run));
    if (status.state !== "reserved") {
      ws.send(JSON.stringify({ type: "request.receipt", request, ...status }));
      return null;
    }
    if (message.via !== "voice" || message.final !== true || !atIngress || home.clarifications.get(ws) !== atIngress || !sameClarificationScope(clarificationScope, atIngress.scope)
      || Date.now() - atIngress.at > CONFIRM_TTL_MS || !selectsClarification(message.clarification, atIngress)) {
      ws.send(JSON.stringify({ type: "clarification.rejected", request }));
      return null;
    }
    chosenPrompt = atIngress;
  }
  if (pipelined) home.requestReceipts.reserve(source.install, source.generation, request);
  const run = home.requestReceipts.submit(source.install, source.generation, request);
  if (!run) {
    const status = home.requestReceipts.status(source.install, source.generation, request, (r) => home.receiptLive(r));
    if (message.via === "voice" && await home.retell(ws, source.install, request, status)) return null;
    ws.send(JSON.stringify({ type: "request.receipt", request, ...status }));
    return null;
  }
  if (chosenPrompt) home.clarifications.delete(ws);
  const work: ReceiptWork = { abort: ingress.heard?.abort ?? new AbortController(), conn: attachment.conn, node: attachment.node };
  home.receiptWork.set(run, work);
  try {
    ws.send(JSON.stringify({ type: "request.receipt", request, run, state: "accepted" }));
  } catch {
    home.receiptWork.delete(run);
    return null;
  }
  return { id: run, work, chosenPrompt };
}

async function handleRequest(home: IngressHost, ws: WebSocket, message: RequestMessage, ingress: RequestContext): Promise<void> {
  const ctx = home.homeCtx;
  const { clarificationScope, prompt: atIngress } = ingress;
  const receipt = message.receipt === true && message.via === "typed";
  const attachment = attached(ws);
  const selected = Object.hasOwn(message, "clarification");
  const negotiated = attachment.requestReceipts === true;
  if (selected && !clarificationScope) {
    if (validReceiptID(message.id) && ws.readyState === WebSocket.OPEN && ctx.getWebSockets().includes(ws)) {
      ws.send(JSON.stringify({ type: "clarification.rejected", request: message.id }));
    }
    return;
  }
  if (isReceiptRun(message.id)) {
    ws.send(JSON.stringify({ type: "reply", id: message.id, text: "That request can't be resent here.", state: "error", ms: 0, actions: [], history: false }));
    return;
  }
  if (!home.wiped && attachment.node && home.requestReceipts.legacyUnknown(attachment.node, message.id)) {
    ws.send(JSON.stringify({ type: "reply", id: message.id, text: "That request might already have changed something. Check what happened before trying again.", state: "error", ms: 0, actions: [], history: false }));
    return;
  }
  if (attachment.receiptsRequired && !negotiated) {
    ws.send(JSON.stringify({ type: "reply", id: message.id, text: RECEIPTS_REQUIRED_REFUSAL, state: "error", ms: 0, actions: [], history: false }));
    return;
  }
  if (negotiated && (!validReceiptID(message.id) || typeof message.text !== "string" || !message.text.trim() || !home.receiptSocket(ws))) return;
  const pipelined = negotiated && message.reserve === true && attachment.receiptsPipeline === true && !selected;
  const early = pipelined ? await home.receiptAdmission(ws) : undefined;
  if (early === null) return;
  if (early) {
    const known = home.requestReceipts.status(early.install, early.generation, message.id.toLowerCase(), (run) => home.receiptLive(run));
    if (known.run || known.state === "completed") {
      if (await home.retell(ws, early.install, message.id.toLowerCase(), known)) return;
      ws.send(JSON.stringify({ type: "request.receipt", request: message.id.toLowerCase(), ...known }));
      return;
    }
  }
  if (!(await home.allow(ingress.withdrawal || home.stops(message.text) ? "stop" : "request"))) {
    if (receipt) ws.send(JSON.stringify({ type: "error", id: message.id, error: TOO_FAST }));
    ws.send(JSON.stringify({ type: "reply", id: message.id, text: TOO_FAST, state: "error", ms: 0, actions: [], history: false }));
    return;
  }
  let id = message.id;
  let work: ReceiptWork | undefined;
  let chosenPrompt: ClarificationPrompt | undefined;
  if (negotiated) {
    const accepted = await acceptNegotiatedRequest(home, ws, message, ingress, selected, pipelined, early);
    if (!accepted) return;
    ({ id, work, chosenPrompt } = accepted);
  } else if (!home.wiped && attachment.node && home.requestReceipts.has(attachment.node, id)) {
    ws.send(JSON.stringify({ type: "reply", id, text: "That request can't be resent here.", state: "error", ms: 0, actions: [], history: false }));
    return;
  } else if (receipt) {
    if (typeof message.text !== "string" || !message.text.trim()) {
      ws.send(JSON.stringify({ type: "error", id: message.id, error: "Write a request first." }));
      return;
    }
    ws.send(JSON.stringify({ type: "ok", id: message.id }));
  }
  if (atIngress && !selected && !ingress.heard && !ingress.halfHeard && sameClarificationScope(clarificationScope, home.clarificationScope(ws))) {
    const controls = control(message.text, [{ id: atIngress.run, started: atIngress.at, request: "", label: "clarification" }], true);
    const decline = message.via === "voice" && /^\s*(?:no|nope|cancel|never mind)[.!\s]*$/i.test(message.text);
    if (controls?.kind === "stop" || decline) {
      home.retireClarification(ws, atIngress);
      if (!ingress.withdrawal && (decline || control(message.text, home.steeringRuns(), true)?.kind !== "stop")) {
        ctx.waitUntil(home.say(ws, id, message.text, message.via, "Okay, I stopped asking.", false)
          .finally(() => { if (work) home.finishReceiptWork(id, work); }));
        return;
      }
    }
  }
  const answering = !home.pending || home.pendingNode !== attachment.node;
  const devicePlace = attachment.kind === "mac" && Object.hasOwn(message, "place") ? { place: message.place, timeZone: message.time_zone } : undefined;
  const aside = !attachment.appOnly && typeof message.aside === "string" ? message.aside : "";
  const apps = !attachment.appOnly && Array.isArray(message.apps) ? message.apps.filter((app): app is string => typeof app === "string") : [];
  const desktopOpen = !attachment.appOnly && !selected && !home.wiped && attachment.kind === "mac" && attachment.node && typeof message.text === "string"
    ? home.admitOpen(attachment.node, id, message.text, apps) : undefined;
  const start = pipelined && attachment.conn ? home.receiptsHandled(attachment.conn) : Promise.resolve();
  const heard = ingress.heard;
  if (heard) {
    if (heard.run !== undefined) return;
    ingress.started = true;
    heard.run = id;
    home.hearing.set(heard.key, heard);
    ctx.waitUntil(heard.told = home.hears(ws, id, message.text, heard, start, () => ingress.admission?.live() !== false).finally(() => {
      home.hearing.delete(heard.key);
      ingress.admission?.finish();
      if (work) home.finishReceiptWork(id, work);
    }));
    return;
  }
  ingress.started = true;
  if (message.card !== undefined) ingress.card = typeof message.card === "string" ? message.card : null;
  const unnamed = attachment.appOnly === true && message.via === "typed" && message.card === undefined;
  ctx.waitUntil((unnamed ? start.then(() => { ingress.card = home.loneQuestion(attachment.node); }) : start)
    .then(() => home.answer(ws, id, message.text, apps, message.via, message.looking_at, aside, trustedSpeech(message), devicePlace, undefined, work, message.final === true, undefined, undefined, undefined, desktopOpen, ingress, chosenPrompt))
    .then((outcome) => {
      if (!answering || !outcome || outcome.state === "error" || outcome.deleted) return;
      const before = JSON.stringify(home.quick.items());
      home.quick.record(message.text, outcome.state === "confirm");
      const items = home.quick.items();
      if (JSON.stringify(items) !== before && ws.readyState < 2) ws.send(JSON.stringify({ type: "quick", items }));
    }).finally(() => {
      ingress.admission?.finish();
      ingress.withdrawal?.release?.();
      if (work) home.finishReceiptWork(id, work);
    }));
}

async function dispatchWindowMessage(
  home: IngressHost,
  ws: WebSocket,
  message: WindowMessage,
  ingress: RequestContext,
  inventoryRequest?: { order: number; generation: number },
): Promise<void> {
  if (message.type.startsWith("github.") && !home.gitHub(attached(ws).home)) return;
  if (message.type.startsWith("whoop.") && !home.whoop(attached(ws).home)) return;
  if (!(await home.allow("window"))) {
    ws.send(JSON.stringify({ type: "error", id: message.id, error: TOO_FAST }));
    return;
  }
  const pressed: { gone: ReadonlySet<string>; ended?: true } = { gone: home.gone() };
  home.pressed.set(message, pressed);
  const handled = home.window(ws, message, ingress, inventoryRequest).catch((error) => {
    const checks = error instanceof ReadFailure ? error.checks : undefined;
    const permissions = message.type === "calendar.get" && error instanceof CalendarReadFailure ? error.permissions : undefined;
    if (error instanceof ReadFailure) error = error.cause;
    if (!pressed.ended && (!(error instanceof Refusal) || /^Couldn't confirm/.test(error.message))) {
      home.did(rows.notWritten(
        message.type === "feed.act" && message.action === "rsvp" && message.shown ? { type: "event.rsvp", id: message.id, event: message.item, answer: message.answer ?? "yes" }
          : message.type === "event.rsvp" && message.shown ? answerWrite(message)
          : message.type === "event.save" || message.type === "event.delete" ? eventWrite(message)
          : message as { type: string; id: string },
        error instanceof Refusal || unknownOutcome(error),
      ), { gone: pressed.gone });
    }
    const status = (error as { status?: unknown } | null | undefined)?.status;
    const detail = error instanceof ComposioError ? (message.type === "apps.disconnect" || message.type === "apps.remove" ? error.summary : error.logged)
      : error instanceof Error ? error.name : "error";
    console.error(JSON.stringify({ event: "window_failed", type: message.type, error: detail, ...(typeof status === "number" ? { status } : {}) }));
    ws.send(JSON.stringify({ type: "error", id: message.id, error: windowFailure(message.type, error), code: failureCode(error), ...(checks?.length ? { checks } : {}), ...(permissions?.length ? { calendar_permissions: permissions } : {}) }));
  });
  if (ingress.withdrawal) return handled;
  ingress.started = true;
  home.homeCtx.waitUntil(ingress.admission ? handled.finally(ingress.admission.finish) : handled);
}

async function handleNodeControl(
  home: IngressHost,
  ws: WebSocket,
  message: Extract<Inbound, { type: "result" | "asking" | "request.resume" | "device.relink" | "push.register" | "place.mac" }>,
): Promise<void> {
  const ctx = home.homeCtx;
  switch (message.type) {
    case "result":
    case "asking": {
      const call = home.calls.get(message.id);
      if (!call) return;
      if (call.conn !== attached(ws).conn && (call.remote || call.node === undefined || call.node !== attached(ws).node)) {
        console.warn(JSON.stringify({ event: "result_refused", type: message.type }));
        return;
      }
      if (message.type === "asking") { call.asking(message); return; }
      home.calls.delete(message.id);
      call.resolve(message);
      return;
    }
    case "request.resume": {
      const { node, registered } = attached(ws);
      if (!node || !home.outlives(ws) || typeof message.id !== "string" || !isRequestId(message.id) || isReceiptRun(message.id) || !(await home.allow("window")) || !(await home.admitted(ws, true)) || ws.readyState >= 2) return;
      const frames = home.missed(ws, node, message.id) ?? await home.saidReply(ws, node, message.id.toLowerCase(), message.id);
      if (ws.readyState >= 2) return;
      const heard = home.hearing.get(`${node}:${message.id.toLowerCase()}`);
      if (frames) {
        for (const frame of frames) {
          const replay = registered === "ios" ? JSON.parse(frame) : undefined;
          ws.send(replay?.type === "reply" ? JSON.stringify({ ...replay, resumed: true }) : frame);
        }
      } else ws.send(JSON.stringify({
        type: "request.resumed", id: message.id,
        state: (heard ? home.speaks(ws) : home.runs.get(message.id)?.node === node || [...home.localWork].some((work) => work.node === node && work.run === message.id)) ? "running" : "unknown",
      }));
      return;
    }
    case "device.relink": {
      const { node, proven, registered } = attached(ws);
      if (!(await home.admitted(ws, true))) return;
      const reply = node && proven && registered === "mac"
        ? await home.homeEnv.DIRECTORY.get(home.homeEnv.DIRECTORY.idFromName("directory")).relinkCode(node, proven).catch(() => ({ error: "unavailable" }))
        : { error: "device_proof_required" };
      ws.send(JSON.stringify({ type: "device.relink", ...reply }));
      return;
    }
    case "push.register": {
      const { registered, node } = attached(ws);
      const push = registration(message);
      if (registered !== "ios" || !node) { ws.send(JSON.stringify({ type: "error", error: "push_refused" })); return; }
      if (!home.mayApprove(ws)) {
        console.warn(JSON.stringify({ event: "yes_refused", reason: "unkeyed", type: message.type }));
        ws.send(JSON.stringify({ type: "error", error: "device_key_required" }));
        return;
      }
      if (!push) { ws.send(JSON.stringify({ type: "error", error: "bad_push_token" })); return; }
      const key = sealKey();
      await ctx.storage.put(pushKey(node), { ...push, key } satisfies Registration);
      ws.send(JSON.stringify({ type: "push.registered", env: push.env, key }));
      return;
    }
    case "place.mac": {
      const attachment = attached(ws);
      if (attachment.kind !== "mac") return;
      const mac = checkedPlace(message.place, "mac");
      if (!mac && message.place !== null) return;
      const before = JSON.stringify(await home.placeForWindow(ws));
      const { macPlace: _prior, ...rest } = attached(ws);
      ws.serializeAttachment({ ...rest, ...(mac ? { macPlace: mac } : {}) });
      const now = await home.placeForWindow(ws);
      if (now && JSON.stringify(now) !== before) {
        ws.send(JSON.stringify({ type: "place", ...now }));
        ctx.waitUntil(home.forecast(ws, false));
      }
      return;
    }
  }
}

export async function handleInboundMessage(home: IngressHost, ws: WebSocket, message: Inbound, ingress: RequestContext): Promise<void> {
  const ctx = home.homeCtx;
  const inventoryRequest = message.type === "apps.list" ? { order: ++home.updateRequestOrder, generation: home.updateGeneration } : undefined;
  const { clarificationScope, prompt: atIngress } = ingress;
  if (message.type !== "result" && message.type !== "asking" && message.type !== "stop" && !(await home.admitted(ws))) return;
  if (home.localPair(ws) && attached(ws).requestReceipts !== true && !["hello", "stop", "request.stop", "request"].includes(message.type)) return;
  if ((message.type === "hello" || message.type === "place.mac" || message.type === "push.register") && !(await home.allow("window"))) {
    if (message.type === "hello") ws.close(1013, "too many requests");
    return;
  }
  switch (message.type) {
    case "hello":
      return handleHello(home, ws, message);
    case "result":
    case "asking":
    case "request.resume":
    case "device.relink":
    case "push.register":
    case "place.mac":
      return handleNodeControl(home, ws, message);
    case "request.reserve":
    case "request.status":
    case "request.stop":
    case "request.result_ack":
      return home.receiptMessage(ws, message);
    case "task.errand.cancel": {
      if (home.wiped || typeof message.task !== "string" || typeof message.id !== "string") return;
      const lookup = home.errandsLooking.get(message.task);
      if (lookup?.requests.get(ws) === message.id) {
        lookup.superseded = true;
        home.errandsLooking.delete(message.task);
      }
      return;
    }
    case "clarification.retire":
      if (atIngress && selectsClarification(message.clarification, atIngress) && await home.receiptAdmission(ws) && sameClarificationScope(clarificationScope, home.clarificationScope(ws))) {
        home.retireClarification(ws, atIngress);
      }
      return;
    case "stop":
      return handleStop(home, ws, message);
    case "voice.turns": {
      const lines = attached(ws).appVoice && home.mayApprove(ws) && !home.wiped && (await home.allow("window")) ? spokenLines(message.turns) : undefined;
      if (lines) await home.keepSpoken(ws, lines);
      return;
    }
    case "resume.run":
      if (typeof message.offer === "string" && typeof message.id === "string") ctx.waitUntil(home.finishResume(ws, message.id, message.offer, message.source));
      return;
    case "request":
      return handleRequest(home, ws, message, ingress);
    case "screen.devices.get":
    case "screen.pair":
    case "screen.unpair":
    case "screen.join":
    case "screen.answer":
    case "screen.signal":
    case "screen.state": {
      if (!(await home.allow("window"))) return;
      const asked = message;
      home.screenQueue = home.screenQueue.then(() => home.screen(ws, asked)).catch((error) => {
        console.error(JSON.stringify({ event: "screen_failed", type: asked.type, error: error instanceof Error ? error.name : "error" }));
      });
      return;
    }
    case "screen.stop":
      if (home.screensMode() !== "off") home.screenStop(ws, message);
      return;
    case "phone.get":
    case "phone.set":
    case "phone.ring":
    case "phone.call.shown":
    case "phone.call.get":
    case "phone.call.answer":
    case "phone.call.stop":
    case "phone.call.delete":
    case "phone.call.reply":
    case "phone.request.answer":
      if (await home.allow("window")) await home.phoneMessage(ws, message);
      else ws.send(JSON.stringify({ type: "error", id: message.id, error: TOO_FAST }));
      return;
    case "mail.accounts":
    case "mail.list":
    case "mail.thread":
    case "mail.body":
    case "mail.file":
    case "mail.label":
    case "mail.change":
    case "mail.review":
    case "mail.review.cancel":
    case "mail.submit":
    case "mail.send":
    case "mail.unsend":
    case "mail.outbox":
    case "mail.outbox.item":
    case "mail.outbox.clear":
    case "mail.draft.save":
    case "mail.draft.discard":
    case "mail.upload":
    case "mail.help":
      ctx.waitUntil(home.mailRequest(ws, message));
      return;
    case "core.get":
    case "core.change":
    case "core.watch":
    case "core.fetch":
      if (!(await home.allow("core"))) { ws.send(JSON.stringify({ type: "error", id: message.id, error: TOO_FAST, code: "limit" })); return; }
      await home.coreMessage(ws, message);
      return;
    case "runner.hello":
    case "runner.accept":
    case "runner.begin":
    case "runner.report":
    case "runner.live":
    case "runner.part":
    case "runner.read": {
      const { runner, kind } = attached(ws);
      if (!runner || home.wiped || !home.coreOn || !home.mayApprove(ws) || !(await home.allow("runner")) || ws.readyState >= 2) return;
      home.core().runners.handle(runner, kind === "windows" ? "pc" : "mac", message);
      return;
    }
    case "history.get": case "history.delete": case "weather.get": case "place.set":
    case "quick.pin": case "quick.remove": case "memory.list": case "memory.remember":
    case "memory.update": case "memory.forget": case "memory.learning": case "did.get":
    case "devices.list": case "devices.link": case "devices.join.answer":
    case "runners.invite": case "runners.remove": case "device.remove": case "device.nickname":
    case "calendar.get": case "calendar.find": case "calendar.create": case "calendar.update":
    case "calendar.delete": case "event.rsvp": case "event.open": case "event.save":
    case "event.delete": case "calendar.show": case "tasks.get": case "tasks.create":
    case "tasks.update": case "tasks.complete": case "task.errand": case "task.help":
    case "apps.list": case "apps.catalog": case "apps.connect": case "apps.remove":
    case "apps.disconnect": case "scan.status": case "scan.retry":
    case "github.status": case "github.connect": case "github.disconnect": case "github.token":
    case "whoop.status": case "whoop.connect": case "whoop.disconnect": case "whoop.day":
    case "hosted.settings": case "usage.get": case "billing.open":
    case "feed.get": case "feed.act": case "feed.draft": case "feed.find":
    case "feed.detail": case "feed.review": case "feed.review.cancel": case "feed.submit": case "feed.send": case "feed.mutes": case "feed.unmute":
    case "bots.get": case "bots.change": case "confirm.answer": case "activity.undo":
    case "run.review": case "suggestions.get": case "suggestion.act":
    case "suggestion.feedback": case "suggestions.settings": case "catchup.get":
      return dispatchWindowMessage(home, ws, message, ingress, inventoryRequest);
  }
}
