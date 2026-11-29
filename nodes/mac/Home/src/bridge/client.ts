import { cacheWeather, cachedWeather } from "@/lib/weather"
import { clock } from "@/lib/clock"
import { toast } from "sonner"
import type { Part, Weather, Task, TaskList, ActivityItem, AgendaItem, BillingAction, BillingStatus, Bridge, CalEvent, CalendarSource, CatalogApp, CatalogCategory, Confirm, ConnectError, ConnectedApp, Connection, Device, DeviceState, DeviceLinkError, Fact, FeedItem, Inbound, Outbound, PlanUsage, Place, ProactiveSettings, QuickAction, Run, Settings, Suggestion, Turn, VoiceState, Tv, TvBrand, TvPairState } from "./types"

type Write = Outbound extends infer T ? (T extends { id: string } ? Omit<T, "id"> & { id?: string } : never) : never

export interface RemyState {
  loaded: { history: boolean; memory: boolean; node: boolean; apps: boolean; feed: boolean; place: boolean }
  apps: ConnectedApp[]
  /** This home's devices, pushed whenever one joins or is removed. */
  devices: Device[] | null
  /** What each device is playing and its volume, by Device.id or "tv". Proposed; only sent with the device.control feature. */
  deviceStates: Record<string, DeviceState>
  /** The newest code for adding a device, or why there isn't one. */
  deviceCode: { code: string; url: string; expires_at: number } | { error: DeviceLinkError } | null
  feed: FeedItem[]
  partial: string[]
  place: Place | null
  weather: Weather | null
  link: { name?: string; error?: ConnectError; url?: string; at: number } | null
  connection: Connection
  voice: { state: VoiceState; level: number; partial: string }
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
  suggestions: Suggestion[]
  suggestionsUsed: number
  proactive: ProactiveSettings | null
  quick: QuickAction[]
  paused: boolean
  calendar: { from: number; to: number; calendars: CalendarSource[]; events: CalEvent[]; loading: boolean } | null
  mutes: { app: string; id: string; name: string }[]
  tasks: { lists: TaskList[]; tasks: Task[] } | null
  catalog: { query: string; category: string; apps: CatalogApp[]; total: number; next?: string; categories: CatalogCategory[]; loading: boolean } | null
  settings: Settings | null
  /** The Fire TV setup card: what the latest scan has found, and the latest pairing attempt. */
  tv: { found: Tv[]; scanning: boolean; pairing: { host: string; name?: string; brand?: TvBrand; state: TvPairState; length?: number; message?: string } | null }
  /** This home's plan this month; null for a beta tester or the owner, who have no plan. */
  usage: PlanUsage | null
  billing: BillingStatus | null
  /** The latest usage.notice or usage.paused, for the toast or the plan sheet; at tells one arrival from the next. */
  planEvent: { kind: "notice" | "paused"; resets_at: number; at: number } | null
  /** Window messages beyond the base set that the brain says it handles; controls for the rest stay hidden. */
  features: string[]
  errors: Record<string, string>
  /** When each target's latest write was answered with ok. */
  sent: Record<string, number>
}

const initial: RemyState = {
  loaded: { history: false, memory: false, node: false, apps: false, feed: false, place: false },
  apps: [],
  devices: null,
  deviceStates: {},
  deviceCode: null,
  feed: [],
  partial: [],
  place: null,
  weather: null,
  link: null,
  connection: "connecting",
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
  suggestions: [],
  suggestionsUsed: 0,
  proactive: null,
  quick: [],
  paused: false,
  catalog: null,
  calendar: null,
  mutes: [],
  tasks: null,
  settings: null,
  tv: { found: [], scanning: false, pairing: null },
  usage: null,
  billing: null,
  planEvent: null,
  features: [],
  errors: {},
  sent: {},
}

let seq = 0

/** A list a message replaces, or the one Home already has when the message leaves it out, so a partial push never empties a list or breaks a .length. */
const list = <T,>(next: T[] | undefined, kept: T[]) => (Array.isArray(next) ? next : kept)
const nextId = () => `ui-${Date.now().toString(36)}-${(seq++).toString(36)}`

/** How long Home waits for the brain before it shows what it has. */
const LOAD_MS = 3_000
/** How long an action waits for its answer before it says so. */
const ANSWER_MS = 15_000

function billingUrl(action: BillingAction, url: string): boolean {
  try {
    const target = new URL(url)
    if (target.protocol !== "https:" || target.port || target.username || target.password) return false
    if (action === "site") return target.pathname === "/billing" && !target.search && /^#[A-Za-z0-9_-]{43}$/.test(target.hash)
    return target.hostname === (action === "checkout" ? "checkout.stripe.com" : "billing.stripe.com")
  } catch { return false }
}

export class RemyClient {
  state: RemyState = initial
  private listeners = new Set<() => void>()
  private pending = new Map<string, string>()
  private billingPending = new Map<string, BillingAction>()
  private firstHistory?: string
  private search?: { id: string; query: string }
  private browsing?: string
  private tvAsk?: string
  private linking?: string
  /** Calendar and tasks arrive in two halves, the Mac's and the brain's; Home shows them merged. */
  private calParts: Partial<Record<Part, { calendars: CalendarSource[]; events: CalEvent[] }>> = {}
  private taskParts: Partial<Record<Part, { lists: TaskList[]; tasks: Task[] }>> = {}
  private unsubscribe = () => {}

  constructor(private bridge: Bridge) {
    this.state = { ...initial, weather: cachedWeather() }
  }

  start() {
    this.unsubscribe()
    this.unsubscribe = this.bridge.subscribe((message) => this.receive(message))
    this.send({ type: "hello" })
    this.firstHistory = this.send({ type: "history.get", limit: 20 })
    this.send({ type: "memory.list" })
    this.send({ type: "apps.list" })
    this.send({ type: "devices.list" })
    this.refreshFeed()
    this.send({ type: "suggestions.get", shape: 2 })
    this.send({ type: "tasks.get" })
    const today = new Date(clock()); today.setHours(0, 0, 0, 0)
    this.loadCalendar(today.getTime(), today.getTime() + 3 * 86_400_000)
    setTimeout(() => this.set({ loaded: { ...this.state.loaded, history: true, memory: true, apps: true, feed: true, place: true } }), LOAD_MS)
  }

  /** Asks for a fresh code to add a device with; the answer replaces the last one. */
  linkDevice() {
    this.set({ deviceCode: null })
    this.linking = this.send({ type: "devices.link" }, "devices")
  }

  refreshFeed() {
    this.send({ type: "feed.get" })
  }

  dispose() {
    this.unsubscribe()
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private set(patch: Partial<RemyState>) {
    this.state = { ...this.state, ...patch }
    this.listeners.forEach((listener) => listener())
  }

  send(message: Write, target?: string) {
    const id = message.id ?? nextId()
    if (message.type === "open") target = "open"
    if (target) {
      this.pending.set(id, target)
      if (message.type === "billing.open") this.billingPending.set(id, message.action)
      const { [target]: _cleared, ...errors } = this.state.errors
      this.set({ errors })
      if (target !== "composer") {
        setTimeout(() => {
          this.billingPending.delete(id)
          if (!this.pending.delete(id)) return
          if (target === "open") return
          if (target.startsWith("task-complete-")) return void toast.error("Couldn't confirm the task change.")
          this.set({ errors: { ...this.state.errors, [target]: "Remy didn't answer. Try again in a moment." } })
        }, ANSWER_MS)
      }
    }
    this.bridge.send({ ...message, id } as Outbound)
    return id
  }

  clearError(target: string) {
    const { [target]: _cleared, ...errors } = this.state.errors
    this.set({ errors })
  }

  ask(text: string) {
    this.send({ type: "request", text, via: "typed" }, "composer")
  }

  /** Searches memory on the brain, which ranks by meaning; an empty query ends the search. */
  searchMemory(query: string) {
    const q = query.trim()
    if (!q) {
      this.search = undefined
      return this.set({ memorySearch: null })
    }
    this.search = { id: this.send({ type: "memory.list", query: q }), query: q }
  }

  completeTask(task: string, done: boolean) {
    const target = `task-complete-${task}`
    if (Array.from(this.pending.values()).includes(target)) return
    this.send({ type: "tasks.complete", task, done }, target)
  }

  /** Loads the merged calendars (connected apps, the Mac's own, and Remy's) for a range. */
  loadCalendar(from: number, to: number) {
    const c = this.state.calendar
    if (c && c.from <= from && c.to >= to && !c.loading) return
    this.set({ calendar: { from, to, calendars: c?.calendars ?? [], events: c?.events ?? [], loading: true } })
    this.send({ type: "calendar.get", from, to }, "calendar")
  }

  /** Pages through the whole app catalog; the brain searches and filters it. */
  browse(query: string, category: string, more = false) {
    const c = this.state.catalog
    if (more && (!c?.next || c.loading)) return
    this.set({ catalog: { query, category, apps: more && c ? c.apps : [], total: more && c ? c.total : 0, next: undefined, categories: c?.categories ?? [], loading: true } })
    this.browsing = this.send({ type: "apps.catalog", query: query.trim() || undefined, category: category || undefined, ready: true, cursor: more ? c?.next : undefined, limit: 60 }, "catalog")
  }

  /** Browses the network for Fire TVs; the native side streams what it finds for about 4 s. */
  scanTv() {
    this.set({ tv: { ...this.state.tv, found: [], scanning: true } })
    this.tvAsk = this.send({ type: "tv.scan" }, "tv")
  }

  pairTv(host: string, name?: string) {
    const brand = this.state.tv.found.find((t) => t.host === host)?.brand
    this.set({ tv: { ...this.state.tv, pairing: { host, name, brand, state: "connecting" } } })
    this.tvAsk = this.send({ type: "tv.pair", host, name }, "tv")
  }

  /** The code the TV shows, for a TV that pairs with one. */
  sendTvCode(host: string, code: string) {
    const was = this.state.tv.pairing
    if (was?.host === host) this.set({ tv: { ...this.state.tv, pairing: { ...was, state: "connecting", message: undefined } } })
    this.tvAsk = this.send({ type: "tv.code", host, code }, "tv")
  }

  cancelTv() {
    this.tvAnswered()
    this.clearError("tv")
    this.set({ tv: { ...this.state.tv, scanning: false, pairing: null } })
    this.send({ type: "tv.cancel" })
  }

  private tvAnswered() {
    if (this.tvAsk) this.pending.delete(this.tvAsk)
    this.tvAsk = undefined
  }

  /** Asks the brain for this month's plan usage, when it says it can answer. */
  loadUsage() {
    if (this.state.features.includes("usage.get")) this.send({ type: "usage.get" })
  }

  loadEarlier() {
    if (this.state.loadingHistory || !this.state.moreHistory) return
    const before = this.state.turns.find((turn) => turn.conversation !== "mac" && !turn.conversation.startsWith("mac-local-"))?.id
    if (!before) return
    this.set({ loadingHistory: true })
    this.send({ type: "history.get", before, limit: 20 })
  }

  private receive(message: Inbound) {
    const s = this.state
    switch (message.type) {
      case "connection": {
        if (message.state === "online") return this.set({ connection: message.state })
        const errors = { ...s.errors }
        for (const id of this.billingPending.keys()) {
          const target = this.pending.get(id)
          if (target) errors[target] = "Remy lost its connection. Try again when it reconnects."
          this.pending.delete(id)
        }
        this.billingPending.clear()
        return this.set({ connection: message.state, errors, ...(s.features.includes("billing.test") ? { billing: null, usage: null, planEvent: null } : {}) })
      }
      case "voice":
        return this.set({ voice: { state: message.state, level: message.level ?? 0, partial: message.partial ?? "" } })
      case "history": {
        const first = message.id === this.firstHistory
        const page = list(message.turns, [])
        const known = new Set(page.map((turn) => turn.id))
        const rest = s.turns.filter((turn) => !known.has(turn.id))
        const turns = first || rest.some((turn) => turn.conversation.startsWith("mac-local-")) ? [...page, ...rest].sort((a, b) => a.at - b.at) : [...page, ...rest]
        return this.set({ turns, moreHistory: message.more, loadingHistory: false, loaded: { ...s.loaded, history: true } })
      }
      case "turn": {
        if (!message.turn) return
        const rest = s.turns.filter((turn) => turn.id !== message.turn.id)
        return this.set({ turns: [...rest, message.turn] })
      }
      case "memory":
        if (message.id) this.pending.delete(message.id)
        if (message.id && message.id === this.search?.id) return this.set({ memorySearch: { query: this.search.query, facts: list(message.facts, []) }, learning: message.learning })
        return this.set({ facts: list(message.facts, s.facts), learning: message.learning ?? s.learning, loaded: { ...s.loaded, memory: true } })
      case "confirm": {
        const { type: _type, ...confirm } = message
        return this.set({ confirms: [...s.confirms.filter((c) => c.id !== confirm.id), confirm] })
      }
      case "confirm.cleared":
        return this.set({ confirms: s.confirms.filter((c) => c.id !== message.id) })
      case "run": {
        const { type: _type, ...run } = message
        const exists = s.runs.some((r) => r.id === run.id)
        return this.set({ runs: exists ? s.runs.map((r) => (r.id === run.id ? run : r)) : [run, ...s.runs] })
      }
      case "agenda":
        return this.set({ agenda: list(message.items, s.agenda), loaded: { ...s.loaded, node: true } })
      case "activity":
        if ("item" in message) return message.item ? this.set({ activity: [message.item, ...s.activity.filter((a) => a.id !== message.item.id)].sort((a, b) => b.at - a.at) }) : undefined
        return this.set({ activity: list(message.items, s.activity) })
      case "tasks": {
        if (message.id) this.pending.delete(message.id)
        const was = this.taskParts[message.part ?? "brain"]
        this.taskParts[message.part ?? "brain"] = { lists: list(message.lists, was?.lists ?? []), tasks: list(message.tasks, was?.tasks ?? []) }
        const parts = [this.taskParts.mac, this.taskParts.brain].filter((p) => p !== undefined)
        return this.set({ tasks: { lists: parts.flatMap((p) => p.lists), tasks: parts.flatMap((p) => p.tasks) } })
      }
      case "feed.mutes":
        return this.set({ mutes: list(message.senders, s.mutes) })
      case "calendar": {
        if (message.id) this.pending.delete(message.id)
        const was = this.calParts[message.part ?? "brain"]
        this.calParts[message.part ?? "brain"] = { calendars: list(message.calendars, was?.calendars ?? []), events: list(message.events, was?.events ?? []) }
        const parts = [this.calParts.mac, this.calParts.brain].filter((p) => p !== undefined)
        return this.set({ calendar: { from: message.from, to: message.to, calendars: parts.flatMap((p) => p.calendars), events: parts.flatMap((p) => p.events), loading: false } })
      }
      case "suggestion":
        if (!message.suggestion) return
        return this.set({ suggestions: [...s.suggestions.filter((x) => x.id !== message.suggestion.id), message.suggestion], suggestionsUsed: s.suggestionsUsed + (message.suggestion.kind === "brief" || s.suggestions.some((x) => x.id === message.suggestion.id) ? 0 : 1) })
      case "suggestions":
        if (message.id) this.pending.delete(message.id)
        return this.set({ suggestions: list(message.suggestions, s.suggestions), suggestionsUsed: message.used ?? 0 })
      case "features":
        this.set({ features: list(message.types, s.features) })
        if (this.state.features.includes("billing.test")) this.loadUsage()
        return
      case "feed.detail":
        if (message.id) this.pending.delete(message.id)
        if (!message.item) return
        return this.set({ feed: s.feed.map((f) => (f.id === message.item.id ? { ...f, ...message.item } : f)) })
      case "suggestions.settings": {
        if (message.id) this.pending.delete(message.id)
        const { type: _type, id: _id, ...proactive } = message
        return this.set({ proactive })
      }
      case "quick":
        return this.set({ quick: list(message.items, s.quick) })
      case "paused":
        return this.set({ paused: message.paused })
      case "apps.catalog": {
        this.pending.delete(message.id)
        if (message.id !== this.browsing || !s.catalog) return
        return this.set({ catalog: { ...s.catalog, apps: [...s.catalog.apps, ...list(message.apps, [])], total: message.total, next: message.next, categories: message.categories ?? s.catalog.categories, loading: false } })
      }
      case "settings":
        return this.set({ settings: message.settings })
      case "tv.found":
        this.tvAnswered()
        return this.set({ tv: { ...s.tv, found: list(message.tvs, s.tv.found), scanning: !message.done } })
      case "tv.pairing": {
        this.tvAnswered()
        const host = message.host || s.tv.pairing?.host || ""
        const was = s.tv.pairing?.host === host ? s.tv.pairing : null
        const found = s.tv.found.find((t) => t.host === host)
        return this.set({ tv: { ...s.tv, pairing: { host, name: was?.name ?? found?.name, brand: message.brand ?? was?.brand ?? found?.brand, state: message.state, length: message.length, message: message.message } } })
      }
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
        if (!message.usage || (s.features.includes("billing.test") && (s.billing?.state === "past_due" || message.usage.plan !== s.usage?.plan))) return
        const kind = message.type === "usage.paused" ? "paused" : "notice"
        const repeat = kind === "paused" && s.planEvent?.kind === "paused" && s.planEvent.resets_at === message.resets_at
        this.set({ usage: { ...message.usage, live: message.live ?? message.usage.live }, planEvent: repeat ? s.planEvent : { kind, resets_at: message.resets_at, at: Date.now() } })
        return this.loadUsage()
      }
      case "history.deleted":
        if (message.id) this.pending.delete(message.id)
        return this.set({ turns: s.turns.filter((turn) => !list(message.turns, []).includes(turn.id)) })
      case "apps":
        if (message.id) this.pending.delete(message.id)
        return this.set({ apps: list(message.apps, s.apps), loaded: { ...s.loaded, apps: true } })
      case "device.state":
        return this.set({ deviceStates: { ...s.deviceStates, ...Object.fromEntries(message.states.map((x) => [x.device_id, x])) } })
      case "devices":
        if (message.id) this.pending.delete(message.id)
        return this.set({ devices: list(message.devices, s.devices ?? []) })
      case "devices.link":
        this.pending.delete(message.id)
        if (message.id !== this.linking) return
        return this.set({ deviceCode: message.code && message.url?.startsWith("https://") ? { code: message.code, url: message.url, expires_at: message.expires_at ?? Date.now() + 600_000 } : { error: message.error ?? "unavailable" } })
      case "apps.connect":
        this.pending.delete(message.id)
        if (message.url) this.send({ type: "open", target: message.url })
        return this.set({ link: { name: message.name, error: message.error, url: message.url, at: Date.now() } })
      case "feed":
        if (message.id) this.pending.delete(message.id)
        return this.set({ feed: list(message.items, s.feed), partial: list(message.partial, []), loaded: { ...s.loaded, feed: true }, errors: message.failed?.length ? { ...s.errors, drafts: `Couldn't send ${message.failed.length === 1 ? "one reply" : `${message.failed.length} replies`}: ${message.failed[0].error}` } : s.errors })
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
        const target = this.pending.get(message.id)
        this.pending.delete(message.id)
        if (target) this.set({ sent: { ...s.sent, [target]: Date.now() } })
        return
      }
      case "error": {
        const target = this.pending.get(message.id) ?? "global"
        this.pending.delete(message.id)
        this.billingPending.delete(message.id)
        if (target === "open") return void toast.error(message.error || "Couldn't open that.")
        if (target.startsWith("task-complete-")) return void toast.error(message.error || "Couldn't change that task.")
        return this.set({ errors: { ...s.errors, [target]: message.error || "That didn't work. Try again in a moment." }, loadingHistory: false, catalog: target === "catalog" && s.catalog ? { ...s.catalog, loading: false } : s.catalog, tv: target === "tv" ? { ...s.tv, scanning: false, pairing: null } : s.tv })
      }
    }
  }
}
