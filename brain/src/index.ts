import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import type OpenAI from "openai";
import { type AgentInputItem, assistant, Runner, setTracingDisabled, system, user } from "@openai/agents";
import { affirmative, type BrainEnv, buildAgent, cacheable, clock, type NodeLink, type NodeResult, type NodeTool, REMY_MAC, type RunStatus, type Status, Turn } from "./agent.ts";
import { type ActivityItem, type AppAction, asksFirst, ComposioApps, ComposioError, receipt, settle, unknownOutcome } from "./apps.ts";
import { activity, type Ask, Calendar, CALENDAR_APPS, localDay, nextDay, Refusal, REMY_DELETE_EVENT, startOfDay, Undos } from "./calendar.ts";
import { Catalog, type CatalogPage, type CatalogRequest } from "./catalog.ts";
import { type Execute, Feed, type FeedItem, type Kept, type Proof, replyRequest, rsvpRequest, SOURCES } from "./feed.ts";
import { Quick } from "./quick.ts";
import { ACCOUNT, type InstallAdmin, OWNER, route, sha256 } from "./homes.ts";
import { untrusted } from "./untrusted.ts";
import { gazeFeatures, gazeNote } from "./gaze.ts";
import { Accounts } from "./accounts.ts";
import { admin, type AdminVia, api, type ApiDeps } from "./api.ts";
import { Inbox } from "./inbox.ts";
import { type Extract, promiseReader } from "./promises.ts";
import { type Budget, keysClient, keysFetch, type KeysEnv, limitReply, type ModelStats } from "./keys.ts";
import { caps, type CallRefusal, INGEST_CENTS_PER_CHAR, type Refusal as SpendRefusal, type Service, Spend } from "./spend.ts";
import { itemText, type Memory, mentionsForgotten, SECRETS, SqlMemory } from "./memory.ts";
import { SupermemoryMemory } from "./supermemory.ts";
import { REMY_DELETE_TASK, TASK_APPS, Tasks } from "./tasks.ts";
import { messagingNote } from "./tools/messages.ts";
import { masked } from "./tools/phone.ts";
import { spoken } from "./tools/web-search.ts";
import { Transcript } from "./transcript.ts";
import { homePlace, Weather, WEATHER, weatherNote } from "./weather.ts";
import { simpleAnswer, simpleLane } from "./simple.ts";
import { errorClass, isRequestId, type Milestone, recording, RequestStats, type TurnFilter, TurnLog, type TurnRow, turnRow, type TurnSummary } from "./requests.ts";
import { checkedRun, goal, windowCheck } from "./done.ts";
import { allowed, brief, briefDue, type Candidate, candidates, nextCheck, readsFeed, Suggestions } from "./suggest.ts";
import { type Control, control, freeSlot, listed, runLabel, runLimit, type Tier } from "./runs.ts";
import { builtUndo, fmt, isBulk, REMY_BULK, REMY_BULK_UNDO, REMY_UNDO, runBulk, undoBulk } from "./bulk.ts";
import { KINDS, REMY_UNSUBSCRIBE, runUnsubscribe, type Scan, scanInbox, type Unsubscribe, unsubscribeTargets } from "./cleanup.ts";
import type { Cleanup, UndoOffer } from "./tools/inbox.ts";

setTracingDisabled(true);

interface Env extends KeysEnv, BrainEnv {
  HOME: DurableObjectNamespace<Home>;
  DIRECTORY: DurableObjectNamespace<Directory>;
  MODEL: string;
  /** jarvis-keys' InstallAdmin entrypoint (service binding): admits installs on sign-in and revokes them on removal. */
  KEYS_ADMIN?: InstallAdmin;
  /** Composio's project key; without it there are no cloud apps. */
  COMPOSIO_API_KEY?: string;
  /** Supermemory's key; without it memory is the home's SQLite facts alone. */
  SUPERMEMORY_API_KEY?: string;
  /** The brain's own address, where a browser lands after connecting an app. */
  BRAIN_URL?: string;
  /** The model and reasoning effort for the simple-ask lane (src/simple.ts). */
  SIMPLE_MODEL?: string;
  SIMPLE_EFFORT?: string;
  /** admin.mjs's bearer token on the public URL, good only for its reads and the backfill; without it the public URL has no admin routes. */
  CLI_TOKEN?: string;
  /** Workers' rate limiter for admin calls on the public URL, keyed by the caller's IP; without it they're all refused. */
  ADMIN_RATE?: { limit(options: { key: string }): Promise<{ success: boolean }> };
  /** "on" lets the dashboard put a Mac in the owner's home (owner-code, bind-owner); set it only for that, then unset it. */
  ADMIN_OWNER_GRANT?: string;
  /** Eye tracking for testers: unset (owner only), "windows", or "buttons". */
  GAZE?: string;
  /** The beta's daily allowances in cents (src/spend.ts): each tester's home, and every tester's home together. */
  BETA_HOME_DAILY_CENTS?: string;
  BETA_DAILY_CENTS?: string;
  /** Agents at once per tier, as JSON over src/runs.ts's defaults, such as {"standard":4,"pro":6,"max":8,"owner":8}. */
  RUN_LIMITS?: string;
}

/** Node → brain. */
type Inbound =
  | { type: "hello"; device: string; tools: NodeTool[]; time_zone?: string; screen?: boolean; runs?: boolean; phone?: boolean; tv?: boolean; onboarded?: boolean }
  | { type: "request"; id: string; text: string; apps?: string[]; via?: "voice" | "typed"; looking_at?: unknown; aside?: unknown }
  | { type: "weather.get"; id: string }
  | { type: "result"; id: string } & NodeResult
  | { type: "stop"; run?: string }
  | { type: "history.get"; id: string; before?: string; limit?: number; conversation?: string }
  | { type: "history.delete"; id: string; turns?: string[]; conversation?: string }
  | { type: "apps.list"; id: string }
  | { type: "apps.catalog"; id: string; query?: string; category?: string; cursor?: string; limit?: number; ready?: boolean }
  | { type: "apps.connect"; id: string; slug: string }
  | { type: "apps.disconnect"; id: string; slug: string }
  | { type: "feed.get"; id: string; kinds?: string[] }
  | { type: "feed.act"; id: string; item: string; action: "reply" | "done" | "snooze" | "rsvp" | "mute"; until?: number; answer?: "yes" | "no" | "maybe" }
  | { type: "feed.draft"; id: string; items: string[] }
  | { type: "feed.detail"; id: string; item: string }
  | { type: "feed.send"; id: string; replies: { item: string; text: string }[] }
  | { type: "feed.mutes"; id: string }
  | { type: "feed.unmute"; id: string; app: string; sender: string }
  | { type: "quick.pin"; id: string; text: string; pinned: boolean }
  | { type: "quick.remove"; id: string; text: string }
  | { type: "place.set"; id: string; place: Place }
  | { type: "place.mac"; place: Place }
  | { type: "confirm.answer"; id: string; yes: boolean }
  | { type: "memory.list"; id: string; query?: string; limit?: number }
  | { type: "memory.update"; id: string; fact: string; text: string }
  | { type: "memory.forget"; id: string; ids?: string[] | "all"; about?: string }
  | { type: "memory.learning"; id: string; on: boolean }
  | { type: "calendar.get"; id: string; from: number; to: number }
  | { type: "calendar.create" | "calendar.update" | "calendar.delete"; id: string; event: Record<string, unknown> }
  | { type: "calendar.show"; id: string; calendar: string; shown: boolean }
  | { type: "event.rsvp"; id: string; event: string; answer: "yes" | "no" | "maybe" }
  | { type: "tasks.get"; id: string }
  | { type: "run.review"; id: string; run: string; keep: boolean }
  | { type: "tasks.create" | "tasks.update"; id: string; task: Record<string, unknown> }
  | { type: "tasks.complete"; id: string; task: Record<string, unknown>; done: boolean }
  | { type: "suggestions.get"; id: string; shape?: number }
  | { type: "suggestion.act"; id: string; suggestion?: string; rule?: string; action: "accept" | "dismiss" | "snooze" | "never"; until?: number }
  | { type: "suggestion.feedback"; id: string; suggestion: string; less: "rule" | "kind" | null }
  | { type: "suggestions.settings"; id: string; on?: boolean; brief_at?: string; kinds?: Record<string, boolean>; unmute?: string | string[] };

/** A place as the Home window shows it: from the Mac, a guess from the connection's IP, or one the person set. */
interface Place { city: string; region?: string; country: string; lat: number; lon: number; tz?: string; source?: "mac" | "ip" | "set" }

/** The connection's device, from its hello, its home's name, and the install token its model calls bill to (none: the brain's own). Its tool list is too big for an attachment, so it lives in storage. */
/** `suggestions`: the window asked for this suggestion shape (`suggestions.get {shape: 2}`), so it gets `suggestion` pushes. */
/** `runs`: the node runs several agent runs at once, each with its own cursor; without it a new request stops the one in progress. */
/** `checked`: when jarvis-keys last admitted its install. */
interface Attachment { device: string; timeZone: string; screen: boolean; home?: string; install?: string; checked?: number; suggestions?: boolean; runs?: boolean; phone?: boolean; tv?: boolean }

/** One request the brain is working on. `replaced`: a newer request took over, so it ends without a word; `quiet`: a spoken stop already answered for it. */
interface Run { id: string; request: string; label: string; slot: number; started: number; turn: Turn; status: Status; replaced?: boolean; quiet?: boolean }

/** Where an action the home runs itself reports: whose apps it uses, the run card's step, its receipt, and the run's stop. */
interface Local { home?: string; /** The request's own apps, so its calls are noted as its steps. */ apps?: ComposioApps; status?: (step: string) => void; receipt?: (item: ActivityItem) => void; signal?: AbortSignal; /** Updates a receipt the window already shows, such as one now undone. */ updated?: (item: ActivityItem) => void }

const HISTORY_ITEMS = 30;
/** The conversation is dropped an hour after the last request. */
const HISTORY_TTL_MS = 60 * 60 * 1000;
const CALL_TIMEOUT_MS = 30_000;
/** How long a run waits for another run to finish in the app it needs, and how often it looks. */
const APP_WAIT_MS = 3 * 60 * 1000;
const APP_POLL_MS = 1000;
/** Steps that act on whatever has focus or sits at a point in an app: after another run worked there, they need a fresh look, not a replay. */
const WHERE_IT_IS = new Set(["click", "double_click", "right_click", "type_text", "press_key", "hotkey", "scroll", "set_value", "invoke_menu", "drag"]);
const NODE_TOOLS = "nodeTools";
/** He hands the request to an agent: the Mac then shows the agent cursor while it works. */
const HANDOFF = /\bagents?\b|\bin the background\b/i;
/** Set only by the Worker on a connection it routed: the install token to bill, and the home's name. */
const BILLING = "x-remy-billing";
const HOME = "x-remy-home";
/** Set only by the Worker: the connection's city-level place, from Cloudflare's IP location. */
const PLACE = "x-remy-place";
/** A read of the inbox this recent is reused, so a narrower plan ("just the promotions") doesn't read it all again. */
const SCAN_FRESH_MS = 10 * 60 * 1000;
/** A confirm the person doesn't answer in this long is dropped. */
const CONFIRM_TTL_MS = 5 * 60 * 1000;
/** How many entries the Memory page gets when it doesn't say. */
const MEMORY_PAGE = 200;
/** The calendar a window gets before it has asked for a range: a week from today. */
const CALENDAR_DAYS = 7;
/** A run with no finished step for this long is shown as stuck. */
const STUCK_MS = 90_000;
/** How many feed items one feed.draft drafts. */
const DRAFTS_AT_ONCE = 10;
/** Window messages beyond the shipped set that this brain handles, pushed once after `ready` so the window shows only buttons that work. */
const FEATURES = ["feed.detail", "event.rsvp", "suggestion.feedback", "run.review"];
/** A home whose node hasn't connected for this long gets no more proactive checks until it does. */
const CHECKS_IDLE_MS = 7 * 24 * 60 * 60 * 1000;
/** How long one proactive check may take before the alarm gives up on it and schedules the next. */
const CHECK_TIMEOUT_MS = 2 * 60 * 1000;
/** How long one feed send, or one check of whether it posted, may take before its outcome counts as unknown. */
const SEND_TIMEOUT_MS = 20_000;
const APP_NAMES: Record<string, string> = { gmail: "Gmail", slack: "Slack" };
/** The routes the Directory answers over HTTP (src/api.ts). */
/** How many paid-service calls a home takes from the Directory at once; any it hasn't used by midnight UTC are lost. */
const CALL_BLOCK = 10;
/** What the window and the agent hear when a home's paid-service calls for the day are used up. */
const CALLS_REFUSED = {
  home: "You've reached today's limit for your connected apps and memory. It resets at midnight UTC.",
  service: "Remy's daily limit for the beta has been reached. It resets at midnight UTC.",
};
/** How fast a node may send Home-window messages and requests: a burst, refilled at a steady rate. */
const RATES = { window: { burst: 60, perMinute: 60 }, request: { burst: 10, perMinute: 12 } };
/** What a node hears when it sends faster than RATES. */
const TOO_FAST = "Too many requests at once. Try again in a moment.";
const DIRECTORY_ROUTES = /^\/(v1\/account$|v1\/account\/redeem$|v1\/feedback$|v1\/crash-reports$)/;
/** The rate limiter's key for a caller: its IPv4 address, or the /64 its IPv6 address is in, since one client holds a whole /64. */
export function limitKey(ip: string): string {
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (mapped) return mapped[1];
  if (!ip.includes(":")) return ip;
  const [head, tail = ""] = ip.toLowerCase().split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = ip.includes("::") ? [...left, ...Array(Math.max(8 - left.length - right.length, 0)).fill("0"), ...right] : left;
  return `${groups.slice(0, 4).map((group) => group.replace(/^0+(?=.)/, "")).join(":")}::/64`;
}

/** How often a connected install is checked with jarvis-keys again, so a revocation there closes its socket. */
const RECHECK_MS = 5 * 60 * 1000;

/** jarvis-keys' answer for an install token: 200, or the status it refused it with. */
const installStatus = (env: Env) => async (token: string): Promise<number> => {
  const reply = await keysFetch(env)(new Request(`${env.KEYS_URL}/v1/usage`, { headers: { authorization: `Bearer ${token}` } }));
  await reply.body?.cancel();
  return reply.status;
};

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const { pathname } = url;
    if (pathname === "/") return new Response("Remy brain\n");
    if (pathname === "/v1/apps/connected") {
      const name = url.searchParams.get("home") ?? "";
      if (name === OWNER || ACCOUNT.test(name) || /^install:[0-9a-f]{64}$/.test(name)) await env.HOME.get(env.HOME.idFromName(name)).appsConnected(url.searchParams.get("key") ?? "");
      return new Response("<!doctype html><meta charset=utf-8><title>Remy</title><p style=\"font:16px -apple-system,sans-serif;margin:3em\">Connected. You can close this tab.</p>",
        { headers: { "content-type": "text/html; charset=utf-8" } });
    }
    const directory = env.DIRECTORY.get(env.DIRECTORY.idFromName("directory"));
    if (pathname.startsWith("/admin/")) {
      const { success } = (await env.ADMIN_RATE?.limit({ key: limitKey(request.headers.get("cf-connecting-ip") ?? "") })) ?? { success: false };
      if (!success) return Response.json({ error: "rate_limited" }, { status: 429, headers: { "retry-after": "60" } });
      return directory.admin(request, "cli");
    }
    if (DIRECTORY_ROUTES.test(pathname)) return directory.fetch(request);
    if (pathname !== "/v1/node") return new Response("Not found\n", { status: 404 });
    const home = (name: string) => env.HOME.get(env.HOME.idFromName(name));
    const found = await route(request, { checkInstall: installStatus(env), directory: { home: (install) => directory.home(install) } });
    if ("refused" in found) return new Response(`${found.reason}\n`, { status: found.refused });
    const headers = new Headers(request.headers);
    headers.set(BILLING, found.install);
    headers.set(HOME, found.home);
    headers.delete(PLACE);
    const cf = request.cf as { city?: string; region?: string; country?: string; latitude?: string; longitude?: string; timezone?: string } | undefined;
    if (cf?.latitude && cf.longitude) {
      headers.set(PLACE, JSON.stringify({ city: cf.city, region: cf.region, country: cf.country, lat: Number(cf.latitude), lon: Number(cf.longitude), tz: cf.timezone }));
    }
    return home(found.home).fetch(new Request(request, { headers }));
  },
};

/**
 * The owner's dashboard (the remy-admin Worker) reaches the admin routes only through this entrypoint, bound by
 * service binding: nothing from the internet can call it, so the binding is what authenticates the caller.
 */
export class BrainAdmin extends WorkerEntrypoint<Env> {
  async fetch(request: Request): Promise<Response> {
    if (!new URL(request.url).pathname.startsWith("/admin/")) return new Response("Not found\n", { status: 404 });
    return this.env.DIRECTORY.get(this.env.DIRECTORY.idFromName("directory")).admin(request, "binding");
  }
}

/**
 * Which home each install belongs to, by the SHA-256 of its token, and the
 * invited accounts (src/accounts.ts); what testers send the owner
 * (src/inbox.ts); and Composio's app catalog, one copy for every home.
 */
export class Directory extends DurableObject<Env> {
  private readonly sql = this.ctx.storage.sql;
  private readonly apps = new Catalog(this.sql, this.env.COMPOSIO_API_KEY);
  private readonly accounts = new Accounts(this.sql);
  private readonly inbox = new Inbox(this.sql);
  private readonly spend = new Spend(this.sql);
  private readonly requests = new RequestStats(this.sql, (home) => this.accounts.revoked(home));

  home(install: string): string | null {
    return this.accounts.home(install);
  }

  /** Whether a home may make another model call today, holding `hold` cents of its day when it may; the refusal when it may not. */
  spendCheck(home: string, hold = 0): SpendRefusal | undefined {
    return this.spend.check(home, caps(this.env), hold);
  }

  /** Adds what one model call cost to a home's day, and gives back the `hold` its check took at `heldAt`. */
  spendCharge(home: string, cents: number, hold = 0, heldAt = Date.now()): void {
    this.spend.settle(home, cents, hold, heldAt);
  }

  /** Takes up to `count` of a home's calls to a paid service for today (src/spend.ts). */
  callsTake(home: string, service: Service, count: number): { granted: number; refused?: CallRefusal } {
    return this.spend.take(home, service, count, caps(this.env));
  }

  /** A home's request started, worked in an app, ended, or reached a funnel milestone (src/requests.ts). */
  runStarted(home: string, request: string): void {
    this.requests.started(home, request);
  }

  runWorking(home: string, request: string, app: string): void {
    this.requests.working(home, request, app);
  }

  requestRecorded(home: string, row: TurnSummary): void {
    this.requests.recorded(home, row);
  }

  milestone(home: string, kind: Milestone): void {
    this.requests.milestone(home, kind);
  }

  /** Sign-in, feedback and crash reports from Macs (src/api.ts). */
  async fetch(request: Request): Promise<Response> {
    return (await api(request, this.deps())) ?? new Response("Not found\n", { status: 404 });
  }

  /** The owner's admin routes (src/api.ts), from the dashboard over BrainAdmin or from admin.mjs on the public URL. */
  admin(request: Request, via: AdminVia): Promise<Response> {
    return admin(request, this.deps(), via);
  }

  private deps(): ApiDeps {
    return {
      checkInstall: installStatus(this.env),
      accounts: this.accounts,
      inbox: this.inbox,
      cliToken: this.env.CLI_TOKEN,
      ownerGrant: this.env.ADMIN_OWNER_GRANT === "on",
      usage: () => this.spend.usage(caps(this.env)),
      admission: this.env.KEYS_ADMIN,
      signOut: (home) => this.env.HOME.get(this.env.HOME.idFromName(home)).signOut(),
      requests: {
        stats: this.requests,
        list: (home, filter) => this.env.HOME.get(this.env.HOME.idFromName(home)).turnList(filter) as Promise<TurnSummary[]>,
        get: (home, id) => this.env.HOME.get(this.env.HOME.idFromName(home)).turn(id) as Promise<TurnRow | null>,
        spend: (since) => this.spend.history(since),
      },
      wipe: (home) => this.env.HOME.get(this.env.HOME.idFromName(home)).wipe(home),
    };
  }

  catalog(request: CatalogRequest, statuses: Record<string, "connected" | "needs_auth" | "error">): Promise<CatalogPage> {
    return this.apps.page(request, statuses);
  }
}

/**
 * One home: its conversation, its connected devices and its agent runs. A
 * node that runs several at once gets up to its tier's limit side by side,
 * and voice steers them ("stop the desk one", "how's the booking going"); a
 * correction ("no, not that one") replaces the newest. With any other node a
 * new request stops the run in progress.
 */
export class Home extends DurableObject<Env> {
  private calls = new Map<string, (result: NodeResult) => void>();
  /** Feed items whose reply is being sent, so a second tap can't send it again. */
  private sending = new Set<string>();
  /** The runs going now, by request id. */
  private runs = new Map<string, Run>();
  /** Which run each waiting run is waiting for to leave the app it needs, by request id. */
  private waits = new Map<string, string>();
  /** The last history append, which the next one waits for. */
  private historyWrites: Promise<void> = Promise.resolve();
  private pending?: string;
  /** The run that stopped to ask `pending`, whose label and colour its approval carries on. */
  private pendingRun?: { label: string; slot: number };
  private pendingAction?: AppAction;
  /** The confirm the Home window shows for `pending`, and when it was asked. */
  private pendingConfirm?: { id: string; at: number };
  private readonly facts = new SqlMemory(this.ctx.storage.sql);
  private readonly transcript = new Transcript(this.ctx.storage.sql);
  private readonly feed = new Feed(this.ctx.storage.sql, (work) => this.ctx.waitUntil(work));
  private readonly calendar = new Calendar(this.ctx.storage.sql);
  private readonly tasks = new Tasks(this.ctx.storage.sql);
  private readonly undos = new Undos(this.ctx.storage.sql);
  /** The receipt each delete the window asked about gets once it's approved. */
  private readonly receipts = new WeakMap<AppAction, Ask["receipt"]>();
  private readonly weather = new Weather(this.ctx.storage);
  private readonly quick = new Quick(this.ctx.storage.sql);
  private readonly suggestions = new Suggestions(this.ctx.storage.sql);
  private readonly turns = new TurnLog(this.ctx.storage.sql);
  /** Set once its storage is being deleted, so a request still ending can't write a row back. */
  private wiped = false;
  private memory?: { home: string; store: Memory };
  /** Supermemory writes still running after their reply, which a wipe waits for before it erases the namespace. */
  private readonly memoryWrites = new Set<Promise<unknown>>();
  /** Counts the window's deletes, so a run that was answering meanwhile keeps nothing it captured before. */
  private deletions = 0;
  /** The last read of the Gmail inbox, until a bulk change or an undo makes it stale. */
  private inboxScan?: { at: number; scan: Scan };
  /** The paid-service calls this home holds from the Directory for today (`metered`). */
  private allowances = new Map<Service, { day: string; left: number }>();
  /** The Directory take in flight for each service, which calls that find the allowance empty wait on together. */
  private refills = new Map<Service, Promise<CallRefusal | undefined>>();

  /** The home's memory: Supermemory over the SQLite facts when there's a key, the facts alone otherwise. */
  private memoryFor(home: string | undefined): Memory {
    if (!this.env.SUPERMEMORY_API_KEY || !home) return this.facts;
    if (this.memory?.home !== home) {
      this.memory = { home, store: new SupermemoryMemory(this.facts, this.env.SUPERMEMORY_API_KEY, home, (work) => this.deferMemory(work), this.metered("supermemory", home)) };
    }
    return this.memory.store;
  }

  private deferMemory(work: Promise<unknown>): void {
    this.memoryWrites.add(work);
    const done = () => { this.memoryWrites.delete(work); };
    work.then(done, done);
    this.ctx.waitUntil(work);
  }

  /**
   * The home's forecast, shared by the window and voice. Pushed without an id whenever it's recomputed,
   * and on a new connection when `always`.
   */
  private async forecast(ws: WebSocket, always: boolean) {
    const timeZone = ((ws.deserializeAttachment() ?? {}) as Partial<Attachment>).timeZone ?? "America/Los_Angeles";
    const { forecast, fresh } = await this.weather.get(await homePlace(this.ctx.storage), timeZone);
    if (forecast && (fresh || always)) ws.send(JSON.stringify({ type: "weather", ...forecast }));
    return forecast;
  }

  /**
   * The home's Composio apps, or undefined without a key. A sign-in lands on /v1/apps/connected, which tells the Home window.
   * Its calls are metered unless `metered` is false, which only a disconnect uses, so a capped home can still revoke an app.
   */
  private async apps(home: string | undefined, metered = true): Promise<ComposioApps | undefined> {
    if (!this.env.COMPOSIO_API_KEY || !home) return undefined;
    let key = await this.ctx.storage.get<string>("appsKey");
    if (!key) await this.ctx.storage.put("appsKey", (key = crypto.randomUUID()));
    const callback = this.env.BRAIN_URL ? `${this.env.BRAIN_URL}/v1/apps/connected?home=${encodeURIComponent(home)}&key=${key}` : undefined;
    return new ComposioApps(this.env.COMPOSIO_API_KEY, home, {
      get: () => this.ctx.storage.get<string>("composioSessionAll"),
      put: (id) => (id ? this.ctx.storage.put("composioSessionAll", id) : this.ctx.storage.delete("composioSessionAll").then(() => {})),
    }, metered ? this.metered("composio", home) : undefined, callback);
  }

  /** A sign-in finished in the browser: push the fresh app list to the Home window. */
  async appsConnected(key: string): Promise<void> {
    if (!key || key !== (await this.ctx.storage.get<string>("appsKey"))) return;
    console.log(JSON.stringify({ event: "apps_connected" }));
    this.feed.invalidate();
    this.calendar.invalidate();
    this.tasks.invalidate(undefined, true);
    for (const ws of this.ctx.getWebSockets()) {
      const apps = await this.apps(((ws.deserializeAttachment() ?? {}) as Partial<Attachment>).home);
      if (apps) ws.send(JSON.stringify({ type: "apps", apps: await apps.list() }));
    }
  }

  /** Only the Worker reaches a home, after it has checked the connection. */
  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response("WebSocket only\n", { status: 426 });
    for (const old of this.ctx.getWebSockets()) old.close(4000, "replaced by a new connection");
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ install: request.headers.get(BILLING) ?? undefined, home: request.headers.get(HOME) ?? undefined, checked: Date.now() } satisfies Partial<Attachment>);
    const home = request.headers.get(HOME);
    if (home) await this.ctx.storage.put("homeName", home);
    if (home === OWNER) await this.ctx.storage.delete("nodeTokenHash");
    const place = request.headers.get(PLACE);
    if (place) await this.ctx.storage.put("placeIp", { ...JSON.parse(place), source: "ip" });
    return new Response(null, { status: 101, webSocket: client });
  }

  /** Finds his promises in what he sent, billed like his requests to the connected Mac's install; none while no Mac is connected. */
  private promiseReader(home: string | undefined): Extract | undefined {
    const ws = this.ctx.getWebSockets()[0];
    if (!ws) return undefined;
    const { install } = (ws.deserializeAttachment() ?? {}) as Partial<Attachment>;
    return (said) => promiseReader(keysClient(this.env, install, undefined, undefined, this.budget(home)), this.env.MODEL)(said);
  }

  /** The home's daily allowance for its model calls, kept by the Directory (src/spend.ts). The owner's is never checked, only counted. */
  private budget(home: string | undefined): Budget | undefined {
    if (!home) return undefined;
    const directory = this.env.DIRECTORY.get(this.env.DIRECTORY.idFromName("directory"));
    return {
      check: async (hold) => (home === OWNER ? undefined : (await directory.spendCheck(home, hold)) as SpendRefusal | undefined),
      charge: (cents, hold, checkedAt) => {
        const held = home === OWNER ? 0 : hold;
        if (cents || held) this.ctx.waitUntil(directory.spendCharge(home, cents, held, checkedAt));
      },
    };
  }

  /** The owner's dashboard reads this home's requests through the Directory's admin routes. */
  turnList(filter: TurnFilter): TurnSummary[] {
    return this.wiped ? [] : this.turns.list(filter);
  }

  turn(id: string): TurnRow | null {
    return this.wiped ? null : this.turns.get(id);
  }

  /** Tells the Directory about a request in the background; nothing it throws, even before its promise, can fail the request. */
  private tell(call: (directory: ReturnType<Env["DIRECTORY"]["get"]>) => Promise<unknown>): void {
    this.ctx.waitUntil(Promise.resolve().then(() => call(this.env.DIRECTORY.get(this.env.DIRECTORY.idFromName("directory")))).catch(() => {}));
  }

  /** Keeps one request's row here and counts it in the Directory. */
  private recordTurn(home: string | undefined, row: TurnRow): void {
    if (this.wiped || !isRequestId(row.id)) return;
    this.turns.add(row);
    if (home) this.tell((directory) => directory.requestRecorded(home, { ...row, steps: row.steps.length }));
  }

  /**
   * `fetch` for one of the home's paid services, which takes one of its metered calls first (src/spend.ts) and
   * refuses once the home's or the beta's day is used up. Calls are taken from the Directory CALL_BLOCK at a time.
   * A DELETE only removes the home's own data, so it is never refused: a capped home can still forget.
   */
  private metered(service: Service, home: string): typeof fetch {
    return async (input, init) => {
      if (init?.method === "DELETE") return fetch(input, init);
      for (;;) {
        const day = new Date().toISOString().slice(0, 10);
        const held = this.allowances.get(service);
        if (held?.day === day && held.left > 0) {
          held.left--;
          const body = init?.body;
          if (service === "supermemory" && init?.method === "POST" && typeof body === "string" && String(input).endsWith("/document")) {
            this.ctx.waitUntil(this.env.DIRECTORY.get(this.env.DIRECTORY.idFromName("directory")).spendCharge(home, body.length * INGEST_CENTS_PER_CHAR));
          }
          return fetch(input, init);
        }
        let refill = this.refills.get(service);
        if (!refill) {
          const directory = this.env.DIRECTORY.get(this.env.DIRECTORY.idFromName("directory"));
          refill = directory.callsTake(home, service, CALL_BLOCK).then(({ granted, refused }) => {
            this.allowances.set(service, { day, left: granted });
            return refused as CallRefusal | undefined;
          }).finally(() => this.refills.delete(service));
          this.refills.set(service, refill);
        }
        const refused = await refill;
        if (refused && !this.allowances.get(service)?.left) {
          console.error(JSON.stringify({ event: "calls_refused", service, reason: refused }));
          throw new Refusal(refused === "beta_service_limit" ? CALLS_REFUSED.service : CALLS_REFUSED.home);
        }
      }
    };
  }

  /**
   * Whether one more message of `kind` fits the home's rate (RATES); a bucket refills at its rate. The buckets live in
   * storage, so a hibernated Home doesn't wake with them full.
   */
  private async allow(kind: keyof typeof RATES): Promise<boolean> {
    const now = Date.now();
    const { burst, perMinute } = RATES[kind];
    const buckets = (await this.ctx.storage.get<Partial<Record<keyof typeof RATES, { tokens: number; at: number }>>>("rateBuckets")) ?? {};
    const bucket = buckets[kind] ?? { tokens: burst, at: now };
    bucket.tokens = Math.min(burst, bucket.tokens + ((now - bucket.at) / 60_000) * perMinute);
    bucket.at = now;
    const allowed = bucket.tokens >= 1;
    if (allowed) bucket.tokens--;
    await this.ctx.storage.put("rateBuckets", { ...buckets, [kind]: bucket });
    return allowed;
  }

  /** Its account was revoked: close its nodes, which then reconnect to the sign-in step. */
  async signOut(): Promise<void> {
    for (const ws of this.ctx.getWebSockets()) ws.close(4003, "signed out");
  }

  /**
   * Its account was removed: signs it out and deletes everything it holds, its Composio accounts and Supermemory
   * namespace first and then all of its storage (conversation, facts, feed, calendar, settings). Throws, with the
   * storage kept, when Composio or Supermemory refuses, so the admin's revoke can be run again.
   */
  async wipe(home: string): Promise<void> {
    this.wiped = true;
    await this.signOut();
    for (const run of this.runs.values()) run.turn.abort.abort();
    await (await this.apps(home, false))?.disconnectAll();
    this.memory = undefined;
    while (this.memoryWrites.size) await Promise.allSettled([...this.memoryWrites]);
    if (this.env.SUPERMEMORY_API_KEY) await new SupermemoryMemory(this.facts, this.env.SUPERMEMORY_API_KEY, home, (work) => this.deferMemory(work)).erase();
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    console.log(JSON.stringify({ event: "home_wiped" }));
  }

  /**
   * Whether jarvis-keys still admits this connection's install and the Directory still binds it to this home, asked
   * again once it was last asked RECHECK_MS ago, so an install revoked there or unbound here loses its cloud apps too. A refused one is closed and goes back to the sign-in step;
   * an unreachable jarvis-keys keeps it. Every connection the Worker routes carries its install.
   */
  private async admitted(ws: WebSocket): Promise<boolean> {
    const attachment = (ws.deserializeAttachment() ?? {}) as Partial<Attachment>;
    if (!attachment.install) return true;
    if (attachment.checked === undefined) {
      ws.serializeAttachment({ ...attachment, checked: Date.now() });
      return true;
    }
    if (Date.now() - attachment.checked < RECHECK_MS) return true;
    let status: number;
    let bound: string | null = null;
    try {
      status = await installStatus(this.env)(attachment.install);
      if (status === 200) bound = await this.env.DIRECTORY.get(this.env.DIRECTORY.idFromName("directory")).home(await sha256(attachment.install));
    } catch {
      return true;
    }
    if (status === 401 || status === 403 || (status === 200 && bound !== attachment.home)) {
      ws.close(4003, "signed out");
      return false;
    }
    if (status === 200) ws.serializeAttachment({ ...(ws.deserializeAttachment() as Partial<Attachment>), checked: Date.now() });
    return true;
  }

  async alarm(): Promise<void> {
    const at = (await this.ctx.storage.get<number>("historyAt")) ?? 0;
    if (Date.now() - at >= HISTORY_TTL_MS) await this.ctx.storage.delete(["history", "historyAt"]);
    const check = await this.ctx.storage.get<number>("checkAt");
    if (check !== undefined && check <= Date.now()) {
      for (const ws of this.ctx.getWebSockets()) await this.admitted(ws);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error("check timed out"), { name: "TimeoutError" })), CHECK_TIMEOUT_MS); });
      await Promise.race([this.suggest(), late])
        .catch((error) => console.error(JSON.stringify({ event: "suggest_failed", error: error instanceof Error ? error.name : "error" })))
        .finally(() => clearTimeout(timer));
    }
    await this.schedule();
  }

  /** One alarm serves both the chat's expiry and the next proactive check, whichever comes first. */
  private async schedule(): Promise<void> {
    const historyAt = await this.ctx.storage.get<number>("historyAt");
    const timeZone = await this.ctx.storage.get<string>("timeZone");
    const seenAt = await this.ctx.storage.get<number>("seenAt");
    const now = Date.now();
    const active = this.ctx.getWebSockets().length > 0 || (seenAt !== undefined && now - seenAt < CHECKS_IDLE_MS);
    let check: number | undefined;
    try {
      check = timeZone && active ? nextCheck(now, timeZone, this.suggestions.settings()) : undefined;
    } catch {
      check = undefined;
    }
    await this.ctx.storage.put("checkAt", check ?? Number.MAX_SAFE_INTEGER);
    const next = Math.min(historyAt === undefined ? Infinity : historyAt + HISTORY_TTL_MS, check ?? Infinity);
    if (Number.isFinite(next)) await this.ctx.storage.setAlarm(next);
  }

  /** One proactive check: the rules over the feed, and the morning brief once its time has come. New suggestions go to the connected node. */
  private async suggest(): Promise<void> {
    const settings = this.suggestions.settings();
    if (!settings.on) return;
    const now = Date.now();