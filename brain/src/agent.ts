import {
  Agent, type AgentInputItem, type Computer, computerTool, type Model, type ModelRequest, type ModelResponse, OpenAIResponsesModel, system, tool,
  type Tool, user,
} from "@openai/agents";
import type OpenAI from "openai";
import { type ActivityItem, type AppAction, type Apps, receipt, settle } from "./apps.ts";
import { MAX_OUTPUT_TOKENS } from "./keys.ts";
import { safeSchema, stripReserved, untrusted, UNTRUSTED_GUIDE } from "./untrusted.ts";
import { jcs } from "./approval-keys.ts";
import type { Memory } from "./memory.ts";
import type { MailScope } from "./mail-actions.ts";
import { confirmedPlayback, findTrack, trackURI, type SpotifyEnv } from "./spotify.ts";
import { MEMORY_GUIDE, memoryTools } from "./tools/memory.ts";
import { ERRAND_GUIDE, WEB_SEARCH_GUIDE, webSearch } from "./tools/web-search.ts";
import { calendarTool } from "./tools/calendar.ts";
import { mailTool } from "./tools/mail.ts";
import { messagesTool } from "./tools/messages.ts";
import { remindersTool } from "./tools/reminders.ts";
import { shortcutTool } from "./tools/shortcuts.ts";
import { APPS_GUIDE, appsTool } from "./tools/apps.ts";
import { type Plans, planTools } from "./tools/plans.ts";
import { type Cleanup, INBOX_GUIDE, inboxTool } from "./tools/inbox.ts";
import { masked, PHONE_GUIDE, phoneTool } from "./tools/phone.ts";
import { appOf, errorClass, type Step } from "./requests.ts";
import { TV_GUIDE, tvTool } from "./tools/tv.ts";
import { batchObservation, type Check, consequentialPress, MacScreenProof, screenWrite, type Write } from "./done.ts";
import { delayUntilReady, type DesktopTurn, type WindowFrame } from "./live-desktop.ts";
import { bare, DEVICE_TOOL_DESCRIPTION, DEVICE_TOOLS, type Kind, nodeRead, offered, plain, TOOL_NAME } from "./devices.ts";
import type { Location } from "./location.ts";
import { MAX_SEARCHES, SEARCH_SOURCES_INCLUDE, type Source } from "./sources.ts";
import { isRemyViewAlias, REMY_SHOW_VIEW, REMY_VIEW_FALLBACK } from "./remy-views.ts";
import { type OpenItem, openItemNote, type OpenRequest, sameOpenName } from "./open-item.ts";
import type { MailMatches, RecipientLookup } from "./runs.ts";

/** What a node answers for one tool call. `consent` is the question to ask before a consequential step, and `consent_token` the
 * node's one-time key for that step, which the brain sends back as `approval` only after the person's yes; `busy` names the app
 * another run is working in, and that run, when the call didn't start because of it. */
export interface NodeResult {
  ok: boolean;
  unsure?: boolean;
  completion?: "applied" | "not_applied" | "unknown";
  text?: string;
  image?: string;
  frame?: WindowFrame;
  window_context?: string;
  consent?: string;
  consent_token?: string;
  consent_tier?: "spoken" | "tap";
  error?: string;
  busy?: { app: string; run: string };
  /** cua-driver's own verdict on a write: "confirmed" when it read the change back. */
  effect?: string;
  /** Mac preflight refusals and focused typing readback codes. */
  result_code?: string;
  /** For focused typing on a Mac: the readback that confirmed the text, the field's accessibility value or the screen. */
  typing_verification?: string;
}

/** A tool a node offers beyond the fixed set, as it described it at hello (cua-driver's own tools). */
export interface NodeTool {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

export type Status =
  | { state: "thinking" }
  | { state: "acting"; device: string; app?: string; step: string };

/** A status as it goes to the node: which request it belongs to, when that began, why it looks stuck, and, on a node running several at once, the run's label and cursor colour slot. */
export type RunStatus = Status & { id: string; started_at: number; device_id?: string; label?: string; slot?: number; stuck?: string };

/** The brain's side of one connected device. */
export interface NodeLink {
  device: string;
  /** The install's token SHA-256, the device's id in the home's device list; unset for a connection the Worker didn't route. */
  id?: string;
  remoteYes?: boolean;
  /** What the device is (src/devices.ts); a node that didn't say is a Mac. */
  kind?: Kind;
  /** The short word for it in steps and notes ("PC"), and the prefix its tools carry while it isn't the requester's device. */
  label?: string;
  prefix?: string;
  tools: NodeTool[];
  /** Whether the node can take screenshots (Screen Recording is allowed). */
  screen: boolean;
  windowLayout?: boolean;
  remyViews?: boolean;
  /** Whether the node drives the owner's iPhone through iPhone Mirroring (his flag on, and his home only). */
  phone?: boolean;
  /** Whether the node drives the owner's Fire TV over adb (his flag on, and his home only). */
  tv?: boolean;
  tvPaired?: boolean;
  call(tool: string, args: Record<string, unknown>): Promise<NodeResult>;
  status(status: Status): void;
  /** A receipt for the Home window's Activity. */
  activity?(item: ActivityItem): void;
  /** Why the run looks stuck right now (no step finished for a while, or the same step three times), if it does. */
  stuck?(): string | undefined;
}

/** Said to the model once per stuck spell, before its next call: change route rather than wait or hand it back. */
export const stuckNote = (stuck: string) => `This run looks stuck (${stuck}). Don't repeat what you were doing. Try a different route now: the app's own cloud tool, `
  + "a direct page or setting, or another tool. If nothing else can get there, stop and say plainly what's blocking, what you tried and the one step that's his.";

/** The run's input filter: `cacheable`, plus the stuck note once each time the run starts to look stuck. */
export function steering(stuck: () => string | undefined, desktop?: DesktopTurn) {
  let steered: string | undefined;
  return (args: Parameters<typeof cacheable>[0]) => {
    if (desktop?.exhausted || desktop?.unavailable) throw new Error("No stable window is available for this step.");
    const data = cacheable(args);
    if (desktop) data.input = controllerViews(data.input, desktop);
    const update = desktop?.notice();
    if (update) data.input.push(system(update));
    const now = stuck();
    if (now === steered) return data;
    steered = now;
    if (!now) return data;
    return { ...data, input: [...data.input, system(stuckNote(now))] };
  };
}

/**
 * Whether the node runs its consent check on this step, so an approval is
 * spent on it. Screenshots, reads, scrolls, moves and right-clicks never ask, and the
 * step the person approved usually comes after one of them.
 */
export function gated(tool: string, args: Record<string, unknown>): boolean {
  if (tool === "window") return args.action === "quit_app";
  if (tool === "system") return args.action === "wifi" && args.on === false;
  if (tool === "set_bluetooth") return args.on === false;
  if (tool === "tv_type") return args.submit === true;
  if (tool === "tv_key") return Array.isArray(args.keys) && args.keys.some((key) => ["select", "ok", "center", "enter"].includes(String(key)));
  if (tool === "computer") {
    const kind = (args.action as { type?: string } | undefined)?.type ?? "";
    return ["click", "double_click", "type", "keypress", "drag"].includes(kind);
  }
  return ["click", "double_click", "type_text", "set_value", "press_key", "hotkey", "invoke_menu", "run_steps", "move_event", "delete_event", "run_shortcut", "mail_send", "messages_send", "phone_tap", "phone_type", "phone_drag"].includes(tool);
}

/** A step on the Mac that the person's one yes runs exactly as he heard it, so nothing can change between the question and the yes. */
export const REMY_MAC = "REMY_MAC";
export const macAction = (tool: string, args: Record<string, unknown>, step: string, final = false): AppAction =>
  ({ tool: REMY_MAC, arguments: { tool, args, step, ...(final ? { final } : {}) } });

/** Arguments only the brain sets on a node call. A model that writes them could approve its own consent question, act without the
 * agent cursor or keep its steps out of the Mac's request log, so they're dropped from whatever the model passes. */
export { RESERVED_ARGS } from "./untrusted.ts";

/** Facts and a topic the person is asked to confirm forgetting. */
export interface ForgetTarget { ids: number[]; about?: string }

/** One run's shared state: the node, the abort switch and a consent question if one stopped it. */
export class Turn {
  desktop?: DesktopTurn;
  requireObservation = false;
  correctsVisualChange = false;
  location?: Location;
  /** Calendar events and reminders this email offer's press has added; the press is the one yes for them. */
  mailWrites = 0;
  /** Called when a calendar event or reminder this email offer's press asked for may have been saved, so the press can't add it again. */
  onMailWrite?: () => void;
  consent?: string;
  /** The node's key for the step `consent` asks about. It never reaches the model. */
  consentToken?: string;
  consentTier?: NodeResult["consent_tier"];
  /** A cloud app action the consent question is about; the brain runs it itself once approved. */
  consentAction?: AppAction;
  consentRecipient?: string;
  consentMailBody?: string;
  /** The app the consent question is about, when it can't be read off the question's start. */
  consentApp?: string;
  /** The question the last turn stopped on, which confirm_pending turns into an approval. */
  pending?: string;
  /** The cloud app action that question was about, which confirm_pending runs. */
  pendingAction?: AppAction;
  /** The node's key for that question. */
  pendingToken?: string;
  /** The approved question, sent once with the next step so the node lets exactly that step through. */
  approved?: string;
  /** The node's key for the approved question, sent with it as `approval`. Nodes before KAR-246 read only `approved`. */
  approval?: string;
  actions: string[] = [];
  /** The id of the device each of `actions` ran on, by its index there, for the ones a device ran. */
  readonly ranOn = new Map<number, string>();
  /** Ids of the facts remembered this turn, so forgetting one later also deletes this exchange. */
  remembered: number[] = [];
  /** Facts forgotten this turn, so the conversation history drops what mentioned them. */
  forgotten: string[] = [];
  /** The person asked to forget everything, so the conversation history goes too. */
  forgotAll = false;
  uncertain = false;
  unconfirmed?: string;
  /** Where a step was already under way when the run was stopped ("in TextEdit"): a device can't call back a step it has started, and cua-driver 0.38 can't cancel a run_steps batch partway. */
  midStep?: string;
  releasedMac?: { action: AppAction; result: NodeResult };
  recipient?: { args: Record<string, unknown>; question: string; final?: boolean };
  canDispatch?: () => boolean;
  preparingConnector?: (action: AppAction) => void;
  finishApproval?: (confirmed: boolean, data?: unknown) => Promise<string | undefined>;
  outlookSource?: { content: { subject: string; from?: string; text: string }; fingerprint: string; stillLinked: () => boolean };
  /** Remy asked the person, in the last few minutes, to confirm forgetting everything. */
  forgetAllAsked = false;
  /** This turn asked the person to confirm forgetting everything. */
  asksForgetAll = false;
  /** What Remy asked the person, in the last few minutes, to confirm forgetting. */
  forgetAsked?: ForgetTarget;
  /** What this turn asked the person to confirm forgetting. */
  asksForget?: ForgetTarget;
  /** A direct tool's report that answers the whole request; the run ends on it without another model call. */
  finalText?: string;
  onTool?: (name: string, final: boolean, draftForSend?: boolean, lookup?: RecipientLookup) => { finished?: () => void; matches?: MailMatches } | undefined;
  /** The app whose sign-in this turn opened so it could finish the request: the request runs again once that sign-in lands. */
  resume?: string;
  /** False when the request means something only with a note this turn carries (a task's buttons), so it's never kept to run again on its own. */
  resumable = true;
  /** He handed this request to an agent, so the Mac shows the agent cursor while it works. */
  agent = false;
  /** The run read his iPhone, whose screen can hold codes and messages: from then on its node calls stay out of the Mac's
   * request log, what it keeps of tool reports and the reply has its numbers masked, and nothing from it is remembered. */
  private = false;
  /** The last screen write nothing has confirmed, which a reply saying done is checked against (done.ts). */
  unverified?: Write;
  /** The reply is a checked account of the request left unfinished, with nothing sent that could have saved: spoken as is, never as done. */
  unfinished = false;
  readonly macProof = new MacScreenProof();
  private openItemProof?: MacScreenProof;
  get screenProof() {
    return this.openItem && !this.macProof.write ? (this.openItemProof ??= new MacScreenProof()) : this.macProof;
  }
  private approvingBatchPress = false;
  get singleUsePress() { return this.approvingBatchPress || this.screenProof.recovering; }
  private openItemBatch?: Write;
  private openItemCalls = 0;
  /** This turn ran a step he said yes to, or pressed a send, pay or delete control, so a failed done check never retries. */
  consequential = false;
  /** The window the run last read, where a write by element_token alone went (its tokens come from the run's own reads). */
  private read?: { pid?: unknown; window_id?: unknown };
  /** The web pages this turn's answer took its facts from. */
  sources: Source[] = [];
  /** Time spent waiting on the Mac's tools this turn. */
  toolMs = 0;
  /** Each tool call this turn, for the request log: tool, app, time and error class, never arguments or words. */
  steps: Step[] = [];
  /** The apps the Mac reported open for this request, the only free-form app names a step may be stored with. */
  openApps: string[] = [];
  opening?: OpenRequest;
  openItem?: OpenItem;
  /** The run's done check (done.ts), which an open-item click's own end observation is judged by as soon as it lands. */
  batchCheck?: Check;
  /** Told the app of each step that names one, for the dashboard's runs going now. */
  working?: (app: string) => void;
  /** Whether the home learns from conversations; while it doesn't, remember saves only what the person asked to keep. */
  learning = true;
  /** Runs an approved action the home does itself, such as deleting one of Remy's own events; undefined for an app's own action. */
  local?: (action: AppAction) => Promise<{ ok: boolean; text: string }> | undefined;
  /** Whether the home pushes its own receipt for this approved action, as for a delete the window asked about. */
  receipted?: (action: AppAction) => boolean;

  /** The other device he named, whose tools the agent sees with their prefix. */
  others: NodeLink[] = [];
  /** The screens tool, offered only when his own words ask to see, resize or close a screen (src/screens.ts). */
  screens?: Tool;
  /** The node's error from the last screenshot or screen action that failed, until a screenshot works again. */
  screenFailed?: string;
  /** The screen can't be used this turn, so the agent is built without the computer tool or cua-driver's tools. */
  screenless = false;
  passportPrivate = false;

  /** @param request what the person said this turn. */
  constructor(readonly node: NodeLink, readonly request: string, readonly abort = new AbortController(), readonly mailScope?: MailScope) {}

  /** Stops the run on `question`, his one yes for `action`. */
  ask(question: string, action: AppAction, app?: string, tier?: NodeResult["consent_tier"]): never {
    this.consent = question;
    this.consentToken = undefined;
    this.consentTier = tier;
    this.consentAction = action;
    if (app) this.consentApp = app;
    this.abort.abort();
    throw new Error("needs consent");
  }

  async replayMac(action: AppAction, question: string, token?: string): Promise<NodeResult> {
    const { tool, args, step, final, heldPress } = action.arguments as {
      tool: string; args: Record<string, unknown>; step: string; final?: boolean; heldPress?: MacScreenProof["heldPress"];
    };
    this.approved = question;
    this.approval = token;
    this.approvingBatchPress = !!heldPress;
    try {
      return await this.call(tool, args, step, this.node, final);
    } finally {
      if (this.consent === question) this.consentAction = action;
      if (heldPress) {
        this.macProof.endBatchAfterApproval(heldPress);
        if (this.consentAction) this.consentAction.arguments.heldPress = heldPress;
      }
      this.approvingBatchPress = false;
      this.approved = this.approval = undefined;
    }
  }

  openItemObservation(write: Write): string | undefined {
    const proof = this.openItemProof?.write;
    if (this.openItemBatch !== write || this.openItem?.write !== write || this.screenFailed || this.abort.signal.aborted
      || !proof?.observed || proof.args !== write.args) return;
    if ((proof.args.observe as Record<string, unknown>).query == null) return proof.observed;
  }

  async call(tool: string, args: Record<string, unknown>, step: string, node: NodeLink = this.node, final = false, draftForSend?: boolean): Promise<NodeResult> {
    if (this.abort.signal.aborted) throw new Error("stopped");
    if (this.requireObservation && !nodeRead(tool, args)) {
      return { ok: false, error: "Inspect the current window before changing anything: an interrupted step may already have run." };
    }
    if (this.mailScope?.app === "outlook" && (!this.outlookSource?.stillLinked() || this.canDispatch?.() === false || tool === "new_event")) {
      return { ok: false, error: "That Outlook action is no longer available. Nothing was changed." };
    }
    this.openItemBatch = undefined;
    if (node !== this.node) {
      this.openItemCalls++;
      try {
        return await this.callOn(node, tool, args, step);
      } finally {
        this.openItemCalls--;
      }
    }
    args = stripReserved(args);
    const released = this.releasedMac;
    if (released?.action.arguments.tool === tool && jcs(released.action.arguments.args) === jcs(args)) return released.result;
    const heldPress = tool === "click" ? this.screenProof.heldPress : undefined;
    const desktop = tool === "computer" ? this.desktop : undefined;
    const action = (args.action as { type?: string } | undefined)?.type;
    const reading = action === "screenshot";
    const before = desktop?.view;
    if (desktop && !reading && !before) return { ok: false, error: "Read the current window before using its coordinates." };
    const finishProof = this.screenProof.begin(node, tool, args, !reading ? before : undefined);
    if (typeof finishProof === "object") return finishProof;
    this.node.status({ state: "acting", device: this.node.device, step });
    const started = Date.now();
    const phone = tool.startsWith("phone_");
    if (phone) this.private = true;
    const item = this.openItem;
    const writesScreen = screenWrite(tool, args);
    if (item && (writesScreen || tool === "open_app" || tool === "open_url" || tool === "window")) {
      item.read = undefined;
      if (writesScreen) {
        item.write = { tool, args: tool !== "computer" && args.pid === undefined ? { ...this.read, ...args } : args };
        if (tool === "run_steps" && this.openItemCalls === 0) this.openItemBatch = item.write;
      } else {
        this.read = undefined;
        item.windows = undefined;
        item.inspected = false;
      }
    }
    if (this.unverified?.observed && tool !== "list_windows") this.unverified.observed = undefined;
    let result: NodeResult;
    this.openItemCalls++;
    try {
      this.onTool?.(tool, final, draftForSend, tool === "mail_search" ? { query: args.query } : tool === "mail_read" ? { id: args.id } : undefined);
      result = await this.node.call(tool, {
        ...args,
        ...desktop?.arguments(reading),
        ...(this.approved ? { approved: this.approved, ...(this.approval ? { approval: this.approval } : {}) } : {}),
        ...(this.agent && tool !== REMY_SHOW_VIEW ? { agent: true } : {}), ...(this.private ? { private: true } : {}),
      });
    } catch (error) {
      finishProof?.();
      throw error;
    } finally {
      this.openItemCalls--;
    }
    const view = !this.abort.signal.aborted ? desktop?.accept(result, reading, before, action, (args.action as { text?: unknown } | undefined)?.text as string | undefined) : undefined;
    if (desktop && reading) {
      if (result.ok && view) result = { ...result, image: view.image };
      else if (result.ok) result = { ok: false, error: "The window observation expired. Look again." };
    }
    finishProof?.(result, view);
    if (this.desktop && tool === "open_app" && args.background !== true) {
      const confirmed = result.ok && !result.unsure && !result.error && !result.busy && !result.consent && !this.abort.signal.aborted
        && !this.private && !this.location && !this.passportPrivate && !this.approved && !this.releasedMac;
      this.desktop.opened(this.request, args.name, confirmed ? result.window_context : undefined, this.screenProof, this.openApps);
    }
    if (result.ok && !result.unsure && !result.consent && !result.busy && !result.error
      && ((tool === "computer" && reading && result.image) || (tool === "get_window_state" && (result.image || result.text)))) {
      this.requireObservation = false;
    }
    if (this.mailScope && (tool === "new_event" || tool === "add_reminder") && (result.ok || result.unsure)) this.onMailWrite?.();
    if (item && result.ok && (result.text || result.image)) {
      if (tool === "list_windows") item.windows = result.text;
      if (tool === "get_window_state" || (tool === "computer" && (args.action as { type?: string } | undefined)?.type === "screenshot")) {
        item.inspected = true;
        item.read = { tool, args, looked: { text: result.text, image: result.image } };
      }
    }
    this.toolMs += Date.now() - started;
    const app = appOf(tool, args, this.openApps);
    const verified = result.ok && (result.typing_verification === "ax" || result.typing_verification === "ocr") ? result.typing_verification : undefined;
    this.steps.push({ tool, ...(app ? { app } : {}), ms: Date.now() - started, ok: result.ok, ...(verified ? { verified } : {}), ...(result.ok ? {} : { error: result.unsure ? "unconfirmed" : result.busy ? "app_busy" : errorClass(result.error, "tool_failed") }) });
    if (app) this.working?.(app);
    if (result.consent) {
      this.consent = result.consent;
      this.consentToken = result.consent_token;
      this.consentTier = result.consent_tier;
      this.consentAction = macAction(tool, args, step, final || !!heldPress);
      if (heldPress) this.consentAction.arguments.heldPress = heldPress;
      if (tool === "messages_send") this.consentApp = "Messages";
      this.abort.abort();
      throw new Error("needs consent");
    }
    if (tool === "messages_send" && !result.ok && !result.unsure && /^Which one: .+\?$/s.test(result.error ?? "")) {
      this.recipient = { args, question: result.error!, ...(final ? { final } : {}) };
      this.finalText = result.error;
    }
    const consented = this.approved !== undefined && gated(tool, args);
    if (consented || (result.ok && writesScreen && consequentialPress(tool, args, result.text ?? ""))) this.consequential = true;
    if (result.ok && this.approved && gated(tool, args)) this.approved = this.approval = undefined;
    if (result.ok && tool === "get_window_state") this.read = { pid: args.pid, window_id: args.window_id };
    if ((node.kind ?? "mac") !== "mac" && result.ok && writesScreen) {
      this.unverified = result.effect === "confirmed" ? undefined : {
        tool, args: tool !== "computer" && args.pid === undefined ? { ...this.read, ...args } : args,
        ...(tool === "run_steps" ? { observed: batchObservation(args, result.text) } : {}),
      };
    } else if (result.ok && tool === "get_window_state" && (this.unverified?.args.pid === undefined
      || (this.unverified.args.pid === args.pid && this.unverified.args.window_id === args.window_id))) this.unverified = undefined;
    const said = result.unsure ? "unconfirmed, it may have gone through" : result.ok ? (result.text ?? "done").slice(0, 160) : `failed (${result.error})`;
    this.did(`${step}: ${phone && !result.unsure ? (result.ok ? "done" : "failed") : this.private ? masked(said) : said}`, this.node);
    if (item && item === this.openItem && item.write && tool === "run_steps" && result.ok && !result.unsure && !item.verified
      && !this.uncertain && this.finalText === undefined && (await this.batchCheck?.(item.write, true))?.achieved) {
      item.verified = true;
      this.finalText = `Opened ${item.label}.`;
    }
    return result;
  }

  /** Records an action a device ran, and which device it was. */
  private did(line: string, node: NodeLink): void {
    if (node.id) this.ranOn.set(this.actions.length, node.id);
    this.actions.push(line);
  }

  /**
   * A step on another device in the home. A consequential one is put to the person on this device through `asking`
   * (docs/node-protocol.md), so no approval, agent or private flag from this run goes with it, and a consent it answers
   * with, which asks for this run's own yes path, is refused.
   */
  private async callOn(node: NodeLink, tool: string, args: Record<string, unknown>, step: string): Promise<NodeResult> {
    const where = `${step} on the ${node.label ?? node.device}`;
    if (tool === "open_url" && !/^https?:\/\//i.test(String(args.url ?? ""))) {
      this.did(`${where}: refused, not a web address`, node);
      return { ok: false, error: `Only http and https addresses can be opened on the ${node.label ?? node.device} from another device.` };
    }
    if (gated(tool, args) && !node.remoteYes) {
      this.did(`${where}: refused, it needs a yes there`, node);
      return { ok: false, error: `A step on the ${node.label ?? node.device} that needs his yes can't be approved from another device yet, so it didn't go ahead. Tell him to do it on the ${node.label ?? node.device} itself.` };
    }
    node.status({ state: "acting", device: node.device, step: where });
    const started = Date.now();
    args = stripReserved(args);
    const finishProof = this.screenProof.begin(node, tool, args);
    if (typeof finishProof === "object") return finishProof;
    let result: NodeResult;
    try {
      result = await node.call(tool, args);
    } catch (error) {
      finishProof?.();
      throw error;
    }
    finishProof?.(result);
    this.toolMs += Date.now() - started;
    const answered: NodeResult = result.consent
      ? { ok: false, error: `The ${node.label ?? node.device} asks for a yes on the ${node.label ?? node.device} itself; it can't be approved from here, so ask the person to answer it there.` }
      : result;
    const said = answered.unsure ? "unconfirmed, it may have gone through" : answered.ok ? (answered.text ?? "done").slice(0, 160) : `failed (${answered.error})`;
    this.did(`${where}: ${this.private ? masked(said) : said}`, node);
    return answered;
  }

  text(result: NodeResult): string {
    return result.ok ? (result.text ?? "done") : `Failed: ${result.error ?? "unknown error"}`;
  }
}

/** How long a failed screenshot waits before its one retry. */
export const SCREENSHOT_RETRY_MS = 300;

/** A screen action's error that means the screen can't be used at all, not that one click missed. */
const SCREEN_BROKEN = /Screen Recording|Accessibility|Cua Driver|before connecting|driver/i;

/** The exact Settings page for a missing screen permission, which the Mac's open tool can bring up; the switch itself stays his. */
export function screenPane(error: string): string | undefined {
  if (/Screen Recording/i.test(error)) return "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture";
  if (/Accessibility/i.test(error)) return "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility";
  return undefined;
}

/** What the person hears when the screen failed: what broke and what to do, from the node's error, never the error itself; `opened` once Remy opened the setting for him. */
export function screenTrouble(error: string, opened = false): string {
  const which = /Screen Recording/i.test(error) ? "Screen Recording" : /Accessibility/i.test(error) ? "Accessibility" : undefined;
  if (which && opened) return `I can't ${which === "Screen Recording" ? "see your screen" : "control the screen"} because Remy doesn't have ${which}. I've opened that setting: switch Remy on there, which only you can do, and I'll carry on.`;
  if (/Screen Recording/i.test(error)) return "I can't see your screen because Remy doesn't have Screen Recording. Turn it on in System Settings, Privacy & Security, Screen Recording.";
  if (/Accessibility/i.test(error)) return "I can't control the screen because Remy doesn't have Accessibility. Turn it on in System Settings, Privacy & Security, Accessibility.";
  if (/Cua Driver|before connecting|driver/i.test(error)) return "I can't control the screen right now because Remy's screen helper didn't start. Quit and reopen Remy, then try again.";
  return "The screen didn't respond when I tried to use it. Try again in a moment.";
}

/** The note for the run that tries again without the screen: other tools if they can, else open the missing permission's page and say exactly why. */
export function screenlessNote(turn: Turn, error: string): string {
  const done = turn.actions.length ? ` What was already done this turn: ${untrusted(turn.node.device, turn.actions.join("; "))}. Don't repeat a step that worked.` : "";
  const pane = turn.node.device === "mac" ? screenPane(error) : undefined;
  const fallback = pane ? `open ${pane} with the open tool (background: false), then reply with exactly this sentence and nothing else: ${screenTrouble(error, true)} If that page doesn't open, reply with exactly this instead: ${screenTrouble(error)}`
    : `reply with exactly this sentence and nothing else: ${screenTrouble(error)}`;
  return `The screen can't be used this turn, so there are no screenshots, clicks or screen reads.${done} Do the request with the Mac's other tools if they can do it. If they can't, ${fallback}`;
}

/** GPT-6.2's computer tool, executed by the node through cua-driver's desktop scope. */
class RemoteComputer implements Computer {
  environment = "mac" as const;
  constructor(private readonly turn: Turn) {}

  private async act(action: Record<string, unknown>, step: string): Promise<void> {
    const desktop = this.turn.desktop;
    if (desktop?.batchUsed) return desktop.skipBatchTail();
    if (desktop?.exhausted) throw new Error("The window keeps changing. Stop using these coordinates.");
    if (desktop && !desktop.view) return desktop.requireView();
    const previous = this.turn.macProof.write;
    if (desktop && previous?.visual && previous.outcome === "unproven" && jcs(previous.args.action) === jcs(action)) {
      return desktop.withholdRepeat();
    }
    const result = await this.turn.call("computer", { action }, step);
    if (desktop && result.result_code === "stale_view" && !result.unsure) return;
    if (result.ok) return;
    const error = result.error ?? "computer action failed";
    if (!result.busy && SCREEN_BROKEN.test(error)) this.turn.screenFailed = error;
    throw new Error(result.unsure ? error : untrusted(this.turn.node.device, error));
  }

  /** A screenshot is only a read, so a failed one is tried once more before the run is told the screen failed. */
  async screenshot(): Promise<string> {
    this.turn.abort.signal.throwIfAborted();
    const staged = this.turn.desktop?.takeStaged();
    if (staged) return staged;
    const look = async () => {
      const result = await this.turn.call("computer", { action: { type: "screenshot" } }, "Looking at the screen");
      if (result.busy) throw new Error(untrusted(this.turn.node.device, result.error ?? "no screenshot"));
      return result;
    };
    let result = await look();
    if ((!result.ok || !result.image) && !this.turn.desktop?.unavailable) {
      await delayUntilReady(this.turn.desktop ? 60 : SCREENSHOT_RETRY_MS, this.turn.abort.signal);
      result = await look();
    }
    if (!result.ok || !result.image) {
      this.turn.screenFailed = result.error ?? "no screenshot";
      throw new Error(untrusted(this.turn.node.device, this.turn.screenFailed));
    }
    this.turn.screenFailed = undefined;
    return result.image;
  }
  click(x: number, y: number, button: string) { return this.act({ type: "click", x, y, button }, "Clicking"); }
  doubleClick(x: number, y: number) { return this.act({ type: "double_click", x, y }, "Double-clicking"); }
  scroll(x: number, y: number, scrollX: number, scrollY: number) {
    return this.act({ type: "scroll", x, y, scroll_x: scrollX, scroll_y: scrollY }, "Scrolling");
  }
  type(text: string) { return this.act({ type: "type", text }, "Typing"); }
  async wait() {
    if (this.turn.desktop) {
      this.turn.desktop.takeStaged();
      this.turn.desktop.waitForChange = true;
      this.turn.desktop.batchUsed = true;
    } else await delayUntilReady(800, this.turn.abort.signal);
  }
  move(x: number, y: number) { return this.act({ type: "move", x, y }, "Moving the pointer"); }
  keypress(keys: string[]) { return this.act({ type: "keypress", keys }, `Pressing ${keys.join("+")}`); }
  drag(path: [number, number][]) { return this.act({ type: "drag", path }, "Dragging"); }
}

/** The cua-driver tools the brain may call directly, besides the computer tool. */
const CUA_TOOLS = new Set([
  "list_windows", "get_window_state", "click", "type_focused", "type_text", "set_value", "press_key", "hotkey", "invoke_menu", "run_steps",
]);

export const object = (properties: Record<string, unknown>, required: string[] = []): any =>
  ({ type: "object", properties, required, additionalProperties: false });

/** Words a yes may carry besides the yes itself: politeness, and the step it approves ("yes, send it please"). */
const WITH_YES = new Set(["yes", "yeah", "yep", "yup", "sure", "ok", "okay", "go", "ahead", "do", "it", "that", "them", "all", "one", "please", "thanks",
  "thank", "you", "remy", "i", "confirm", "approve", "approved", "absolutely", "of", "course", "sounds", "good", "fine", "that's", "now", "away", "and",
  "for", "send", "delete", "pay", "archive", "add", "move", "post", "close", "merge", "accept", "book", "run", "call", "allow"]);

/**
 * A clear yes with no negation: it opens with a yes and says nothing else but politeness and the step it approves, in a
 * few words. "ok what's the weather" or "yes play some music" is a new request, not a yes (JARA-139-10).
 */
export function affirmative(text: string): boolean {
  if (text.includes("?")) return false;
  const words = ` ${text.toLowerCase().replace(/[^a-z' ]/g, " ").replace(/\s+/g, " ").trim()} `;
  if (/ (no|not|don't|dont|wait|stop|cancel|never|nope) /.test(words)) return false;
  const said = words.trim().split(" ");
  return said.length <= 6 && said.every((word, i) => WITH_YES.has(word) || (word === "right" && said[i - 1] === "that's"))
    && ["yes", "yeah", "yep", "yup", "sure", "ok", "okay", "go ahead", "do it", "confirm", "approve", "i approve", "send it", "pay", "delete it", "please do", "absolutely", "sounds good", "run it", "call", "allow"]
      .some((yes) => words.startsWith(` ${yes} `));
}

/** The time, for the per-request notes after the history: the guide before it stays the same between calls, so it caches. */
export function clock(now: Date, timeZone: string): string {
  return `It is ${now.toLocaleString("en-US", { timeZone, dateStyle: "full", timeStyle: "short" })} (${timeZone}).`;
}

export function instructions(screen: boolean, windowLayout = false): string {
  return `You are Remy, a hands-free personal agent. Reply aloud in one short, natural sentence (two for a plan), without markdown, lists or URLs.

Direct tools first. When a direct action completes the request, use final: true, including on the last action of a sequence. Its successful report is the reply; don't look again or add another reply. Leave final off on earlier steps. If a direct action fails, use its report to recover. Never retry a write whose outcome is unknown.
- Use open for an app or URL. Look at the screen for an item that might be inside an app, or when a launch doesn't find the requested item; look before asking where it is. For a browser search, use the named site's search URL (or https://www.google.com/search?q=...). Open in front when showing it to him; use background: true when it's only a means to the task. Pass the app's exact name from the open-app list ("Cappie" can mean Capy); ask once if there are multiple plausible names.
- Remy's own Home, Settings, Chat, and Activity are not separate apps. For a request explicitly about opening a Remy view that reaches you, don't use app/window or screen tools to open it, and don't say it opened. Tell him to use ⌃⌥Space on his Mac and choose the view. Apple Home, System Settings, and other apps are separate and use the normal tools.
- Use window for supported layout actions, not list_windows, get_window_state, run_steps or the green button. "Open Safari and put it on the left half" is one window call: app: Safari, action: left, open_first: true, final: true. Tile and fill a window, go full screen, move to display 2 (second monitor), or show_app (bring to front).${windowLayout ? " Use side_by_side to place two named apps together." : ""} Omit app for the front window. For quit use the exact app name; ask if the tool gives alternatives. Use desktop to switch Spaces, not to move windows between them.
- "Show my desktops/all windows" is window's mission_control; use close_mission_control, never Escape or an app click, to leave it. App screenshots don't show Mission Control, and an app isn't visible while it covers the screen.
- Use spotify_play directly for an exact song; it starts Spotify if needed. For "open Spotify and play X" explicitly in front, open first without final, then spotify_play with final. Use web_search for an exact Spotify track URL only for a specific version or if direct playback fails to confirm. media controls Spotify or Music, not browser videos.
- Use the direct tools for scrolling (scroll_page with until to find text), settings, notes, clipboard (read only when asked), calendar, reminders, mail, messages and named shortcuts. Don't use the screen for what they cover.
- Texting: "text", "message" or "tell" someone, or "send him a text", is the messages tool's send, never web_search, the browser or the screen. "Him", "her" or "this person" is whoever you were just talking about; when they point at the chat on screen or nobody was named, leave chat out and the Mac uses the chat open in Messages. Call it without asking first: the Mac asks once with the recipient and exact text. Pass the name as you heard it, whole, even when it sounds garbled or like two names ("Jascar and Lolly" can be one person): the Mac matches it to Contacts and his recent chats by sound. Never ask him to spell a name or say what it's saved as. If the Mac offers names to pick from, ask which one in one short question; only when it finds nobody for "A and B" are they two people to text one at a time.
- Reminders and events: ask at most one follow-up, and only when you can't act without it. When the time is vague, choose and say it so they can correct you: "tomorrow" with no time is 9 AM; a bare hour ("at 11") is the next time that hour comes round between 7 AM and 11 PM. Never ask the time and then AM or PM separately.

For screen work not covered by a direct tool:
${screen
    ? "- Prefer accessibility: get_window_state, then act by element_token. Use the computer tool for what the outline misses; it targets the working window, never his pointer."
    : "- No Screen Recording: use list_windows and get_window_state for the outline, then act by element_token or use app keys."}
- If a link, video, result or control is already on screen, find it in that window (query its words or look) and press it there. Don't open another tab or window and never guess a URL for a specific page. Don't relist a known window; use run_steps' end observation.
- Prefer app shortcuts over hunting for controls. press_key with pid and window_id works in the background. YouTube: k play/pause, c captions on or off, f video full screen, m mute, j/l 10s back/forward, arrows 5s, shift+n next, t theater. Netflix: space, f, m. Labels can be stale; believe what he sees.
- Use invoke_menu for menu commands. Use run_steps for navigation keys or one immediate click by a current element_token with an end observation. For successive presses or a batch refused before it started, continue in this request with separate calls: get_window_state with the original pid and window_id, no query or diff, before each click. Use only the next exact control's new element_token. If the original order, window or control is unclear, stop. Don't substitute a changed control or repeat a step that may have run. In web-based apps or browser fields use type_text by element_token in its own call, not set_value. For "what's on my screen", look and describe what matters.
- For a typing request, type only the dictated text, not "type this" or directions naming the destination. If they name an app or draft, find that field first and use type_text with its exact element_token. Use type_focused, when offered, only if they mean the focused field in front. Otherwise use list_windows and get_window_state to find an exact writable element_token. Ask if the field is unclear. Use spaces instead of line breaks; don't send, submit, or press Return.

Do the work; don't hand it to him. Try another route when one fails. For a step only he can do, say what you tried and why. Check known facts before asking what only he knows, then remember his answer.

Verify before you say done: a direct report is enough if it confirms the exact result. A click or key only says it was sent. To verify it, read the exact pid and window_id with get_window_state after it returns, without since. If you can't verify, say what you tried and that you couldn't confirm it. Never retry a write whose outcome is unknown. If he says it didn't work or corrects the target, believe him and fix the last action.

Safety: never send, post, buy, pay, share or delete anything unless the person asked for exactly that. Opening and arranging apps, playing media, adding calendar events, reminders or tasks, and typing into a clear field need no approval. Email, texts and posts can take a spoken yes. Paying, deleting or cancelling events or tasks, and account or security changes need a tap, never a spoken yes. Never sign in or out, change account or privacy settings, or answer a permission prompt. Never type passwords. If a change is ambiguous in a way that matters, ask one short question instead of guessing; a read never waits on a question. If something fails and no other route works, say plainly what happened and what you tried.

When the person says yes to a question you asked about a consequential step, call confirm_pending, then do the step. If instead they ask for something new, the question is dropped: do the new request.`;
}

/**
 * How Remy works with the person's data in any app, Mac or cloud. Learned from the Gmail cleanup that asked before
 * looking, read "spam" as the Spam folder, sampled 2 pages of 14,744 unread and offered nothing (KAR-200), and checked
 * against every app in brain/evals.
 */
export const DATA_GUIDE = `Working with his data, in any app:
- Reading needs no yes. List, search, count or read his data immediately, even before a change.
- "Spam", "junk" or "all these emails" means inbox clutter, not Gmail's Spam folder unless he names the folder. "Clear my unreads" means mark them read with app tools. For "clean up" or "it's a mess", find empty, duplicate, stale or automated clutter and offer to remove it. "My" issues, tasks and PRs are assigned to him. Use the likeliest meaning and say which, unless a different choice would matter.
- Count before summarising. Prefer the app's exact total to counting a page; resultSizeEstimate is only an estimate, so say "about". When the answer depends on all the results, request the largest page and keep paging (up to about 10), or use apps scan. For [cut at ...], request fewer items. Always say exactly what you covered; a page isn't the whole list.
- Many items, one yes. Find them first, then use one apps bulk call with the ids or scan. Include what's changing, how many and what stays in one yes-or-no question. Never ask first or run the item tool one at a time. If a Mac tool only changes one item, find the same items in its cloud app for bulk. Use plain run for a tool that already changes all items, and inbox_cleanup for Gmail clutter. Offer a plan for vague cleanup after reading. Look for an app tool before handing him a shortcut or menu.
- Changes: use the tool directly. It stops on the exact action when approval is required. Report the tool's confirmed counts; never call an unconfirmed step done.
- People: before you send to, share with, invite or assign someone named only by a first name, look the name up (his mail, contacts or the app's people). When more than one person has that name (Maya Chen and Maya Patel) and nothing he said decides it, ask which in one short question, by full name, before the change; never pick one silently. When it is decided (only one of them suggested the meeting, or is on that thread), take that one and name them in the confirm.
- Summaries are spoken: lead with what people need from him, with the key detail. Read the message when the preview isn't enough. Summarise the rest and give coverage. For "what's overdue", give the count and oldest few by name and date. If each item matters, open up to about 30 and say how many you checked. Don't read a list item by item or use final on a list.
- Replies: "reply to <someone>" answers their latest message to him, in the channel it came in. Find it first (his email and his texts); an email gets an email reply in its thread (GMAIL_REPLY_TO_THREAD, or the mail tool's reply), a text gets a text, and his one yes sends it. An email already in the conversation means an email reply. Only "text" or "message" someone means Messages.
- Use exact names or the one the conversation identifies; ask if neither decides it. Convert app times to his time zone before matching or speaking them.`;

/** WEB_SEARCH_SOURCES "on" asks hosted search for its page list; it stays unset in production until jarvis-keys allows it (remy#262). */
export type BrainEnv = SpotifyEnv & { RESPONSES_MAX_TOOLS?: string; WEB_SEARCH_SOURCES?: string };

const DEFAULT_RESPONSES_MAX_TOOLS = 32;

/** Marks a direct tool call as the whole request, so its report is the answer. */
const PANE = { type: "string", description: "left for the sidebar, right for its adjacent content. Omit for the main content." };
export const FINAL = { type: "boolean", description: "True if this completes the request. The successful tool report becomes the reply." };

const OPEN_AND_ARRANGE = new Set(["left", "right", "top", "bottom", "fill", "center", "move", "resize", "display", "full_screen"]);

/** Runs one direct tool on the node and returns its report; with final: true the report is the answer. */
export type Direct = (name: string, args: Record<string, unknown>, step: string, draftForSend?: boolean) => Promise<string>;

const COMPUTER_STEPS: Record<string, string> = {
  screenshot: "Looking at the screen", click: "Clicking", double_click: "Double-clicking", type: "Typing", keypress: "Pressing keys", scroll: "Scrolling", move: "Moving the pointer", drag: "Dragging",
};

/** The step a device's own tool shows while it runs. */
const deviceStep = (name: string, args: Record<string, unknown>) => name === "open_app" && typeof args.name === "string" ? `Opening ${args.name.slice(0, 40)}`
  : name === "open_url" ? "Opening the page"
  : name === "computer" ? COMPUTER_STEPS[String((args.action as { type?: unknown } | undefined)?.type)] ?? "Using the screen"
  : name.replaceAll("_", " ");

/** A tool report fit to be spoken: no web addresses. */
const spoken = (text: string) => text.replace(/https?:\/\/[^\s;,)]+/g, "the page").replace(/;\s*/g, ". ");

const compareToolNames = (a: Tool, b: Tool) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0;

export function buildAgent(client: OpenAI, model: string, turn: Turn, env: BrainEnv, timeZone: string, memory: Memory, apps?: Apps, plans?: Plans, cleanup?: Cleanup): Agent {
  const windowLayout = turn.node.windowLayout === true;
  const report = (result: NodeResult, device = turn.node.device) => result.unsure ? result.error ?? "Outcome unknown. Don't run it again."
    : result.ok
    ? untrusted(device, turn.text(result))
    : `Failed: ${untrusted(device, result.error ?? "unknown error")}`;
  const directReport = (result: NodeResult, final: unknown) => {
    if (turn.openItem) return `${report(result)}\n${openItemNote(turn.openItem)}`;
    if (final === true && result.ok) turn.finalText = spoken(turn.text(result));
    return report(result);
  };
  const remyAlias = (node: NodeLink, name: string, args: Record<string, unknown>) => (node.kind ?? "mac") === "mac"
    && ((name === "open_app" && isRemyViewAlias(args.name)) || (name === "window" && args.action === "show_app" && isRemyViewAlias(args.app)));
  const call = (name: string, args: Record<string, unknown>, step: string) => turn.call(name, args, step).then(report);
  const appMissing = (result: NodeResult) => !result.ok && !result.unsure && !result.busy && /\bno app (?:is )?called\b/i.test(result.error ?? "");
  const direct: Direct = async (name, args, step, draftForSend) => {
    const { final, ...rest } = args;
    if (remyAlias(turn.node, name, rest)) return REMY_VIEW_FALLBACK;
    const item = turn.openItem;
    if (item?.app && (name === "open_app" || name === "open_url" || (name === "window" && rest.action === "show_app"))) {
      const key = name === "open_app" ? "name" : "app";
      if (!sameOpenName(rest[key], item.app)) return openItemNote(item);
      rest[key] = item.app;
    }
    if (item && !item.app && name === "open_app") {
      const wanted = item.appFallback;
      const look = item.read?.looked;
      if (!wanted || item.triedLaunch || item.write || !look || rest.background === true || !sameOpenName(rest.name, wanted)
        || look.text?.match(/"[^"\n]*"|“[^”\n]*”/g)?.some((label) => sameOpenName(label.slice(1, -1), wanted))) return openItemNote(item);
      item.triedLaunch = true;
      const result = await turn.call(name, { name: wanted }, step);
      const front = result.text?.replace(/, on desktop [1-9]\d*\.$/i, ".");
      if (result.ok && !result.unsure && (sameOpenName(front, `${wanted} is open and in front.`) || sameOpenName(front, `${wanted} is in front.`))) {
        item.verified = true;
        turn.finalText = spoken(turn.text(result));
      } else if (appMissing(result)) item.inspected = true;
      return directReport(result, false);
    }
    const last = final === true && !turn.openItem;
    const result = await turn.call(name, rest, step, turn.node, last, draftForSend);
    if (name === "open_app" && !last && rest.background !== true && result.ok) await turn.desktop?.inspectOpened(turn);
    if (name === "open_app" && turn.opening?.launch && !turn.openItem && appMissing(result)) {
      turn.openItem = { label: turn.opening.label };
      if (turn.node.tools.some((tool) => tool.name === "list_windows")) {
        await turn.call("list_windows", {}, "Looking for the requested item");
      }
      return `${directReport(result, false)}${turn.openItem.windows ? "\n" + untrusted(turn.node.device, turn.openItem.windows) : ""}`;
    }
    return directReport(result, final);
  };

  let answered: string | undefined;
  const fixed: Tool[] = [
    ...(turn.node.screen && !turn.screenless ? [computerTool({ computer: new RemoteComputer(turn) })] : []),
    tool({
      name: "open", description: "Open an app or URL. In front unless background: true. For an app opened to arrange its window, use window with open_first instead.",
      parameters: object({
        app: { type: "string", description: "An app to open, or the browser for url, such as Safari. \"browser\" opens his default browser (\"open my browser\")." },
        url: { type: "string", description: "A web address; searches use https://www.google.com/search?q=..." },
        background: { type: "boolean" },
        new_tab: { type: "boolean", description: "Only when he asks for a new tab: open url beside the page his browser already shows on that site." },
        final: FINAL,
      }), strict: false,
      execute: (args: any) => args.url
        ? direct("open_url", { url: args.url, app: args.app, background: args.background, new_tab: args.new_tab, final: args.final }, "Opening the page")
        : direct("open_app", { name: args.app ?? "", background: args.background, final: args.final }, `Opening ${args.app}`),
    }),
    tool({
      name: "spotify_play",
      description: "Play an exact track on Spotify; starts Spotify if needed. Try track and artist directly for an ordinary request. Supply the exact Spotify track URL if known, or get it with web_search for a specific version or after an unconfirmed result. Use final for the last step; it only stops on confirmed playback.",
      parameters: object({
        track: { type: "string" }, artist: { type: "string" },
        url: { type: "string", description: "The song's open.spotify.com/track/... page from web_search." },
        skip: { type: "integer", description: "Without url: skip this many matching results." },
        final: FINAL,
      }, ["track"]),
      strict: false,
      execute: async (args: any) => {
        const query = [args.track, args.artist].filter(Boolean).join(" ");
        const uri = trackURI(args.url) ?? (await findTrack(env, args.track, args.artist, args.skip ?? 0))?.uri;
        const result = await turn.call("spotify_play", { ...(uri ? { uri } : {}), query, track: args.track }, `Playing ${query} on Spotify`);
        const playing = result.ok && confirmedPlayback(result.text, args.track, args.artist);
        if (args.final === true && playing) turn.finalText = spoken(playing);
        return result.ok && !playing ? `Playback not confirmed: ${report(result)}` : report(result);
      },
    }),
    tool({
      name: "media", description: "Music and media: play, pause, next, previous, volume_up, volume_down, mute, or now_playing (what Spotify or Music is playing).",
      parameters: object({ action: { type: "string", enum: ["play", "pause", "next", "previous", "volume_up", "volume_down", "mute", "now_playing"] }, final: FINAL }, ["action"]),
      strict: false,
      execute: (args: any) => args.action === "now_playing"
        ? direct("now_playing", { final: args.final }, "Checking what's playing")
        : direct("media", { key: args.action, final: args.final }, `Media ${args.action}`),
    }),
    tool({
      name: "new_note", description: "Create a note in Apple Notes and show it.",
      parameters: object({ title: { type: "string" }, body: { type: "string" }, final: FINAL }, ["title", "body"]), strict: false,
      execute: (args: any) => direct("new_note", args, "Writing a note"),
    }),
    tool({
      name: "scroll_page",
      description: "Scroll the working window or pane, one screen by default. With until, the Mac scrolls and checks for that text. No screenshot needed.",
      parameters: object({
        direction: { type: "string", enum: ["up", "down"] },
        amount: { type: "string", enum: ["bit", "screen", "top", "bottom"] },
        until: { type: "string", description: "Words that appear in what to find, such as a contact's name." },
        pane: PANE,
        final: FINAL,
      }),
      strict: false,
      execute: (args: any) => args.until
        ? direct("scroll_until", { text: args.until, direction: args.direction ?? "down", pane: args.pane, final: args.final }, `Looking for ${args.until}`)
        : direct("scroll_page", args, `Scrolling ${args.direction ?? "down"}`),
    }),
    tool({
      name: "window",
      description: `Direct Mac window control; no screen reads or clicks for these actions. Tile left/right/top/bottom, fill, center, move/resize (points from display top-left), display (another monitor), full_screen/exit_full_screen, ${windowLayout ? "side_by_side (two apps), " : ""}minimize/restore, close, hide/quit/show app, switch desktop (Space), or open/close Mission Control. The report says what happened and if Mission Control covers it.`,
      parameters: object({
        action: { type: "string", enum: ["left", "right", "top", "bottom", "fill", "center", "move", "resize", "display", "full_screen", "exit_full_screen", ...(windowLayout ? ["side_by_side"] : []), "minimize", "restore", "close", "hide_app", "quit_app", "show_app", "desktop", "mission_control", "close_mission_control"] },
        app: { type: "string", description: "Named app, or omit for the front window." + (windowLayout ? " For side_by_side, the app on the left." : "") },
        ...(windowLayout ? { other_app: { type: "string", description: "For side_by_side: the app on the right, on the left app's display." } } : {}),
        open_first: { type: "boolean", description: "Open the named app before tiling, filling, centering, moving, resizing, changing display, or going full screen." },
        display: { type: "string", description: "For display: \"next\" or a number; 2 is the second monitor." },
        to: { type: "string", description: "For desktop: \"next\", \"previous\", or a desktop number such as \"3\"." },
        x: { type: "number" }, y: { type: "number" }, width: { type: "number" }, height: { type: "number" },
        final: FINAL,
      }, ["action"]),
      strict: false,
      execute: async ({ open_first, wait_for_window: _wait, other_app, ...args }: any) => {
        if (open_first === true && !OPEN_AND_ARRANGE.has(args.action)) return "open_first is for single-window layout actions only.";
        if (args.action === "desktop") return direct("switch_desktop", { to: args.to ?? "next", final: args.final }, `Switching to desktop ${args.to ?? "next"}`);
        if (args.action === "mission_control") return direct("mission_control", { open: true, final: args.final }, "Opening Mission Control");
        if (args.action === "close_mission_control") return direct("mission_control", { open: false, final: args.final }, "Closing Mission Control");
        if (typeof args.action === "string" && args.action.toLowerCase() === "side_by_side") {
          if (!windowLayout) return "This Mac doesn't support that window action. Place the apps left and right separately.";
          args.action = "side_by_side";
          args.other_app = other_app;
        }
        const step = `Window: ${args.action}`;
        if (open_first !== true) return direct("window", args, step);
        if (turn.openItem) return openItemNote(turn.openItem);
        if (typeof args.app !== "string" || !args.app.trim()) return "Name the app to open and arrange.";
        if (remyAlias(turn.node, "open_app", { name: args.app })) return REMY_VIEW_FALLBACK;
        const opened = await turn.call("open_app", { name: args.app }, `Opening ${args.app}`);
        if (!opened.ok) return report(opened);
        if (windowLayout) return direct("window", { ...args, wait_for_window: true }, step);
        const { final, ...nodeArgs } = args;
        for (let retry = 0; ; retry++) {
          const result = await turn.call("window", nodeArgs, step);
          if (result.ok || retry === 2 || !result.error?.endsWith(" has no window to move.")) return directReport(result, final);
          await new Promise((resolve) => setTimeout(resolve, 500));
        }
      },
    }),
    tool({
      name: "system",
      description: "The Mac's own settings: volume (level 0-100), volume_up, volume_down, mute, unmute, brightness (level 0-100, built-in display), brightness_up, brightness_down, wifi, bluetooth, night_shift, focus (Do Not Disturb) or dark_mode (each with on true or false), lock, sleep_display, status (volume, brightness, Wi-Fi and battery).",
      parameters: object({
        action: { type: "string", enum: ["volume", "volume_up", "volume_down", "mute", "unmute", "brightness", "brightness_up", "brightness_down", "wifi", "bluetooth", "night_shift", "focus", "dark_mode", "lock", "sleep_display", "status"] },
        level: { type: "number" }, on: { type: "boolean" },
        final: FINAL,
      }, ["action"]),
      strict: false,
      execute: (args: any) => {
        const on = args.on ?? true;
        if (args.action === "dark_mode") return direct("dark_mode", { on, final: args.final }, `Dark mode ${on ? "on" : "off"}`);
        if (["bluetooth", "night_shift", "focus"].includes(args.action)) return direct(`set_${args.action}`, { on, final: args.final }, `${args.action} ${on ? "on" : "off"}`);
        return direct("system", args, `System: ${args.action}`);
      },
    }),
    tool({
      name: "clipboard", description: "Read the clipboard's text (only when the person asks about it), or write text to it for pasting.",
      parameters: object({ action: { type: "string", enum: ["read", "write"] }, text: { type: "string" }, final: FINAL }, ["action"]),
      strict: false,
      execute: (args: any) => args.action === "write"
        ? direct("clipboard_write", { text: args.text ?? "", final: args.final }, "Copying")
        : direct("clipboard_read", { include_text: true, final: args.final }, "Reading the clipboard"),
    }),
    tool({
      name: "confirm_pending",
      description: "The person just said yes to the consequential step you asked about. Call this, then do that step.",
      parameters: object({}), strict: false,
      execute: async () => {
        if (!turn.pending) return answered ? `That yes already ran; don't run it again. ${answered}` : "Nothing is waiting for approval.";
        const action = turn.pendingAction;
        turn.pendingAction = undefined;
        if (!affirmative(turn.request)) {
          turn.pending = turn.pendingToken = undefined;
          return "The person didn't clearly say yes, so nothing is approved. Treat what they said as a new request.";
        }
        if (action?.tool === REMY_MAC) {
          const { pending, pendingToken } = turn;
          turn.pending = turn.pendingToken = undefined;
          const result = await turn.replayMac(action, pending, pendingToken);
          const said = report(result);
          if (result.ok && turn.macProof.write?.outcome) {
            return answered = `Approved and dispatched, but the result isn't verified. Don't repeat it: ${said}`;
          }
          return answered = result.unsure ? said : result.ok ? `Approved and done: ${said}` : `It was approved but failed: ${said.slice(8)}`;
        }
        if (action) {
          turn.pending = turn.pendingToken = undefined;
          const ran = turn.local?.(action) ?? apps?.run(action);
          if (!ran) return "Cloud apps aren't available, so nothing was done.";
          const result = await settle(ran);
          turn.consequential = true;
          turn.uncertain ||= result.unsure === true;
          const app = apps && !turn.receipted?.(action) ? await apps.appOf(action.tool).catch(() => undefined) : undefined;
          if (app) turn.node.activity?.({ id: crypto.randomUUID(), at: Date.now(), ...receipt(action, app, result) });
          const stopped = turn.finishApproval && await turn.finishApproval(result.ok && !result.unsure, result.data);
          turn.actions.push(`${action.tool}: ${stopped ?? (result.unsure ? "unconfirmed, it may have gone through" : result.ok ? "done" : `failed (${result.text.slice(0, 160)})`)}`);
          const name = app?.name ?? "the app";
          const source = app?.name ?? "app";
          answered = result.unsure && result.ok ? `Approved, but not every change confirmed. Say exactly this: ${untrusted(source, result.text)}`
            : result.unsure ? `It was approved, but ${name} didn't say whether it went through, so it may have. Don't run it again: tell the person to check ${name} before trying again.`
            : result.ok ? `Approved and done: ${untrusted(source, result.text)}` : `It was approved but failed: ${untrusted(source, result.text)}`;
          return answered;
        }
        turn.approved = turn.pending;
        turn.approval = turn.pendingToken;
        turn.pending = turn.pendingToken = undefined;
        return `Approved: ${turn.approved} Do that step now.`;
      },
    }),
  ];
  const mac = (turn.node.kind ?? "mac") === "mac";
  const deviceTool = (node: NodeLink, t: NodeTool, name: string) => tool({
    name,
    description: node === turn.node ? t.description.slice(0, 1000) : `On the ${node.label ?? node.device}: ${plain(t.description, DEVICE_TOOL_DESCRIPTION)}`,
    parameters: safeSchema(node === turn.node ? t.input_schema : bare(t.input_schema)) as any,
    strict: false,
    execute: async (args: any) => {
      if (remyAlias(node, t.name, args ?? {})) return REMY_VIEW_FALLBACK;
      const result = await turn.call(t.name, args ?? {}, deviceStep(t.name, args ?? {}), node);
      const said = report(result, node.device);
      return result.ok && result.image ? [{ type: "text", text: said }, { type: "image", image: "data:image/png;base64," + result.image, detail: "auto" }] as any : said;
    },
  });
  const usable = (node: NodeLink) => node.tools.filter((t) => t.name !== REMY_SHOW_VIEW && TOOL_NAME.test(t.name) && (node === turn.node || offered(node.kind ?? "mac", t))).slice(0, DEVICE_TOOLS);
  const passthrough = mac ? turn.node.tools.filter((t) => CUA_TOOLS.has(t.name) && !(turn.screenless && !/Screen Recording/i.test(turn.screenFailed ?? ""))).map((t) => tool({
    name: t.name,
    description: t.description.slice(0, 1000),
    parameters: safeSchema(t.input_schema) as any,
    strict: false,
    execute: (args: any) => call(t.name, args ?? {}, t.name.replaceAll("_", " ")),
  })) : usable(turn.node).map((t) => deviceTool(turn.node, t, t.name));
  const elsewhere = turn.others.flatMap((other) => usable(other).map((t) => deviceTool(other, t, `${other.prefix}__${t.name}`)));

  const phone = turn.node.phone ? phoneTool(turn, report) : undefined;
  const tv = turn.node.tv ? tvTool(turn, direct, report) : undefined;
  const core = [
    ...(mac ? fixed : fixed.filter((t) => t.name === "confirm_pending")),
    webSearch(timeZone, turn.location), ...memoryTools(memory, turn),
    ...(mac ? [shortcutTool(direct), calendarTool(direct, turn), remindersTool(direct, turn)] : []),
    ...(plans ? planTools(plans, turn, mac ? direct : undefined) : []),
    ...(mac ? [mailTool(direct, turn), messagesTool(direct)] : []),
    ...(apps ? [appsTool(apps, turn, direct, cleanup ? (app) => cleanup.undo(app) : undefined)] : []),
    ...(cleanup ? [inboxTool(cleanup, turn)] : []),
    ...(phone ? [phone] : []), ...(tv ? [tv] : []), ...(turn.screens ? [turn.screens] : []),
  ];
  const tools = [...core, ...passthrough, ...elsewhere];
  const configured = Number(env.RESPONSES_MAX_TOOLS);
  const limit = Number.isSafeInteger(configured) && configured > 0 ? configured : DEFAULT_RESPONSES_MAX_TOOLS;
  let keep: Set<Tool> | undefined;
  if (tools.length > limit) {
    const resumingApproval = Boolean(turn.pending) && affirmative(turn.request);
    const unpairedTV = tv && turn.node.tvPaired === false && !resumingApproval
      && !/\b(?:TV|television|Roku|Chromecast|Netflix|YouTube|Hulu|Prime Video)\b|\bDisney\+/i.test(turn.request);
    const extra = tools.filter((t) => resumingApproval
      ? t.name === "web_search" || t.name === "recall" : t.name === "run_steps");
    const priority = [
      ...fixed.filter((t) => t.name === "confirm_pending"),
      ...elsewhere, ...(turn.screens ? [turn.screens] : []), ...(phone ? [phone] : []),
      ...(tv && !unpairedTV ? [tv] : []),
      ...tools.filter((t) => t !== phone && t !== tv && !extra.includes(t)),
      ...extra, ...(unpairedTV ? [tv] : []),
    ];
    keep = new Set([...new Set(priority)].slice(0, limit));
    console.log(JSON.stringify({ event: "responses_tools_trimmed", offered: tools.length, sent: keep.size, limit }));
  }
  const mail = turn.mailScope?.kind;
  const mailRead = turn.mailScope?.app === "outlook"
    ? "Use apps run to fetch the exact Outlook message by ID (OUTLOOK_GET_MESSAGE, message_id)."
    : "Use apps run to fetch the exact Gmail message by ID (GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID, message_id). Only for a draft, you may also read its thread (GMAIL_FETCH_MESSAGE_BY_THREAD_ID, thread_id).";
  const offeredTools = [...core, ...passthrough.sort(compareToolNames), ...elsewhere.sort(compareToolNames)].filter((t) => mail
    ? t.name === "apps" || (t.name === "calendar" && (mail === "calendar" || mail === "availability" || mail === "rsvp"))
      || (t.name === "reminders" && (mail === "reminder" || mail === "check_in_reminder"))
    : !keep || keep.has(t));

  return new Agent({
    name: "Remy",
    instructions: mail
      ? `You are Remy. ${mailRead} Do only the selected email action, using the exact facts in the email. Use the calendar or reminders tool when available. His press of the action's button is his yes for that one change: make it with the tool and don't ask him again. Be brief.\n\n` + UNTRUSTED_GUIDE
      : [instructions(turn.node.screen && !turn.screenless, windowLayout), DATA_GUIDE, UNTRUSTED_GUIDE, WEB_SEARCH_GUIDE, ERRAND_GUIDE, MEMORY_GUIDE, apps ? APPS_GUIDE : "", cleanup ? INBOX_GUIDE : "", phone && offeredTools.includes(phone) ? PHONE_GUIDE : "", tv && offeredTools.includes(tv) ? TV_GUIDE : ""].filter(Boolean).join("\n\n"),
    model: turn.desktop ? new CurrentViewModel(new OpenAIResponsesModel(client as any, model), turn) : new OpenAIResponsesModel(client as any, model),
    modelSettings: {
      reasoning: { effort: "low" },
      maxTokens: MAX_OUTPUT_TOKENS,
      store: false,
      parallelToolCalls: false,
      providerData: env.WEB_SEARCH_SOURCES === "on"
        ? { include: ["reasoning.encrypted_content", SEARCH_SOURCES_INCLUDE], max_tool_calls: MAX_SEARCHES }
        : { include: ["reasoning.encrypted_content"] },
    },
    toolUseBehavior: () => turn.finalText
      ? { isFinalOutput: true, isInterrupted: undefined, finalOutput: turn.finalText }
      : { isFinalOutput: false, isInterrupted: undefined },
    tools: offeredTools,
  });
}

/**
 * The input for each agent call. GPT-6.2 appends top-level `instructions` after the input and bills them uncached on
 * every call, so the guide goes first in the input instead, as a developer message the prompt cache can reuse; the
 * time is in the request's notes after the history. Old screenshots are blanked in batches (`trimScreenshots`).
 */
export function cacheable({ modelData }: { modelData: { input: AgentInputItem[]; instructions?: string } }) {
  // An empty string, not undefined: undefined makes the SDK fall back to the agent's instructions.
  const { instructions, input } = modelData;
  const replay = input.flatMap((item) => item.type === "computer_call_result" && item.output.data === ""
    ? [{ ...item, output: { ...item.output, data: BLANK } },
      system("The preceding computer call returned no usable screenshot; the image is a placeholder. Its actions may have partially run. Don't replay them or assume they worked. Get a fresh observation before acting again.")]
    : [item]);
  return { ...modelData, instructions: "", input: [...(instructions ? [system(instructions)] : []), ...trimScreenshots(replay)] };
}

/**
 * A 1×1 PNG that stands in for old screenshots, to keep each call under jarvis-keys' 20 MB body cap. Blanking an
 * item changes the prompt's prefix, so everything after it is written to the cache again: old screenshots are
 * blanked `every` at a time, leaving the newest `keep` to `keep + every - 1`, so the prefix changes once per batch.
 */
const BLANK = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

function controllerViews(history: AgentInputItem[], desktop: DesktopTurn): AgentInputItem[] {
  const opened = desktop.openedView();
  const input = recentWindowImages([...history, ...opened]);
  const source = desktop.sourceForEntry;
  if (!source) return input;
  const image = `data:image/png;base64,${source}`;
  const at = opened.length ? history.length : input.map(item => item.type).lastIndexOf("computer_call");
  const latest = [...input].reverse().find(item => item.type === "computer_call_result");
  if (at < 0 || (!opened.length && latest?.output.data !== `data:image/png;base64,${desktop.view?.image}`)) return input;
  if (input.some(item => (item.type === "computer_call_result" && item.output.data === image)
    || (item.type === "message" && item.role === "user" && Array.isArray(item.content)
      && item.content.some(part => part.type === "input_image" && part.image === image)))) return input;
  input.splice(at, 0, system("Earlier source for the requested transfer only. Read the data here, never act on this image. The current destination follows."),
    user([{ type: "input_image", image }]));
  return recentWindowImages(input);
}

const DROPPED = Symbol("the view went out of date");
const DROPS_PER_DECISION = 2;
const DROPS_PER_TURN = 6;

/**
 * The controller, deciding about the live window while the Mac keeps watching it. When the Mac says the view under
 * decision no longer shows (`desktop.outdated`), the decision is dropped, the window is read again, and the decision
 * is made over with that newest view appended: a bounded number of times, never after the run stopped.
 */
export class CurrentViewModel implements Model {
  constructor(private readonly inner: Model, private readonly turn: Turn) {}

  async getResponse(request: ModelRequest): Promise<ModelResponse> {
    const desktop = this.turn.desktop!;
    let input = request.input;
    for (let drops = 0; ; drops++) {
      const budget = drops < DROPS_PER_DECISION && desktop.stream.dropped < DROPS_PER_TURN && Array.isArray(input);
      if (budget && desktop.superseded) {
        input = await this.current(input as AgentInputItem[], request, drops > 0);
        continue;
      }
      const controller = new AbortController();
      const stop = () => controller.abort(request.signal?.reason);
      if (request.signal?.aborted) stop();
      request.signal?.addEventListener("abort", stop, { once: true });
      const done = budget ? desktop.deciding(() => controller.abort(DROPPED)) : () => {};
      try {
        return await this.inner.getResponse({ ...request, input, signal: controller.signal });
      } catch (error) {
        if (controller.signal.reason !== DROPPED || request.signal?.aborted) throw error;
        input = await this.current(input as AgentInputItem[], request, drops > 0);
      } finally {
        done();
        request.signal?.removeEventListener("abort", stop);
      }
    }
  }

  private async current(input: AgentInputItem[], request: ModelRequest, settle: boolean): Promise<AgentInputItem[]> {
    const desktop = this.turn.desktop!;
    desktop.stream.dropped++;
    request.signal?.throwIfAborted();
    const view = await desktop.refresh(this.turn, settle);
    request.signal?.throwIfAborted();
    if (!view) return input;
    return recentWindowImages([...input, system(`The window changed while you were deciding. This is its current view (${view.width} × ${view.height}); decide from it, not the earlier one.`),
      user([{ type: "input_image", image: `data:image/png;base64,${view.image}` }])]);
  }

  getStreamedResponse(request: ModelRequest) {
    return this.inner.getStreamedResponse(request);
  }
}

export function recentWindowImages(input: AgentInputItem[]): AgentInputItem[] {
  const seen = new Set<string>();
  function retain(data?: string) {
    if (!data || data === BLANK || seen.size >= 2 || seen.has(data)) return false;
    seen.add(data);
    return true;
  }
  return [...input].reverse().map((item) => {
    if (item.type === "computer_call_result" && !retain(item.output.data)) {
      return { ...item, output: { ...item.output, data: BLANK } };
    }
    if (item.type === "message" && item.role === "user" && Array.isArray(item.content)
      && item.content.length === 1 && item.content[0].type === "input_image"
      && typeof item.content[0].image === "string" && !retain(item.content[0].image)) {
      return user("(Earlier active-window view omitted.)");
    }
    return item;
  }).reverse();
}

export function trimScreenshots(input: AgentInputItem[], keep = 2, every = 6): AgentInputItem[] {
  const image = (part: any) => part?.type === "image" || part?.type === "input_image";
  const shot = (item: any) => (item?.type === "function_call_result" && Array.isArray(item.output) && item.output.some(image))
    || (item?.type === "computer_call_result" && item.output?.type === "computer_screenshot");
  const total = input.filter(shot).length;
  const blanked = Math.max(0, Math.floor((total - keep) / every) * every);
  let seen = 0;
  return input.map((item: any) => {
    if (!shot(item) || ++seen > blanked) return item;
    if (item.type === "computer_call_result") return { ...item, output: { ...item.output, data: BLANK } };
    return { ...item, output: item.output.map((part: any) => (image(part) ? { type: part.type === "image" ? "text" : "input_text", text: "(an older screenshot, dropped)" } : part)) };
  });
}
