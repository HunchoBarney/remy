import type { BrainEnv, NodeResult, NodeTool, Status, Turn } from "../agent.ts";
import type { ActivityItem, AppAction, ComposioApps } from "../apps.ts";
import type { Offer } from "../billing.ts";
import type { CoreInbound, RunnerInbound } from "../core-contract.ts";
import type { Aim } from "../core/said.ts";
import type { Kind } from "../devices.ts";
import type * as rows from "../did.ts";
import type { EventAsk } from "../event-contract.ts";
import type { GitHubMessage } from "../github.ts";
import type { GitHubEnv } from "../github-pages.ts";
import type { InstallAdmin } from "../homes.ts";
import type { KeysEnv } from "../keys.ts";
import type { JoinAsk } from "../links.ts";
import type { MailScope } from "../mail-actions.ts";
import type { ConnectScanSource } from "../mail-connect-scan.ts";
import type { MailRequest } from "../mail-contract.ts";
import type { OpenChat } from "../open-chat.ts";
import type { OutlookMailBroker } from "../outlook-grants.ts";
import type { PhoneEnv } from "../phone/routes.ts";
import type { PromptCacheEnv } from "../prompt-cache.ts";
import type { PushEnv } from "../push.ts";
import type { RemoteFields, RemoteStep } from "../remote-approval.ts";
import type { RunnerGate } from "../runner-gate.ts";
import type { Addressable, InterruptedDraft, StopAction, intendedGroup } from "../runs.ts";
import type { bulkArguments } from "../bulk.ts";
import type { Place } from "../weather.ts";
import type { WhoopMessage } from "../whoop.ts";
import type { WhoopEnv } from "../whoop-pages.ts";
import type { DurableObject } from "cloudflare:workers";
import type { GitHubStep } from "../github.ts";
import type { Call as PhoneCall, Line as PhoneSaid } from "../phone/store.ts";
import type { TurnFilter, TurnRow, TurnSummary } from "../requests.ts";
import type { RunnerHome } from "../runner-gate.ts";
import type { PlanUsage } from "../spend.ts";
import type { WhoopStep } from "../whoop.ts";

export interface HomeRPC extends DurableObject, RunnerHome {
  githubPage(name: string, query: Record<string, string>, cookie?: string): Promise<GitHubStep>;
  githubEvent(headers: { event: string | null; delivery: string | null; signature: string | null }, body: string): Promise<number>;
  whoopPage(name: string, query: Record<string, string>, cookie?: string): Promise<WhoopStep>;
  appsConnected(key: string, app?: string, callback?: ConnectCallback): Promise<ConnectResult>;
  phoneContext(): Promise<{ talk: { who: "you" | "remy"; text: string }[]; timeZone?: string }>;
  phoneShow(frames: Record<string, unknown>[]): Promise<void>;
  phoneCall(call: PhoneCall, lines?: PhoneSaid[]): Promise<void>;
  phoneGone(call: string): Promise<boolean>;
  phoneConsent(id: string): Promise<"voice" | "app" | undefined>;
  phoneAway(): Promise<boolean>;
  usageChanged(usage: PlanUsage): Promise<void>;
  turnList(filter: TurnFilter): TurnSummary[];
  turn(id: string): TurnRow | null;
  announce(text: string): Promise<void>;
  signOut(): Promise<boolean>;
  installSignedOut(node: string): Promise<void>;
  reverify(node: string, retired?: boolean): Promise<void>;
  wipe(home: string): Promise<void>;
  joinAsk(ask: JoinOffer, pcKey?: string): Promise<void>;
  deviceAdded(node: string, kind: Kind | null, name?: string): Promise<void>;
}

export interface SharedEnv extends KeysEnv, BrainEnv, PushEnv, PromptCacheEnv, PhoneEnv, GitHubEnv, WhoopEnv {
  HOME: DurableObjectNamespace<HomeRPC>;
  MODEL: string;
  /** jarvis-keys' InstallAdmin entrypoint (service binding): admits installs on sign-in and revokes them on removal. */
  KEYS_ADMIN?: InstallAdmin & { fetch(request: Request): Promise<Response> };
  /** Composio's project key; without it there are no cloud apps. */
  COMPOSIO_API_KEY?: string;
  OUTLOOK_MAIL?: string;
  OUTLOOK_MAIL_AUTH_CONFIG_ID?: string;
  OUTLOOK_MAIL_COMPOSIO_API_KEY?: string;
  OUTLOOK_MAIL_BROKER?: OutlookMailBroker;
  /** Supermemory's key; without it memory is the home's SQLite facts alone. */
  SUPERMEMORY_API_KEY?: string;
  /** The brain's own address, where a browser lands after connecting an app. */
  BRAIN_URL?: string;
  /** The model and reasoning effort for the simple-ask lane (src/simple.ts). */
  SIMPLE_MODEL?: string;
  SIMPLE_EFFORT?: string;
  /** The soft landing's model once a paid home's budget is used, over src/plans.ts LIGHT_MODEL. */
  LIGHT_MODEL?: string;
  WEB_SEARCH_SOURCES?: string;
  /** "on" has a small model read the emails the rules can't settle (src/mail-judge.ts), at most 200 a day per home. */
  MAIL_JUDGE?: string;
  /** admin.mjs's bearer token on the public URL, good only for its reads and the backfill; without it the public URL has no admin routes. */
  CLI_TOKEN?: string;
  /** Workers' rate limiter for admin calls on the public URL, keyed by the caller's IP; without it they're all refused. */
  ADMIN_RATE?: { limit(options: { key: string }): Promise<{ success: boolean }> };
  /** "on" lets the dashboard put a Mac in the owner's home (owner-code, bind-owner); set it only for that, then unset it. */
  ADMIN_OWNER_GRANT?: string;
  /** "on" lets a Mac sign itself out (POST /v1/account/sign-out) and shows Sign Out in its Settings; off by default. */
  ACCOUNT_SIGN_OUT?: string;
  ACCOUNT_STATE?: string;
  PC_SIGN_IN?: string;
  REQUEST_RECEIPTS?: string;
  LOCAL_MAC_RECEIPT_PAIR?: string;
  CLARIFICATION_REPLIES?: string;
  INVITE_REPLACEMENT_RECEIPTS?: string;
  /** "on" lets a locked owner's home with no passkey add one, for 30 minutes from the first add (src/approval-keys.ts). */
  APPROVAL_RECOVERY?: string;
  /** Eye tracking for testers: unset (owner only), "windows", or "buttons". */
  GAZE?: string;
  /** TV control for testers: unset (owner only) or "testers". */
  TV?: string;
  /** The beta's daily allowances in cents (src/spend.ts): each tester's home, and every tester's home together. */
  BETA_HOME_DAILY_CENTS?: string;
  BETA_DAILY_CENTS?: string;
  /** Agents at once per tier, as JSON over src/runs.ts's defaults, such as {"standard":4,"pro":6,"max":8,"owner":8}. */
  RUN_LIMITS?: string;
  /** "on" offers Home the Mail view (src/mail-desk.ts); unset, nothing about it shows or answers. */
  MAIL_VIEW?: string;
  /** "on" serves the shared threads, runs, issues and agents (src/core/, docs/core-protocol.md) to clients that ask for `core.v1`, "owner" in the owner's home alone; unset is off. */
  CORE?: string;
  /** "on", with CORE, lets a computer that only runs work join a home (src/runner-gate.ts); unset is off. */
  RUNNERS?: string;
  RUNNER_GATE?: DurableObjectNamespace<RunnerGate>;
  /** "on" lets the alarm start timed daily bots while Home is closed; otherwise a daily bot starts only on a visit to Bots. */
  BOT_SCHEDULES?: string;
  /** "off" keeps a Mac in app-only mode from giving typed Chat its Calendar, Reminders, Mail and Messages tools (src/app-tools.ts); otherwise they're on for a Mac that offers them. */
  APP_TOOLS?: string;
  /** "off" refuses speech from an app-only Mac, whatever it offers (src/app-voice.ts). */
  APP_VOICE?: string;
  /** "required" refuses an install that hasn't registered a device key (src/device-keys.ts); set it once every node sends one and today's installs have re-linked. */
  DEVICE_KEYS?: string;
  /** Screens (src/screens.ts): "on" turns them on, and "staging" only where ENVIRONMENT is "staging"; unset is off. Every session still needs a yes on the sending device. */
  SCREENS?: string;
  /** "staging" on remy-brain-staging; unset in production. */
  ENVIRONMENT?: string;
  BILLING_TEST?: string;
  BILLING_TEST_ACCOUNTS?: string;
  BILLING_SITE_URL?: string;
  /** The home's daily screen minutes, over src/screens.ts's DAILY_MINUTES. */
  SCREENS_DAILY_MINUTES?: string;
  /** A Cloudflare Realtime TURN key and its API token (secrets); without them screens get STUN alone. */
  TURN_KEY_ID?: string;
  TURN_KEY_API_TOKEN?: string;
  DEVICE_RELINK_UNTIL?: string;
  REMOTE_YES_HOMES?: string;
  REMOTE_YES_SPOKEN?: string;
  APPROVAL_KEYS?: string;
}

export type Asking = { type: "asking"; id: string; prompt?: unknown; kind?: unknown; app?: unknown; host?: unknown };
/** What the Home window sends about Remy's phone (docs/phone.md); src/phone/line.ts reads the rest of it. */
export type PhoneMessage = { type: "phone.get" | "phone.set" | "phone.ring" | "phone.call.shown" | "phone.call.get" | "phone.call.answer" | "phone.call.stop" | "phone.call.delete" | "phone.call.reply" | "phone.request.answer"; id: string };
export type ConfirmAnswer = { type: "confirm.answer"; id: string; yes: boolean; request?: string; action?: unknown; signature?: unknown; source?: unknown; quiet?: unknown; final?: unknown; speaker_verified?: unknown };
export type RemoteOutcome = "yes" | "no" | "expired" | "refused" | "approval_key_required";
export type RemoteHold = {
  step: RemoteStep & RemoteFields;
  identity: StopAction;
  run: string;
  job: Run;
  requester: WebSocket;
  target: WebSocket;
  busy: boolean;
  checks: Set<Promise<void>>;
  finish(outcome: RemoteOutcome): void;
};
export type CloudHold = { step: RemoteStep & RemoteFields; requester: WebSocket; run: string };

export type ClarificationSelection = { id: string; revision: number };
export type ClarificationScope = { install: string; generation: number; conn: string };
export type RecipientQuestion = NonNullable<Turn["recipient"]> & { node?: string; at: number; request: string };
export type ClarificationPrompt = ClarificationSelection & {
  scope: ClarificationScope; run: string; at: number; address: string; question: string; recipient?: RecipientQuestion;
};
export type RequestContext = {
  botLive?: () => boolean;
  clarificationScope: ClarificationScope | null; prompt?: ClarificationPrompt; confirmation?: string;
  voiceConfirmation?: string | null;
  /** The card he was looking at as he typed, by id (`request.card`); null when there wasn't exactly one. */
  card?: string | null;
  /** His spoken words, when they are for a thread. */
  heard?: Hearing;
  /** He was still saying "stop everything", so it stops nothing: he may go on to "stop everything but the trip". */
  halfHeard?: boolean;
  withdrawal?: {
    send?: SendApproval; remotes?: RemoteHold[]; jobs: Run[]; targets: SendApproval[];
    recipients?: Map<StopAction, Set<number>>; wholeSend?: boolean; unresolvedChat?: boolean; unresolvedContinuation?: boolean; clarifyExclusion?: string; clarifyRecipient?: boolean; proposals?: ProposalCheck[];
    resolve?: (results: Map<StopAction, StopAction | undefined>) => Map<Run | SendApproval, StopAction | undefined>;
    release?(): void;
  };
  /** `left`: its device is gone, so it ended without him stopping it. */
  admission?: { live(): boolean; left(): boolean; finish(): void }; started?: boolean;
};

type FeedReply = { item: string; text: string; /** The version of his own unsent reply this one is. */ saved?: number; /** He changed it on Home since. */ edited?: true; /** The one he saw and is sending something else over. */ over?: number; /** The emails of its conversation he has been shown. */ seen?: string[]; /** The message in Mail these words are, so it can't go from there too. */ key?: string };

export type ReceiptMessage = { type: "request.reserve" | "request.status" | "request.stop" | "request.result_ack"; id?: unknown; request: unknown; run?: unknown };

export type Inbound =
  | ReceiptMessage
  | GitHubMessage
  | WhoopMessage
  | { type: "hello"; capabilities?: unknown; device?: unknown; remote_requester?: unknown; pc_join_issuer?: unknown; tools: NodeTool[]; time_zone?: string; appOnly?: boolean; screen?: boolean; runs?: boolean; phone?: boolean; tv?: boolean; tv_paired?: boolean; onboarded?: boolean; screens?: unknown }
  | { type: "request.resume"; id: string }
  | { type: "resume.run"; id: string; offer: string; source?: unknown }
  | { type: "clarification.retire"; clarification: unknown }
  | { type: "request"; id: string; text: string; card?: unknown; clarification?: unknown; voice_confirmation?: unknown; apps?: string[]; via?: "voice" | "typed"; receipt?: true; reserve?: unknown; quiet?: boolean; final?: boolean; looking_at?: unknown; aside?: unknown; place?: unknown; time_zone?: unknown }
  | { type: "voice.turns"; turns: unknown }
  | { type: "weather.get"; id: string }
  | { type: "result"; id: string } & NodeResult
  | Asking
  | { type: "stop"; run?: string }
  | { type: "push.register"; token?: unknown; env?: unknown }
  | { type: "device.relink" }
  | { type: "history.get"; id: string; before?: string; limit?: number; conversation?: string }
  | { type: "history.delete"; id: string; turns?: string[]; conversation?: string }
  | { type: "apps.list"; id: string; removal_history?: boolean }
  | { type: "apps.catalog"; id: string; query?: string; category?: string; cursor?: string; limit?: number; ready?: boolean }
  | { type: "apps.connect"; id: string; slug: string; add?: boolean }
  | { type: "apps.remove"; id: string; slug: string; key: string }
  | { type: "apps.disconnect"; id: string; slug: string }
  | { type: "scan.status"; id: string }
  | { type: "scan.retry"; id: string; scan: string }
  | { type: "feed.get"; id: string; kinds?: string[]; retry?: true; contacts?: boolean; mail?: boolean; check?: true }
  | PhoneMessage
  | CoreInbound
  | RunnerInbound
  | { type: "bots.get"; id: string }
  | { type: "bots.change"; id: string; command: unknown }
  | { type: "feed.act"; id: string; item: string; action: "reply" | "done" | "snooze" | "rsvp" | "mute" | "teach"; until?: number; answer?: "yes" | "no" | "maybe"; /** For teach: whether this email needs him; null takes his answer back. */ needs?: boolean | null; /** The invite as its row showed it when he pressed Accept. */ shown?: InviteShown }
  | { type: "feed.draft"; id: string; items: string[]; explicit?: true }
  | { type: "feed.detail"; id: string; item: string; /** Read it again: someone has written since. */ fresh?: true }
  | { type: "feed.find"; id: string; query: string }
  | MailRequest
  | { type: "feed.send"; id: string; replies: FeedReply[] }
  | { type: "feed.review"; id: string; reply: FeedReply }
  | { type: "feed.review.cancel"; id: string; ticket: string }
  | { type: "feed.submit"; id: string; replies: (FeedReply & { ticket?: string })[] }
  | { type: "feed.mutes"; id: string }
  | { type: "feed.unmute"; id: string; app: string; sender: string; /** The mailbox to forget what he taught about this sender in, instead of a mute. */ taught?: string }
  | { type: "quick.pin"; id: string; text: string; pinned: boolean }
  | { type: "quick.remove"; id: string; text: string }
  | { type: "hosted.settings"; id: string; paused?: boolean; expect?: number }
  | { type: "usage.get"; id: string }
  | { type: "billing.open"; id: string; action: "checkout" | "portal" | "site"; plan?: Offer["plan"]; interval?: Offer["interval"] }
  | { type: "place.set"; id: string; place: Place }
  | { type: "place.mac"; place: unknown }
  | ConfirmAnswer
  | { type: "memory.list"; id: string; query?: string; limit?: number }
  | { type: "memory.remember"; id: string; text: string }
  | { type: "memory.update"; id: string; fact: string; text: string }
  | { type: "memory.forget"; id: string; ids?: string[] | "all"; about?: string; confirmChats?: true }
  | { type: "memory.learning"; id: string; on: boolean }
  | { type: "calendar.get"; id: string; from: number; to: number; check_today?: true; also?: { from: number; to: number }; open?: true; prep?: "later"; year?: true; retry?: true }
  | { type: "calendar.create" | "calendar.update" | "calendar.delete"; id: string; event: Record<string, unknown>; dedupe?: boolean; key?: string; recheck?: boolean; manual_key?: string; seen?: string[] }
  | { type: "activity.undo"; id: string; activities: string[] }
  | { type: "did.get"; id: string; before?: number; agent?: string }
  | { type: "calendar.show"; id: string; calendar: string; shown: boolean }
  | { type: "calendar.find"; id: string; query: string }
  | Rsvp
  | EventAsk
  | { type: "tasks.get"; id: string }
  | { type: "run.review"; id: string; run: string; keep: boolean; receipt?: true; activity?: string }
  | { type: "tasks.create" | "tasks.update"; id: string; task: Record<string, unknown>; dedupe?: boolean; key?: string }
  | { type: "tasks.complete"; id: string; task: Record<string, unknown>; done: boolean }
  | { type: "suggestions.get"; id: string; shape?: number }
  | { type: "suggestion.act"; id: string; suggestion?: string; rule?: string; action: "accept" | "dismiss" | "snooze" | "never"; until?: number; mail_action?: unknown }
  | { type: "suggestion.feedback"; id: string; suggestion: string; less: "rule" | "kind" | null }
  | { type: "catchup.get"; id: string; suggestion: string }
  | { type: "task.errand"; id: string; task: WindowTask }
  | { type: "task.errand.cancel"; id: string; task: string }
  | { type: "task.help"; id: string; task: WindowTask; step?: boolean }
  | { type: "suggestions.settings"; id: string; on?: boolean; brief_at?: string; kinds?: Record<string, boolean>; unmute?: string | string[]; mute?: string | string[] }
  | { type: "devices.link"; id: string; pc_sign_in?: boolean }
  | { type: "devices.list"; id: string }
  | { type: "device.remove"; id: string; device: string }
  | { type: "device.nickname"; id: string; target: "device" | "runner"; device: string; nickname: string | null; was: string | null }
  | { type: "runners.invite"; id: string }
  | { type: "runners.remove"; id: string; runner: string }
  | { type: "devices.join.answer"; id: string; join: string; fingerprint: string; allow: boolean; source?: unknown; endorse?: { nonce?: unknown; signature?: unknown } }
  | ScreenMessage;

/** Screen setup between two devices (src/screens.ts, docs/node-protocol.md). */
export type ScreenMessage =
  | { type: "screen.devices.get"; id: string }
  | { type: "screen.pair" | "screen.unpair"; id: string; device: string }
  | { type: "screen.join"; session: string }
  | { type: "screen.answer"; session: string; yes: boolean }
  | { type: "screen.signal"; session: string; sdp?: unknown; candidate?: unknown; proof?: unknown }
  | { type: "screen.state"; session: string; state: string; reason?: string; layout_id?: string }
  | { type: "screen.stop"; session?: string };

/** An answer to an invite, pressed in the calendar. */
export interface Rsvp {
  type: "event.rsvp"; id: string; event: string; answer: "yes" | "no" | "maybe";
  /** The invite as he saw it when he pressed, which Google is checked against. Without it, the last calendar read is what counts. */
  shown?: Omit<InviteShown, "from"> & { series?: string };
  /** With `shown`: this event, or every one in its series. */
  scope?: "one" | "all";
}

/** What an invite's row says when he presses Accept; `from` is its organizer's id. */
export interface InviteShown { title: string; start?: number; end?: number; all_day?: boolean; from?: string }

/** `core`: it negotiated `core.v1`; `coreLogs`: the thread and issue logs its window shows; `runner`: its id as a runner, once it negotiated `runner.v1`; `line`: a phone call with Remy; `phoneWindow`: it asked about Remy's phone. */
export interface Attachment {
  device: string; line?: boolean; phoneWindow?: boolean; bots?: boolean; github?: boolean; partials?: boolean;
  /** Its Home lists recent mail, so every whole feed it gets carries it. */ digest?: boolean;
  core?: boolean; /** It shows him what waits for him in the core. */ coreAlerts?: boolean; /** It also reminds him, at the time. */ coreReminders?: boolean; coreLogs?: string[];
  runner?: string; timeZone: string; locationTimeZone?: string; ipPlace?: Place; macPlace?: Place; appOnly?: boolean; screen: boolean;
  windowLayout?: boolean; remyViews?: boolean; mailActions?: boolean; updateInventory?: string; fed?: { at: number; contacts: boolean; mail: boolean };
  scanProgress?: boolean; localSpeech?: boolean; itemSpeech?: boolean; offerAlerts?: boolean; consentTiers?: boolean; typingVerify?: boolean;
  home?: string; install?: string; checked?: number; suggestions?: boolean; runs?: boolean; phone?: boolean; tv?: boolean; tvPaired?: boolean;
  node?: string; conn?: string; kind?: Kind; name?: string; at?: number; cancels?: boolean; remote?: boolean; remoteRequester?: boolean; pcJoinIssuer?: boolean;
  requestReceipts?: boolean; receiptsRequired?: boolean; receiptsPipeline?: boolean; clarificationReplies?: boolean; voiceConfirmations?: boolean; receiptGeneration?: number;
  keyed?: boolean; registeredKey?: string; proven?: string; registered?: Kind; share?: { send: boolean; view: boolean };
  /** `appVoice`: an app-only Mac that may speak its requests (src/app-voice.ts). */ appVoice?: boolean;
  /** `did`: it asked for the record of what was done, so it hears of changes to it. */ did?: boolean;
  /** `talk`: where what he says goes while the window works with threads (src/core/said.ts). */ talk?: Aim;
  /** `appTools`: the Mac tools an app-only Mac offered Chat, already cut to the allowed ones (src/app-tools.ts). */ appTools?: string[];
}

/** A spoken request on its way to `thread`, or whose answer from there is still to come. `run` is the name its reply carries, once it was let in. */
export interface Hearing {
  key: string; said: string; thread: string; abort: AbortController; node: string; conn?: string; run?: string;
  /** Set until its words reach the thread. `turn` comes once what he said before has, and `next` lets go what he says after. */
  waits: boolean; turn: Promise<void>; next(): void;
  /** Once it has been answered. */
  told?: Promise<unknown>;
}
export interface ReceiptWork { abort: AbortController; conn?: string; node?: string; close?: () => void }
/** Who the shared core works for while no window is open. */
export interface Seat { home: string; install?: string; timeZone: string }
/** `work` names the request for jarvis-keys. A yes that goes on with a request keeps its name. */
export interface RunBudget { handoff: boolean; steps: number; work?: string }
export interface MacProposal { identity: StopAction; resolved?: Promise<StopAction | undefined>; retired?: boolean; busy?: "press" | "send" }
export interface ProposalCheck { target: Run | SendApproval; proposal: MacProposal; wait?: Promise<StopAction | undefined> }
/** `queued`: it waits for a place and has no slot yet. `wake` has it look again. `waited`: it got its place that way. */
export interface Run extends Addressable {
  queued?: boolean; waited?: boolean; wake?: () => void; slot: number; turn: Turn; status: Status; dispatched?: number; replaced?: boolean; stopped?: boolean; quiet?: boolean;
  from?: string; node?: string; alone?: ReturnType<typeof setTimeout>; outlives?: boolean; left?: true; on: Set<string>; asking?: boolean; archive?: true;
  approval?: SendApproval; afterSend?: string; checks?: Set<Promise<void>>; interrupted?: InterruptedDraft; proposed?: AppAction; proposing?: MacProposal;
}

export interface SendApproval extends StopAction {
  id: string; node: string; action: AppAction; receipt?: string;
  preparing?: StopAction;
  requester?: WebSocket; batches?: ReturnType<typeof bulkArguments>; blockedRecipients?: Set<number>;
  batch?: { args: string; count: number; used: boolean };
  checks: Set<Promise<void>>; dispatched?: boolean; withdrawn?: boolean; confirmed?: string; refresh?: string; partial?: string; unconfirmed?: string;
}

/** Where an action the home runs itself reports: whose apps it uses, the run card's step, its receipt, and the run's stop. */
export interface Local {
  home?: string; /** The request's own apps, so its calls are noted as its steps. */ apps?: ComposioApps;
  status?: (step: string) => void; receipt?: (item: ActivityItem) => void; did?: (entry: rows.Row) => void;
  signal?: AbortSignal; canDispatch?: () => boolean; approval?: SendApproval;
  /** Updates a receipt the window already shows, such as one now undone. */ updated?: (item: ActivityItem) => void;
  /** Where he said yes. */ window?: WebSocket;
}

export type RunnerPlace = { repo: string; branch: string; base: string };
/** What the home remembers of an install that connected: its name and kind, when it first joined, and when it was last online. */
export type Seen = { name: string; nickname?: string; kind?: Kind; computer?: string; at: number; seen?: number };
/** A join as the minting device is asked it, with what it signs to endorse the new install's approval key when there's one (D-1). */
export type JoinOffer = JoinAsk & { approval?: { nonce: string; expires: number; key_sha256: string; fingerprint: string } };
/** One of a home's devices as the window lists it (docs/node-protocol.md): `id` is its install token's SHA-256. */
export type HomeDevice = { id: string; nickname?: string; kind?: Kind; name: string; computer?: string; linked_at: number; online: boolean; seen_at?: number; this?: true };

export type SavedCleanup = {
  node: string;
  prompt: string;
  action: AppAction;
  run: { id: string; label: string; slot: number; budget?: RunBudget; /** What he asked, for a restart that loses the card. */ asked?: Pick<OpenChat, "turn" | "repeats" | "changed"> };
  confirm: { id: string; at: number; sent: Record<string, unknown> };
  contested: boolean;
};

/** A request waiting on an app's sign-in, and the connection it came from. */
export interface Resume { slug: string; request: string; conn: string; turn: string; at: number; offer?: string; name?: string; account?: string }
/** A task as the window sends it: its id, and its words, which are data from his task list and never his request. */
export type WindowTask = { id?: unknown; title?: unknown; notes?: unknown; due?: unknown; due_all_day?: unknown };

export type GoogleConnectSource = Exclude<ConnectScanSource, "outlook">;
export type ConnectCallback = { attempt: string; account: string | null; status: string | null };
export type ConnectResult = "verified" | "failed" | "repeat" | undefined;
export type SignIn = { slug: string; result: "failed" | "repeat"; account?: string; key?: string };
export type ConnectBinding = { account: string; started: number; node: string; conn: string };
export type ConnectAttempt = ConnectBinding & { nonce: string };
export type ConnectOwner = ConnectBinding & { generation: string; connection_key?: string };
/** A session as storage keeps it. */
export interface ScreenRecord { started: number; expires: number; turn: string[]; ended?: boolean }

export type PendingConfirm = {
  id: string; at: number; sent?: Record<string, unknown>; cloud?: CloudHold; busy?: boolean; withdrawn?: boolean; answers?: Set<string>;
  recipient?: string[]; requestedTo?: string; display?: string; mailbox?: string; continued?: boolean; following?: StopAction["following"];
  draftRecipient?: string[]; group?: ReturnType<typeof intendedGroup>;
  stopAction?: StopAction; send?: SendApproval; possibleRecipients?: string[][]; editSpan?: StopAction["editSpan"];
  mac?: { request: string; reminder: string; reminded: boolean; tier?: NodeResult["consent_tier"]; consentTiers?: boolean; mailScope?: MailScope; outlookSource?: string };
};

export type CallEntry = { conn?: string; node?: string; resolve: (result: NodeResult) => void; lost: (error: string) => NodeResult; asking: (message: Asking) => void; remote?: true };

export type WindowMessage = Exclude<
  Inbound,
  ReceiptMessage | { type: "hello" | "request" | "request.resume" | "resume.run" | "clarification.retire" | "task.errand.cancel" | "result" | "asking" | "stop" | "voice.turns" | "push.register" | "device.relink" | "place.mac" } | CoreInbound | RunnerInbound | PhoneMessage | MailRequest | ScreenMessage
>;
