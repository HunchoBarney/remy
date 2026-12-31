import { clock } from "@/lib/clock"
import type { RemyClient } from "./client"
import type { TodayRead } from "./today-read"
import type { Attempt, Check, Removal } from "./connections"
import { readSnapshot, writeSnapshot, type Snapshot, type SnapshotPart } from "./snapshot"
import type {
  ActivityItem,
  AgendaItem,
  BillingAction,
  BillingStatus,
  BotSnapshot,
  CalEvent,
  CalendarSource,
  CatalogApp,
  CatalogCategory,
  Catchup,
  Confirm,
  ConnectError,
  ConnectedApp,
  Connection,
  Device,
  DeviceLinkError,
  DeviceState,
  Did,
  Errand,
  Fact,
  FeedItem,
  FoundEvent,
  Inbound,
  KeptBase,
  MailRow,
  NewerMail,
  Outbound,
  Part,
  Place,
  PlanUsage,
  ProactiveSettings,
  QuickAction,
  Run,
  ScanFrame,
  Settings,
  Suggestion,
  Task,
  TaskList,
  TaughtSender,
  Travel,
  Turn,
  Tv,
  TvBrand,
  TvPairState,
  VoiceState,
  WaitingOn,
  Weather,
} from "./types"
import type { AnswerState } from "./invites"

export type Write = Outbound extends infer T ? (T extends { id: string } ? Omit<T, "id"> & { id?: string } : never) : never
export const DRAFT_BATCH = 10
/** How many finished steps a run keeps for Chat to show. */
export const RUN_STEPS = 4
export const FEED_DETAIL_PREFIX = "feed-detail-"
export const FEED_CHECK_PREFIX = "feed-check-"
export const MAIL_SEARCH_PREFIX = "mail-search-"
export const EVENT_SEARCH_PREFIX = "event-search-"
export const MAIL_APPS = new Set(["gmail", "outlook"])
/** Messages that carry mail, which a mailbox that was lost can no longer show. */
export const LOST_MAIL = new Set<Inbound["type"]>(["feed", "feed.detail", "feed.found", "suggestion", "suggestions"])
export const feedDetailTarget = (itemId: string) => FEED_DETAIL_PREFIX + itemId

export type UnavailableFeedDetail = { item: FeedItem; reason: "missing" | "outdated" | "disconnected" }
export const unavailableFeedDetailReasons = new Map<string, UnavailableFeedDetail["reason"]>([
  ["That item has gone; refresh the feed.", "missing"],
  ["That Gmail card is out of date. Refresh Inbox and choose an email again.", "outdated"],
  ["That Gmail mailbox isn't connected. Refresh Inbox to see mail from connected accounts.", "disconnected"],
])

export interface RemyState {
  homeGeneration: number
  loaded: { history: boolean; memory: boolean; node: boolean; apps: boolean; feed: boolean; place: boolean; activity: boolean; tasks: boolean; usage: boolean }
  apps: ConnectedApp[]
  connectingApps: Record<string, Attempt>
  removing: string[]
  hiddenNotices: string[]
  checks: Check[]
  feedCheckFailure?: { results: Check[]; attempts: Record<string, Attempt> }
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
  answers: Record<string, AnswerState>
  /** Mail he opened from a search, kept so its card can fill in while the search moves on. */
  foundMail: MailRow[]
  bots?: BotSnapshot
  waitingOn?: WaitingOn[]
  updates: string[]
  unavailableFeedDetails: Record<string, UnavailableFeedDetail>
  partial: string[]
  /** Apps whose first read is still running; Home gets the feed again as each lands. */
  reading: string[]
  feedCurrent: boolean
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
  calendarGrid: (NonNullable<RemyState["calendar"]> & { unseen?: boolean; /** Halves still drawn from the saved Home, whose rows lack notes and guests: they can only be looked at. */ saved?: Part[] }) | null
  /** The year open in Calendar. Events from the brain's calendars have only their times. */
  calendarYear: { from: number; to: number; calendars: CalendarSource[]; events: CalEvent[]; loading: boolean; unseen: boolean } | null
  mutes: { app: string; id: string; name: string }[]
  taught: TaughtSender[]
  tasks: { lists: TaskList[]; tasks: Task[] } | null
  catalog: { query: string; category: string; apps: CatalogApp[]; total: number; next?: string; categories: CatalogCategory[]; loading: boolean } | null
  settings: Settings | null
  appOnly: boolean
  /** The Fire TV setup card: what the latest scan has found, and the latest pairing attempt. */
  tv: { found: Tv[]; scanning: boolean; pairing: { host: string; name?: string; brand?: TvBrand; state: TvPairState; length?: number; message?: string } | null }
  /** This home's plan this month; null for a beta tester or the owner, who have no plan. */
  hosted: { paused: boolean; revision: number } | null
  usage: PlanUsage | null
  billing: BillingStatus | null
  /** The latest usage.notice or usage.paused, for the toast or the plan sheet; at tells one arrival from the next. */
  planEvent: { kind: "notice" | "paused"; resets_at: number; at: number } | { kind: "spending"; percent: number; key: string; resets_at: number; at: number } | null
  /** Window messages beyond the base set that the brain says it handles; controls for the rest stay hidden. */
  features: string[]
  featuresCurrent: boolean
  errors: Record<string, string>
  writing: Record<string, boolean>
  readonly composerDraft: string
  replyEdits: Record<string, string>
  /** Which of his own replies each edit was made from. */
  replyBases: Record<string, KeptBase>
  /** What has come into the conversation of a card he is answering, and what he has been shown of it. */
  newerMail: Record<string, NewerMail>
  /** When each target's latest write was answered with ok. */
  sent: Record<string, number>
  /** Parts shown from the saved Home that the brain hasn't sent again yet, with when it last sent each. */
  stale: Partial<Record<SnapshotPart, number>>
  /** The Mac has sent its own reminders or events again this open, so those count as fresh while the brain's half is still the saved one. */
  macFresh: Partial<Record<"tasks" | "calendar", true>>
}

export const initial: RemyState = {
  homeGeneration: 0,
  loaded: { history: false, memory: false, node: false, apps: false, feed: false, place: false, activity: false, tasks: false, usage: false },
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
  feedCurrent: false,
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
  calendarYear: null,
  mutes: [],
  taught: [],
  tasks: null,
  settings: null,
  appOnly: false,
  tv: { found: [], scanning: false, pairing: null },
  hosted: null,
  usage: null,
  billing: null,
  planEvent: null,
  features: [],
  featuresCurrent: false,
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
export const list = <T,>(next: T[] | undefined, kept: T[]) => (Array.isArray(next) ? next : kept)
export const appRequestId = () => crypto.getRandomValues(new Uint32Array(4)).join("-")
export type AppList = Extract<Inbound, { type: "apps"; apps: ConnectedApp[] }>
export const listed = (message: Extract<Inbound, { type: "apps" }>): message is AppList => Array.isArray(message.apps)
export const nextId = () => `ui-${Date.now().toString(36)}-${(seq++).toString(36)}`
export const TASK_ASSIST_SUFFIX = "-task-assist"
export const HOME_SCOPED = /^((request|stop|undo|device\.nickname)$|(feed|apps|tasks?|calendar|event|suggestions?|history|memory|catchup|travel|run|bots|did|hosted)\.)/

export const CONNECT_MS = 5_000
export const FIRST_CONNECT_MS = 20_000
export const SAVE_MS = 500
export const SENT_WRITES = new Set<string>(["feed.submit", "feed.send", "feed.act", "confirm.answer", "calendar.create", "calendar.update", "calendar.delete", "event.rsvp", "event.save", "event.delete", "suggestion.act", "tasks.create", "tasks.update", "tasks.complete"])
export const ANSWER_MS = 15_000
export const SNOOZE_UNDO_MS = 6_000
export const YEAR_ANSWER_MS = 45_000
export const CONNECT_ANSWER_MS = 90_000
export const FEED_LATE_MS = 45_000
export const FEED_RETRIES_MS = [35_000, 2 * 60_000, 10 * 60_000]
export const SEND_UNCONFIRMED = "Sending wasn't confirmed. Check the app before sending again."

export type CalParts = Partial<Record<Part, { calendars: CalendarSource[]; events: CalEvent[] }>>
export type TaskParts = Partial<Record<Part, { lists: TaskList[]; tasks: Task[] }>>

export function homeChanged(previous: Settings | null, next: Settings) {
  if (!previous) return false
  if (previous.epoch && previous.epoch !== next.epoch) return true
  if (previous.account_key) return previous.account_key !== next.account_key
  return !next.account_key && !previous.epoch && Boolean(previous.account?.home) && previous.account?.home !== next.account?.home
}

export function wholeMacPart(message: Inbound, calendar: RemyState["calendar"]) {
  if (message.type === "tasks" && message.part === "mac" && Array.isArray(message.tasks) && Array.isArray(message.lists)) return "tasks" as const
  if (message.type === "calendar" && message.part === "mac" && Array.isArray(message.events) && Array.isArray(message.calendars)
      && (!calendar || (calendar.from === message.from && calendar.to === message.to))) return "calendar" as const
}

export function restoreSnapshotState(
  key: string | null,
  freshAt: Partial<Record<SnapshotPart, number>>,
): { patch: Partial<RemyState>; taskParts?: TaskParts; calParts?: CalParts } {
  const today = new Date(clock()).setHours(0, 0, 0, 0)
  const snap = readSnapshot(Date.now(), today, key)
  if (!snap) return { patch: {} }
  const stale: RemyState["stale"] = {}
  if (snap.earlier) {
    stale.calendar = snap.earlier.at
    const left = (half?: { calendars: CalendarSource[]; events: CalEvent[] }) => half && { ...half, events: half.events.filter((event) => event.end > today) }
    const { mac, brain } = snap.earlier.parts
    snap.calendar = { at: snap.earlier.at, from: today, to: new Date(today).setHours(72), parts: { mac: left(mac), brain: left(brain) } }
  }
  for (const part of ["feed", "suggestions", "tasks", "calendar", "apps", "devices"] as const) {
    const at = snap[part]?.at
    if (at !== undefined && !(part === "calendar" && snap.earlier)) stale[part] = freshAt[part] = at
  }
  const merged = <T, K extends keyof T>(halves: Partial<Record<Part, T>>, keys: K[]) =>
    Object.fromEntries(keys.map((k) => [k, [halves.mac, halves.brain].flatMap((half) => (half?.[k] as unknown[]) ?? [])])) as { [P in K]: T[P] }
  return {
    taskParts: snap.tasks?.parts,
    calParts: snap.calendar?.parts,
    patch: {
      stale,
      loaded: { ...initial.loaded, feed: Boolean(snap.feed), tasks: Boolean(snap.tasks), apps: Boolean(snap.apps) },
      ...(snap.feed ? { feed: snap.feed.items, mail: snap.feed.mail ?? null, mailMore: snap.feed.more === true, partial: snap.feed.partial, checks: snap.feed.checks ?? [] } : {}),
      ...(snap.suggestions ? { suggestions: snap.suggestions.items, suggestionsUsed: snap.suggestions.used } : {}),
      ...(snap.tasks ? { tasks: merged(snap.tasks.parts, ["lists", "tasks"]) } : {}),
      ...(snap.calendar ? { calendar: { from: snap.calendar.from, to: snap.calendar.to, ...merged(snap.calendar.parts, ["calendars", "events"]), loading: false } } : {}),
      ...(snap.apps ? { apps: snap.apps.items } : {}),
      ...(snap.devices ? { devices: snap.devices.items } : {}),
    },
  }
}

export function persistSnapshot(
  key: string,
  state: RemyState,
  freshAt: Partial<Record<SnapshotPart, number>>,
  taskParts: TaskParts,
  calParts: CalParts,
) {
  const snap: Snapshot = { v: 3, key }
  if (freshAt.feed) snap.feed = { at: freshAt.feed, items: state.feed, ...(state.mail ? { mail: state.mail } : {}), ...(state.mailMore ? { more: true as const } : {}), partial: state.partial, checks: state.checks }
  if (freshAt.suggestions) snap.suggestions = { at: freshAt.suggestions, items: state.suggestions, used: state.suggestionsUsed }
  if (freshAt.tasks) snap.tasks = { at: freshAt.tasks, parts: taskParts }
  if (freshAt.calendar && state.calendar) snap.calendar = { at: freshAt.calendar, from: state.calendar.from, to: state.calendar.to, parts: calParts }
  if (freshAt.apps) snap.apps = { at: freshAt.apps, items: state.apps }
  if (freshAt.devices && state.devices) snap.devices = { at: freshAt.devices, items: state.devices }
  writeSnapshot(snap)
}

export function isHeldForStale(
  message: Write,
  state: RemyState,
  taskParts: TaskParts,
  calParts: CalParts,
): boolean {
  const { stale, macFresh } = state
  const mac = (part: "tasks" | "calendar", id: string) =>
    Boolean(macFresh[part] && (part === "tasks" ? taskParts.mac?.tasks : calParts.mac?.events)?.some((item) => item.id === id))
  switch (message.type) {
    case "device.nickname": return state.connection !== "online" || state.devices === null || stale.devices !== undefined || !!state.errors["load-devices"]
    case "feed.act": case "feed.review": case "feed.submit": case "feed.send": return stale.feed !== undefined
    case "feed.draft": return Boolean(message.explicit) && stale.feed !== undefined
    case "suggestion.act": return stale.suggestions !== undefined
    case "tasks.update": return stale.tasks !== undefined && !mac("tasks", message.task.id)
    case "tasks.complete": return stale.tasks !== undefined && !mac("tasks", message.task)
    case "calendar.update": return stale.calendar !== undefined && !mac("calendar", message.event.id)
    case "calendar.delete": return stale.calendar !== undefined && !mac("calendar", typeof message.event === "string" ? message.event : message.event.id)
    case "event.rsvp": return message.shown ? state.connection !== "online" : stale.calendar !== undefined && !mac("calendar", message.event)
    case "event.open": case "event.save": case "event.delete": return state.connection !== "online"
    default: return false
  }
}

export function clearedHomePatch(state: RemyState): Partial<RemyState> {
  return {
    homeGeneration: state.homeGeneration + 1, settings: null, sent: {}, composerDraft: "", confirms: [], runs: [],
    catchups: {}, errands: {}, travel: {}, link: null,
    turns: [], moreHistory: false, loadingHistory: false, facts: [], memorySearch: null, learning: initial.learning, errors: {},
    feed: [], snoozed: {}, mail: null, mailMore: false, mailSearch: null, foundMail: [], eventSearch: null, eventAccounts: null, foundEvents: [], answers: {}, updates: [], partial: [], reading: [], feedCurrent: false, mutes: [], taught: [], replyEdits: {}, replyBases: {}, newerMail: {}, unavailableFeedDetails: {},
    hosted: null, deviceCode: null, deviceStates: {}, features: state.features.filter((type) => type !== "devices.link" && type !== "device.nickname" && type !== "hosted.settings"),
    did: null, activity: [], suggestions: [], suggestionsUsed: 0, tasks: null, calendar: null, apps: [], devices: null, stale: {}, macFresh: {},
    loaded: { ...state.loaded, history: false, memory: false, feed: false, tasks: false, apps: false, activity: false, usage: false },
  }
}

export type ClientHost = RemyClient["host"]

export class ClientSession {
  pending = new Map<string, string>()
  retiredConfirms = new Set<string>()
  retiredRuns = new Set<string>()
  removals = new Map<string, Removal>()
  removed = new Set<string>()
  lost = new Set<string>()
  known = new Map<string, string>()
  mailboxes = new Map<string, { slug: string; mailKey: string }>()
  inventoryScope = crypto.getRandomValues(new Uint32Array(4)).join("-")
  connectTimer?: ReturnType<typeof setTimeout>
  refreshAttempt = 0
  updatesBlocked = false
  updateInventory?: string
  priorUpdateRequests = new Set<string>()
  gmailUnlink?: string
  appRemovals = new Set<string>()
  travelAsked = new Map<string, { place: string; start: number }>()
  feedDetailPreviews = new Map<string, FeedItem>()
  snoozes = new Map<string, { timer: ReturnType<typeof setTimeout>; notice: string | number }>()
  writes = new Map<string, (message?: Inbound) => void>()
  dropBotsRead?: () => void
  lateAdds = new Set<string>()
  sending = new Set<string>()
  sentReplies = new Set<string>()
  unsureReplies = new Set<string>()
  reviewed = new Set<string>()
  reviewRequests = new Map<string, string>()
  reviewReceipts = new Map<string, { remaining?: Set<string>; retryable: boolean }>()
  billingPending = new Map<string, BillingAction>()
  awaitingHello = false
  connectionTimer?: ReturnType<typeof setTimeout>
  connectingLong = false
  historyUpdates?: Set<string>
  deletedTurns = new Set<string>()
  search?: { id: string; query: string }
  browsing?: string
  scanAsk?: string
  rescanned?: number
  tvAsk?: string
  tvChange?: { id: string; value: boolean | "forget" }
  linking?: string
  calParts: CalParts = {}
  calendarAt: Partial<Record<Part, number>> = {}
  calendarTimer?: ReturnType<typeof setTimeout>
  todayRead?: TodayRead
  taskParts: TaskParts = {}
  unsubscribe = () => {}
  freshAt: Partial<Record<SnapshotPart, number>> = {}
  waitingForMac = new Set<"calendar" | "tasks">()
  macReads: Partial<Record<"calendar" | "tasks", { id: string; order: number }>> = {}
  listOrder = 0
  requested = new Map<string, number>()
  displayed = new Map<string, number>()
  saveTimer?: ReturnType<typeof setTimeout>
  feedTimer?: ReturnType<typeof setTimeout>
  feedRetry = 0
  saved: unknown[] = []
  onFreshFeed: ((fresh: boolean) => void)[] = []
  feedWrites = new Set<string>()
  feedActs = new Map<string, string>()
  refreshOnSignIn = false
  spendingSeen: string | null = null
  missedChecks = 0
  waitingRevision = -1
  botsMissed = -1
}
