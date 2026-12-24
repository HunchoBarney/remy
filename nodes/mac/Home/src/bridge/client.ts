import { cacheWeather, cachedWeather } from "@/lib/weather"
import { clock } from "@/lib/clock"
import { shownDetail } from "@/lib/detail"
import { inviteKey, rsvpTarget, type Invite } from "@/lib/invite"
import { addNewer, keepAnswering, replyOf } from "@/lib/reply"
import { stepWords } from "@/lib/tool-words"
import type { FoundEvent, BotCommand, BotSnapshot, WaitingOn } from "./types"
import { ContactDirectory } from "./contacts"
import { MailLoader } from "./mail-loader"
import { forgetWords, Words } from "./words"
import { PHONE_FEATURE, PhoneLine } from "./phone"
import { toast } from "sonner"
import type { NewerMail, ReplyBase, SourceCheck, TaughtSender } from "./types"
import { active, added, belongsTo, cleanBrief, feedSources, readChecks, retainedApps, withoutPrep, withoutRemoved, type Attempt, type Check, type Removal } from "./connections"
import { clearSnapshot, freshParts, homeKey, readSnapshot, writeSnapshot, type Snapshot, type SnapshotPart } from "./snapshot"
import type { Answer, MailRow, Part, Weather, Task, TaskList, ActivityItem, AgendaItem, BillingAction, BillingStatus, Bridge, CalEvent, CalendarSource, CatalogApp, CatalogCategory, Confirm, ConnectError, ConnectedApp, Connection, Did, SignIn, Device, DeviceState, DeviceLinkError, Fact, FeedItem, Inbound, MailActionKind, Outbound, PlanUsage, Place, ProactiveSettings, QuickAction, Run, ScanFrame, Settings, Suggestion, Catchup, Errand, Turn, VoiceState, Tv, TvBrand, TvPairState, Travel } from "./types"

type Write = Outbound extends infer T ? (T extends { id: string } ? Omit<T, "id"> & { id?: string } : never) : never
export const DRAFT_BATCH = 10
/** How many finished steps a run keeps for Chat to show. */
const RUN_STEPS = 4
const FEED_DETAIL_PREFIX = "feed-detail-"
const FEED_CHECK_PREFIX = "feed-check-"
const MAIL_SEARCH_PREFIX = "mail-search-"
const EVENT_SEARCH_PREFIX = "event-search-"
const MAIL_APPS = new Set(["gmail", "outlook"])
/** Messages that carry mail, which a mailbox that was lost can no longer show. */
const LOST_MAIL = new Set<Inbound["type"]>(["feed", "feed.detail", "feed.found", "suggestion", "suggestions"])
export const feedDetailTarget = (itemId: string) => FEED_DETAIL_PREFIX + itemId
type UnavailableFeedDetail = { item: FeedItem; reason: "missing" | "outdated" | "disconnected" }
const unavailableFeedDetailReasons = new Map<string, UnavailableFeedDetail["reason"]>([
  ["That item has gone; refresh the feed.", "missing"],
  ["That Gmail card is out of date. Refresh Inbox and choose an email again.", "outdated"],
  ["That Gmail mailbox isn't connected. Refresh Inbox to see mail from connected accounts.", "disconnected"],
])

export interface RemyState {
  homeGeneration: number
  loaded: { history: boolean; memory: boolean; node: boolean; apps: boolean; feed: boolean; place: boolean; activity: boolean; tasks: boolean }
  apps: ConnectedApp[]
  connectingApps: Record<string, Attempt>
  removing: string[]
  hiddenNotices: string[]
  checks: Check[]
  /** This home's devices, pushed whenever one joins or is removed. */
  devices: Device[] | null
  /** What each device is playing and its volume, by Device.id or "tv". Proposed; only sent with the device.control feature. */
  deviceStates: Record<string, DeviceState>
  /** The newest code for adding a device, or why there isn't one. */
  deviceCode: { code: string; url: string; expires_at: number } | { error: DeviceLinkError } | null
  feed: FeedItem[]
  /** Feed items hidden during their Undo window, by id, with the time each snoozes until. */
  snoozed: Record<string, number>
  /** The newest mail in every connected mailbox, all kinds, or null until the brain first sends it. */
  mail: MailRow[] | null
  /** His inbox holds more than `mail` lists. */
  mailMore: boolean
  /** What searching Gmail for `query` found: rows in the order to show, or null until it answers. */
  mailSearch: { query: string; rows: MailRow[] | null; failed?: true } | null
  eventSearch: { query: string; rows: FoundEvent[] | null; accounts?: string[]; failed?: true } | null
  /** The calendar accounts the Brain's last search could use, which stands until a later search says otherwise. */
  eventAccounts: string[] | null
  /** Search results he has opened, so their cards stay open while the search changes. */
  foundEvents: FoundEvent[]
  /** Answers to invites, by `inviteKey`: on their way to Google, or sent without Google saying they landed. */
  answers: Record<string, { answer: Answer; scope: "one" | "all"; state: "sending" | "unconfirmed" }>
  /** Mail he opened from a search, kept so its card can fill in while the search moves on. */
  foundMail: MailRow[]
  bots?: BotSnapshot
  waitingOn?: WaitingOn[]
  updates: string[]
  unavailableFeedDetails: Record<string, UnavailableFeedDetail>
  partial: string[]
  /** Apps whose first read is still running; Home gets the feed again as each lands. */
  reading: string[]
  place: Place | null
  weather: Weather | null
  link: { name?: string; error?: ConnectError; url?: string; at: number } | null
  connection: Connection
  /** When the Mac next tries Remy's servers, while it can't reach them. */
  retryAt: number | null
  voice: { state: VoiceState; level: number; partial: string; said?: string[] }
  turns: Turn[]
  moreHistory: boolean
  loadingHistory: boolean
  facts: Fact[]
  memorySearch: { query: string; facts: Fact[] } | null
  learning: boolean
  confirms: Confirm[]
  runs: Run[]
  agenda: AgendaItem[]
  activity: ActivityItem[]
  /** The brain's record of what Remy and its bots did, newest first, as far back as he has looked; null until it arrives, and with a brain that keeps none. */
  did: { items: Did[]; more: boolean } | null
  suggestions: Suggestion[]
  /** The latest connection scan, while the brain reports one. */
  scan: ScanFrame | null
  /** What each opened catch-up card found, by suggestion id. */
  catchups: Record<string, Catchup>
  /** What each opened errand task's lookup found, by task id. */
  errands: Record<string, Errand>
  /** Leave-by for today's next events with a place, by event id. */
  travel: Record<string, Travel>
  suggestionsUsed: number
  proactive: ProactiveSettings | null
  quick: QuickAction[]
  paused: boolean
  calendar: { from: number; to: number; calendars: CalendarSource[]; events: CalEvent[]; loading: boolean; checkedAt?: number; incomplete?: string[]; conflicting?: boolean } | null
  /** `unseen` when it couldn't be read and not all of these days were read before. */
  calendarGrid: (NonNullable<RemyState["calendar"]> & { unseen?: boolean }) | null
  mutes: { app: string; id: string; name: string }[]
  taught: TaughtSender[]
  tasks: { lists: TaskList[]; tasks: Task[] } | null
  catalog: { query: string; category: string; apps: CatalogApp[]; total: number; next?: string; categories: CatalogCategory[]; loading: boolean } | null
  settings: Settings | null
  appOnly: boolean
  /** The Fire TV setup card: what the latest scan has found, and the latest pairing attempt. */
  tv: { found: Tv[]; scanning: boolean; pairing: { host: string; name?: string; brand?: TvBrand; state: TvPairState; length?: number; message?: string } | null }
  /** This home's plan this month; null for a beta tester or the owner, who have no plan. */
  usage: PlanUsage | null
  billing: BillingStatus | null
  /** The latest usage.notice or usage.paused, for the toast or the plan sheet; at tells one arrival from the next. */
  planEvent: { kind: "notice" | "paused"; resets_at: number; at: number } | { kind: "spending"; percent: number; key: string; resets_at: number; at: number } | null
  /** Window messages beyond the base set that the brain says it handles; controls for the rest stay hidden. */
  features: string[]
  errors: Record<string, string>
  writing: Record<string, boolean>
  readonly composerDraft: string
  replyEdits: Record<string, string>
  /** Which of his own replies each edit was made from. */
  replyBases: Record<string, ReplyBase>
  /** What has come into the conversation of a card he is answering, and what he has been shown of it. */
  newerMail: Record<string, NewerMail>
  /** When each target's latest write was answered with ok. */
  sent: Record<string, number>
  /** Parts shown from the saved Home that the brain hasn't sent again yet, with when it last sent each. */
  stale: Partial<Record<SnapshotPart, number>>
  /** The Mac has sent its own reminders or events again this open, so those count as fresh while the brain's half is still the saved one. */
  macFresh: Partial<Record<"tasks" | "calendar", true>>
}

const initial: RemyState = {
  homeGeneration: 0,
  loaded: { history: false, memory: false, node: false, apps: false, feed: false, place: false, activity: false, tasks: false },
  apps: [],
  connectingApps: {},
  removing: [],
  hiddenNotices: [],
  checks: [],
  devices: null,
  deviceStates: {},
  deviceCode: null,
  feed: [],
  snoozed: {},
  mail: null,
  mailMore: false,
  mailSearch: null,
  eventSearch: null,
  eventAccounts: null,
  foundEvents: [],
  answers: {},
  foundMail: [],
  updates: [],
  unavailableFeedDetails: {},
  partial: [],
  reading: [],
  place: null,
  weather: null,
  link: null,
  connection: "connecting",
  retryAt: null,
  voice: { state: "standby", level: 0, partial: "" },
  turns: [],
  moreHistory: false,
  loadingHistory: false,
  facts: [],
  memorySearch: null,
  learning: true,
  confirms: [],
  runs: [],
  agenda: [],
  activity: [],
  did: null,
  suggestions: [],
  scan: null,
  suggestionsUsed: 0,
  catchups: {},
  errands: {},
  travel: {},
  proactive: null,
  quick: [],
  paused: false,
  catalog: null,
  calendar: null,
  calendarGrid: null,
  mutes: [],
  taught: [],
  tasks: null,
  settings: null,
  appOnly: false,
  tv: { found: [], scanning: false, pairing: null },
  usage: null,
  billing: null,
  planEvent: null,
  features: [],
  errors: {},
  writing: {},
  composerDraft: "",
  replyEdits: {},
  replyBases: {},
  newerMail: {},
  sent: {},
  stale: {},
  macFresh: {},
}

let seq = 0

/** A list a message replaces, or the one Home already has when the message leaves it out, so a partial push never empties a list or breaks a .length. */
const list = <T,>(next: T[] | undefined, kept: T[]) => (Array.isArray(next) ? next : kept)
const appRequestId = () => crypto.getRandomValues(new Uint32Array(4)).join("-")
type AppList = Extract<Inbound, { type: "apps"; apps: ConnectedApp[] }>
const listed = (message: Extract<Inbound, { type: "apps" }>): message is AppList => Array.isArray(message.apps)
const nextId = () => `ui-${Date.now().toString(36)}-${(seq++).toString(36)}`
const HOME_SCOPED = /^((request|stop|undo)$|(feed|apps|tasks?|calendar|event|suggestions?|history|memory|catchup|travel|run|bots|did)\.)/

/** How long Home says Connecting before a connection that has already failed once shows as Offline. */
const CONNECT_MS = 5_000
/** How long the first connection may take with no failure reported before Home says Offline anyway. It took 7 s on a real Mac. */
const FIRST_CONNECT_MS = 20_000
/** How often, at most, the Home on screen is saved for the next open. */
const SAVE_MS = 500
/** Requests that may change something in an app, where asking again after a timeout could do it twice. */
const SENT_WRITES = new Set<string>(["feed.send", "feed.act", "confirm.answer", "calendar.create", "calendar.update", "calendar.delete", "event.rsvp", "suggestion.act", "tasks.create", "tasks.update", "tasks.complete"])
/** How long an action waits for its answer before it says so. */
const ANSWER_MS = 15_000
/** Longer than Remy takes to read an invite, answer it and check, so it isn't offered again while Google may still take the first. */
export const RSVP_WAIT_MS = 60_000
/** How long a snoozed row can be brought back before the brain is told. */
const SNOOZE_UNDO_MS = 6_000
/** How long Connect waits for an app's sign-in page. The brain asks the app service several things first, each allowed 60 s. */
const CONNECT_ANSWER_MS = 90_000
/** How long Home waits for a feed the brain said is on its way before it asks again. */
const FEED_LATE_MS = 45_000
/** When Home checks again after an app couldn't be read; the last one is the last, so an open window never polls. */
const FEED_RETRIES_MS = [35_000, 2 * 60_000, 10 * 60_000]
const SEND_UNCONFIRMED = "Sending wasn't confirmed. Check the app before sending again."

function homeChanged(previous: Settings | null, next: Settings) {
  if (!previous) return false
  if (previous.epoch && previous.epoch !== next.epoch) return true
  if (previous.account_key) return previous.account_key !== next.account_key
  return !next.account_key && !previous.epoch && Boolean(previous.account?.home) && previous.account?.home !== next.account?.home
}

function wholeMacPart(message: Inbound, calendar: RemyState["calendar"]) {
  if (message.type === "tasks" && message.part === "mac" && Array.isArray(message.tasks) && Array.isArray(message.lists)) return "tasks"
  if (message.type === "calendar" && message.part === "mac" && Array.isArray(message.events) && Array.isArray(message.calendars)
      && (!calendar || (calendar.from === message.from && calendar.to === message.to))) return "calendar"
}

function billingUrl(action: BillingAction, url: string): boolean {
  try {
    const target = new URL(url)
    if (target.protocol !== "https:" || target.port || target.username || target.password) return false
    if (action === "site") return target.pathname === "/billing" && !target.search && /^#[A-Za-z0-9_-]{43}$/.test(target.hash)
    return target.hostname === (action === "checkout" ? "checkout.stripe.com" : "billing.stripe.com")
  } catch { return false }
}

export class RemyClient {
  readonly contacts = new ContactDirectory((message) => this.send(message))
  readonly mail = new MailLoader((message) => this.bridge.send(message), () => this.words)
  readonly phone = new PhoneLine((message) => this.send(message), () => this.key)
  state: RemyState = initial
  private listeners = new Set<() => void>()
  private pending = new Map<string, string>()
  private retiredConfirms = new Set<string>()
  private retiredRuns = new Set<string>()
  private removals = new Map<string, Removal>()
  private removed = new Set<string>()
  /** Mailboxes whose sign-in ended or that left the list of apps, by connection key; their mail isn't shown until they are back. */
  private lost = new Set<string>()
  /** The app of every mailbox any list of apps or any row has named, by connection key, so one that leaves is known to have left. */
  private known = new Map<string, string>()
  /** Each mailbox's opaque scope by its connection key, from feed rows, so a removal receipt can retire just that mailbox. */
  private mailboxes = new Map<string, { slug: string; mailKey: string }>()
  private inventoryScope = crypto.getRandomValues(new Uint32Array(4)).join("-")
  private connectTimer?: ReturnType<typeof setTimeout>
  private refreshAttempt = 0
  private updatesBlocked = false
  private updateInventory?: string
  private priorUpdateRequests = new Set<string>()
  private gmailUnlink?: string
  private appRemovals = new Set<string>()
  /** The place and start each travel.get asked about, so an answer is only used while the event still matches. */
  private travelAsked = new Map<string, { place: string; start: number }>()
  private feedDetailPreviews = new Map<string, FeedItem>()
  /** Snoozes waiting out their Undo window, by feed item. */
  private snoozes = new Map<string, { timer: ReturnType<typeof setTimeout>; notice: string | number }>()
  private writes = new Map<string, (message?: Inbound) => void>()
  /** The write each invite's last answer went out as, by `inviteKey`. */
  private rsvpWrites = new Map<string, string>()
  /** The title of a found event to read again. */
  private again?: string
  /** Lets go of the bots read in flight, so the next connection can ask again instead of waiting out its timer. */
  private dropBotsRead?: () => void
  private lateAdds = new Set<string>()
  private sending = new Set<string>()
  private sentReplies = new Set<string>()
  private unsureReplies = new Set<string>()
  private reviewed = new Set<string>()
  private reviewRequests = new Map<string, string>()
  private reviewReceipts = new Map<string, { remaining?: Set<string>; retryable: boolean }>()
  private billingPending = new Map<string, BillingAction>()
  private awaitingHello = false
  private connectionTimer?: ReturnType<typeof setTimeout>
  /** The first connection has outlasted CONNECT_MS without failing, so its first failure shows at once. */
  private connectingLong = false
  private historyUpdates?: Set<string>
  private deletedTurns = new Set<string>()
  private search?: { id: string; query: string }
  private browsing?: string
  private scanAsk?: string
  private rescanned?: number
  private tvAsk?: string
  private tvChange?: { id: string; value: boolean | "forget" }
  private linking?: string
  /** Calendar and tasks arrive in two halves, the Mac's and the brain's; Home shows them merged. */
  private calParts: Partial<Record<Part, { calendars: CalendarSource[]; events: CalEvent[] }>> = {}
  private gridParts: typeof this.calParts = {}
  /** Which halves the open grid read has brought; `gridParts` may also hold kept ones. */
  private gridArrived = new Set<Part>()
  /** The days he has seen, kept while the app runs so they stay readable offline. */
  private seenDays = { spans: [] as [number, number][], calendars: [] as CalendarSource[], events: [] as CalEvent[] }
  private todayRead?: { id: string; mac: boolean; brain: boolean; incomplete?: string[]; observed: CalEvent[] }
  private taskParts: Partial<Record<Part, { lists: TaskList[]; tasks: Task[] }>> = {}
  private unsubscribe = () => {}
  /** When the brain last sent each part, so the next open knows how old what it shows is. */
  private freshAt: Partial<Record<SnapshotPart, number>> = {}
  private waitingForMac = new Set<"calendar" | "tasks">()
  private macReads: Partial<Record<"calendar" | "tasks", { id: string; order: number }>> = {}
  private listOrder = 0
  private requested = new Map<string, number>()
  private displayed = new Map<string, number>()
  private saveTimer?: ReturnType<typeof setTimeout>
  private feedTimer?: ReturnType<typeof setTimeout>
  private feedRetry = 0
  private saved: unknown[] = []
  private onFreshFeed: ((fresh: boolean) => void)[] = []
  private feedWrites = new Set<string>()
  /** The card each request marks done, snoozes or mutes. */
  private feedActs = new Map<string, string>()
  private refreshOnSignIn = false
  /** The signed-in home's key the saved Home is read and written under; none means nothing is shown or saved. */
  private key = homeKey()
  /** What he typed and hasn't sent. Another home starts with new ones. */
  words = new Words(this.key)
  /** The last notice about his spending limit he pressed OK on. */
  private spendingSeen: string | null = null

  constructor(private bridge: Bridge) {
    this.state = { ...initial, appOnly: globalThis.window?.remyAppOnly === true, weather: cachedWeather(), ...this.restore(), ...this.typed() }
    if (this.key) {
      try {
        const ids = JSON.parse(localStorage.getItem(`remy.hidden.${this.key}`) ?? "[]")
        if (Array.isArray(ids)) this.state.hiddenNotices = ids.filter(id => typeof id === "string")
        this.spendingSeen = localStorage.getItem(`remy.spending.${this.key}`)
      } catch {}
    }
  }

  private typed() {
    const kept = this.words.all<{ text: string; base?: ReplyBase }>("reply:").filter(([, { text }]) => typeof text === "string")
    return {
      replyEdits: Object.fromEntries(kept.map(([id, { text }]) => [id, text])),
      replyBases: Object.fromEntries(kept.flatMap(([id, { base }]) => base ? [[id, base]] : [])),
      composerDraft: this.words.get<string>("chat") ?? "",
    }
  }

  /** Writes down the replies he is typing on Home as they change. */
  private keepReplies(was: Pick<RemyState, "replyEdits" | "replyBases">) {
    const { replyEdits, replyBases } = this.state
    for (const id of new Set([...Object.keys(was.replyEdits), ...Object.keys(replyEdits)])) {
      if (was.replyEdits[id] === replyEdits[id] && was.replyBases[id] === replyBases[id]) continue
      this.words.set("reply:" + id, replyEdits[id] === undefined ? undefined : { text: replyEdits[id], base: replyBases[id] })
    }
  }

  /** The last Home the brain confirmed, shown at once; every part stays stale until the brain sends it again. */
  private restore(): Partial<RemyState> {
    const snap = readSnapshot(Date.now(), new Date(clock()).setHours(0, 0, 0, 0), this.key)
    if (!snap) return {}
    const stale: RemyState["stale"] = {}
    for (const part of ["feed", "suggestions", "tasks", "calendar", "apps", "devices"] as const) {
      const at = snap[part]?.at
      if (at !== undefined) stale[part] = this.freshAt[part] = at
    }
    const merged = <T, K extends keyof T>(halves: Partial<Record<Part, T>>, keys: K[]) =>
      Object.fromEntries(keys.map((key) => [key, [halves.mac, halves.brain].flatMap((half) => (half?.[key] as unknown[]) ?? [])])) as { [P in K]: T[P] }
    if (snap.tasks) this.taskParts = snap.tasks.parts
    if (snap.calendar) this.calParts = snap.calendar.parts
    return {
      stale,
      loaded: { ...initial.loaded, feed: Boolean(snap.feed), tasks: Boolean(snap.tasks), apps: Boolean(snap.apps) },
      ...(snap.feed ? { feed: snap.feed.items, mail: snap.feed.mail ?? null, mailMore: snap.feed.more === true, partial: snap.feed.partial, checks: snap.feed.checks ?? [] } : {}),
      ...(snap.suggestions ? { suggestions: snap.suggestions.items, suggestionsUsed: snap.suggestions.used } : {}),
      ...(snap.tasks ? { tasks: merged(snap.tasks.parts, ["lists", "tasks"]) } : {}),
      ...(snap.calendar ? { calendar: { from: snap.calendar.from, to: snap.calendar.to, ...merged(snap.calendar.parts, ["calendars", "events"]), loading: false } } : {}),
      ...(snap.apps ? { apps: snap.apps.items } : {}),
      ...(snap.devices ? { devices: snap.devices.items } : {}),
    }
  }

  /** Keeps what the brain has confirmed for the next open, at most every SAVE_MS and only when a part changed. */
  private save() {
    const s = this.state
    if (!this.key) return
    const now = [s.feed, s.mail, s.partial, s.checks, s.suggestions, s.tasks, s.calendar, s.apps, s.devices]
    if (now.every((value, i) => value === this.saved[i])) return
    this.saved = now
    const at = this.freshAt
    const snap: Snapshot = { v: 2, key: this.key }
    if (at.feed) snap.feed = { at: at.feed, items: s.feed, ...(s.mail ? { mail: s.mail } : {}), ...(s.mailMore ? { more: true as const } : {}), partial: s.partial, checks: s.checks }
    if (at.suggestions) snap.suggestions = { at: at.suggestions, items: s.suggestions, used: s.suggestionsUsed }
    if (at.tasks) snap.tasks = { at: at.tasks, parts: this.taskParts }
    if (at.calendar && s.calendar) snap.calendar = { at: at.calendar, from: s.calendar.from, to: s.calendar.to, parts: this.calParts }
    if (at.apps) snap.apps = { at: at.apps, items: s.apps }
    if (at.devices && s.devices) snap.devices = { at: at.devices, items: s.devices }
    writeSnapshot(snap)
  }

  private markFresh(message: Inbound) {
    const parts = freshParts(message, this.state.calendar)
    const mac = wholeMacPart(message, this.state.calendar)
    if (mac && !this.state.macFresh[mac]) {
      this.set({ macFresh: { ...this.state.macFresh, [mac]: true } })
      if (this.waitingForMac.delete(mac)) parts.push(mac)
    }
    if (!parts.length) return
    const stale = { ...this.state.stale }
    for (const part of parts) {
      if ((part === "tasks" || part === "calendar") && stale[part] !== undefined && !this.state.macFresh[part] &&
          (part === "tasks" ? this.taskParts.mac?.tasks.length || this.taskParts.mac?.lists.length : this.calParts.mac?.events.length || this.calParts.mac?.calendars.length)) {
        this.waitingForMac.add(part)
        continue
      }
      this.freshAt[part] = Date.now()
      delete stale[part]
    }
    if (Object.keys(stale).length !== Object.keys(this.state.stale).length) this.set({ stale })
    if (parts.includes("feed")) this.onFreshFeed.splice(0).forEach((run) => run(true))
  }

  /**
   * A change to an item shown from the saved Home waits until the brain sends its part again, wherever it is pressed,
   * so nothing acts on an item that has gone or changed. The Mac's own reminders and events count once the Mac sent them again.
   */
  private heldForStale(message: Write) {
    const { stale, macFresh } = this.state
    const mac = (part: "tasks" | "calendar", id: string) =>
      Boolean(macFresh[part] && (part === "tasks" ? this.taskParts.mac?.tasks : this.calParts.mac?.events)?.some((item) => item.id === id))
    const held = (() => {
      switch (message.type) {
        case "feed.act": case "feed.send": return stale.feed !== undefined
        case "feed.draft": return Boolean(message.explicit) && stale.feed !== undefined
        case "suggestion.act": return stale.suggestions !== undefined
        case "tasks.update": return stale.tasks !== undefined && !mac("tasks", message.task.id)
        case "tasks.complete": return stale.tasks !== undefined && !mac("tasks", message.task)
        case "calendar.update": return stale.calendar !== undefined && !mac("calendar", message.event.id)
        case "calendar.delete": return stale.calendar !== undefined && !mac("calendar", typeof message.event === "string" ? message.event : message.event.id)
        // The brain compares `shown` with Google before it sends, so a saved row can only be refused
        case "event.rsvp": return message.shown ? this.state.connection !== "online" : stale.calendar !== undefined && !mac("calendar", message.event)
        default: return false
      }
    })()
    if (held) toast(this.state.connection === "offline" ? "This is from before Remy lost its connection. Try again once it's back." : "Remy is still refreshing this. Try again in a moment.", { id: "stale-held" })
    return held
  }

  /** Signed out: the saved Home goes, and so does everything from it on screen; the brain sends the next home's when it reconnects. */
  private forgetSaved() {
    this.words = forgetWords(this.words)
    this.cancelSignIns()
    this.holdMailUpdates()
    this.gmailUnlink = undefined
    this.appRemovals.clear()
    this.refreshOnSignIn = true
    this.closeCalendarGrid()
    this.seenDays = { spans: [], calendars: [], events: [] }
    this.todayRead = undefined
    this.resetConnections()
    this.contacts.clear(true)
    this.mail.clear()
    this.phone.clear()
    this.mailboxes.clear()
    this.lost.clear()
    this.known.clear()
    this.waitingRevision = -1
    this.cancelReads("load-feed")
    this.set({ bots: undefined, waitingOn: undefined })
    this.key = null
    clearSnapshot()
    clearTimeout(this.saveTimer)
    this.saveTimer = undefined
    clearTimeout(this.feedTimer)
    this.freshAt = {}
    this.waitingForMac.clear()
    this.taskParts = {}
    this.calParts = {}
    this.cancelReads("load-devices", "device-link")
    this.linking = undefined
    this.historyUpdates = undefined
    this.deletedTurns.clear()
    this.search = undefined
    this.beginComposerDraftEdit()
    this.travelAsked.clear()
    for (const { id } of this.state.confirms) this.retiredConfirms.add(id)
    for (const { id } of this.state.runs) this.retiredRuns.add(id)
    this.reviewRequests.clear()
    this.reviewReceipts.clear()
    this.reviewed.clear()
    this.macReads = {}
    this.requested.clear()
    this.again = undefined
    this.cancelReads("load-memory", "memory-search", "mail-search", "event-search", "event-again", "load-apps", "load-feed", "load-tasks", "load-calendar", "load-suggestions", "load-did", "earlier-did")
    for (const [id, target] of this.pending) {
      const confirmation = target === `confirm-${id}`
      if (confirmation) this.retiredConfirms.add(id)
      if (id.startsWith("home-") || this.feedWrites.has(id) || target.startsWith(FEED_DETAIL_PREFIX) || confirmation) {
        this.pending.delete(id)
        this.release(target)
      }
    }
    this.feedDetailPreviews.clear()
    this.dropSnoozes()
    this.onFreshFeed.splice(0).forEach((run) => run(false))
    this.sending.clear()
    this.sentReplies.clear()
    this.unsureReplies.clear()
    this.set({
      homeGeneration: this.state.homeGeneration + 1, settings: null, sent: {}, composerDraft: "", confirms: [], runs: [],
      catchups: {}, errands: {}, travel: {}, link: null,
      turns: [], moreHistory: false, loadingHistory: false, facts: [], memorySearch: null, learning: initial.learning, errors: {},
      feed: [], snoozed: {}, mail: null, mailMore: false, mailSearch: null, foundMail: [], eventSearch: null, eventAccounts: null, foundEvents: [], answers: {}, updates: [], partial: [], reading: [], mutes: [], taught: [], replyEdits: {}, replyBases: {}, newerMail: {}, unavailableFeedDetails: {},
      deviceCode: null, deviceStates: {}, features: this.state.features.filter((type) => type !== "devices.link"),
      did: null, suggestions: [], suggestionsUsed: 0, tasks: null, calendar: null, apps: [], devices: null, stale: {}, macFresh: {},
      loaded: { ...this.state.loaded, history: false, memory: false, feed: false, tasks: false, apps: false },
    })
    for (const [id, finish] of this.writes) if (id.startsWith("write-home-") || id.startsWith("card-home-")) finish()
    this.feedWrites.clear()
    this.feedActs.clear()
    this.lateAdds.clear()
  }

  start() {
    this.cancelSignIns()
    this.unsubscribe()
    this.unsubscribe = this.bridge.subscribe((message) => this.receive(message))
    this.awaitingHello = true
    if (this.state.connection === "connecting") this.waitForConnection()
    this.send({ type: "hello" })
  }

  private waitForConnection() {
    clearTimeout(this.connectionTimer)
    this.connectingLong = false
    const offline = () => {
      if (this.state.connection === "connecting" && !this.state.paused) this.set({ connection: "offline" })
    }
    this.connectionTimer = setTimeout(() => {
      if (this.state.retryAt !== null) return offline()
      this.connectingLong = true
      this.connectionTimer = setTimeout(offline, FIRST_CONNECT_MS - CONNECT_MS)
    }, CONNECT_MS)
  }

  /** Try again while Remy's servers are out of reach: the Mac connects now and starts its waits over. */
  reconnect() {
    this.set({ retryAt: Date.now() })
    this.send({ type: "reconnect" })
  }

  /** Asks for a fresh code to add a device with; the answer replaces the last one. */
  linkDevice() {
    if (this.state.connection !== "online" || !this.state.features.includes("devices.link")) return
    if (this.linking && this.pending.has(this.linking)) return
    this.set({ deviceCode: null })
    this.linking = "device-link-" + nextId()
    this.send({ type: "devices.link", id: this.linking }, "device-link")
  }

  loadDevices() {
    this.cancelReads("load-devices")
    this.send({ type: "devices.list", id: "devices-list-" + nextId() }, "load-devices")
  }

  refreshFeed(replace = false, retry = false) {
    if (replace) this.cancelReads("load-feed")
    if (this.state.connection !== "online" || [...this.pending.values()].includes("load-feed")) return
    this.contacts.beginFeed()
    this.send({ type: "feed.get", id: "feed-load-" + nextId(), contacts: true, mail: true, ...(retry ? { retry: true } : {}) }, "load-feed")
  }

  /** Looks for new mail in a row that the brain couldn't make. One can fail by chance; two are said. */
  private missedChecks = 0

  /** Asks whether any mail moved; the brain sends the feed again only if some did, or if a mailbox stops or starts answering. */
  checkMail() {
    const { connection, paused, apps } = this.state
    if (connection !== "online" || paused || !apps.some((app) => MAIL_APPS.has(app.slug) && app.status === "connected")) return
    this.send({ type: "feed.get", id: FEED_CHECK_PREFIX + nextId(), check: true, contacts: true, mail: true })
  }

  refreshSuggestions() {
    this.cancelReads("load-suggestions")
    this.send({ type: "suggestions.get", id: "suggestions-load-" + nextId(), shape: 2 }, "load-suggestions")
  }

  /** Searches every connected Gmail; an empty query ends the search. */
  searchMail(query: string) {
    const q = query.trim()
    this.cancelReads("mail-search")
    const { connection, features, apps } = this.state
    if (!q || connection !== "online" || !features.includes("feed.find") || !apps.some((app) => app.slug === "gmail" && app.status === "connected")) {
      if (this.state.mailSearch) this.set({ mailSearch: null })
      return
    }
    this.set({ mailSearch: { query: q, rows: null } })
    this.send({ type: "feed.find", id: MAIL_SEARCH_PREFIX + nextId(), query: q }, "mail-search")
  }

  /** Keeps a search result, so its card opens and stays open while the search changes. */
  keepFound(row: MailRow) {
    this.set({ foundMail: [row, ...this.state.foundMail.filter(({ id }) => id !== row.id)].slice(0, 20) })
  }

  /** Searches every connected Google Calendar, on any day; an empty query ends the search. */
  searchEvents(query: string) {
    const q = query.trim()
    this.cancelReads("event-search")
    const { connection, features } = this.state
    if (!q || connection !== "online" || !features.includes("calendar.find")) {
      if (this.state.eventSearch) this.set({ eventSearch: null })
      return this.readAgain()
    }
    this.cancelReads("event-again")
    this.set({ eventSearch: { query: q, rows: null } })
    this.send({ type: "calendar.find", id: EVENT_SEARCH_PREFIX + nextId(), query: q }, "event-search")
  }

  /** His answer to an invite, sent with the event as he saw it. Every place that shows the event follows `answers` and `event.answered`. */
  async answerInvite(invite: Invite, answer: Answer, scope: "one" | "all") {
    const key = inviteKey(invite.id)
    if (this.state.answers[key]?.state === "sending") return
    const generation = this.state.homeGeneration
    const { [key]: before, ...others } = this.state.answers
    this.set({ answers: { ...others, [key]: { answer, scope, state: "sending" } } })
    const { id: event, ...shown } = invite
    const result = await this.write({ type: "event.rsvp", event, answer, scope, shown }, rsvpTarget(event), "event.answered", RSVP_WAIT_MS)
    if (!result && generation === this.state.homeGeneration) {
      const { [key]: _sending, ...rest } = this.state.answers
      this.set({ answers: before ? { ...rest, [key]: before } : rest })
      // It may have been refused for having changed, so the calendar shows it as it is now
      if (this.state.connection === "online") this.refreshCalendar()
      this.findAgain((id) => inviteKey(id) === key)
    }
    return result
  }

  /** He has read that an answer wasn't confirmed. */
  forgetAnswer(id: string) {
    const { [inviteKey(id)]: mine, ...answers } = this.state.answers
    if (mine?.state === "unconfirmed") this.set({ answers })
  }

  /** Reads an event he found again, by its title, so its row and its open card show it as Google has it now. */
  private findAgain(same: (id: string, series?: string) => boolean) {
    const { foundEvents, eventSearch } = this.state
    const held = [...foundEvents, ...eventSearch?.rows ?? []].find((e) => same(e.id, e.answer?.series))
    if (!held) return
    this.again = held.title
    this.cancelReads("event-again")
    this.readAgain()
  }

  /** The brain drops a window's older search for a newer one, so this waits for his own to end. */
  private readAgain() {
    const { connection, features } = this.state
    const reading = [...this.pending.values()]
    if (!this.again || connection !== "online" || !features.includes("calendar.find") || reading.includes("event-search") || reading.includes("event-again")) return
    this.send({ type: "calendar.find", id: EVENT_SEARCH_PREFIX + nextId(), query: this.again }, "event-again")
  }

  private answered(message: Extract<Inbound, { type: "event.answered" }>) {
    const { id, event, answer, scope, series, unconfirmed } = message
    const s = this.state
    const key = inviteKey(event)
    const sent = s.answers[key]
    if (!id && sent?.state === "sending" && sent.answer === answer && sent.scope === scope) {
      // His own press, answered after this window's connection was replaced, so it came as another window's would
      const write = this.rsvpWrites.get(key)
      if (write) this.writes.get(write)?.({ ...message, id: write })
    }
    const account = key.split(":")[1]
    const same = (id: string, of?: string) => inviteKey(id) === key || (scope === "all" && series !== undefined && of === series && inviteKey(id).split(":")[1] === account)
    const { [key]: _sent, ...answers } = s.answers
    const feed = s.feed.filter((item) => item.kind !== "invite" || !same(item.id, item.series))
    if (unconfirmed) return this.set({ feed, answers: { ...answers, [key]: { answer, scope, state: "unconfirmed" } } })
    const said = <E extends CalEvent>(events: E[]) => events.map((e) => {
      if (!e.answer || !same(e.id, e.answer.series)) return e
      const people = (list: CalEvent["attendees"]) => list?.map((p) => p.you ? { ...p, status: answer } : p)
      return { ...e, answer: { ...e.answer, status: answer }, ...(e.attendees && { attendees: people(e.attendees) }), ...(e.guest_list && { guest_list: people(e.guest_list) }) }
    })
    for (const parts of [this.calParts, this.gridParts]) if (parts.brain) parts.brain = { ...parts.brain, events: said(parts.brain.events) }
    this.seenDays = { ...this.seenDays, events: said(this.seenDays.events) }
    this.contacts.answered(said, scope === "all")
    this.set({
      feed, answers, foundEvents: said(s.foundEvents),
      ...(s.calendar && { calendar: { ...s.calendar, events: said(s.calendar.events) } }),
      ...(s.calendarGrid && { calendarGrid: { ...s.calendarGrid, events: said(s.calendarGrid.events) } }),
      ...(s.eventSearch?.rows && { eventSearch: { ...s.eventSearch, rows: said(s.eventSearch.rows) } }),
    })
    // A read that began before the answer landed would bring the old one back, and Google may keep another answer on some dates of a series
    const reading = [...this.pending.values()]
    if (scope === "all" || reading.includes("load-calendar") || reading.includes("load-grid")) this.refreshCalendar()
    if (s.eventSearch && reading.includes("event-search")) this.searchEvents(s.eventSearch.query)
    if (scope === "all" || reading.includes("event-again")) this.findAgain(same)
  }

  keepEvent(row: FoundEvent) {
    this.set({ foundEvents: [row, ...this.state.foundEvents.filter(({ id }) => id !== row.id)].slice(0, 20) })
  }

  /** `again`: read it once more, for a draft just written into it. */
  loadFeedDetail(itemId: string, again = false) {
    const target = feedDetailTarget(itemId)
    const { feed, mail, foundMail } = this.state
    const item = [feed, mail ?? [], foundMail].flat().find((item) => item.id === itemId)
    if (!item || (item.thread && !again) || this.state.unavailableFeedDetails[itemId] || [...this.pending.values()].includes(target)) return
    const id = FEED_DETAIL_PREFIX + nextId()
    if (item.app === "gmail") this.feedDetailPreviews.set(id, item)
    this.send({ type: "feed.detail", id, item: itemId, ...(this.state.newerMail[itemId]?.messages.length && { fresh: true as const }) }, target)
  }

  loadHistory() {
    this.cancelReads("load-history", "load-earlier")
    this.historyUpdates = new Set()
    if (this.state.loadingHistory) this.set({ loadingHistory: false })
    this.send({ type: "history.get", limit: 20 }, "load-history")
  }

  private loadPhone() {
    if (this.state.connection === "online" && this.state.features.includes(PHONE_FEATURE)) this.phone.load()
  }

  loadMemory() {
    this.cancelReads("load-memory")
    this.send({ type: "memory.list", id: "memory-load-" + nextId() }, "load-memory")
  }

  /** With `add`, another account beside the ones connected. */
  connectApp(slug: string, add?: true) {
    if (["opening", "browser"].includes(this.state.connectingApps[slug]?.phase ?? "")) return
    this.send({ type: "apps.connect", slug, ...(add && { add }) }, "connect-" + slug)
  }

  private signInEnded({ slug, result, account, key }: SignIn) {
    if (!this.state.features.includes("core.v1")) return
    // Another window's sign-in, or one he has since replaced, says nothing about the one waiting here.
    if (!key || this.state.connectingApps[slug]?.key === key) this.attempt(slug)
    toast(result === "repeat" ? `${account} is already connected. Nothing changed.` : `Couldn’t sign in to ${slug === "gmail" ? "Gmail" : "Google Calendar"}. Nothing changed.`)
  }

  private attemptFor(id: string) {
    return Object.entries(this.state.connectingApps).find(([, attempt]) => attempt.id === id)?.[0]
  }

  /** A sign-in whose request failed or timed out before its URL arrived is over. */
  private retireAttempt(id: string) {
    const slug = this.attemptFor(id)
    if (slug) this.attempt(slug)
  }

  /** Retires sign-ins still waiting for their URL, so a late one can't open over a later attempt. */
  private cancelSignIns(slug?: string) {
    for (const [app, attempt] of Object.entries(this.state.connectingApps)) {
      if ((slug === undefined || slug === app) && attempt.phase === "opening") this.attempt(app)
    }
  }

  loadApps() {
    this.cancelReads("load-apps")
    if (this.freshAt.apps !== undefined) this.set({ stale: { ...this.state.stale, apps: this.freshAt.apps } })
    if (this.state.connection !== "online") return
    this.send({ type: "apps.list", id: `apps-load-${this.inventoryScope}-${nextId()}`, removal_history: true }, "load-apps")
  }

  sawSpending(key: string) {
    this.spendingSeen = key
    if (this.state.planEvent?.kind === "spending") this.set({ planEvent: null })
    if (!this.key) return
    try { localStorage.setItem(`remy.spending.${this.key}`, key) } catch {}
  }

  hideNotice(id: string) {
    this.keepHidden([...new Set([...this.state.hiddenNotices, id])])
  }

  private keepHidden(ids: string[]) {
    this.set({ hiddenNotices: ids })
    if (!this.key) return
    try { localStorage.setItem(`remy.hidden.${this.key}`, JSON.stringify(ids.filter(id => id === "calendar-offer" || /^[a-f0-9]{64}$/.test(id)))) } catch {}
  }

  private resetConnections() {
    clearTimeout(this.connectTimer)
    this.inventoryScope = crypto.getRandomValues(new Uint32Array(4)).join("-")
    this.cancelReads("load-apps")
    for (const { id } of Object.values(this.state.connectingApps)) this.pending.delete(id)
    for (const id of this.removals.keys()) this.pending.delete(id)
    this.removals.clear()
    this.removed.clear()
    this.set({ connectingApps: {}, removing: [], checks: [], hiddenNotices: [], link: null })
  }

  private attempt(slug: string, next?: Attempt) {
    const { [slug]: old, ...connectingApps } = this.state.connectingApps
    if (old && old.id !== next?.id) this.pending.delete(old.id)
    if (next) connectingApps[slug] = next
    this.set({ connectingApps })
    if (next?.phase === "reading") {
      setTimeout(() => {
        if (this.state.connectingApps[slug] !== next || this.state.reading.includes(slug)) return
        const channel = slug === "googlecalendar" ? "calendar" : "feed"
        const matches = (c: Check) => c.slug === slug && c.key === next.key && c.channel === channel
        const last_success = this.state.checks.find(matches)?.last_success
        const checks = this.state.checks.filter(c => !matches(c))
        this.set({ checks: [...checks, { slug, key: next.key, channel, last_success, checked_at: Date.now(), status: "unchecked" }] })
        this.attempt(slug)
      }, ANSWER_MS)
    }
  }

  cancelCheck(slug: string) {
    this.attempt(slug)
  }

  private scheduleCheck() {
    clearTimeout(this.connectTimer)
    if (!Object.values(this.state.connectingApps).some(a => a.phase === "browser")) return
    const delay = [3, 5, 12, 25, 45, 90][this.refreshAttempt++]
    if (!delay) {
      for (const [slug, a] of Object.entries(this.state.connectingApps)) {
        if (a.phase === "browser") this.attempt(slug, { ...a, phase: "unverified" })
      }
      return
    }
    this.connectTimer = setTimeout(() => {
      this.checkConnections()
      this.scheduleCheck()
    }, delay * 1000)
  }

  checkConnections() {
    if (this.state.connection !== "online" || [...this.pending.values()].includes("load-apps")) return
    if (Object.values(this.state.connectingApps).some(a => a.phase === "browser" || a.phase === "unverified")) this.loadApps()
  }

  /** Asks for the feed again if the brain's late answer never comes, or an app couldn't be read, a few times and then no more. */
  private followFeed(reading: string[], partial: string[]) {
    clearTimeout(this.feedTimer)
    if (!reading.length && !partial.length) this.feedRetry = 0
    else if (reading.length || this.feedRetry < FEED_RETRIES_MS.length) {
      this.feedTimer = setTimeout(() => this.refreshFeed(), reading.length ? FEED_LATE_MS : FEED_RETRIES_MS[this.feedRetry++])
    }
  }

  private checked(channel: Check["channel"], checks?: SourceCheck[], partial?: string[], reading?: string[]) {
    const updates = readChecks(this.state, channel, checks ?? [], partial, reading)
    this.set({ checks: updates })
    this.clearError(`load-${channel}`)
    for (const [slug, attempt] of Object.entries(this.state.connectingApps)) {
      if (attempt.phase !== "reading" || (slug === "googlecalendar" ? "calendar" : "feed") !== channel) continue
      if (updates.some(c => c.channel === channel && c.slug === slug && (!c.key || c.key === attempt.key) &&
        (c.status !== "unchecked" || channel === "calendar" || !checks?.length))) this.attempt(slug)
    }
  }

  private inventory({ apps }: AppList) {
    const before = this.state
    apps = retainedApps(apps, this.removed)
    this.noteMailboxes([...before.feed, ...before.mail ?? []])
    const accounts = apps.filter(app => MAIL_APPS.has(app.slug)).flatMap(app => app.accounts ?? [])
    const connected = new Set(accounts.filter(account => account.status === "connected").map(account => account.key))
    for (const { slug, accounts } of before.apps) if (MAIL_APPS.has(slug)) for (const { key } of accounts ?? []) this.known.set(key, slug)
    for (const [key, { slug }] of this.mailboxes) this.known.set(key, slug)
    const unlisted = [...this.known].filter(([, slug]) => apps.every(app => app.slug !== slug || app.accounts)).map(([key]) => key)
    this.lost = new Set([...accounts.map(account => account.key), ...unlisted].filter(key => !connected.has(key)))
    this.retireMail(before.apps, apps)
    let refresh = false
    for (const app of apps) {
      const attempt = before.connectingApps[app.slug]
      const fresh = added(app, before.apps.find(a => a.slug === app.slug))
      const verified = attempt && (attempt.phase === "browser" || attempt.phase === "unverified") &&
        (attempt.key ? active(app).includes(attempt.key) : attempt.startedEmpty && fresh !== undefined && !app.accounts)
      if (verified) {
        this.pending.delete(attempt.id)
        this.attempt(app.slug, feedSources.has(app.slug) ? { ...attempt, phase: "reading", key: attempt.key ?? (app.accounts ? fresh : undefined) } : undefined)
      }
      if ((verified || (before.loaded.apps && fresh !== undefined)) && feedSources.has(app.slug)) refresh = true
    }
    const stopped = new Set(apps.flatMap(app => app.accounts?.filter(a => a.status !== "connected").map(a => a.key) ?? []))
    const hidden = before.hiddenNotices.filter(k => !/^[a-f0-9]{64}$/.test(k) || stopped.has(k))
    if (hidden.length !== before.hiddenNotices.length) this.keepHidden(hidden)
    this.clearError("load-apps")
    const swapped = (slug: string) => {
      const [was, now] = [before.apps, apps].map(list => active(list.find(a => a.slug === slug)).join())
      return was !== "" && was !== now
    }
    this.set({ apps, checks: this.state.checks.filter(c => c.key || c.status !== "ok" || !swapped(c.slug)), loaded: { ...this.state.loaded, apps: true } })
    if (!refresh || this.state.connection !== "online") return
    this.refreshFeed(true)
    this.refreshSuggestions()
    this.refreshCalendar()
  }

  removeAccount(slug: string, key: string) {
    const s = this.state
    if (s.connection !== "online" || s.stale.apps !== undefined || s.removing.length ||
      !s.apps.find(a => a.slug === slug)?.accounts?.some(a => a.key === key && !a.removal)) return
    const id = "remove-" + nextId()
    this.removals.set(id, { slug, key })
    this.set({ removing: [key] })
    this.send({ type: "apps.remove", slug, key, id }, `remove-${key}`)
  }

  private removeFailed(id: string, reason?: string, timedOut = false) {
    const request = this.removals.get(id)
    if (!request) return
    this.pending.delete(id)
    if (!timedOut) this.removals.delete(id)
    this.appRemovals.delete(id)
    if (id === this.gmailUnlink) this.gmailUnlink = undefined
    this.set({ removing: this.state.removing.filter(key => key !== request.key) })
    this.fail(`remove-${request.key}`, reason || "Removal not confirmed. Check the connection before trying again.")
    if (this.state.connection === "online") this.loadApps()
  }

  private verifyRemoval(message: AppList) {
    const { id, removed, removals, apps } = message
    const request = id ? this.removals.get(id) : undefined
    if (id?.startsWith("apps-load-") && !id.startsWith(`apps-load-${this.inventoryScope}-`)) return false
    if (id?.startsWith("remove-") && !request) return false
    if (request && id && (!removed || removed.key !== request.key || removed.slug !== request.slug)) {
      this.removeFailed(id)
      return false
    }
    if (id && removed && !request) return false
    const receipts = removed ? [removed] : id?.startsWith("apps-load-") && Array.isArray(removals) ? removals : []
    if (receipts.length && (!Array.isArray(apps) || receipts.some(r => !r?.slug || !r.key ||
      apps.some(a => a.slug === r.slug && (!a.accounts || a.accounts.some(account => account.key === r.key)))))) {
      if (request && id) this.removeFailed(id)
      return false
    }
    const confirmed = receipts.filter(r => !this.removed.has(r.key))
    if (confirmed.length) {
      this.noteMailboxes([...this.state.feed, ...this.state.mail ?? []])
      for (const receipt of confirmed) {
        for (const [pending, removal] of this.removals) {
          if (receipt.key !== removal.key || receipt.slug !== removal.slug) continue
          this.removals.delete(pending)
          this.appRemovals.delete(pending)
          if (pending === this.gmailUnlink) this.gmailUnlink = undefined
          this.pending.delete(pending)
        }
        this.clearError(`remove-${receipt.key}`)
        if (receipt.slug === "gmail" || receipt.slug === "outlook") {
          const keep = [...this.mailboxes].flatMap(([key, box]) => box.slug === receipt.slug && !this.removed.has(key) &&
            apps!.some(app => app.slug === box.slug && app.accounts?.some(account => account.key === key)) ? [box.mailKey] : [])
          this.retireMail(this.state.apps, undefined, this.mailboxes.get(receipt.key) ?? { slug: receipt.slug, keep })
        }
        this.purge(receipt)
      }
      this.set({ apps: retainedApps(this.state.apps, this.removed), removing: this.state.removing.filter(key => !this.removed.has(key)) })
      clearSnapshot()
      this.save()
      if (this.state.connection === "online") {
        this.refreshFeed(true)
        this.refreshSuggestions()
        this.refreshCalendar()
        this.refreshTasks()
        if (request) this.loadApps()
      }
    }
    return !request && (!id?.startsWith("apps-load-") || this.pending.get(id) === "load-apps")
  }

  private purge(removal: Removal) {
    const { slug, key } = removal
    this.removed.add(key)
    if (this.state.connectingApps[slug]?.key === key) this.attempt(slug)
    const s = this.state
    const feed = s.feed.filter(item => !belongsTo(item, removal))
    const mail = s.mail && s.mail.filter(item => !belongsTo(item, removal))
    const foundMail = s.foundMail.filter(item => !belongsTo(item, removal))
    const suggestions = s.suggestions.filter(item => !belongsTo(item, removal)).map(item => cleanBrief(item, this.removed, slug))
    const ids = new Set(s.feed.filter(item => belongsTo(item, removal)).map(item => item.id))
    for (const [id, item] of this.feedDetailPreviews) {
      if (!belongsTo(item, removal)) continue
      this.pending.delete(id)
      this.feedDetailPreviews.delete(id)
    }
    for (const [id, detail] of Object.entries(s.unavailableFeedDetails)) if (belongsTo(detail.item, removal)) ids.add(id)
    const { brain: cal, mac } = this.calParts
    if (cal) {
      const gone = new Set(cal.calendars.filter(c => c.connection_key ? c.connection_key === key : c.source === slug).map(c => c.id))
      const events = cal.events.filter(e => !gone.has(e.calendar)).map(event => withoutPrep(event, slug))
      this.calParts.brain = { calendars: cal.calendars.filter(c => !gone.has(c.id)), events }
    }
    const { brain: gridCal } = this.gridParts
    if (gridCal) {
      const gone = new Set(gridCal.calendars.filter(c => c.connection_key ? c.connection_key === key : c.source === slug).map(c => c.id))
      const events = gridCal.events.filter(e => !gone.has(e.calendar)).map(event => withoutPrep(event, slug))
      this.gridParts.brain = { calendars: gridCal.calendars.filter(c => !gone.has(c.id)), events }
    }
    const seenGone = new Set(this.seenDays.calendars.filter(c => c.connection_key ? c.connection_key === key : c.source === slug).map(c => c.id))
    this.seenDays = { ...this.seenDays, calendars: this.seenDays.calendars.filter(c => !seenGone.has(c.id)),
      events: this.seenDays.events.filter(e => !seenGone.has(e.calendar)).map(event => withoutPrep(event, slug)) }
    const shownGrid = s.calendarGrid
    const gridGone = new Set((shownGrid?.calendars ?? []).filter(c => c.connection_key ? c.connection_key === key : c.source === slug).map(c => c.id))
    const { brain: tasks, mac: local } = this.taskParts
    if (tasks) {
      const gone = new Set(tasks.lists.filter(l => l.connection_key ? l.connection_key === key : l.source === slug).map(l => l.id))
      this.taskParts.brain = { lists: tasks.lists.filter(l => !gone.has(l.id)), tasks: tasks.tasks.filter(t => !gone.has(t.list)) }
    }
    const calendars = [mac, this.calParts.brain]
    const lists = [local, this.taskParts.brain]
    this.set({
      feed, mail, foundMail, mailSearch: null, suggestions,
      foundEvents: s.foundEvents.filter(event => event.connection_key !== key),
      eventSearch: s.eventSearch && { ...s.eventSearch, rows: s.eventSearch.rows?.filter(event => event.connection_key !== key) ?? null },
      checks: s.checks.filter(c => c.key ? c.key !== key : c.slug !== slug),
      partial: s.partial.filter(p => p !== slug),
      reading: s.reading.filter(p => p !== slug),
      replyEdits: Object.fromEntries(Object.entries(s.replyEdits).filter(([id]) => !ids.has(id))),
      newerMail: Object.fromEntries(Object.entries(s.newerMail).filter(([id]) => !ids.has(id))),
      unavailableFeedDetails: Object.fromEntries(Object.entries(s.unavailableFeedDetails).filter(([id]) => !ids.has(id))),
      catchups: Object.fromEntries(Object.entries(s.catchups).filter(([id]) => suggestions.some(item => item.id === id))),
      scan: (s.scan?.connection_key ? s.scan.connection_key === key : s.scan?.source === slug) ? null : s.scan,
      calendar: s.calendar && { ...s.calendar, calendars: calendars.flatMap(c => c?.calendars ?? []), events: calendars.flatMap(c => c?.events ?? []) },
      calendarGrid: shownGrid && { ...shownGrid, calendars: shownGrid.calendars.filter(c => !gridGone.has(c.id)),
        events: shownGrid.events.filter(e => !gridGone.has(e.calendar)).map(event => withoutPrep(event, slug)) },
      tasks: s.tasks && { lists: lists.flatMap(l => l?.lists ?? []), tasks: lists.flatMap(l => l?.tasks ?? []) },
    })
  }

  refreshTasks() {
    this.cancelReads("load-tasks")
    this.send({ type: "tasks.get", id: "tasks-load-" + nextId() }, "load-tasks")
  }

  refreshCalendar(retry = false) {
    const disagree = this.state.calendar?.conflicting === true
    const today = new Date(clock()).setHours(0, 0, 0, 0)
    this.loadCalendar(today, new Date(today).setHours(72), true, retry)
    const grid = this.state.calendarGrid
    if (grid) this.browseCalendar(grid.from, grid.to, true, disagree)
  }

  private cancelReads(...targets: string[]) {
    for (const [id, target] of this.pending) {
      if (!targets.includes(target)) continue
      this.pending.delete(id)
      this.requested.delete(id)
    }
  }

  private holdMailUpdates() {
    this.updatesBlocked = true
    this.updateInventory = undefined
    this.priorUpdateRequests = new Set([...this.pending.keys(), ...this.writes.keys()])
  }

  private retireGmailUnlink(id: string) {
    if (id !== this.gmailUnlink) return
    this.gmailUnlink = undefined
    if (this.state.connection === "online") this.loadApps()
  }

  dispose() {
    this.cancelSignIns()
    this.dropSnoozes()
    clearTimeout(this.connectTimer)
    this.contacts.clear()
    this.mail.clear()
    this.mail.dispose()
    this.phone.clear()
    this.unsubscribe()
    clearTimeout(this.connectionTimer)
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private set(patch: Partial<RemyState>) {
    const was = this.state
    this.state = { ...was, ...patch }
    if (was.replyEdits !== this.state.replyEdits || was.replyBases !== this.state.replyBases) this.keepReplies(was)
    if (patch.connection || patch.features || patch.apps || patch.settings || patch.mail || patch.loaded?.feed !== undefined) this.mail.sync(this.state)
    this.listeners.forEach((listener) => listener())
    this.saveTimer ??= setTimeout(() => {
      this.saveTimer = undefined
      this.save()
    }, SAVE_MS)
  }

  private waitingRevision = -1
  /** The newest change to the bots he heard of while a read of them was still on its way. */
  private botsMissed = -1

  async bots(command?: BotCommand) {
    if (this.state.connection !== "online" || !this.state.features.includes("bots.v1") || (command && command.op !== "stop" && this.state.paused)) return
    const generation = this.state.homeGeneration
    const target = !command ? "bots-load" : command.op === "run" ? `bot-run-${command.bot}` : command.op === "stop" ? `bot-stop-${command.run}` : "bots-change"
    if (this.state.writing[target]) return
    const reply = await this.write(command ? { type: "bots.change", command } : { type: "bots.get" }, target, "bots")
    const missed = !command && this.botsMissed > (reply?.revision ?? -1)
    if (!command) this.botsMissed = -1
    if (generation !== this.state.homeGeneration) return
    if (missed || (!reply && command)) void this.bots()
    if (!reply || reply.revision < (this.state.bots?.revision ?? -1)) return
    if (command?.op === "tracking" && reply.tracking) this.refreshFeed()
    return reply
  }

  private waiting(waitingOn?: WaitingOn[], revision?: number) {
    if (!waitingOn || revision === undefined || revision < this.waitingRevision) return {}
    this.waitingRevision = revision
    return { waitingOn: waitingOn.filter(row => !row.item || this.contacts.mailVisible(row.item)) }
  }

  private noteMailboxes(items: FeedItem[]) {
    for (const item of items) {
      const scope = item.connection_key ? /^(gmail|outlook):([a-f0-9]{64}):/.exec(item.id) : null
      if (scope) this.mailboxes.set(item.connection_key!, { slug: scope[1], mailKey: scope[2] })
    }
  }

  /** Drops mail from a mailbox that left: an app gone from `next`, or the one `removed` names (a receipt that can't name it keeps the app listed and the mailboxes in `keep`). */
  private retireMail(previous: ConnectedApp[], next?: ConnectedApp[], removed?: { slug: string; mailKey?: string; keep?: string[] }) {
    const s = this.state
    if (!next && !removed) return
    const unlinked = !next && removed && !removed.mailKey && !removed.keep
    if (unlinked) this.cancelReads("load-apps")
    this.contacts.inventory(previous, next, removed)
    const visible = (id: string) => this.contacts.mailVisible(id)
    const shown = (item: { id: string; connection_key?: string }) => visible(item.id) && !this.lost.has(item.connection_key ?? "")
    for (const [id, item] of this.feedDetailPreviews) {
      if (shown(item)) continue
      this.pending.delete(id)
      this.feedDetailPreviews.delete(id)
    }
    const feed = s.feed.filter(shown)
    const mail = s.mail && s.mail.filter(shown)
    const suggestions = s.suggestions.filter(shown).map(item => cleanBrief(item, this.lost))
    this.set({
      ...(unlinked ? { apps: s.apps.filter(app => app.slug !== removed.slug) } : {}),
      feed, mail, foundMail: s.foundMail.filter(shown), suggestions,
      ...(s.mailSearch?.rows ? { mailSearch: { ...s.mailSearch, rows: s.mailSearch.rows.filter(shown) } } : {}),
      waitingOn: s.waitingOn?.filter(row => !row.item || visible(row.item)),
      taught: s.taught.filter(({ box }) => visible(box)),
      replyEdits: Object.fromEntries(Object.entries(s.replyEdits).filter(([id]) => visible(id))),
      newerMail: Object.fromEntries(Object.entries(s.newerMail).filter(([id]) => visible(id))),
      unavailableFeedDetails: Object.fromEntries(Object.entries(s.unavailableFeedDetails).filter(([id, { item }]) => visible(id) && shown(item))),
    })
    if (removed || mail?.length !== s.mail?.length || feed.length !== s.feed.length || suggestions.length !== s.suggestions.length || suggestions.some((item, n) => item !== s.suggestions[n])) {
      clearSnapshot()
      this.save()
    }
  }

  write<T extends Inbound["type"]>(message: Write, target: string, reply: T, timeout = ANSWER_MS): Promise<Extract<Inbound, { type: T }> | undefined> {
    if (this.state.writing[target]) return Promise.resolve(undefined)
    if (message.type === "feed.draft" && !message.explicit && this.state.stale.feed !== undefined) {
      return new Promise((resolve) => this.onFreshFeed.push((fresh) => {
        if (!fresh) return resolve(undefined)
        const items = message.items.filter((item) => this.state.feed.some((f) => f.id === item))
        resolve(items.length ? this.write({ ...message, items }, target, reply, timeout) : undefined)
      }))
    }
    if (this.heldForStale(message)) return Promise.resolve(undefined)
    const scoped = HOME_SCOPED.test(message.type)
    const generation = this.state.homeGeneration
    const id = "write-" + (scoped ? `home-${generation}-` : "") + nextId() + (message.type === "calendar.create" ? "-calendar" : "")
    return new Promise((resolve) => {
      const finish = (response?: Inbound) => {
        if (response?.type === "run" && response.state === "failed" && message.type === "request") {
          response = { type: "error", id, error: "Remy didn't accept the request. Your draft is still here." }
        }
        if (message.type === "calendar.create" && response?.type === "calendar" && reply === "ok") {
          response = { type: "ok", id, made: response.made }
        }
        if (message.type === "calendar.create" && message.recheck && response?.type === "ok" && response.made?.request !== id) {
          response = { type: "ok", id }
        }
        if (response && response.type !== "error" && response.type !== reply) return
        if (response?.type === "memory" && message.type === "memory.forget" && typeof response.forgotten !== "number") return
        if (response?.type === "memory" && message.type === "memory.remember" && !response.remembered) return
        if (response?.type === "run.reviewed" && (message.type !== "run.review" || response.run !== message.run)) return
        clearTimeout(timer)
        this.writes.delete(id)
        if (response) this.requested.delete(id)
        if (scoped && generation !== this.state.homeGeneration) {
          this.release(target)
          return resolve(undefined)
        }
        if (response?.type === "error") this.reviewRequests.delete(id)
        const timedOutSend = !response && message.type === "feed.send"
        if (response) this.feedWrites.delete(id)
        if (timedOutSend) for (const { item } of message.replies) if (!this.sentReplies.has(item)) this.unsureReplies.add(item)
        const error = response?.type === "error" ? response.error : !response ? timedOutSend
          ? SEND_UNCONFIRMED
          : message.type === "calendar.create" ? "Not confirmed. Check your calendar before trying again."
          : "Remy's servers didn't confirm the change in time. Check it went through before trying again." : undefined
        this.set({
          writing: { ...this.state.writing, [target]: false },
          ...(timedOutSend ? { feed: this.feedWithReceipts(this.state.feed) } : {}),
          ...(error ? { errors: { ...this.state.errors, [target]: error } } : {}),
        })
        resolve(response?.type === reply ? response as Extract<Inbound, { type: T }> : undefined)
      }
      const timer = setTimeout(() => finish(), timeout)
      this.writes.set(id, finish)
      if (message.type === "event.rsvp") this.rsvpWrites.set(inviteKey(message.event), id)
      if (message.type === "bots.get") this.dropBotsRead = () => {
        if (this.writes.get(id) !== finish) return
        clearTimeout(timer)
        this.writes.delete(id)
        this.requested.delete(id)
        this.release(target)
        resolve(undefined)
      }
      if (message.type === "run.review" && message.receipt) this.reviewRequests.set(id, message.run)
      const { [target]: _cleared, ...errors } = this.state.errors
      this.set({ writing: { ...this.state.writing, [target]: true }, errors })
      this.send({ ...message, id })
    })
  }

  /** One of a card's adds or undos: resolves with the reply to exactly this message, from whichever half answered it, or undefined on timeout. */
  cardWrite(message: Extract<Write, { type: "calendar.create" | "tasks.create" | "undo" | "activity.undo" }>, timeout = ANSWER_MS): Promise<Inbound | undefined> {
    const id = `card-home-${this.state.homeGeneration}-${nextId()}`
    return new Promise((resolve) => {
      const finish = (response?: Inbound) => {
        clearTimeout(timer)
        this.writes.delete(id)
        this.requested.delete(id)
        resolve(response)
      }
      const timer = setTimeout(() => finish(), timeout)
      this.writes.set(id, finish)
      this.send({ ...message, id })
    })
  }

  acceptMailAction(suggestion: string, mail_action: MailActionKind) {
    return this.write({ type: "suggestion.act", suggestion, action: "accept", mail_action }, `suggestion-${suggestion}`, "suggestions", 120_000)
  }

  async sendReplies(replies: Extract<Write, { type: "feed.send" }>["replies"], target: string) {
    if (this.state.writing[target]) return
    if (replies.some((reply) => this.sentReplies.has(reply.item))) {
      this.fail(target, "A reply was already sent.")
      return
    }
    if (replies.some((reply) => this.sending.has(reply.item))) {
      this.fail(target, "A reply is already being sent.")
      return
    }
    const generation = this.state.homeGeneration
    for (const reply of replies) this.sending.add(reply.item)
    const shown = replies.map((reply) => {
      const item = [this.state.feed, this.state.mail ?? [], this.state.foundMail].flat().find(({ id }) => id === reply.item)
      return item?.app === "gmail" ? { ...reply, seen: this.state.newerMail[reply.item]?.seen ?? [] } : reply
    })
    const result = await this.write({ type: "feed.send", replies: shown }, target, "feed", 60_000 * replies.length + 15_000)
    if (generation !== this.state.homeGeneration) return
    for (const reply of replies) this.sending.delete(reply.item)
    if (!result) return
    const sent = new Set(result.sent ?? [])
    const confirmed = replies.filter((reply) => sent.has(reply.item)).length
    if (confirmed) toast.success(confirmed === 1 ? "Sent 1 reply" : `Sent ${confirmed} replies`)
    if (confirmed !== replies.length) this.fail(target, result.failed?.[0]?.error ?? SEND_UNCONFIRMED)
    return result
  }

  setReplyDraft(id: string, text: string) {
    if (this.sending.has(id) || this.sentReplies.has(id)) return
    const { feed, mail, foundMail, replyEdits, replyBases } = this.state
    const item = [feed, mail ?? [], foundMail].flat().find((item) => item.id === id)
    this.set({ replyEdits: { ...replyEdits, [id]: text }, ...(item && replyEdits[id] === undefined && { replyBases: { ...replyBases, [id]: replyOf(item, this.state).base } }) })
    // Read now, so the brain knows he is answering this one if a newer email takes its place.
    if (item?.app === "gmail" && replyEdits[id] === undefined && this.state.features.includes("feed.detail")) this.loadFeedDetail(id)
  }

  /** His reply changed in Mail after he began changing it here: takes Mail's, or keeps this one. */
  settleReply(item: FeedItem, keep: boolean) {
    if (this.sending.has(item.id)) return
    const { [item.id]: _edit, ...replyEdits } = this.state.replyEdits
    const { [item.id]: _base, ...replyBases } = this.state.replyBases
    if (!keep) this.set({ replyEdits, replyBases })
    else if (item.saved_reply) this.set({ replyBases: { ...replyBases, [item.id]: { over: item.saved_reply.version } } })
  }

  private feedWithReceipts(items: FeedItem[]) {
    return items.filter((item) => !this.sentReplies.has(item.id)).map((item) => this.unsureReplies.has(item.id) ? { ...item, maybe_sent: true as const } : item)
  }

  finishReview(run: string) {
    this.reviewed.add(run)
    for (const [id, pendingRun] of this.reviewRequests) if (pendingRun === run) this.reviewRequests.delete(id)
    this.reviewReceipts.delete(run)
    const { [`review-${run}`]: _cleared, ...errors } = this.state.errors
    this.set({ runs: this.state.runs.map((row) => row.id === run ? this.withReviewReceipt(row) : row), errors })
  }

  /** The latest task Add answered after its timeout: its row is real, so retire the timeout error and count it as added. */
  private settleLateAdd(id: string) {
    if (!this.lateAdds.delete(id)) return
    const { "tasks-add": _timedOut, ...errors } = this.state.errors
    this.set({ errors, sent: { ...this.state.sent, "tasks-add": Date.now() } })
  }

  private withReviewReceipt(run: Run): Run {
    if (this.reviewed.has(run.id)) return { ...run, changes: [] }
    const receipt = this.reviewReceipts.get(run.id)
    if (!receipt) return run
    const { remaining, retryable } = receipt
    return { ...run, undoRetryable: retryable, changes: remaining ? run.changes?.filter((change) => !change.activity || remaining.has(change.activity)) : run.changes }
  }

  send(message: Write, target?: string) {
    const request = message.type === "apps.connect" ? "apps-connect-" + appRequestId() : nextId()
    const id = message.id ?? (HOME_SCOPED.test(message.type) ? `home-${this.state.homeGeneration}-${request}` : request)
    if (this.heldForStale(message)) return id
    if (message.type === "apps.connect") {
      target ??= "connect-" + message.slug
      if (this.state.connection !== "online") {
        this.fail(target, "Can't reach Remy's servers. It retries on its own; try again once it's back.")
        return id
      }
      const startedEmpty = this.state.loaded.apps && this.state.stale.apps === undefined && !active(this.state.apps.find(a => a.slug === message.slug)).length
      this.attempt(message.slug, { phase: "opening", id, startedEmpty, at: Date.now(), add: message.add })
    }
    if (message.type === "apps.disconnect" || message.type === "apps.remove") this.appRemovals.add(id)
    if (message.type === "account.sign_out" || ((message.type === "apps.disconnect" || message.type === "apps.remove") && message.slug === "gmail")) {
      if (message.type !== "account.sign_out") this.gmailUnlink = id
      this.holdMailUpdates()
      this.set({ updates: [] })
    }
    if (message.type === "open") target ??= "open"
    if (target) {
      this.pending.set(id, target)
      if (target === "tasks-add") this.lateAdds.clear()
      if (message.type === "billing.open") this.billingPending.set(id, message.action)
      if (target !== "load-feed" && target !== "load-calendar") this.clearError(target)
      if (target !== "composer") {
        setTimeout(() => {
          this.retireGmailUnlink(id)
          this.appRemovals.delete(id)
          this.billingPending.delete(id)
          this.feedDetailPreviews.delete(id)
          if (target.startsWith("load-")) this.requested.delete(id)
          if (!this.pending.delete(id)) return
          if (target === "tasks-add") this.lateAdds.add(id)
          this.release(target)
          if (target === "tv-control") return this.fail(target, "This Mac didn’t confirm the change. Check TV settings before trying again.")
          if (message.type === "apps.remove") return this.removeFailed(id, undefined, true)
          this.retireAttempt(id)
          if (target === "open") return
          if (target.startsWith("task-complete-")) return void toast.error("Couldn't confirm the task change.")
          if (message.type === "apps.connect" && this.state.connection === "online") return this.fail(target, "The sign-in page didn't open in time. Try again in a minute.")
          const next = SENT_WRITES.has(message.type) ? "Check whether it went through before trying again." : "Try again in a minute."
          this.fail(target, this.state.connection !== "online" && !this.state.paused ? "Can't reach Remy's servers. It retries on its own; try again once it's back." : `Remy's servers didn't answer in time. ${next}`)
        }, message.type === "apps.connect" ? CONNECT_ANSWER_MS : ANSWER_MS)
      }
    }
    if ((target || this.writes.has(id)) &&
        (message.type === "feed.act" || message.type === "feed.send" || message.type === "feed.draft" || message.type === "feed.unmute")) {
      this.feedWrites.add(id)
      if (message.type === "feed.act") this.feedActs.set(id, message.item)
    }
    if ((target || this.writes.has(id)) && /^(apps|feed|calendar|tasks|suggestions?|event)\./.test(message.type)) {
      const order = ++this.listOrder
      this.requested.set(id, order)
      if (target === "load-calendar") this.macReads.calendar = { id, order }
      if (target === "load-tasks") this.macReads.tasks = { id, order }
    }
    this.bridge.send({ ...message, id } as Outbound)
    return id
  }

  clearError(target: string) {
    const { [target]: _cleared, ...errors } = this.state.errors
    this.set({ errors })
  }

  private fail(target: string, error: string) {
    const s = this.state
    if (target === "mail-search") return this.set({ mailSearch: s.mailSearch && { query: s.mailSearch.query, rows: [], failed: true } })
    if (target === "event-search") {
      this.set({ eventSearch: s.eventSearch && { query: s.eventSearch.query, rows: [], failed: true } })
      return this.readAgain()
    }
    if (target === "event-again") {
      this.again = undefined
      return
    }
    if (target === "load-history") this.historyUpdates = undefined
    if (target === "tv") this.clearTvRequest()
    if (target === "load-feed") this.followFeed([], ["feed"])
    this.set({
      errors: { ...s.errors, [target]: error },
      ...(target === "load-earlier" ? { loadingHistory: false } : {}),
      ...(target === "catalog" && s.catalog ? { catalog: { ...s.catalog, loading: false } } : {}),
      ...(target === "tv" ? { tv: { ...s.tv, scanning: false, pairing: null } } : {}),
    })
  }

  ask(text: string) {
    this.send({ type: "request", text, via: "typed" }, "composer")
  }

  private composerDraftRevision = Symbol()
  private draftCard?: string

  /** The card a yes would mean: the only one waiting. */
  private onlyCard() {
    return this.state.confirms.length === 1 ? this.state.confirms[0].id : undefined
  }

  beginComposerDraftEdit() {
    this.composerDraftRevision = Symbol()
  }

  setComposerDraft(composerDraft: string) {
    this.beginComposerDraftEdit()
    if (!this.state.composerDraft) this.draftCard = this.onlyCard()
    this.words.set("chat", composerDraft || undefined)
    this.set({ composerDraft })
  }

  async submitDraft(prompt?: string) {
    const revision = prompt === undefined ? this.composerDraftRevision : undefined
    const text = (prompt ?? this.state.composerDraft).trim()
    if (!text) return
    if (/^(?:find|search|show|where|what|look up|open)\b/i.test(text) && !/\bnotes?\s+app\b/i.test(text) &&
        (/\b(?:my|the|that|saved|in) notes?\b/i.test(text) || (/\bsaved\b/i.test(text) && /\blinks?\b/i.test(text)))) {
      const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []
      const query = words.filter(w => !/^(?:find|for|search|show|please|where|what|look|up|open|my|i|is|was|did|that|this|the|a|me|saved|in|with|about|from|on|of|notes?|links?)$/.test(w)).join(" ")
      if (!window.dispatchEvent(new CustomEvent("remy:find-note", { detail: query, cancelable: true }))) {
        if (revision === this.composerDraftRevision) this.setComposerDraft("")
        return
      }
    }
    const card = prompt === undefined && this.draftCard === this.onlyCard() ? this.draftCard : undefined
    const result = await this.write({ type: "request", text, via: "typed", receipt: true, ...(card ? { card } : {}) }, "composer-request", "ok")
    if (result && revision === this.composerDraftRevision) this.setComposerDraft("")
  }

  /** Searches memory on the brain, which ranks by meaning; an empty query ends the search. */
  searchMemory(query: string) {
    const q = query.trim()
    this.cancelReads("memory-search")
    if (!q) {
      this.search = undefined
      return this.set({ memorySearch: null })
    }
    const id = "memory-search-" + nextId()
    this.search = { id, query: q }
    this.send({ type: "memory.list", id, query: q }, "memory-search")
  }

  /** Sends an action at most once until it's answered, marking its target as writing meanwhile. */
  private once(message: Write, target: string) {
    if (this.state.writing[target] || this.heldForStale(message)) return
    this.set({ writing: { ...this.state.writing, [target]: true } })
    this.send(message, target)
  }

  private release(target: string | undefined) {
    if (target && this.state.writing[target]) this.set({ writing: { ...this.state.writing, [target]: false } })
  }

  /** A yes card's answer goes out once; the card is the message id, so the brain's confirm.cleared answers it. */
  answerConfirm(confirm: string, yes: boolean) {
    this.once({ type: "confirm.answer", id: confirm, yes }, `confirm-${confirm}`)
  }

  /** Resolves with the Mac's ok, or nothing when the stop failed or one is already in flight. */
  stopRun(run?: string) {
    return this.write(run ? { type: "stop", run } : { type: "stop" }, run ? `run-${run}` : "stop-all", "ok")
  }

  /** Resolves with the ok once the undo is confirmed; a refusal lands on the row as its error. */
  undo(activity: string, run?: string) {
    if (!run || !this.state.features.includes("run.review")) return this.write({ type: "undo", activity }, `undo-${activity}`, "ok")
    return this.write({ type: "run.review", run, keep: false, activity }, `undo-${activity}`, "ok").then((done) => {
      if (done) this.undidChange(run, activity)
      return done
    })
  }

  /** Undoes one row of the record; the brain then sends the row back as undone. */
  async undoDid(did: Did) {
    if (did.run) return Boolean(await this.undo(did.id, did.run))
    const target = `undo-${did.id}`
    const answer = await this.write({ type: "activity.undo", activities: [did.id] }, target, "undone")
    if (answer && !answer.undone.includes(did.id)) this.fail(target, "It changed since, so Remy left it.")
    return Boolean(answer?.undone.includes(did.id))
  }

  /** The newest page of the record, or with `earlier` the page before what's shown. */
  loadDid(earlier = false) {
    if (this.state.connection !== "online" || !this.state.features.includes("did.get")) return
    const target = earlier ? "earlier-did" : "load-did"
    if ([...this.pending.values()].includes(target)) return
    this.send({ type: "did.get", ...(earlier ? { before: this.state.did?.items.at(-1)?.at } : {}) }, target)
  }

  /**
   * The newest page replaces everything: rows he had read further back may have changed or gone since, so he pages to them again.
   * A push adds to what is shown. One for a row further back than that waits for its page, or the pages between would be skipped.
   */
  private receiveDid(message: Extract<Inbound, { type: "did" }>) {
    const { did } = this.state
    const target = message.id && this.pending.get(message.id)
    if (message.id) this.pending.delete(message.id)
    const items = list(message.items, [])
    const fresh = new Set([...items.map(({ id }) => id), ...message.gone ?? []])
    const kept = (did?.items ?? []).filter(({ id }) => !fresh.has(id))
    const byTime = (rows: Did[]) => rows.sort((a, b) => b.at - a.at)
    if (!message.id) {
      const from = did?.more ? did.items.at(-1)?.at ?? Infinity : 0
      return did ? this.set({ did: { ...did, items: byTime([...items.filter(({ at }) => at >= from), ...kept]) } }) : undefined
    }
    if (target === "earlier-did") return this.set({ did: { items: byTime([...kept, ...items]), more: message.more === true } })
    if (target === "load-did") this.set({ did: { items: byTime(items), more: message.more === true } })
  }

  /** One of `run`'s changes was undone from Activity: the run card keeps an Undo only for the changes still left. */
  private undidChange(server: string, activity: string) {
    const run = this.state.runs.find((row) => row.changes?.some((change) => change.activity === activity))?.id ?? server
    const prior = this.reviewReceipts.get(run)
    const left = (this.state.runs.find((row) => row.id === run)?.changes ?? [])
      .flatMap((change) => change.activity && change.activity !== activity && (!prior?.remaining || prior.remaining.has(change.activity)) ? [change.activity] : [])
    if (!left.length) return this.finishReview(run)
    this.reviewReceipts.set(run, { remaining: new Set(left), retryable: prior?.retryable ?? false })
    this.set({ runs: this.state.runs.map((row) => row.id === run ? this.withReviewReceipt(row) : row) })
  }

  actOnSuggestion(suggestion: string, action: "accept" | "dismiss" | "snooze" | "never", extra: { until?: number; draft?: string } = {}) {
    this.once({ type: "suggestion.act", suggestion, action, ...extra }, `suggestion-${suggestion}`)
  }

  /** Hides a feed item now and tells the brain when the Undo window ends; Undo brings it back without telling it. */
  snooze(item: string, until: number, said: string): boolean {
    const target = `feed-${item}`
    if (this.snoozes.has(item) || this.state.writing[target]) return false
    if (this.heldForStale({ type: "feed.act", item, action: "snooze", until })) return false
    const generation = this.state.homeGeneration
    const settle = (send: boolean) => {
      const held = this.snoozes.get(item)
      if (!held) return
      this.snoozes.delete(item)
      clearTimeout(held.timer)
      toast.dismiss(held.notice)
      if (generation !== this.state.homeGeneration) return
      if (!send) return this.unsnooze(item)
      void this.write({ type: "feed.act", item, action: "snooze", until }, target, "feed").then(() => {
        if (generation === this.state.homeGeneration) this.unsnooze(item)
      })
    }
    const notice = toast(said, { duration: Infinity, action: { label: "Undo", onClick: () => settle(false) }, onDismiss: () => settle(true) })
    const timer = setTimeout(() => settle(true), SNOOZE_UNDO_MS)
    this.snoozes.set(item, { timer, notice })
    this.set({ snoozed: { ...this.state.snoozed, [item]: until } })
    return true
  }

  /** Drops every snooze waiting out its Undo window, without sending any. */
  private dropSnoozes() {
    const held = [...this.snoozes.values()]
    this.snoozes.clear()
    for (const { timer, notice } of held) {
      clearTimeout(timer)
      toast.dismiss(notice)
    }
  }

  private unsnooze(item: string) {
    if (!(item in this.state.snoozed)) return
    const { [item]: _, ...snoozed } = this.state.snoozed
    this.set({ snoozed })
  }

  completeTask(task: string, done: boolean) {
    const target = `task-complete-${task}`
    if (Array.from(this.pending.values()).includes(target)) return
    this.send({ type: "tasks.complete", task, done }, target)
  }

  /** Loads the merged calendars (connected apps, the Mac's own, and Remy's) for a range. */
  loadCalendar(from: number, to: number, refresh = false, retry = false) {
    const c = this.state.calendar
    if (!refresh && c && c.from <= from && c.to >= to && !this.state.errors["load-calendar"]) return
    const changed = !c || c.from !== from || c.to !== to
    if (changed) {
      this.calParts = {}
      this.waitingForMac.delete("calendar")
    }
    this.set({ calendar: { from, to, calendars: c?.calendars ?? [], events: changed ? [] : c?.events ?? [], loading: true } })
    this.cancelReads("load-calendar")
    const id = "calendar-load-" + nextId()
    this.todayRead = { id, mac: false, brain: false, observed: [] }
    this.send({ type: "calendar.get", id, from, to, check_today: true, ...(retry ? { retry: true as const } : {}) }, "load-calendar")
  }

  browseCalendar(from: number, to: number, refresh = false, uncached = false) {
    const grid = this.state.calendarGrid
    const same = grid?.from === from && grid.to === to
    if (same && !refresh) return
    this.cancelReads("load-grid")
    this.gridParts = {}
    this.gridArrived.clear()
    let shown = { calendars: grid?.calendars ?? this.state.calendar?.calendars ?? [], events: same ? grid.events : [], unseen: false }
    if (this.state.connection !== "online") {
      const { spans, events } = this.seenDays
      const calendars = this.seenDays.calendars.length ? this.seenDays.calendars : shown.calendars
      const here = events.filter(e => e.start < to && e.end > from)
      const onMac = (id: string) => id.startsWith("mac:")
      // The Mac still answers for its own calendars, which replaces its part
      this.gridParts = { mac: { calendars: calendars.filter(c => onMac(c.id)), events: here.filter(e => onMac(e.calendar)) },
        brain: { calendars: calendars.filter(c => !onMac(c.id)), events: here.filter(e => !onMac(e.calendar)) } }
      const reached = [...spans].sort((a, b) => a[0] - b[0]).reduce((end, [a, b]) => a <= end ? Math.max(end, b) : end, from)
      shown = { calendars: calendars.length ? calendars : shown.calendars, events: here, unseen: reached < to }
    }
    this.set({ calendarGrid: { from, to, ...shown, loading: true } })
    this.send({ type: "calendar.get", id: "grid-" + nextId(), from, to, ...(uncached && { check_today: true as const }) }, "load-grid")
  }

  closeCalendarGrid() {
    this.cancelReads("load-grid")
    this.gridParts = {}
    if (this.state.calendarGrid) this.set({ calendarGrid: null })
  }

  private receiveGrid(message: Inbound, id: string) {
    const grid = this.state.calendarGrid
    if (!grid || this.pending.get(id) !== "load-grid") return
    if (message.type === "error") {
      this.pending.delete(id)
      return this.fail("load-grid", message.error)
    }
    if (message.type !== "calendar" || grid.from !== message.from || grid.to !== message.to ||
        !Array.isArray(message.events) || !Array.isArray(message.calendars)) return
    this.gridParts[message.part ?? "brain"] = { calendars: message.calendars, events: message.events }
    this.gridArrived.add(message.part ?? "brain")
    const parts = [this.gridParts.mac, this.gridParts.brain].filter(p => p !== undefined)
    const whole = !message.part || this.gridArrived.size > 1
    const loading = !whole && this.state.connection !== "offline"
    if (!loading) this.pending.delete(id)
    const calendars = parts.flatMap(p => p.calendars), events = parts.flatMap(p => p.events)
    const read = whole && this.state.connection === "online"
    this.set({ calendarGrid: { ...grid, calendars, events, loading, ...(read && { unseen: false }) } })
    if (read) {
      // A moved event keeps its id, so its old time goes even from days not read now
      const moved = new Set(events.map(e => e.calendar + "\n" + e.id))
      this.seenDays = {
        spans: [...this.seenDays.spans.filter(([a, b]) => a < grid.from || b > grid.to), [grid.from, grid.to]],
        calendars,
        events: [...this.seenDays.events.filter(e => (e.end <= grid.from || e.start >= grid.to) && !moved.has(e.calendar + "\n" + e.id)), ...events],
      }
    }
    const today = this.state.calendar
    if (!today || grid.to <= today.from || grid.from >= new Date(today.from).setHours(24)) return
    const shown = new Set(message.calendars.filter(c => c.shown).map(c => c.id))
    const observed = message.events.filter(e => shown.has(e.calendar) && !e.all_day && e.end > clock() && e.start < new Date(today.from).setHours(24))
    if (today.checkedAt && this.calendarConflict(observed, today)) this.loadCalendar(today.from, today.to, true)
    if (!this.state.calendar?.checkedAt) this.todayRead?.observed.push(...observed)
  }

  private calendarConflict(observed: CalEvent[], today: Pick<NonNullable<RemyState["calendar"]>, "calendars" | "events">) {
    const shown = new Set(today.calendars.filter(c => c.shown).map(c => c.id))
    return observed.some(e => !shown.has(e.calendar) || !today.events.some(existing =>
      !existing.all_day && existing.calendar === e.calendar && existing.start === e.start && existing.end === e.end))
  }

  /** Pages through the whole app catalog; the brain searches and filters it. */
  browse(query: string, category: string, more = false) {
    const c = this.state.catalog
    if (more && (!c?.next || c.loading || c.query !== query || c.category !== category)) return
    this.cancelReads("catalog")
    this.set({ catalog: { query, category, apps: more && c ? c.apps : [], total: more && c ? c.total : 0, next: undefined, categories: c?.categories ?? [], loading: true } })
    this.browsing = "catalog-" + nextId()
    this.send({ type: "apps.catalog", id: this.browsing, query: query.trim() || undefined, category: category || undefined, ready: true, cursor: more ? c?.next : undefined, limit: 60 }, "catalog")
  }

  changeTv(value: boolean | { forget: string }) {
    if (this.state.writing["tv-control"]) return
    const id = nextId()
    this.tvChange = { id, value: typeof value === "boolean" ? value : "forget" }
    this.once(typeof value === "boolean" ? { type: "tv.settings", id, on: value } : { type: "tv.forget", id, revision: value.forget }, "tv-control")
  }

  /** Browses the network for Fire TVs; the native side streams what it finds for about 4 s. */
  scanTv() {
    this.set({ tv: { found: [], scanning: true, pairing: null } })
    this.sendTv({ type: "tv.scan" })
  }

  pairTv(host: string, name?: string) {
    const brand = this.state.tv.found.find((t) => t.host === host)?.brand
    this.set({ tv: { ...this.state.tv, scanning: false, pairing: { host, name, brand, state: "connecting" } } })
    this.sendTv({ type: "tv.pair", host, name })
  }

  /** The code the TV shows, for a TV that pairs with one. */
  sendTvCode(host: string, code: string) {
    const was = this.state.tv.pairing
    if (was?.host === host) this.set({ tv: { ...this.state.tv, pairing: { ...was, state: "connecting", message: undefined } } })
    this.sendTv({ type: "tv.code", host, code })
  }

  cancelTv() {
    this.clearTvRequest()
    this.clearError("tv")
    this.set({ tv: { ...this.state.tv, scanning: false, pairing: null } })
    this.send({ type: "tv.cancel" })
  }

  private sendTv(message: Extract<Write, { type: "tv.scan" | "tv.pair" | "tv.code" }>) {
    this.clearTvRequest()
    this.tvAsk = nextId()
    this.send({ ...message, id: this.tvAsk }, "tv")
  }

  private clearTvRequest() {
    if (this.tvAsk) this.pending.delete(this.tvAsk)
    this.tvAsk = undefined
  }

  /** Asks where the latest connection scan stands, when the brain runs them. */
  scanStatus() {
    if (!this.state.features.includes("scan.connect")) return
    this.scanAsk = nextId()
    this.send({ type: "scan.status", id: this.scanAsk })
  }

  /** Mail that can be read again: the scan that failed with it runs once more, without waiting for him. */
  private scanAgain(checks: SourceCheck[] = []) {
    const scan = this.state.scan
    if (scan?.state !== "failed" || !scan.retry || this.rescanned === scan.connected_at) return
    if (!checks.some(c => c.slug === scan.source && c.status === "ok" && (!scan.connection_key || c.key === scan.connection_key))) return
    this.rescanned = scan.connected_at
    this.once({ type: "scan.retry", scan: scan.scan }, "scan-again")
  }

  /** Runs a partial or failed connection scan again. */
  retryScan() {
    const scan = this.state.scan
    if (scan?.retry) this.once({ type: "scan.retry", scan: scan.scan }, "scan")
  }

  /** Asks the brain for this month's plan usage, when it says it can answer. */
  /** Asks the Mac how long the drive to the event's place takes; it answers with a travel frame. */
  loadTravel(event: CalEvent) {
    if (!event.place) return
    const id = this.send({ type: "travel.get", event: event.id, place: event.place, start: event.start })
    this.travelAsked.set(id, { place: event.place, start: event.start })
  }

  loadUsage() {
    if (this.state.features.includes("usage.get")) this.send({ type: "usage.get" })
  }

  loadEarlier() {
    if (this.state.loadingHistory || !this.state.moreHistory) return
    const before = this.state.turns.find((turn) => turn.conversation !== "mac" && !turn.conversation.startsWith("mac-local-"))?.id
    if (!before) return
    this.set({ loadingHistory: true })
    this.send({ type: "history.get", before, limit: 20 }, "load-earlier")
  }

  private acceptReplacement(message: Inbound, id: string | undefined, load: string | undefined, mac: "calendar" | "tasks" | undefined) {
    const list = mac ? `mac-${mac}` : freshParts(message, this.state.calendar)[0]
    if (!list || list === "devices") return true
    const order = !id ? ++this.listOrder : mac && load ? this.macReads[mac]?.order : this.requested.get(id)
    if (order === undefined || order < (this.displayed.get(list) ?? 0)) return false
    this.displayed.set(list, order)
    if (mac) {
      if ((this.macReads[mac]?.order ?? 0) <= order) delete this.macReads[mac]
    } else if (!load) {
      for (const [other, target] of this.pending) {
        if (target !== `load-${list}` || (this.requested.get(other) ?? 0) > order) continue
        this.pending.delete(other)
        this.requested.delete(other)
      }
    }
    return true
  }

  private receive(message: Inbound) {
    if (this.mail.receive(message)) return
    if (this.phone.receive(message)) return
    if ("id" in message && (message.id?.startsWith("devices-list-") || message.id?.startsWith("device-link-")) && !this.pending.has(message.id)) return
    if (message.type === "feed" && message.checks?.some(check => check.status === "ok" && this.lost.has(check.key ?? "")) && ![...this.pending.values()].includes("load-apps")) this.loadApps()
    const gone = this.lost.size && LOST_MAIL.has(message.type) ? new Set([...this.removed, ...this.lost]) : this.removed
    const filtered = withoutRemoved(message, gone, message.type === "calendar" && !this.state.apps.some(a => a.slug === "gmail" && a.status === "connected"))
    if (!filtered) return
    message = filtered
    if (message.type === "tv.found" || message.type === "tv.pairing") {
      if (!this.tvAsk || message.id !== this.tvAsk) return
      this.pending.delete(message.id)
    }
    const id = "id" in message ? message.id : undefined
    if (id && this.retiredConfirms.has(id)) {
      if (message.type === "confirm") this.retiredConfirms.delete(id)
      else if (message.type === "error" || message.type === "confirm.cleared") {
        this.retiredConfirms.delete(id)
        return
      }
    }
    if (id?.startsWith("contacts-") && message.type !== "contacts.mac") return this.contacts.answer(message)
    if (message.type === "run" && this.retiredRuns.has(message.id)) return
    const replay = message.type === "run" && this.state.homeGeneration === 0
    const generation = id?.match(/^(?:(?:write|card)-)?home-(\d+)-ui-/)?.[1]
    if (!replay && generation && Number(generation) !== this.state.homeGeneration) return
    const target = id ? this.pending.get(id) : undefined
    if (id?.startsWith("grid-")) {
      this.receiveGrid(message, id)
      if (!this.pending.has(id)) this.requested.delete(id)
      return
    }
    if (id?.startsWith("write-") && id.endsWith("-calendar") && !this.writes.has(id) && (message.type === "calendar" || message.type === "ok")) {
      if (this.state.connection === "online") this.refreshCalendar()
      return
    }
    if (id?.startsWith("write-") && message.type === "calendar") return this.writes.get(id)?.(message)
    if (id?.startsWith("card-") && message.type === "calendar") {
      this.writes.get(id)?.(message)
      return this.refreshCalendar()
    }
    if (id && message.type === "calendar" && (target === "calendar-edit" || target === "calendar" || target?.startsWith("rsvp-"))) {
      const newerLocalRead = message.part === "mac" && this.macReads.calendar && this.macReads.calendar.order > (this.requested.get(id) ?? 0)
      this.pending.delete(id)
      this.requested.delete(id)
      if (newerLocalRead && !this.state.calendarGrid) return
      return this.refreshCalendar()
    }
    // Without a connection the Mac still pushes what he changes in its own calendars
    const open = this.state.calendarGrid
    if (message.type === "calendar" && !id && message.part === "mac" && this.state.connection !== "online" && open && open.from === message.from && open.to === message.to &&
        Array.isArray(message.events) && Array.isArray(message.calendars)) {
      this.gridParts.mac = { calendars: message.calendars, events: message.events }
      const parts = [this.gridParts.mac, this.gridParts.brain].filter(p => p !== undefined)
      this.set({ calendarGrid: { ...open, calendars: parts.flatMap(p => p.calendars), events: parts.flatMap(p => p.events) } })
      this.seenDays = { ...this.seenDays,
        events: [...this.seenDays.events.filter(e => !e.calendar.startsWith("mac:") || e.end <= open.from || e.start >= open.to), ...message.events] }
    }
    const refresh = message.type === "calendar" && !id && this.state.connection === "online" &&
      (this.state.calendarGrid || this.state.calendar?.checkedAt || (this.state.calendar && (message.from !== this.state.calendar.from || message.to !== this.state.calendar.to)))
    if (message.type === "snapshot.clear" || (message.type === "settings" && homeChanged(this.state.settings, message.settings))) {
      this.forgetSaved()
    }
    if (message.type === "apps" && !listed(message)) {
      const removed = message.removed
      if (removed) {
        this.retireMail(this.state.apps, undefined, removed)
        this.mail.removed(removed.slug, [...this.mailboxes].find(([, box]) => box.slug === removed.slug && box.mailKey === removed.mailKey)?.[0])
      }
      return
    }
    if (message.type === "apps" && message.signin) this.signInEnded(message.signin)
    if (message.type === "apps" && !this.verifyRemoval(message)) return
    const load = id?.match(/^(apps|feed|tasks|calendar|suggestions)-load-/)?.[1]
    const mac = wholeMacPart(message, this.state.calendar)
    if (load && (mac ? this.macReads[mac]?.id !== id : target !== `load-${load}`)) return
    if (message.type === "error" && this.removals.has(message.id)) return this.removeFailed(message.id, message.error)
    if (message.type === "error" && message.checks?.length && (target === "load-feed" || target === "load-calendar")) {
      this.set({ checks: readChecks(this.state, target === "load-feed" ? "feed" : "calendar", message.checks) })
    }
    if (message.type === "feed" && id && target !== "load-feed") {
      if (!this.feedWrites.delete(id)) return
    }
    if (id?.includes("-apps-connect-") && !Object.values(this.state.connectingApps).some(a => a.id === id)) return
    if (message.type === "apps" && id && target !== "load-apps") {
      const mutation = this.requested.get(id)
      this.appRemovals.delete(id)
      if (id === this.gmailUnlink) this.gmailUnlink = undefined
      this.requested.delete(id)
      if (this.pending.delete(id)) {
        this.release(target)
        if (mutation !== undefined && ![...this.pending].some(([key, kind]) =>
          kind === "load-apps" && (this.requested.get(key) ?? 0) > mutation)) this.loadApps()
      }
      if (this.state.scan) this.scanStatus()
      return
    }
    if (message.type === "apps" && Array.isArray(message.apps)) {
      for (const app of message.apps) if (app.status === "connected" && !app.accounts) this.cancelSignIns(app.slug)
      const linked = message.apps.some((app) => app.slug === "gmail" && app.status === "connected")
      if (!id && !linked) {
        if (!this.updatesBlocked) {
          this.holdMailUpdates()
          for (const [key, kind] of this.pending) if (kind === "load-apps") this.priorUpdateRequests.delete(key)
          this.set({ updates: [] })
        }
        if (message.apps.some(a => this.state.connectingApps[a.slug] && added(a, this.state.apps.find(prev => prev.slug === a.slug)) !== undefined)) {
          const present = new Set(message.apps.map(a => a.slug))
          this.inventory({ ...message, apps: [...this.state.apps.filter(a => !present.has(a.slug)), ...message.apps] })
          this.loadApps()
        } else if (![...this.pending].some(([key, kind]) => kind === "load-apps" && !this.priorUpdateRequests.has(key))) this.loadApps()
        else if (this.freshAt.apps !== undefined) this.set({ stale: { ...this.state.stale, apps: this.freshAt.apps } })
        return
      }
    }
    if (!this.acceptReplacement(message, id, load, mac)) {
      if (id && !load && this.requested.has(id) && this.state.connection === "online") {
        switch (message.type) {
          case "feed": if (!message.sent && !message.failed) this.refreshFeed(true); break
          case "tasks": this.refreshTasks(); break
          case "calendar": this.refreshCalendar(); break
          case "apps": this.loadApps(); break
          case "suggestions": this.refreshSuggestions(); break
        }
      }
      if (message.type === "feed") message = { type: "feed", id, sent: message.sent, failed: message.failed }
      else {
        if (id && this.pending.delete(id)) {
          this.requested.delete(id)
          this.release(target)
          if (target === "tasks-add") this.set({ sent: { ...this.state.sent, [target]: Date.now() } })
        } else if (id && message.type === "tasks") this.settleLateAdd(id)
        if (id) this.writes.get(id)?.(message)
        if (message.type === "apps" && this.state.scan) this.scanStatus()
        return
      }
    }
    this.apply(message)
    if (message.type === "error" && id) this.retireAttempt(id)
    this.markFresh(message)
    if (refresh) this.refreshCalendar()
    if (this.refreshOnSignIn && message.type === "settings" && (message.settings.account_key || message.settings.account?.home)) {
      this.refreshOnSignIn = false
      this.refreshFeed()
      if (this.state.connection === "online") {
        this.loadHistory()
        this.loadMemory()
        this.loadApps()
        this.loadDevices()
        this.loadPhone()
        this.refreshCalendar()
        this.refreshTasks()
        this.refreshSuggestions()
        this.loadDid()
      }
    }
    if (message.type === "apps" && message.removed) this.save()
    if (id && !this.pending.has(id) && message.type !== "feed.mutes") {
      this.requested.delete(id)
      this.release(target)
    }
    if ("id" in message && message.id) this.writes.get(message.id)?.(message)
  }

  private apply(message: Inbound) {
    const s = this.state
    switch (message.type) {
      case "connection": {
        const hello = this.awaitingHello
        this.awaitingHello = false
        if (message.state === "online") {
          clearTimeout(this.connectionTimer)
          if (s.connection !== "online" || s.retryAt !== null) this.set({ connection: "online", retryAt: null })
          if (hello || s.connection !== "online") {
            this.loadHistory()
            this.loadMemory()
            this.cancelReads("load-feed")
            this.loadApps()
            this.loadDevices()
            this.refreshFeed()
            this.refreshSuggestions()
            this.scanStatus()
            this.refreshTasks()
            this.refreshCalendar()
            this.loadPhone()
            this.send({ type: "weather.get" })
            this.loadDid()
          }
          return
        }
        const errors = { ...s.errors }
        for (const id of this.billingPending.keys()) {
          const target = this.pending.get(id)
          if (target) errors[target] = "Lost the connection to Remy's servers. Try again when it reconnects."
          this.pending.delete(id)
        }
        this.cancelReads("load-devices", "device-link")
        this.phone.disconnected()
        this.billingPending.clear()
        for (const [slug, attempt] of Object.entries(s.connectingApps)) {
          if (attempt.phase === "opening") errors[`connect-${slug}`] = "Remy lost its connection before the sign-in page opened. Try again once it's back."
        }
        this.cancelSignIns()
        this.dropBotsRead?.()
        this.cancelReads("load-history", "load-earlier", "load-memory", "load-apps", "load-feed", "load-tasks", "load-calendar", "load-suggestions", "load-did", "earlier-did")
        this.historyUpdates = undefined
        const failedLate = this.connectingLong && message.retry_at !== undefined
        const connection = s.paused ? "connecting" : message.state === "offline" || s.connection !== "connecting" || failedLate ? "offline" : "connecting"
        const stale = this.freshAt.apps === undefined ? s.stale : { ...s.stale, apps: this.freshAt.apps }
        clearTimeout(this.feedTimer)
        this.set({ connection, stale, updates: [], reading: [], retryAt: message.retry_at ?? null, errors, loadingHistory: false, ...(s.features.includes("billing.test") ? { billing: null, usage: null, planEvent: null } : {}) })
        // A read cut off part way shows what he had for these days again
        if (s.connection === "online" && this.state.calendarGrid && !hello) this.browseCalendar(this.state.calendarGrid.from, this.state.calendarGrid.to, true)
        if (hello) {
          this.refreshTasks()
          this.refreshCalendar()
        }
        return
      }
      case "snapshot.clear":
        return
      case "home.key":
        if (message.key === this.words.key) return
        this.words.keep(message.key)
        this.mail.again()
        return this.set(this.typed())
      case "contacts.mac":
      case "contacts.revoked":
        return this.contacts.receive(message)
      case "voice":
        if (s.appOnly && !s.settings?.talk) return this.set({ voice: message.state === "thinking" ? { ...initial.voice, state: "thinking" } : initial.voice })
        return this.set({
          voice: { state: message.state, level: message.level ?? 0, partial: message.partial ?? "", ...(message.said && { said: message.said }) },
          ...(message.error ? { errors: { ...s.errors, composer: message.error } } : {}),
        })
      case "history": {
        const target = this.pending.get(message.id)
        if ((target !== "load-history" && target !== "load-earlier") || !Array.isArray(message.turns)) return
        this.pending.delete(message.id)
        const first = target === "load-history"
        const page = message.turns.filter((turn) => !this.deletedTurns.has(turn.id))
        const known = new Set(page.map((turn) => turn.id))
        const oldest = message.more && page.length ? Math.min(...page.map((turn) => turn.at)) : -Infinity
        const rest = s.turns.filter((turn) => !known.has(turn.id) && (!first || turn.conversation === "mac" || turn.conversation.startsWith("mac-local-") || (this.historyUpdates?.has(turn.id) && turn.at >= oldest)))
        if (first) this.historyUpdates = undefined
        const turns = first || rest.some((turn) => turn.conversation.startsWith("mac-local-")) ? [...page, ...rest].sort((a, b) => a.at - b.at) : [...page, ...rest]
        return this.set({ turns, moreHistory: message.more, loadingHistory: false, loaded: { ...s.loaded, history: true } })
      }
      case "turn": {
        if (!message.turn || this.deletedTurns.has(message.turn.id)) return
        this.historyUpdates?.add(message.turn.id)
        const known = s.turns.some((turn) => turn.id === message.turn.id)
        // An answer missed while offline can be older than what's here. A turn kept only on this Mac has the Mac's own clock.
        const kept = (turn: Turn) => turn.conversation === "mac" || turn.conversation.startsWith("mac-local-")
        const newer = kept(message.turn) ? -1 : s.turns.findIndex((turn) => !kept(turn) && turn.at > message.turn.at)
        if (!known && s.moreHistory && newer >= 0 && !s.turns.slice(0, newer).some((turn) => !kept(turn))) return
        const place = newer < 0 ? s.turns.length : newer
        const said = message.turn.markdown ?? message.turn.text
        const written = message.turn.who === "remy" ? s.runs.find((run) => run.partial && said.startsWith(run.partial.trim().slice(0, 40))) : undefined
        return this.set({ turns: known ? s.turns.map((turn) => turn.id === message.turn.id ? message.turn : turn) : [...s.turns.slice(0, place), message.turn, ...s.turns.slice(place)], ...(written && { runs: s.runs.map((run) => run === written ? { ...run, partial: undefined } : run) }) })
      }
      case "memory": {
        const pending = message.id ? this.pending.delete(message.id) : false
        if (message.id?.startsWith("memory-load-") && !pending) return
        if (message.id?.startsWith("memory-search-")) {
          if (!pending || message.id !== this.search?.id) return
          return this.set({ memorySearch: { query: this.search.query, facts: list(message.facts, []) } })
        }
        const changed = typeof message.forgotten === "number" || Boolean(message.remembered)
        const query = changed ? this.search?.query : undefined
        if (changed) {
          this.cancelReads("load-memory", "memory-search")
          this.search = undefined
        }
        this.set({ facts: list(message.facts, s.facts), learning: message.learning ?? s.learning, loaded: { ...s.loaded, memory: s.loaded.memory || Array.isArray(message.facts) }, ...(changed ? { memorySearch: null } : {}) })
        if (query) this.searchMemory(query)
        return
      }
      case "confirm": {
        const { type: _type, ...confirm } = message
        return this.set({ confirms: [...s.confirms.filter((c) => c.id !== confirm.id), confirm] })
      }
      case "confirm.cleared":
        this.pending.delete(message.id)
        return this.set({ confirms: s.confirms.filter((c) => c.id !== message.id) })
      case "run": {
        const { type: _type, ...source } = message
        const prior = s.runs.find((r) => r.id === source.id)
        const named = source.step && stepWords(source.step)
        const step = prior?.partial && !prior.step && named === prior.steps?.at(-1) ? undefined : named
        const steps = [...(prior?.steps ?? []), ...(step && prior?.step && prior.step !== step ? [prior.step] : [])].slice(-RUN_STEPS)
        const run = this.withReviewReceipt({ ...source, step, ...(steps.length && { steps }), ...(source.state === "running" && prior?.partial && { partial: prior.partial }) })
        const exists = prior !== undefined
        return this.set({ runs: exists ? s.runs.map((r) => (r.id === run.id ? run : r)) : [run, ...s.runs] })
      }
      case "reply.partial":
        return this.set({ runs: s.runs.map((run) => run.id === message.id && run.state === "running" ? { ...run, partial: message.text, step: undefined, ...(run.step && { steps: [...(run.steps ?? []), run.step].slice(-RUN_STEPS) }) } : run) })
      case "run.reviewed": {
        if (this.reviewRequests.get(message.id) !== message.run) return
        this.reviewRequests.delete(message.id)
        if (message.undone.length && !message.remaining.length) return this.finishReview(message.run)
        const prior = this.reviewReceipts.get(message.run)?.remaining
        const remaining = message.remaining.length ? new Set(message.remaining.filter((id) => !prior || prior.has(id))) : prior
        this.reviewReceipts.set(message.run, { remaining, retryable: message.retryable })
        const error = !message.remaining.length ? "Remy can't confirm an undo for this run."
          : message.retryable ? "Some changes couldn't be undone. Try again." : "Remy can't undo the remaining changes."
        return this.set({
          runs: s.runs.map((run) => run.id === message.run ? this.withReviewReceipt(run) : run),
          errors: { ...s.errors, [`review-${message.run}`]: error },
        })
      }
      case "agenda":
        return this.set({ agenda: list(message.items, s.agenda), loaded: { ...s.loaded, node: true } })
      case "activity":
        if ("item" in message) return message.item ? this.set({ activity: [message.item, ...s.activity.filter((a) => a.id !== message.item.id)].sort((a, b) => b.at - a.at), loaded: { ...s.loaded, activity: true } }) : undefined
        return this.set({ activity: list(message.items, s.activity), loaded: { ...s.loaded, activity: s.loaded.activity || Array.isArray(message.items) } })
      case "did":
        return this.receiveDid(message)
      case "tasks": {
        const target = message.id ? this.pending.get(message.id) : undefined
        const confirmed = message.part !== "mac" && Array.isArray(message.tasks)
        if (message.id && ((target !== "load-tasks" && target !== "tasks-add") || confirmed)) this.pending.delete(message.id)
        const was = this.taskParts[message.part ?? "brain"]
        this.taskParts[message.part ?? "brain"] = { lists: list(message.lists, was?.lists ?? []), tasks: list(message.tasks, was?.tasks ?? []) }
        const parts = [this.taskParts.mac, this.taskParts.brain].filter((p) => p !== undefined)
        this.set({
          tasks: { lists: parts.flatMap((p) => p.lists), tasks: parts.flatMap((p) => p.tasks) },
          loaded: { ...s.loaded, tasks: s.loaded.tasks || confirmed },
          ...(confirmed && target === "tasks-add" ? { sent: { ...s.sent, "tasks-add": Date.now() } } : {}),
        })
        if (confirmed && message.id) this.settleLateAdd(message.id)
        return
      }
      case "feed.mutes":
        return this.set({ mutes: list(message.senders, s.mutes), taught: list(message.taught, s.taught).filter(({ box }) => this.contacts.mailVisible(box)) })
      case "calendar": {
        if (s.calendar && (message.from !== s.calendar.from || message.to !== s.calendar.to)) return
        if (message.part !== "mac" && Array.isArray(message.events) && Array.isArray(message.calendars)) this.checked("calendar", message.checks)
        const target = message.id ? this.pending.get(message.id) : undefined
        const valid = Array.isArray(message.events) && Array.isArray(message.calendars)
        const confirmed = message.part !== "mac" && valid
        const read = this.todayRead
        if (valid && read && message.id === read.id) {
          if (message.part !== "brain") read.mac = true
          if (message.part !== "mac") {
            read.brain = true
            read.incomplete = message.incomplete
          }
        }
        const checked = valid && read?.id === message.id && read?.mac && read.brain
        if (message.id && (target !== "load-calendar" || checked)) this.pending.delete(message.id)
        const was = this.calParts[message.part ?? "brain"]
        this.calParts[message.part ?? "brain"] = { calendars: list(message.calendars, was?.calendars ?? []), events: list(message.events, was?.events ?? []) }
        const parts = [this.calParts.mac, this.calParts.brain].filter((p) => p !== undefined)
        const merged = { calendars: parts.flatMap((p) => p.calendars), events: parts.flatMap((p) => p.events) }
        return this.set({ calendar: { from: message.from, to: message.to, ...merged,
          ...(checked && { checkedAt: clock(), incomplete: read.incomplete, conflicting: this.calendarConflict(read.observed, merged) }),
          loading: !confirmed && (s.calendar?.loading ?? true) } })
      }
      case "suggestion":
        if (!message.suggestion || !this.contacts.mailVisible(message.suggestion.id)) return
        return this.set({ suggestions: [...s.suggestions.filter((x) => x.id !== message.suggestion.id), message.suggestion], suggestionsUsed: s.suggestionsUsed + (message.suggestion.kind === "brief" || s.suggestions.some((x) => x.id === message.suggestion.id) ? 0 : 1) })
      case "suggestions":
        if (message.id) this.pending.delete(message.id)
        return this.set({ suggestions: list(message.suggestions, s.suggestions).filter(row => this.contacts.mailVisible(row.id)), suggestionsUsed: message.used ?? 0 })
      case "features": {
        const scans = !s.features.includes("scan.connect")
        this.set({ features: list(message.types, s.features) })
        if (!s.features.includes(PHONE_FEATURE)) this.loadPhone()
        if (this.state.features.includes("billing.test")) this.loadUsage()
        if (scans) this.scanStatus()
        this.loadDid()
        return
      }
      case "scan": {
        const { type: _, id, ...scan } = message
        if (id) this.pending.delete(id)
        if (id && id === this.scanAsk) this.scanAsk = undefined
        if (s.scan && s.scan.scan !== scan.scan && s.scan.started_at > scan.started_at) return
        return this.set({ scan })
      }
      case "feed.detail": {
        if (!message.id || !message.item || this.pending.get(message.id) !== feedDetailTarget(message.item.id)) return
        this.pending.delete(message.id)
        this.feedDetailPreviews.delete(message.id)
        // His own reply and its version only ever change together.
        const read = <T extends FeedItem>(f: T): T => f.id !== message.item.id ? f : { ...f, ...(f.saved_reply && { draft: undefined, saved_reply: undefined }), ...message.item }
        const { id, seen, thread = [] } = message.item
        const card = [s.feed, s.mail ?? [], s.foundMail].flat().find((item) => item.id === id)
        // What came after the email on the card goes on it too: a list where he answers shows no conversation.
        const since = card?.app === "gmail" ? thread.filter((one) => !one.from.you && one.at > (card.sent_at ?? card.at)) : []
        return this.set({ feed: s.feed.map(read), mail: s.mail && s.mail.map(read), foundMail: s.foundMail.map(read),
          ...(seen && { newerMail: { ...s.newerMail, [id]: addNewer(s.newerMail[id], { seen, messages: since }) } }) })
      }
      case "feed.found":
        if (this.pending.get(message.id) !== "mail-search" || !s.mailSearch) return
        this.pending.delete(message.id)
        this.noteMailboxes(message.items)
        return this.set({ mailSearch: { query: s.mailSearch.query, rows: message.items.filter((row) => this.contacts.mailVisible(row.id)), ...(message.failed ? { failed: true } : {}) } })
      case "event.answered": return this.answered(message)
      case "calendar.found":
        if (this.pending.get(message.id) === "event-again") {
          this.pending.delete(message.id)
          this.again = undefined
          const again = (rows: FoundEvent[]) => rows.map((row) => message.events.find(({ id }) => inviteKey(id) === inviteKey(row.id)) ?? row)
          return this.set({ foundEvents: again(s.foundEvents), ...(s.eventSearch?.rows && { eventSearch: { ...s.eventSearch, rows: again(s.eventSearch.rows) } }) })
        }
        if (this.pending.get(message.id) !== "event-search" || !s.eventSearch) return
        this.pending.delete(message.id)
        this.set({ eventSearch: { query: s.eventSearch.query, rows: message.events, accounts: message.accounts, ...(message.failed ? { failed: true } : {}) }, ...(message.accounts ? { eventAccounts: message.accounts } : {}) })
        return this.readAgain()
      case "catchup": {
        if (message.id) this.pending.delete(message.id)
        const { type: _type, id: _id, suggestion, ...found } = message
        return this.set({ catchups: { ...s.catchups, [suggestion]: found } })
      }
      case "travel": {
        const { type: _type, id, event, ...found } = message
        const asked = id ? this.travelAsked.get(id) : undefined
        if (id) this.travelAsked.delete(id)
        return this.set({ travel: { ...s.travel, [event]: { ...found, ...asked, at: clock() } } })
      }
      case "errand": {
        if (message.id) this.pending.delete(message.id)
        const { type: _type, id: _id, task, ...found } = message
        return this.set({ errands: { ...s.errands, [task]: found } })
      }
      case "suggestions.settings": {
        if (message.id) this.pending.delete(message.id)
        const { type: _type, id: _id, ...proactive } = message
        return this.set({ proactive })
      }
      case "quick":
        return this.set({ quick: list(message.items, s.quick) })
      case "paused":
        if (s.paused && !message.paused && s.connection === "connecting") this.waitForConnection()
        return this.set({ paused: message.paused, ...(message.paused && s.connection === "offline" ? { connection: "connecting" } : {}) })
      case "apps.catalog": {
        this.pending.delete(message.id)
        if (message.id !== this.browsing || !s.catalog) return
        const { catalog: _cleared, ...errors } = s.errors
        return this.set({ errors, catalog: { ...s.catalog, apps: [...s.catalog.apps, ...list(message.apps, [])], total: message.total, next: message.next, categories: message.categories ?? s.catalog.categories, loading: false } })
      }
      case "settings": {
        const settings = message.settings
        const changed = s.settings && (s.settings.epoch !== settings.epoch || s.settings.account_key !== settings.account_key
          || (!settings.account_key && s.settings.account?.home && s.settings.account.home !== settings.account?.home))
        if (changed) this.holdMailUpdates()
        if (s.settings && (s.settings.epoch !== message.settings.epoch || s.settings.account_key !== message.settings.account_key)) {
          this.resetConnections()
          if (s.connection === "online" && (message.settings.account_key || message.settings.account?.home)) this.loadApps()
        }
        const tv = message.settings.tv
        const change = this.tvChange
        if (change && tv && (change.value === "forget" ? !tv.tv : tv.on === change.value)) {
          this.pending.delete(change.id)
          this.tvChange = undefined
          this.release("tv-control")
          this.clearError("tv-control")
        }
        const { tv: previous, ...others } = s.deviceStates
        const reset = previous && (!tv?.on || tv.tv?.host !== s.settings?.tv?.tv?.host || tv.revision !== s.settings?.tv?.revision)
        const appOnly = s.appOnly || settings.appOnly === true
        return this.set({ settings, appOnly, voice: appOnly && (!s.appOnly || (s.settings?.talk && !settings.talk)) ? initial.voice : s.voice, ...(reset ? { deviceStates: others } : {}), ...(changed ? { updates: [] } : {}) })
      }
      case "tv.found":
        return this.set({ tv: { ...s.tv, found: list(message.tvs, s.tv.found), scanning: !message.done } })
      case "tv.pairing": {
        const host = message.host || s.tv.pairing?.host || ""
        const was = s.tv.pairing?.host === host ? s.tv.pairing : null
        const found = s.tv.found.find((t) => t.host === host)
        return this.set({ tv: { ...s.tv, pairing: { host, name: was?.name ?? found?.name, brand: message.brand ?? was?.brand ?? found?.brand, state: message.state, length: message.length, message: message.message } } })
      }
      case "bots": {
        if (message.revision < (s.bots?.revision ?? -1)) return
        const { bots, history, tracking, revision, waitingOn } = message
        this.set({ bots: { bots, history, tracking, revision }, ...this.waiting(waitingOn, revision) })
        return
      }
      case "bots.changed":
        if (message.revision <= (s.bots?.revision ?? -1)) return
        if (s.writing["bots-load"]) this.botsMissed = Math.max(this.botsMissed, message.revision)
        else void this.bots()
        return
      case "usage": {
        if (message.id) this.pending.delete(message.id)
        if (message.billing && s.billing && message.billing.revision < s.billing.revision) return
        const billing = message.billing === undefined ? s.billing : message.billing
        if (s.features.includes("billing.test") && message.billing === undefined && message.usage && message.usage.plan !== s.usage?.plan) return
        const usage = message.usage ? { ...message.usage, live: message.live ?? message.usage.live } : null
        return this.set({ usage, billing, ...(!usage || usage.plan !== s.usage?.plan || billing?.state !== s.billing?.state ? { planEvent: null } : {}) })
      }
      case "billing.url": {
        const target = this.pending.get(message.id)
        const action = this.billingPending.get(message.id)
        if (!target || !action) return
        this.pending.delete(message.id)
        this.billingPending.delete(message.id)
        if (!s.features.includes("billing.test") || (action === "site" && !s.features.includes("billing.site")) ||
            action !== message.action || !billingUrl(action, message.url)) {
          return this.set({ errors: { ...s.errors, [target]: "Couldn't open test billing. Try again." } })
        }
        this.send({ type: "open", target: message.url })
        return this.set({ sent: { ...s.sent, [target]: Date.now() } })
      }
      case "usage.notice":
      case "usage.paused": {
        if (!message.usage) {
          if (!message.spending) return
          const { percent, limit } = message.spending
          const cap = `${message.resets_at}:${limit}`
          const key = `${cap}:${percent < 100 ? "near" : "reached"}`
          if (this.spendingSeen === key || this.spendingSeen === `${cap}:reached` || (s.planEvent?.kind === "spending" && s.planEvent.key === key && s.planEvent.percent === percent)) return
          return this.set({ planEvent: { kind: "spending", percent, key, resets_at: message.resets_at, at: Date.now() } })
        }
        if (s.features.includes("billing.test") && (s.billing?.state === "past_due" || message.usage.plan !== s.usage?.plan)) return
        const kind = message.type === "usage.paused" ? "paused" : "notice"
        const repeat = kind === "paused" && s.planEvent?.kind === "paused" && s.planEvent.resets_at === message.resets_at
        this.set({ usage: { ...message.usage, live: message.live ?? message.usage.live }, planEvent: repeat ? s.planEvent : { kind, resets_at: message.resets_at, at: Date.now() } })
        return this.loadUsage()
      }
      case "history.deleted":
        if (message.id) this.pending.delete(message.id)
        for (const id of list(message.turns, [])) this.deletedTurns.add(id)
        return this.set({ turns: s.turns.filter((turn) => !this.deletedTurns.has(turn.id)) })
      case "apps": {
        const loadReply = message.id && this.pending.get(message.id) === "load-apps"
        const current = loadReply && !!message.id && !this.priorUpdateRequests.has(message.id)
        const relevant = !message.id || loadReply || message.id === this.gmailUnlink
        const recovering = this.updatesBlocked
        if (message.id) this.pending.delete(message.id)
        if (message.id === this.gmailUnlink) this.gmailUnlink = undefined
        if (relevant && Array.isArray(message.apps)) {
          if (!message.apps.some((a) => a.slug === "gmail" && a.status === "connected")) this.holdMailUpdates()
          else if (current && !this.gmailUnlink) {
            this.updateInventory = message.id
            this.updatesBlocked = false
          } else if ((!message.id || loadReply) && !this.updateInventory && !this.gmailUnlink && !this.appRemovals.size && s.connection === "online" && (recovering || s.settings?.account_key !== "")
            && ![...this.pending].some(([id, target]) => target === "load-apps" && !this.priorUpdateRequests.has(id))) this.loadApps()
        }
        if (this.updatesBlocked) this.set({ updates: [] })
        if (listed(message)) this.inventory(message)
        if (recovering && !this.updatesBlocked && s.connection === "online") this.refreshFeed(true)
        if (s.scan) this.scanStatus()
        return
      }
      case "device.state":
        return this.set({ deviceStates: { ...s.deviceStates, ...Object.fromEntries(message.states.map((x) => [x.device_id, x])) } })
      case "devices":
        if (message.id) this.pending.delete(message.id)
        if (!Array.isArray(message.devices)) return this.fail("load-devices", "Couldn't read your devices.")
        this.cancelReads("load-devices")
        this.clearError("load-devices")
        return this.set({ devices: message.devices })
      case "devices.link":
        this.pending.delete(message.id)
        if (message.id !== this.linking) return
        return this.set({ deviceCode: message.code && message.url?.startsWith("https://") ? { code: message.code, url: message.url, expires_at: message.expires_at ?? Date.now() + 600_000 } : { error: message.error ?? "unavailable" } })
      case "apps.connect": {
        this.pending.delete(message.id)
        const slug = this.attemptFor(message.id)
        if (!slug || s.connection !== "online") return
        if (!message.url?.startsWith("https://") || message.error) {
          this.attempt(slug)
          return this.set({ link: { name: message.name, error: message.error ?? "unavailable", at: Date.now() } })
        }
        const id = nextId()
        this.attempt(slug, { ...s.connectingApps[slug], phase: "browser", id, key: message.connection_key, name: message.name })
        this.send({ type: "open", id, target: message.url }, `connect-${slug}`)
        this.refreshAttempt = 0
        this.scheduleCheck()
        return this.set({ link: { name: message.name, url: message.url, at: Date.now() } })
      }
      case "feed": {
        const requested = message.id && this.pending.get(message.id) === "load-feed"
        if (Array.isArray(message.items)) this.noteMailboxes([...message.items, ...message.mail ?? []])
        if (Array.isArray(message.items) && (requested || message.contacts)) this.contacts.update(message.contacts, message.names)
        if (message.updates_reset) {
          this.holdMailUpdates()
          return this.set({ updates: [] })
        }
        const current = message.id ? (this.pending.delete(message.id) || this.writes.has(message.id)) && !this.priorUpdateRequests.has(message.id)
          : message.updates_for === this.updateInventory || !message.updates
        const allowed = current && !message.updates_discarded && !this.updatesBlocked && s.connection === "online"
        const receiptOnly = !message.items && !message.updates && (message.sent || message.failed || message.accepted)
        const updates = allowed && !receiptOnly ? list(message.updates, []) : s.updates
        if (!message.items && message.updates) {
          if (!allowed) return
          const retired = new Set(message.no_reply)
          const feed = retired.size ? s.feed.filter((item) => item.app !== "gmail" || item.kind !== "reply" || !retired.has(item.id)) : s.feed
          return this.set({ updates, feed })
        }
        const reading = list(message.reading, message.items ? [] : s.reading)
        const partial = list(message.partial, message.items ? [] : s.partial).filter((slug) => !reading.includes(slug))
        if (Array.isArray(message.items)) {
          this.checked("feed", message.checks, partial, reading)
          this.followFeed(reading, partial)
          if (requested && this.state.checks.some(c => c.channel === "feed" && c.status === "unchecked" && c.last_success !== undefined)) this.loadApps()
          this.scanAgain(message.checks)
        }
        const replyEdits = { ...s.replyEdits }
        const replyBases = { ...s.replyBases }
        let newerMail = { ...s.newerMail }
        for (const id of message.sent ?? []) {
          this.sentReplies.add(id)
          this.unsureReplies.delete(id)
          delete replyEdits[id]
          delete replyBases[id]
          delete newerMail[id]
        }
        for (const failure of message.failed ?? []) {
          if (failure.maybe_sent && !this.sentReplies.has(failure.item)) this.unsureReplies.add(failure.item)
          if (!failure.newer) continue
          const item = [s.feed, s.mail ?? [], s.foundMail].flat().find((item) => item.id === failure.item)
          if (item && replyEdits[item.id] === undefined) {
            const { text, base } = replyOf(item, s)
            replyEdits[item.id] = text
            replyBases[item.id] = base
          }
          newerMail[failure.item] = addNewer(newerMail[failure.item], failure.newer)
        }
        const acted = message.id && this.feedActs.get(message.id)
        if (message.id) this.feedActs.delete(message.id)
        const detail = shownDetail()
        const kept = <T extends FeedItem>(before: T[], after: T[]) => {
          const found = keepAnswering(before, after, newerMail, (item) => item.id !== acted && !this.sentReplies.has(item.id) && this.contacts.mailVisible(item.id)
            && (Boolean(replyEdits[item.id]?.trim()) || (detail?.kind === "feed" && detail.id === item.id)))
          newerMail = found.newerMail
          return found.items
        }
        const feed = this.feedWithReceipts(kept(s.feed, list(message.items, s.feed).filter(item => item.id !== message.accepted && this.contacts.mailVisible(item.id))))
        const mail = message.mail ? kept(s.mail ?? [], message.mail.filter(row => this.contacts.mailVisible(row.id))) : s.mail
        const unavailableFeedDetails = { ...s.unavailableFeedDetails }
        if (Array.isArray(message.items)) {
          for (const { id, at } of feed) {
            const unavailable = unavailableFeedDetails[id]
            if (unavailable?.reason === "outdated" && unavailable.item.at === at && s.feed.some((item) => item.id === id)) continue
            delete unavailableFeedDetails[id]
          }
        }
        return this.set({
          feed,
          ...(message.accepted && { suggestions: s.suggestions.filter(({ id }) => id !== "calendar.rsvp:" + message.accepted && id !== "calendar.connect:" + message.accepted) }),
          mail,
          mailMore: message.mail ? message.mail_more === true : s.mailMore,
          updates,
          ...this.waiting(message.waitingOn, message.botRevision),
          unavailableFeedDetails,
          replyEdits,
          replyBases,
          newerMail,
          partial,
          reading,
          loaded: { ...s.loaded, feed: s.loaded.feed || Array.isArray(message.items) },
        })
      }
      case "place": {
        const { type: _type, ...place } = message
        return this.set({ place, loaded: { ...s.loaded, place: true } })
      }
      case "weather": {
        const { type: _type, id, ...weather } = message
        if (id) this.pending.delete(id)
        cacheWeather(weather)
        return this.set({ weather })
      }
      case "ok": {
        if (message.id === this.tvChange?.id) return
        if (message.id && message.id === this.scanAsk) {
          this.scanAsk = undefined
          return this.set({ scan: null })
        }
        if (message.id?.startsWith(FEED_CHECK_PREFIX)) {
          const missed = this.missedChecks
          this.missedChecks = 0
          return missed < 2 ? undefined : this.refreshFeed()
        }
        const target = this.pending.get(message.id)
        this.pending.delete(message.id)
        if (target) this.set({ sent: { ...s.sent, [target]: Date.now() } })
        return
      }
      case "error": {
        if (message.id) {
          this.retireGmailUnlink(message.id)
          this.appRemovals.delete(message.id)
        }
        if (message.id?.startsWith(FEED_CHECK_PREFIX)) return ++this.missedChecks < 2 ? undefined : this.fail("load-feed", message.error || "Couldn't check connected apps. Try again.")
        if (message.id?.startsWith(FEED_DETAIL_PREFIX) && !this.pending.has(message.id)) return
        if ((message.id?.startsWith(MAIL_SEARCH_PREFIX) || message.id?.startsWith(EVENT_SEARCH_PREFIX)) && !this.pending.has(message.id)) return
        if (message.id?.startsWith("core-") || message.id?.startsWith("write-") || ((message.id?.startsWith("memory-search-") || message.id?.startsWith("memory-load-")) && !this.pending.has(message.id))) return
        if (message.id?.startsWith("catalog-") && (message.id !== this.browsing || !this.pending.has(message.id))) return
        const target = this.pending.get(message.id) ?? "global"
        if (target === "tv" && message.error === "TV control is off on this Mac." && s.settings?.tv) {
          this.set({ settings: { ...s.settings, tv: { ...s.settings.tv, on: false } } })
        }
        const detailPreview = this.feedDetailPreviews.get(message.id)
        this.pending.delete(message.id)
        this.billingPending.delete(message.id)
        this.feedDetailPreviews.delete(message.id)
        if (target === "open") return void toast.error(message.error || "Couldn't open that.")
        if (target.startsWith("task-complete-")) return void toast.error(message.error || "Couldn't change that task.")
        const reason = detailPreview && unavailableFeedDetailReasons.get(message.error)
        if (detailPreview && reason) {
          const item = s.feed.find((item) => item.id === detailPreview.id) ?? detailPreview
          this.set({ unavailableFeedDetails: { ...s.unavailableFeedDetails, [item.id]: { item, reason } } })
          return this.refreshFeed()
        }
        if (target.startsWith("task-help-")) {
          const { [target.slice("task-help-".length)]: _stale, ...errands } = this.state.errands
          this.set({ errands })
        }
        if (target === "load-devices" && message.error === "unavailable") return this.fail(target, "Couldn't load your devices.")
        return this.fail(target, message.error || "Remy's servers didn't say why that failed. Try again in a minute.")
      }
    }
  }
}
